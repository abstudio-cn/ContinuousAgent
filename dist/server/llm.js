import { resolveModelSettings } from './settings.js';
import { sanitizeHistory } from './history.js';
export class LlmError extends Error {
}
/** 单次请求最多携带多少条**历史**消息的截图。默认值；实际由设置 imageKeepLast 覆盖。 */
const MAX_IMAGE_MESSAGES = 2;
/**
 * 历史截图总字节上限（按解码后的图片字节算，base64 在 JSON 里约 1.33 倍）。
 *
 * 旧值 250KB 是「一条消息总量」时代的遗产：真实截图（1600 宽 PNG）常常 300KB~2MB，
 * 于是历史图**一张都带不了**，请求里只剩一句省略注记——模型面对的是空白。
 * 现在给到 3MB：keepLast 默认 2 张时，普通截图能实打实带满。
 */
const MAX_IMAGE_BYTES = 3_000_000;
/**
 * 本轮（最后一条 user 消息之后）截图总字节预算。
 *
 * 单轮内连拍多张是常态（操作前一张、操作后一张、验证一张），旧值 250KB 连 2 张都装不下，
 * 第 3 张就被省略注记顶掉——而它往往正是最新的观察依据。
 * 实测 1600 宽 JPEG 约 115KB/张、PNG 200KB~2MB/张，这里给到 8MB：3~4 张真实截图全带得起。
 * 必须与 MAX_PAYLOAD_BYTES 保持层级（本轮图预算 < 请求体上限），否则「带了图但发不出去」。
 */
const MAX_TURN_IMAGE_BYTES = 8_000_000;
/** 单张图片按视觉 token 估算：base64 不能当文本算，否则大图会被 token 预算误杀。 */
const IMAGE_TOKEN_ESTIMATE = 1_200;
/** 单条工具/普通消息文本上限。 */
const MAX_TEXT_CHARS = 20_000;
/** system 消息单独的宽上限（记录 + 笔记 + 运行上下文）。 */
const MAX_SYSTEM_CHARS = 120_000;
/**
 * 请求体硬上限：本轮图预算 8MB（解码后）在 JSON 里约 10.7MB base64，再加文本余量。
 * 超出时按「先省历史图、再省本轮图」两级降级，绝不让请求发不出去。
 */
const MAX_PAYLOAD_BYTES = 16_000_000;
/** 输入 token 预算。 */
const MAX_INPUT_TOKENS = 600_000;
export function normalizeBase(baseUrl) {
    let b = (baseUrl || '').trim().replace(/\/+$/, '');
    if (!b)
        b = 'https://api.openai.com/v1';
    if (!/^https?:\/\//i.test(b))
        b = 'https://' + b;
    return b;
}
function endpoint(baseUrl) {
    const b = normalizeBase(baseUrl);
    if (/\/chat\/completions$/i.test(b))
        return b;
    return b + '/chat/completions';
}
/** 性能：CJK 统一表意文字（与原逐码点实现相同的判定范围）。 */
const CJK_RE = /[\u4e00-\u9fff]/g;
/**
 * 保守估算 token：CJK 约 1 字 = 1 token，其它按 4 字符 = 1 token。
 * 这个函数对整份请求体（常见数百 KB，含 base64 截图）跑一次，所以用正则单趟扫描
 * 代替逐码点迭代：700KB 负载实测 3.0ms → 0.33ms。增补平面字符按两个 UTF-16
 * 单元计入非 CJK 部分，估算只会略微偏大（保守方向）。
 */
export function estimateTokens(text) {
    if (!text)
        return 0;
    const matched = text.match(CJK_RE);
    const cjk = matched === null ? 0 : matched.length;
    return cjk + Math.floor((text.length - cjk) / 4);
}
function truncateText(text) {
    if (text.length <= MAX_TEXT_CHARS)
        return text;
    return text.slice(0, MAX_TEXT_CHARS) + '...[已截断，原长 ' + text.length + ' 字符]';
}
function truncateSystemText(text) {
    if (text.length <= MAX_SYSTEM_CHARS)
        return text;
    return text.slice(0, MAX_SYSTEM_CHARS) +
        '...[系统上下文已截断，原长 ' + text.length + ' 字符；请压缩工作记录/笔记]';
}
function imageBytes(images) {
    if (!images)
        return 0;
    // base64 字符数 ≈ bytes * 4/3
    return images.reduce((sum, b64) => sum + Math.floor((b64.length * 3) / 4), 0);
}
/** 统计 payload 里的 data URL 图片张数与字符数（把 base64 从文本 token 估算里剔除）。 */
function imageStats(messages) {
    let count = 0;
    let chars = 0;
    for (const m of messages) {
        const content = m?.content;
        if (!Array.isArray(content))
            continue;
        for (const part of content) {
            const url = part?.image_url?.url;
            if (typeof url === 'string' && url.startsWith('data:')) {
                count++;
                chars += url.length;
            }
        }
    }
    return { count, chars };
}
/**
 * 决定这次请求携带哪些图片。
 *
 * 旧实现是「条数 + 250KB 总量」一刀切、从后往前挑，对本轮同样生效：同一轮连拍 3 张就会
 * 把最旧那张换成一条省略注记，而它偏偏可能是最新一次观察。现在的口径：
 * - 本轮（最后一条 user 消息起）的图**全部携带**，只受 MAX_TURN_IMAGE_BYTES 限制，
 *   且最新一张必带（哪怕单张就超预算：宁可超出，也不能让模型对着空白猜测）；
 * - 历史轮的图仍受 keepLast 条数 + MAX_IMAGE_BYTES 字节双限（这是省 token 的关键）。
 */
function selectImagesToKeep(messages, burnAfterRead, keepLast = MAX_IMAGE_MESSAGES) {
    const keep = new Array(messages.length).fill(false);
    const dropped = new Map();
    // 每条消息「真正可发送」的图片：先按魔数滤掉服务商不支持的格式（WebP/GIF/BMP/HEIC…）
    // 与损坏的 base64。预算只统计能发出去的字节，避免一张发不出的图把预算占满。
    const sendable = messages.map(() => []);
    let turnStart = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
            turnStart = i;
            break;
        }
    }
    // 1) 本轮：从新到旧全带，最新一张无条件带上
    let turnTotal = 0;
    for (let i = messages.length - 1; i >= turnStart; i--) {
        const m = messages[i];
        if (!m.images || m.images.length === 0)
            continue;
        if (burnAfterRead && m.imageConsumed) {
            dropped.set(i, 'consumed');
            continue;
        }
        const usable = m.images.filter(isDeliverableImage);
        sendable[i] = usable;
        if (usable.length === 0) {
            dropped.set(i, 'format');
            continue;
        }
        const size = imageBytes(usable);
        if (turnTotal === 0 || turnTotal + size <= MAX_TURN_IMAGE_BYTES) {
            keep[i] = true;
            turnTotal += size;
        }
        else {
            dropped.set(i, 'turn-budget');
        }
    }
    // 2) 历史：条数 + 字节双限（keepLast <= 0 表示不携带任何历史截图）
    let histTotal = 0;
    let kept = 0;
    for (let i = turnStart - 1; i >= 0; i--) {
        const m = messages[i];
        if (!m.images || m.images.length === 0)
            continue;
        if (burnAfterRead && m.imageConsumed)
            continue;
        const usable = m.images.filter(isDeliverableImage);
        sendable[i] = usable;
        if (usable.length === 0) {
            dropped.set(i, 'format');
            continue;
        }
        if (kept >= keepLast) {
            dropped.set(i, 'keep-limit');
            continue;
        }
        const size = imageBytes(usable);
        if (histTotal + size > MAX_IMAGE_BYTES) {
            dropped.set(i, 'image-budget');
            continue;
        }
        keep[i] = true;
        histTotal += size;
        kept++;
    }
    return { keep, dropped, sendable };
}
/**
 * 图片没被携带时给模型的说明。
 *
 * 必须同时说清「这次没发」和「怎么才能看到」：含糊的「已省略」会让模型以为图还在，
 * 反复在正文里解释「已载入但看不到」，用户看到的就是那句让人困惑的提示。
 */
function imageSkipNote(reason, keepLast, mode, includeImages) {
    if (!includeImages || mode === 'payload-off') {
        return '[本次请求体超出上限，全部截图未随请求发送；需要画面时请用更小的 max_width 重新截图]';
    }
    if (reason === 'consumed') {
        return '[本条截图已随上一轮请求发送过（读后不再重复携带）；如需再看请重新截图]';
    }
    if (reason === 'format') {
        return '[本条图片未随请求发送：图片格式不被服务商支持（只接受 PNG/JPEG），' +
            '已不随请求发送；请先用工具把它转成 PNG 或 JPEG 再传入]';
    }
    if (reason === 'turn-budget') {
        return '[本条图片未随请求发送：本轮图片总量超出 ' + Math.round(MAX_TURN_IMAGE_BYTES / 1000) +
            'KB 预算（已优先发送最新的几张）；需要时请用更小的 max_width 重新截图]';
    }
    if (reason === 'image-budget') {
        return '[历史截图未随本次请求发送：历史截图总量超出 ' + Math.round(MAX_IMAGE_BYTES / 1000) +
            'KB 上限（本轮新截图优先）；需要时请重新截图或 view_image]';
    }
    if (mode === 'payload-trim') {
        return '[历史截图未随本次请求发送：请求体接近上限，已优先保证本轮新截图]';
    }
    return keepLast > 0
        ? '[历史截图未随本次请求发送：历史只保留最近 ' + keepLast +
            ' 张（可在设置「历史截图保留张数」调大）；需要时请重新截图或 view_image]'
        : '[历史截图未随本次请求发送：已设为不携带历史截图；需要时请重新截图或 view_image]';
}
export function markImagesConsumed(messages) {
    for (const m of messages) {
        if (m.images && m.images.length > 0)
            m.imageConsumed = true;
    }
}
/**
 * 去掉 data URL 前缀与所有非法字符（空白/换行也在内）。
 *
 * 部分网关会把 base64 里的换行当成非法字符而回 400，所以进请求体前先清洗。
 */
export function cleanBase64(raw) {
    let s = String(raw || '').trim();
    const m = /^data:[^;,]*;base64,/i.exec(s);
    if (m)
        s = s.slice(m[0].length);
    return s.replace(/[^A-Za-z0-9+/=]/g, '');
}
/**
 * 按 base64 解码后的首字节魔数识别图片真实格式（不看扩展名、不信客户端声明的 MIME）。
 *
 * 旧实现只判「是不是 JPEG」，其余一律贴 `data:image/png` 标签，于是 WebP/GIF/BMP/HEIC
 * 被谎报成 PNG，服务商按 PNG 解码必然失败，整轮请求被 HTTP 400 顶掉：
 * `You have uploaded an unsupported image. Please make sure your image is valid and in a
 * supported image format.`
 */
export function sniffImageMime(b64) {
    const clean = cleanBase64(b64);
    if (clean.length < 16)
        return null;
    const head = Buffer.from(clean.slice(0, 32), 'base64');
    if (head.length < 8)
        return null;
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
        head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a)
        return 'image/png';
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)
        return 'image/jpeg';
    if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38)
        return 'image/gif';
    if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
        head.length >= 12 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50)
        return 'image/webp';
    if (head[0] === 0x42 && head[1] === 0x4d)
        return 'image/bmp';
    return null;
}
/**
 * 服务商能接受的图片格式白名单：只发 PNG / JPEG。
 *
 * OpenAI 还收 WebP/GIF，但 DeepSeek 等只认 PNG/JPEG（用户实测的 400 就是这么来的）。
 * 按最保守的公共交集定白名单，任何端点上都不会因为格式被拒；其它格式改为
 * 「不发 + 明说怎么转」，而不是发一张标签错误的图把整轮请求废掉。
 */
const DELIVERABLE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg']);
/** 这张图能不能随请求发出去：魔数在白名单内且清洗后的 base64 足够长。 */
export function isDeliverableImage(b64) {
    const clean = cleanBase64(b64);
    if (clean.length < 32)
        return false;
    const mime = sniffImageMime(clean);
    return mime !== null && DELIVERABLE_IMAGE_MIMES.has(mime);
}
/**
 * 生成 data URL：**MIME 必须取自魔数**，贴错标签就会让服务商解码失败并回 400。
 * 不在白名单内的格式返回 null（调用方已在选择阶段用 isDeliverableImage 过滤）。
 */
function dataUrl(b64) {
    const clean = cleanBase64(b64);
    const mime = sniffImageMime(clean);
    if (!mime || !DELIVERABLE_IMAGE_MIMES.has(mime))
        return null;
    return 'data:' + mime + ';base64,' + clean;
}
/**
 * 是否需要把历史 assistant 的 reasoning_content 回传给服务端。
 *
 * DeepSeek 思考模式强制要求回传（缺字段直接 400：The `reasoning_content` in the
 * thinking mode must be passed back to the API.），但该字段是私有扩展，OpenAI 官方
 * 等实现会把未知字段当错误拒绝。所以默认不发，只按服务商/模型名开启，
 * 并在服务端明确拒绝该字段时自动去掉重试（见 streamChat 的 OPTIONAL 回退）。
 */
export function shouldSendReasoningContent(settings) {
    const base = (settings.apiBaseUrl || '').toLowerCase();
    const model = (settings.model || '').toLowerCase();
    return /deepseek/.test(base) || /deepseek|reasoner/.test(model);
}
/**
 * 历史里是否真的存在带 reasoning 的 assistant 消息。
 *
 * 这是「要不要回传」的事实依据：能拿到 reasoning_content 说明该端点确实按思考模式
 * 工作过；反过来，OpenAI 官方等从不返回该字段的服务商永远不会命中，天然不会被
 * 塞进未知字段。这样即便 base/model 名里没有 deepseek（自建代理转发到 DeepSeek），
 * 也能自己判断出来，不必靠猜服务商名字。
 */
export function historyHasReasoning(messages) {
    return messages.some((m) => m.role === 'assistant' && typeof m.reasoning === 'string' && m.reasoning.trim() !== '');
}
/**
 * 记住哪些端点已明确拒绝过 reasoning_content（key = 归一化 base + model）。
 * 回退后若不做记忆，下一轮又会因为「历史带 reasoning」而先发一次、再被拒、再重试，
 * 每轮白花一次请求与一次往返延迟。
 */
const reasoningRejected = new Set();
/**
 * 端点级「思考强度降级」记忆（key = 归一化 base + model）。
 * - value='high'：该端点不接受 max 档，下次直接按 high 下发，不再白撞一次 4xx；
 * - value='none'：该端点根本不认识 reasoning_effort，整段省略。
 * 不做记忆的话，每轮请求都会先按用户设置发一次、被拒、再重试，白白多花一次往返。
 */
const effortFallback = new Map();
function reasoningKey(settings) {
    return normalizeBase(settings.apiBaseUrl) + '|' + (settings.model || '').trim().toLowerCase();
}
/**
 * 「思考强度不被服务商接受」类错误的文本判据。
 *
 * 必须同时命中「不支持类措辞」与「字段名（或取值 max）」，判据才会为真——
 * 只看字段名会把「reasoning_effort 传错了但根源是配额/鉴权」的报错误判成
 * 「档位不支持」而静默降档，等于把真问题藏起来。
 */
export function looksLikeEffortRejection(detail) {
    const text = detail || '';
    const unsupported = /(unsupported|not supported|not permitted|invalid|unrecognized|unknown|unexpected|extra field|must be one of|supported values|allowed values|not valid|not allowed|out of range)/i;
    if (!unsupported.test(text))
        return false;
    if (/reasoning[\s_-]*effort|thinking[\s_-]*effort/i.test(text))
        return true;
    // 少数网关只回「值不允许」，不提字段名：要求同时出现被引号包裹的取值本身。
    return /['"`]max['"`]/i.test(text);
}
function buildContent(text, images) {
    const parts = [];
    if (text.trim())
        parts.push({ type: 'text', text });
    for (const img of images) {
        const url = dataUrl(img);
        // null = 格式不在白名单/数据损坏：宁可不发，也不发一张标签错误的图（会被服务商 400 掉整轮）
        if (url)
            parts.push({ type: 'image_url', image_url: { url } });
    }
    return parts;
}
/**
 * 组装请求消息。导出供自检脚本使用。
 *
 * 关键点：
 * - 先用 sanitizeHistory 修一遍工具调用配对，任何历史来源（落盘、裁剪、中断）
 *   都不会生成 role='tool' 缺少前置 assistant.tool_calls 的非法序列；
 * - assistant 的 tool_calls 必须无条件带上：图片分支不能把它吃掉，
 *   否则它后面的 tool 结果就成了孤儿（HTTP 400 的另一条来源）。
 */
export function buildMessages(messages, includeImages = true, burnAfterRead = true, sendReasoning = false, keepLast = MAX_IMAGE_MESSAGES, imageMode = 'normal') {
    const safe = sanitizeHistory(messages).messages;
    const plan = includeImages
        ? selectImagesToKeep(safe, burnAfterRead, keepLast)
        : {
            keep: new Array(safe.length).fill(false),
            dropped: new Map(),
            sendable: safe.map(() => []),
        };
    const keep = plan.keep;
    const out = [];
    for (let i = 0; i < safe.length; i++) {
        const m = safe[i];
        const hasImages = !!m.images && m.images.length > 0;
        const keptImages = plan.sendable[i] ?? [];
        const keepImages = hasImages && keep[i] && keptImages.length > 0;
        let text = m.role === 'system' ? truncateSystemText(m.content) : truncateText(m.content);
        if (hasImages) {
            // 正向也要说清：模型能看到图时明确告诉它，避免它再猜「是否已附带」
            const note = keepImages
                ? '[图片已随本条消息发送：' + keptImages.length + ' 张]'
                : imageSkipNote(plan.dropped.get(i), keepLast, imageMode, includeImages);
            text = (text.trim() ? text + '\n' : '') + note;
        }
        const o = { role: m.role };
        if (m.role === 'tool') {
            o.tool_call_id = m.toolCallId ?? '';
            // 空 content 在部分网关（含 DeepSeek 兼容层）也会被判为非法消息，补一个占位
            o.content = keepImages ? buildContent(text, keptImages) : (text || '(工具无输出)');
        }
        else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
            // tool_calls 与图片互不排斥：先处理 tool_calls，再决定 content 形态
            o.content = keepImages ? buildContent(text, keptImages) : (text ? text : null);
            o.tool_calls = m.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: tc.arguments },
            }));
        }
        else if (keepImages) {
            o.content = buildContent(text, keptImages);
        }
        else {
            o.content = text;
        }
        // 思考模式回传：所有 assistant 出口（带 tool_calls / 带图 / 纯文本）统一在这里补，
        // 避免「只在工具调用那条回传」导致普通 assistant 仍缺字段而继续 400。
        if (sendReasoning && m.role === 'assistant') {
            const prior = typeof m.reasoning === 'string' ? m.reasoning : '';
            if (prior.trim())
                o.reasoning_content = prior;
        }
        out.push(o);
    }
    return out;
}
/**
 * 读 usage 里的缓存命中 tokens。各家字段名不一，按常见顺序取第一个有效数字：
 * - OpenAI：`prompt_tokens_details.cached_tokens`
 * - DeepSeek / 部分网关：`prompt_cache_hit_tokens`
 * - Anthropic 风格代理：`cache_read_input_tokens`
 * 都取不到返回 null（由调用方决定怎么估算）。
 */
export function readCachedTokens(usage) {
    if (!usage || typeof usage !== 'object')
        return null;
    const candidates = [
        usage.prompt_tokens_details?.cached_tokens,
        usage.prompt_cache_hit_tokens,
        usage.cache_read_input_tokens,
        usage.cached_tokens,
    ];
    for (const raw of candidates) {
        const n = Number(raw);
        if (raw !== null && raw !== undefined && Number.isFinite(n))
            return Math.max(0, Math.trunc(n));
    }
    return null;
}
function readText(node) {
    if (node == null)
        return null;
    if (typeof node === 'string')
        return node;
    if (Array.isArray(node)) {
        let s = '';
        for (const part of node) {
            if (typeof part === 'string')
                s += part;
            else if (part && typeof part === 'object') {
                if (typeof part.text === 'string')
                    s += part.text;
                else if (part.text && typeof part.text.value === 'string')
                    s += part.text.value;
            }
        }
        return s;
    }
    return null;
}
export async function* streamChat(settings, messages, tools, signal) {
    // 思考模式：DeepSeek reasoning 模型要求回传历史 reasoning_content，缺则 400。
    // 判据两条并用：①按服务商/模型名识别 ②历史里确实收到过 reasoning_content
    // （后者覆盖「base/model 名不含 deepseek、实际后端是 DeepSeek」的代理转发场景）。
    // 端点明确拒绝过该字段后记入 reasoningRejected，不再每轮白试一次。
    const reasoningId = reasoningKey(settings);
    let sendReasoning = !reasoningRejected.has(reasoningId) &&
        (shouldSendReasoningContent(settings) || historyHasReasoning(messages));
    const body = {
        model: settings.model,
        messages: buildMessages(messages, true, settings.screenshotBurnAfterRead, sendReasoning, settings.imageKeepLast),
        stream: true,
        max_tokens: Math.max(256, settings.maxOutputTokens),
        // 让服务端在流末尾补一块 usage：OpenAI / DeepSeek / llama.cpp 都支持。
        // 不请求时多数服务端在流式响应里根本不带 usage，token 计量、缓存命中与
        // 费用统计会全盲（实测本地 llama.cpp：不带=NONE，带上才有 prompt_tokens）。
        stream_options: { include_usage: true },
    };
    if (tools.length > 0) {
        body.tools = tools;
        body.tool_choice = 'auto';
    }
    if (settings.temperature > 0.001)
        body.temperature = Math.round(settings.temperature * 100) / 100;
    const effort = (settings.reasoningEffort || 'auto').trim().toLowerCase();
    // 端点级降级记忆：'high' = max 不被接受已降级；'none' = 该端点不认 reasoning_effort 字段
    const effortDowngrade = effortFallback.get(reasoningId);
    let effToSend = ['minimal', 'low', 'medium', 'high', 'max'].includes(effort) ? effort : '';
    if (effToSend === 'max' && effortDowngrade === 'high')
        effToSend = 'high';
    if (effToSend && effortDowngrade === 'none')
        effToSend = '';
    // max 是非官方扩展档（部分服务商/新模型支持），与其它非 minimal 档一致：下发 reasoning_effort 后删掉 temperature
    if (effToSend) {
        body.reasoning_effort = effToSend;
        if (effToSend !== 'minimal')
            delete body.temperature;
    }
    // 关闭模型思考（Qwen3 等本地模型）：思考 token 同样计入并逐字生成，
    // 在 10 tok/s 级本地模型上是最大的延迟来源（实测输出 154 → 14 tokens）。
    // 字段走 llama.cpp 的 chat_template_kwargs，云端服务商不认时下面会自动回退。
    if (settings.disableThinking)
        body.chat_template_kwargs = { enable_thinking: false };
    // base64 不是文本：把图片字符从文本 token 里剔除，再按每张 IMAGE_TOKEN_ESTIMATE 计入。
    // 否则 1MB 截图会被当成 250k tokens，直接撞输入预算、触发「丢掉全部截图」。
    const measure = (payload) => {
        const json = JSON.stringify(payload);
        const stats = imageStats(payload.messages);
        const textTokens = Math.max(0, estimateTokens(json) - Math.floor(stats.chars / 4));
        return {
            json,
            bytes: Buffer.byteLength(json, 'utf8'),
            tokens: textTokens + stats.count * IMAGE_TOKEN_ESTIMATE,
            images: stats.count,
        };
    };
    const withinBudget = (m) => m.tokens <= MAX_INPUT_TOKENS && m.bytes <= MAX_PAYLOAD_BYTES;
    const send = async (payload) => {
        const first = measure(payload);
        if (withinBudget(first))
            return first.json;
        // 一级降级：只省历史截图，保住本轮新截图（旧实现一超限就把本轮图也扔掉，
        // 于是「工具说已截图」与「请求里没图」直接矛盾）
        payload.messages = buildMessages(messages, true, settings.screenshotBurnAfterRead, sendReasoning, 0, 'payload-trim');
        const second = measure(payload);
        if (withinBudget(second)) {
            console.warn('[llm] 超出预算，已省去历史截图（保留本轮 ' + second.images + ' 张）bytes=' +
                second.bytes + ' estTokens≈' + second.tokens);
            return second.json;
        }
        // 二级降级：全部不带图，至少让请求发得出去（正文里会说明原因）
        payload.messages = buildMessages(messages, false, true, sendReasoning, 0, 'payload-off');
        const third = measure(payload);
        console.warn('[llm] 超出预算，已丢弃全部截图 bytes=' + third.bytes + ' estTokens≈' + third.tokens);
        return third.json;
    };
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'User-Agent': 'ContinuousAgent/1.0',
    };
    if (settings.apiKey.trim())
        headers.Authorization = 'Bearer ' + settings.apiKey.trim();
    // 可选字段的兼容回退：stream_options / chat_template_kwargs 不是所有 OpenAI 兼容
    // 服务商都认，被拒绝时逐个去掉重试一次，绝不让「优化」把请求变成硬错误。
    const OPTIONAL_FIELDS = ['stream_options', 'chat_template_kwargs'];
    const attemptBody = { ...body };
    let resp = null;
    while (true) {
        // 每次尝试都按当前 sendReasoning 重建 messages：回退去掉 reasoning_content 时才真的生效
        attemptBody.messages = buildMessages(messages, true, settings.screenshotBurnAfterRead, sendReasoning, settings.imageKeepLast);
        const payloadText = await send({ ...attemptBody });
        try {
            resp = await fetch(endpoint(settings.apiBaseUrl), {
                method: 'POST',
                headers,
                body: payloadText,
                signal,
            });
        }
        catch (err) {
            if (signal.aborted)
                throw err;
            throw new LlmError('网络错误: ' + (err instanceof Error ? err.message : String(err)));
        }
        if (resp.ok)
            break;
        let detail = '';
        try {
            detail = await resp.text();
        }
        catch {
            /* ignore */
        }
        if (detail.length > 1200)
            detail = detail.slice(0, 1200);
        const status = resp.status;
        const rejected = OPTIONAL_FIELDS.find((f) => f in attemptBody && new RegExp(f.replace(/_/g, '[_ ]?'), 'i').test(detail));
        if (rejected && (status === 400 || status === 422 || status === 500)) {
            delete attemptBody[rejected];
            console.warn('[llm] 服务端拒绝可选字段 ' + rejected + '（HTTP ' + status + '），已去掉重试：' + detail);
            continue;
        }
        // reasoning_content 是 DeepSeek 私有字段：换成不认识它的服务商/网关时去掉重试一次。
        // 判据必须同时满足「未知字段类措辞」+「字段名」——DeepSeek 自己的
        // “must be passed back” 报错也含字段名，只看字段名会把真问题误判成「不支持该字段」。
        if (sendReasoning && (status === 400 || status === 422) &&
            /reasoning[_ ]?content/i.test(detail) &&
            /(unrecognized|unknown|unexpected|unsupported|not supported|not permitted|extra field)/i.test(detail)) {
            sendReasoning = false;
            reasoningRejected.add(reasoningId);
            console.warn('[llm] 服务端不接受 reasoning_content（HTTP ' + status + '），已去掉该字段重试：' + detail);
            continue;
        }
        // reasoning_effort 的 max 是非官方扩展档：只认 minimal/low/medium/high 的服务商直接 400。
        // 这里自动降级为 high 重试一次并记住该端点；若连字段本身都不被认识，则整段省略。
        // 每个端点只降级一次（effortFallback 一旦有记录就不再分支），降级后仍失败就照常报错，
        // 避免「不支持 → 降级 → 还不支持 → 再降级」的死循环。
        if ((status === 400 || status === 422) &&
            typeof attemptBody.reasoning_effort === 'string' &&
            !effortFallback.has(reasoningId) &&
            looksLikeEffortRejection(detail)) {
            if (String(attemptBody.reasoning_effort).toLowerCase() === 'max') {
                effortFallback.set(reasoningId, 'high');
                attemptBody.reasoning_effort = 'high';
                console.warn('[llm] 服务商不接受 reasoning_effort=max（HTTP ' + status + '），已自动回退 high 重试：' + detail);
                yield { type: 'notice', text: '思考强度 max 未被服务商接受（HTTP ' + status + '），已自动回退为 high 继续本轮。' };
            }
            else {
                effortFallback.set(reasoningId, 'none');
                delete attemptBody.reasoning_effort;
                console.warn('[llm] 服务商不接受 reasoning_effort（HTTP ' + status + '），已省略该字段重试：' + detail);
                yield { type: 'notice', text: '服务商不接受 reasoning_effort 参数（HTTP ' + status + '），本轮已省略思考强度设置。' };
            }
            continue;
        }
        throw new LlmError('HTTP ' + status + ' ' + (resp.statusText || '') + ': ' + detail);
    }
    if (!resp)
        throw new LlmError('网络错误: 请求没有返回响应');
    // 请求已被接受 → 这些截图算“读过”，下一轮不再携带（失败时不标记，保证重试还能带上图）
    if (settings.screenshotBurnAfterRead)
        markImagesConsumed(messages);
    if (!resp.body)
        throw new LlmError('响应没有可读流。');
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let finish = null;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n')) >= 0) {
                const rawLine = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 1);
                const line = rawLine.replace(/\r$/, '');
                if (!line || line.startsWith(':'))
                    continue;
                if (!/^data:/i.test(line))
                    continue;
                const payload = line.slice(5).trim();
                if (payload === '[DONE]') {
                    yield { type: 'finished', reason: finish };
                    return;
                }
                let node;
                try {
                    node = JSON.parse(payload);
                }
                catch {
                    continue;
                }
                if (node?.error) {
                    throw new LlmError(node.error.message || JSON.stringify(node.error));
                }
                const usage = node?.usage;
                if (usage) {
                    yield {
                        type: 'usage',
                        promptTokens: Number(usage.prompt_tokens) || 0,
                        completionTokens: Number(usage.completion_tokens) || 0,
                        cachedTokens: readCachedTokens(usage),
                    };
                }
                const choices = node?.choices;
                if (!Array.isArray(choices) || choices.length === 0)
                    continue;
                const choice = choices[0];
                const delta = choice?.delta ?? {};
                const reasoning = readText(delta.reasoning_content) ?? readText(delta.reasoning);
                if (reasoning)
                    yield { type: 'reasoning', text: reasoning };
                const content = readText(delta.content);
                if (content)
                    yield { type: 'text', text: content };
                if (Array.isArray(delta.tool_calls)) {
                    for (const tc of delta.tool_calls) {
                        yield {
                            type: 'tool_call',
                            index: Number.isInteger(tc?.index) ? tc.index : 0,
                            id: typeof tc?.id === 'string' ? tc.id : undefined,
                            name: typeof tc?.function?.name === 'string' ? tc.function.name : undefined,
                            args: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : undefined,
                        };
                    }
                }
                if (choice?.finish_reason)
                    finish = String(choice.finish_reason);
                // 有些网关把 usage 放在最后一块且没有 choices
            }
        }
    }
    finally {
        try {
            reader.releaseLock();
        }
        catch {
            /* ignore */
        }
    }
    yield { type: 'finished', reason: finish };
}
/** 密钥末四位；只用于让人看出测的是哪把钥匙，不暴露完整密钥。 */
function keyTailOf(key) {
    const k = (key || '').trim();
    return k.length > 4 ? '****' + k.slice(-4) : k ? '****' : '（未填密钥）';
}
function clip(text, max) {
    return text.length > max ? text.slice(0, max) + '…' : text;
}
/**
 * 多 API 测试：每个待测目标各发一次最小请求。
 *
 * 待测目标口径与聊天一致（都用 resolveModelSettings 逐项覆盖）：
 * - 启用了模型清单 → 逐条测清单里的每个模型（行内留空回落全局）；
 * - 清单为空 → 退回测全局配置，等价于旧版的单条测试。
 *
 * 这样「测的」与「用的」永远是同一把钥匙——旧实现直接测全局 apiKey，
 * 在「全局 key 已失效、真实 key 配在行内」时会误报 401。
 */
export async function testConnections(settings, signal, perTestMs = 20_000) {
    const targets = settings.modelProfiles.length > 0
        ? settings.modelProfiles.map((p) => ({
            id: p.id,
            name: p.name || p.model,
            cfg: resolveModelSettings({ ...settings, activeModelId: p.id }),
        }))
        : [{ id: '', name: '全局配置', cfg: settings }];
    const results = await Promise.all(targets.map(async (t) => {
        const started = Date.now();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), perTestMs);
        const relay = () => ctrl.abort();
        signal.addEventListener('abort', relay, { once: true });
        try {
            const r = await testConnection(t.cfg, ctrl.signal);
            return {
                id: t.id,
                name: t.name,
                model: t.cfg.model,
                apiBaseUrl: t.cfg.apiBaseUrl,
                keyTail: keyTailOf(t.cfg.apiKey),
                ok: r.ok,
                message: r.message,
                ms: Date.now() - started,
            };
        }
        finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', relay);
        }
    }));
    const failed = results.filter((r) => !r.ok);
    const parts = failed.map((r) => r.name + '（' + r.keyTail + '）' + clip(r.message, 200));
    const message = results.length === 1
        ? results[0].message
        : failed.length === 0
            ? '全部 ' + results.length + ' 个 API 连接成功，模型可用。'
            : (results.length - failed.length) + '/' + results.length + ' 个 API 可用；失败：' + parts.join('；');
    return { ok: results.length > 0 && failed.length === 0, message, results };
}
export async function testConnection(settings, signal) {
    try {
        const headers = { 'Content-Type': 'application/json' };
        if (settings.apiKey.trim())
            headers.Authorization = 'Bearer ' + settings.apiKey.trim();
        const resp = await fetch(endpoint(settings.apiBaseUrl), {
            method: 'POST',
            headers,
            signal,
            body: JSON.stringify({
                model: settings.model,
                messages: [{ role: 'user', content: 'ping' }],
                max_tokens: 8,
                stream: false,
            }),
        });
        const text = await resp.text();
        if (!resp.ok) {
            return { ok: false, message: 'HTTP ' + resp.status + ': ' + (text.length > 400 ? text.slice(0, 400) : text) };
        }
        return { ok: true, message: '连接成功，模型可用。' };
    }
    catch (err) {
        if (signal.aborted)
            return { ok: false, message: '请求已取消' };
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
}
//# sourceMappingURL=llm.js.map