import { computeCost, formatMoney, hasPricing, splitInputTokens } from '../shared/pricing.js';
import { getScene, sceneSelectOptions } from '../shared/scenes.js';
import { MarkdownStream, renderMarkdown } from './markdown.js';
import { TtsPlayer } from './tts.js';
import { applyDocumentLang, applyStaticTexts, getLang, langOptions, localizeDocSkeleton, onLangChange, setLang, tf, tr } from './i18n.js';
const $ = (id) => {
    const el = document.getElementById(id);
    if (!el)
        throw new Error('缺少元素 #' + id);
    return el;
};
let state = null;
let sessionId = '';
let dragTimer;
const itemEls = new Map();
/** 流式渲染器：每条流式消息一个，只处理新增的完整行（见 markdown.ts 的 MarkdownStream）。 */
const streamRenderers = new Map();
/** 思考区的流式渲染器（按 item id 索引，单独一份）。 */
const thinkRenderers = new Map();
/** 待应用的状态补丁：同一帧内的多次更新合并成一次 DOM 写入。 */
const pendingPatches = new Map();
let frameHandle = 0;
const tts = new TtsPlayer(() => state.settings);
/** 当前正在朗读的消息（消息级播放按钮） */
let speakingId = '';
/** 上一次的状态文本，用于“已完成”提示只弹一次 */
let lastStatusText = '';
const MAX_ATTACHMENTS = 8;
const MAX_ATTACH_BYTES = 6 * 1024 * 1024;
let pendingAttachments = [];
function fmtNum(n) {
    return (Number.isFinite(n) ? n : 0).toLocaleString('en-US');
}
// ---------------------------------------------------------------- 价格统计
/** 本对话选中的那套配置；未选择（用默认模型/全局字段）或找不到时返回 null。 */
function activeModelProfile() {
    var _a;
    const s = state === null || state === void 0 ? void 0 : state.settings;
    if (!s)
        return null;
    const id = ((_a = state === null || state === void 0 ? void 0 : state.model) === null || _a === void 0 ? void 0 : _a.modelId) || '';
    if (!id)
        return null;
    return s.modelProfiles.find((m) => m.id === id) || null;
}
/** 三项单价：当前模型的覆盖优先，未覆盖则回落全局（与服务端 resolveModelSettings 同口径）。 */
function priceTable() {
    var _a, _b, _c;
    const s = state === null || state === void 0 ? void 0 : state.settings;
    const p = activeModelProfile();
    return {
        cacheHit: Number((_a = p === null || p === void 0 ? void 0 : p.priceCacheHit) !== null && _a !== void 0 ? _a : s === null || s === void 0 ? void 0 : s.priceCacheHit) || 0,
        input: Number((_b = p === null || p === void 0 ? void 0 : p.priceInput) !== null && _b !== void 0 ? _b : s === null || s === void 0 ? void 0 : s.priceInput) || 0,
        output: Number((_c = p === null || p === void 0 ? void 0 : p.priceOutput) !== null && _c !== void 0 ? _c : s === null || s === void 0 ? void 0 : s.priceOutput) || 0,
    };
}
/** 货币符号同样「当前模型优先」，留空则用全局。 */
function priceCurrency() {
    const p = activeModelProfile();
    return (p === null || p === void 0 ? void 0 : p.priceCurrency) || (state === null || state === void 0 ? void 0 : state.settings.priceCurrency) || '¥';
}
/** 把一条用量换算成金额文本；未配置单价则返回空串（界面不显示金额）。 */
function fmtCost(usage) {
    if (!usage || !state)
        return '';
    const prices = priceTable();
    if (!hasPricing(prices))
        return '';
    return formatMoney(computeCost(usage, prices).total, priceCurrency());
}
/** 输入的两段后缀：命中时给出「命中 X / 未命中 Y」；无命中则返回空串（此时输入全为未命中）。 */
function cacheSplitSuffix(usage, estimated = false) {
    const s = splitInputTokens(usage);
    if (s.hitTokens <= 0)
        return '';
    return tf('（命中 {hit} / 未命中 {miss}）', { hit: (estimated ? '≈' : '') + fmtNum(s.hitTokens), miss: fmtNum(s.missTokens) });
}
/**
 * 渲染输入框旁的模型下拉。
 * 只有配置了多模型时才显示；选项第一项是「默认」（用设置里的全局模型）。
 * 服务端已经把每条配置的密钥剥成 hasApiKey，这里不会碰到密钥。
 */
function renderModelSelect() {
    const ctl = document.getElementById('modelCtl');
    const sel = document.getElementById('modelSelect');
    if (!ctl || !sel || !state)
        return;
    const profiles = state.settings.modelProfiles || [];
    if (profiles.length === 0) {
        ctl.classList.add('hidden');
        sel.innerHTML = '';
        return;
    }
    ctl.classList.remove('hidden');
    sel.innerHTML = '';
    const fallback = document.createElement('option');
    fallback.value = '';
    fallback.textContent = tr('默认（') + (state.settings.model || tr('未设置')) + '）';
    sel.appendChild(fallback);
    for (const p of profiles) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = (p.name || p.model) + ' · ' + p.model + (p.hasApiKey ? '' : tr('（无密钥）'));
        opt.title = [p.model, p.apiBaseUrl || state.settings.apiBaseUrl].filter(Boolean).join(' @ ');
        sel.appendChild(opt);
    }
    // 服务端会把无效 id 回落成 ''，这里直接采用它的结果，界面不保留非法选中项。
    // 取的是「本对话」的模型（state.model）：每个对话各记各的，未单独选择时回落默认模型。
    const activeId = (state.model ? state.model.modelId : state.settings.activeModelId) || '';
    sel.value = profiles.some((p) => p.id === activeId) ? activeId : '';
    sel.title = state.model && !state.model.inherited
        ? tr('本对话已单独选择模型，其它对话不受影响')
        : tf('本对话尚未单独选择模型，跟随默认模型（{model}）', { model: state.settings.model || tr('未设置') });
}
/** 一条用量的展示文本：入（命中 X / 未命中 Y）· 出 Z tokens。 */
function usageText(usage) {
    const s = splitInputTokens(usage);
    return tr('入 ') + fmtNum(s.totalTokens) + cacheSplitSuffix(usage, !!usage.cachedEstimated) +
        tr(' · 出 ') + fmtNum(usage.completionTokens) + ' tokens';
}
/** 悬浮提示：把「输入 = 命中 + 未命中」写成算式，方便逐项对价格。 */
function usageTitle(usage) {
    const s = splitInputTokens(usage);
    return tr('输入合计 ') + fmtNum(s.totalTokens) + tr(' = 缓存命中 ') + fmtNum(s.hitTokens) +
        tr(' + 未命中 ') + fmtNum(s.missTokens) + tr('；输出 ') + fmtNum(usage.completionTokens) + ' tokens';
}
function fmtBytes(n) {
    if (!Number.isFinite(n) || n <= 0)
        return '0 B';
    if (n < 1024)
        return n + ' B';
    if (n < 1024 * 1024)
        return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
}
function resetSpeakButtons() {
    speakingId = '';
    document.querySelectorAll('.play-btn').forEach((b) => {
        b.textContent = tr('\u{1F50A} 朗读');
        b.classList.remove('playing');
    });
}
function toggleSpeak(item, btn) {
    if (speakingId === item.id) {
        tts.stop();
        resetSpeakButtons();
        return;
    }
    resetSpeakButtons();
    tts.speakNow(item.text);
    speakingId = item.id;
    btn.textContent = tr('\u23F9 停止');
    btn.classList.add('playing');
}
// ---------------------------------------------------------------- 基础工具
function toast(message, isError = false) {
    const el = $('toast');
    el.textContent = tr(message);
    el.className = 'toast' + (isError ? ' err' : '');
    window.clearTimeout(dragTimer);
    dragTimer = window.setTimeout(() => el.classList.add('hidden'), 3800);
}
/** 直接 fetch 时也要带登录令牌（因子注册等接口不开放匿名访问）。 */
function authJsonHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    const token = authToken();
    if (token)
        headers.Authorization = 'Bearer ' + token;
    return headers;
}
async function api(url, method = 'GET', body) {
    const headers = {};
    if (body !== undefined)
        headers['Content-Type'] = 'application/json';
    const token = authToken();
    if (token)
        headers.Authorization = 'Bearer ' + token;
    const resp = await fetch(url, {
        method,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await resp.text();
    let data = null;
    try {
        data = text ? JSON.parse(text) : null;
    }
    catch {
        data = { error: text };
    }
    if (resp.status === 401 && !url.startsWith('/api/auth/')) {
        // 登录态缺失或已过期：弹登录遮罩（登录接口自身的 401 由调用方展示「密码不正确」）
        showLoginGate((data === null || data === void 0 ? void 0 : data.error) || '登录状态已失效，请重新输入访问密码');
        throw new Error((data === null || data === void 0 ? void 0 : data.error) || 'HTTP 401');
    }
    if (!resp.ok)
        throw new Error((data === null || data === void 0 ? void 0 : data.error) || ('HTTP ' + resp.status));
    return data;
}
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className)
        node.className = className;
    // 文案统一过一遍 tr()：中文模式下原样返回，因此这条唯一的元素工厂就能覆盖绝大多数静态文案
    if (text !== undefined)
        node.textContent = tr(text);
    return node;
}
/** 复制文本（优先异步剪贴板，失败回退 execCommand）。 */
async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    }
    catch {
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.top = '-1000px';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            return ok;
        }
        catch {
            return false;
        }
    }
}
// Markdown 渲染结果里的交互：代码块“复制”、图片点击放大（事件委托，动态内容无需重新绑定）
document.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!target)
        return;
    const copyBtn = target.closest('[data-md-copy]');
    if (copyBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        const box = copyBtn.closest('.md-code');
        const code = box ? box.querySelector('pre code') : null;
        const text = code ? code.textContent || '' : '';
        void copyText(text).then((ok) => {
            copyBtn.textContent = ok ? tr('已复制') : tr('复制失败');
            copyBtn.classList.toggle('copied', ok);
            window.setTimeout(() => {
                copyBtn.textContent = tr('复制');
                copyBtn.classList.remove('copied');
            }, 1500);
        });
        return;
    }
    const img = target.closest('img.md-img');
    if (img && img.src) {
        ev.preventDefault();
        window.open(img.src, '_blank');
    }
});
// ---------------------------------------------------------------- 时间线渲染
/** 是否已添加过模型配置（没有时各处提示先去「设置 → 多模型」添加） */
function hasModelConfigured() {
    return ((state === null || state === void 0 ? void 0 : state.settings.modelProfiles) || []).length > 0;
}
function emptyHint() {
    const box = el('div', 'empty-hint');
    box.appendChild(el('div', 'big', '\u{1F41B}'));
    if (!hasModelConfigured()) {
        box.appendChild(el('div', 'title', '还没有添加模型'));
        box.appendChild(el('div', '', '打开右上角「⚙ 设置」→「多模型」→「+ 添加模型」，填模型名、API 地址与密钥后即可开始对话。'));
        const go = el('button', 'btn primary', '去添加模型');
        go.type = 'button';
        go.addEventListener('click', () => openSettings());
        box.appendChild(go);
        return box;
    }
    box.appendChild(el('div', 'title', '还没有对话'));
    box.appendChild(el('div', '', plat('描述任务后按 Enter 开始；需要操作界面时先选上方目标窗口。', '描述任务后按 Enter 开始；需要看界面时用 ui_snapshot。')));
    return box;
}
function toolCard(item) {
    const wrap = el('div', 'item tool');
    const head = el('div', 'tool-head');
    head.appendChild(el('span', 'tool-name', item.title || 'tool'));
    if (item.status) {
        const pill = el('span', 'pill ' + (item.status === '完成' ? 'ok' : item.status === '失败' ? 'err' : ''), item.status);
        head.appendChild(pill);
    }
    head.appendChild(el('span', 'tool-meta', item.meta || ''));
    const body = el('div', 'tool-body');
    const argsLabel = el('div', 'tool-section-label', '参数');
    const argsPre = el('pre', 'tool-pre', item.text || '{}');
    body.appendChild(argsLabel);
    body.appendChild(argsPre);
    if (item.detail) {
        const resLabel = el('div', 'tool-section-label', item.status === '失败' ? '错误' : '结果');
        const resPre = el('pre', 'tool-pre', item.detail);
        body.appendChild(resLabel);
        body.appendChild(resPre);
    }
    if (item.imageUrl) {
        const img = el('img', 'tool-shot');
        img.src = item.imageUrl;
        img.alt = '截图';
        img.addEventListener('click', () => window.open(item.imageUrl, '_blank'));
        body.appendChild(img);
    }
    // 有截图时默认展开，否则折叠（点击标题切换）
    if (item.expanded || item.imageUrl || item.status === '失败')
        body.classList.remove('hidden');
    else
        body.classList.add('hidden');
    wrap.appendChild(head);
    wrap.appendChild(body);
    head.addEventListener('click', () => {
        const expanded = body.classList.toggle('hidden') === false;
        const cur = state === null || state === void 0 ? void 0 : state.timeline.find((i) => i.id === item.id);
        if (cur)
            cur.expanded = expanded;
    });
    return wrap;
}
/**
 * 插件调用审计卡片：把「哪个插件、用途是什么、要执行什么命令」摊开给用户看，
 * 用户点「允许本次 / 本会话允许 / 拒绝」之后才会真正执行。
 */
function pluginAuditCard(item) {
    const wrap = el('div', 'item access plugin');
    const head = el('div', 'access-head');
    head.appendChild(el('span', 'access-title', tf('\u{1F9E9} 插件调用审计：{name}', { name: item.pluginName || item.pluginId || '' })));
    const status = item.accessStatus || 'pending';
    head.appendChild(el('span', 'pill ' + (status === 'granted' ? 'ok' : status === 'denied' ? 'err' : ''), status === 'granted' ? '已允许' : status === 'denied' ? '已拒绝' : '待确认'));
    wrap.appendChild(head);
    const meta = el('div', 'plugin-meta');
    meta.appendChild(el('span', 'plugin-tag', (item.pluginName || '') + (item.pluginVersion ? ' v' + item.pluginVersion : '')));
    if (item.pluginId)
        meta.appendChild(el('span', 'plugin-tag', 'id: ' + item.pluginId));
    if (item.pluginTool)
        meta.appendChild(el('span', 'plugin-tag', tf('工具: {name}', { name: item.pluginTool })));
    wrap.appendChild(meta);
    wrap.appendChild(el('div', 'access-reason', tf('用途：{text}', { text: item.pluginPurpose || item.accessReason || '（插件未声明用途）' })));
    if (item.pluginArgs)
        wrap.appendChild(el('div', 'access-path plugin-args', tf('参数：{text}', { text: item.pluginArgs })));
    if (item.pluginCommand)
        wrap.appendChild(el('pre', 'plugin-cmd', item.pluginCommand));
    if (item.pluginDir)
        wrap.appendChild(el('div', 'plugin-dir', tf('插件目录：{path}', { path: item.pluginDir })));
    if (status === 'pending' && item.accessRequestId) {
        const actions = el('div', 'access-actions');
        const onceBtn = el('button', 'btn primary', '允许本次');
        const sessionBtn = el('button', 'btn', '本会话允许');
        const denyBtn = el('button', 'btn ghost', '拒绝');
        for (const b of [onceBtn, sessionBtn, denyBtn])
            b.type = 'button';
        const send = async (decision) => {
            onceBtn.disabled = true;
            sessionBtn.disabled = true;
            denyBtn.disabled = true;
            try {
                await api('/api/plugin/respond', 'POST', { requestId: item.accessRequestId, decision });
            }
            catch (e) {
                toast(e instanceof Error ? e.message : String(e), true);
                onceBtn.disabled = false;
                sessionBtn.disabled = false;
                denyBtn.disabled = false;
            }
        };
        onceBtn.addEventListener('click', () => void send('allow'));
        sessionBtn.addEventListener('click', () => void send('session'));
        denyBtn.addEventListener('click', () => void send('deny'));
        actions.appendChild(onceBtn);
        actions.appendChild(sessionBtn);
        actions.appendChild(denyBtn);
        wrap.appendChild(actions);
    }
    return wrap;
}
function accessCard(item) {
    if (item.accessKind === 'plugin')
        return pluginAuditCard(item);
    if (item.accessKind === 'choice')
        return choiceCard(item);
    const wrap = el('div', 'item access');
    const head = el('div', 'access-head');
    const kind = item.accessKind === 'read' ? 'read' : item.accessKind === 'delete' ? 'delete' : 'write';
    const verb = kind === 'read' ? '读取' : kind === 'delete' ? '删除' : '写入';
    head.appendChild(el('span', 'access-title', kind === 'delete'
        ? tr('\u{1F5D1} 删除文件申请')
        : tf('\u{1F513} 目录{verb}权限申请', { verb: tr(verb) })));
    const status = item.accessStatus || 'pending';
    head.appendChild(el('span', 'pill ' + (status === 'granted' ? 'ok' : status === 'denied' ? 'err' : ''), status === 'granted' ? '已允许' : status === 'denied' ? '已拒绝' : '待确认'));
    wrap.appendChild(head);
    const pathLine = el('div', 'access-path', item.accessPath || '');
    wrap.appendChild(pathLine);
    if (item.accessReason)
        wrap.appendChild(el('div', 'access-reason', item.accessReason));
    if (status === 'pending' && item.accessRequestId) {
        const actions = el('div', 'access-actions');
        const allow = el('button', 'btn primary', '允许' + verb);
        allow.type = 'button';
        allow.title = kind === 'delete'
            ? '仅本次有效：批准后目标会被移入工作空间回收站（.trash）'
            : '仅本会话内有效；删除会话后失效';
        const deny = el('button', 'btn danger ghost', '拒绝');
        deny.type = 'button';
        const send = async (value) => {
            allow.disabled = true;
            deny.disabled = true;
            try {
                await api('/api/access/respond', 'POST', { requestId: item.accessRequestId, allow: value });
            }
            catch (e) {
                toast(e instanceof Error ? e.message : String(e), true);
                allow.disabled = false;
                deny.disabled = false;
            }
        };
        allow.addEventListener('click', () => void send(true));
        deny.addEventListener('click', () => void send(false));
        actions.appendChild(allow);
        actions.appendChild(deny);
        wrap.appendChild(actions);
    }
    return wrap;
}
/** 选项卡片：模型用 ask_user 问用户时，把候选渲染成可点按钮（单选点即提交，多选需确定） */
function choiceCard(item) {
    const wrap = el('div', 'item access choice');
    const head = el('div', 'access-head');
    head.appendChild(el('span', 'access-title', '\u{2753} 需要你选择'));
    const st = item.choiceStatus
        || (item.accessStatus === 'granted' ? 'answered' : item.accessStatus === 'denied' ? 'timeout' : 'pending');
    const pillText = st === 'answered' ? '已选择' : st === 'timeout' ? '已过期' : st === 'canceled' ? '已取消' : '待选择';
    head.appendChild(el('span', 'pill ' + (st === 'answered' ? 'ok' : st === 'pending' ? '' : 'err'), pillText));
    wrap.appendChild(head);
    if (item.text)
        wrap.appendChild(el('div', 'access-reason choice-question', item.text));
    const options = item.choiceOptions || [];
    const multiple = item.choiceMultiple === true;
    const allowCustom = item.choiceAllowCustom !== false;
    const requestId = item.accessRequestId || '';
    if (st === 'pending' && requestId) {
        let confirmBtn = null;
        let customInput = null;
        const buttons = [];
        const chosen = new Set();
        const sync = () => {
            if (!confirmBtn)
                return;
            const typed = customInput ? customInput.value.trim() : '';
            confirmBtn.disabled = chosen.size === 0 && !typed;
        };
        const submit = async (custom) => {
            for (const b of buttons)
                b.disabled = true;
            if (confirmBtn)
                confirmBtn.disabled = true;
            if (customInput)
                customInput.disabled = true;
            try {
                await api('/api/choice/respond', 'POST', {
                    requestId,
                    selected: Array.from(chosen),
                    custom,
                });
            }
            catch (e) {
                toast(e instanceof Error ? e.message : String(e), true);
                for (const b of buttons)
                    b.disabled = false;
                if (customInput)
                    customInput.disabled = false;
                sync();
            }
        };
        const list = el('div', 'choice-list');
        for (const opt of options) {
            const btn = el('button', 'choice-opt', '');
            btn.type = 'button';
            btn.dataset.value = opt.label;
            btn.appendChild(el('span', 'choice-label', opt.label));
            if (opt.description)
                btn.appendChild(el('span', 'choice-desc', opt.description));
            if (!multiple)
                btn.classList.add('single');
            btn.addEventListener('click', () => {
                if (!multiple) {
                    chosen.clear();
                    chosen.add(opt.label);
                    void submit(customInput ? customInput.value.trim() : '');
                    return;
                }
                if (chosen.has(opt.label)) {
                    chosen.delete(opt.label);
                    btn.classList.remove('on');
                }
                else {
                    chosen.add(opt.label);
                    btn.classList.add('on');
                }
                sync();
            });
            buttons.push(btn);
            list.appendChild(btn);
        }
        wrap.appendChild(list);
        if (multiple || allowCustom) {
            const foot = el('div', 'choice-foot');
            if (allowCustom) {
                customInput = el('input', 'choice-custom');
                customInput.type = 'text';
                customInput.maxLength = 2000;
                customInput.placeholder = multiple ? tr('或者自己填写（与所选一起提交）') : tr('或者自己填写其他内容');
                customInput.addEventListener('input', sync);
                customInput.addEventListener('keydown', (ev) => {
                    if (ev.key !== 'Enter' || !customInput)
                        return;
                    ev.preventDefault();
                    const typed = customInput.value.trim();
                    if (!typed && chosen.size === 0)
                        return;
                    void submit(typed);
                });
                foot.appendChild(customInput);
            }
            if (multiple || allowCustom) {
                confirmBtn = el('button', 'btn primary', multiple ? '确定' : '提交');
                confirmBtn.type = 'button';
                confirmBtn.disabled = true;
                confirmBtn.addEventListener('click', () => {
                    void submit(customInput ? customInput.value.trim() : '');
                });
                foot.appendChild(confirmBtn);
            }
            wrap.appendChild(foot);
        }
    }
    else {
        const picked = item.choiceSelected || [];
        const lines = [];
        if (picked.length > 0)
            lines.push('已选择：' + picked.join('、'));
        if (item.choiceCustomText)
            lines.push('自填：' + item.choiceCustomText);
        if (lines.length > 0)
            wrap.appendChild(el('div', 'choice-result', lines.join('；')));
    }
    return wrap;
}
function thinkingCard(item) {
    const wrap = el('div', 'item thinking');
    const head = el('div', 'thinking-head');
    head.appendChild(el('span', '', '\u{1F9E0} ' + tr(item.title || '思考')));
    if (item.streaming)
        head.appendChild(el('span', '', '· 进行中'));
    const body = el('div', 'thinking-body md' + (item.expanded ? '' : ' hidden'));
    body.innerHTML = renderMarkdown(item.text);
    wrap.appendChild(head);
    wrap.appendChild(body);
    wrap.addEventListener('click', (e) => {
        if (e.target.closest('a'))
            return;
        const isHidden = body.classList.toggle('hidden');
        const cur = state === null || state === void 0 ? void 0 : state.timeline.find((i) => i.id === item.id);
        if (cur)
            cur.expanded = !isHidden;
    });
    return wrap;
}
/** 旧版时间线的完成提示带「收到完成标记 [[DONE]]」前缀：界面上只保留后半句。 */
function systemItemText(text) {
    const t = String(text || '');
    const m = t.match(/^收到完成标记\s*\[\[DONE\]\]\s*[：:]?\s*/);
    if (!m)
        return t;
    const rest = t.slice(m[0].length).trim();
    return rest || '任务结束，已停止自动续跑。';
}
/**
 * 这类 system 项只是运行时给模型/用户的过程信号：界面上不展示（历史时间线里的旧项一并隐藏）。
 * 只按文案前缀判断，服务端数据保持原样，便于回归脚本核对时间线。
 */
const HIDDEN_SYSTEM_PREFIXES = ['提醒模型先规划任务', '已压缩较早的对话历史'];
function isHiddenItem(item) {
    // 待用户点选的选项卡片改由输入框**上方**的选择面板承担；聊天流里只在选中/过期后留一条痕迹
    if (item.kind === 'access' && item.accessKind === 'choice') {
        const st = item.choiceStatus || (item.accessStatus === 'pending' ? 'pending' : '');
        if (st === 'pending')
            return true;
    }
    if (item.kind !== 'system')
        return false;
    const text = String(item.text || '').trim();
    return HIDDEN_SYSTEM_PREFIXES.some((prefix) => text.startsWith(prefix));
}
/** 当前会话里最近一个「待用户点选」的选项（选择面板的数据源） */
function pendingChoiceItem() {
    const items = (state === null || state === void 0 ? void 0 : state.timeline) || [];
    for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (!it || it.kind !== 'access' || it.accessKind !== 'choice')
            continue;
        const st = it.choiceStatus || (it.accessStatus === 'pending' ? 'pending' : '');
        if (st === 'pending' && it.accessRequestId)
            return it;
    }
    return null;
}
/**
 * 选项面板：模型用 ask_user 提问后，候选显示在聊天输入框**上方**（不再占用聊天流、也不阻塞运行）。
 * 面板只负责收集选择；提交后由服务端把选择当成一条用户消息自动继续（页面关掉也不影响）。
 */
function renderChoiceTray() {
    const host = $('choiceTray');
    if (!host)
        return;
    const item = pendingChoiceItem();
    const key = item ? item.id + ':' + String(item.choiceStatus || 'pending') : '';
    // 同一条待选项不重建：否则流式更新会反复重画、吞掉用户正在输入的自定义内容
    if (host.dataset.key === key)
        return;
    host.dataset.key = key;
    host.innerHTML = '';
    if (!item) {
        host.hidden = true;
        host.classList.add('hidden');
        return;
    }
    host.hidden = false;
    host.classList.remove('hidden');
    const card = el('div', 'choice-tray-card');
    const head = el('div', 'choice-tray-head');
    head.appendChild(el('span', 'choice-tray-icon', '\u{2753}'));
    head.appendChild(el('span', 'choice-tray-q', item.text || '需要你选择'));
    const close = el('button', 'choice-tray-dismiss', '收起');
    close.type = 'button';
    close.title = tr('只收起这个面板，选项仍然有效（刷新页面可重新看到）');
    close.addEventListener('click', () => {
        host.hidden = true;
        host.classList.add('hidden');
    });
    head.appendChild(close);
    card.appendChild(head);
    const options = item.choiceOptions || [];
    const multiple = item.choiceMultiple === true;
    const allowCustom = item.choiceAllowCustom !== false;
    const requestId = item.accessRequestId || '';
    const chosen = new Set();
    const buttons = [];
    let confirmBtn = null;
    let customInput = null;
    const syncConfirm = () => {
        if (!confirmBtn)
            return;
        const typed = customInput ? customInput.value.trim() : '';
        confirmBtn.disabled = chosen.size === 0 && !typed;
    };
    const submit = async (custom) => {
        for (const b of buttons)
            b.disabled = true;
        if (confirmBtn)
            confirmBtn.disabled = true;
        if (customInput)
            customInput.disabled = true;
        try {
            const r = await api('/api/choice/respond', 'POST', {
                requestId,
                selected: Array.from(chosen),
                custom,
            });
            const res = (r || {});
            if (res.warning)
                toast(res.warning, true);
            else
                toast(res.mode === 'injected' ? '已提交，正在按你的选择继续' : '已提交，正在继续');
        }
        catch (e) {
            toast(e instanceof Error ? e.message : String(e), true);
            for (const b of buttons)
                b.disabled = false;
            if (customInput)
                customInput.disabled = false;
            syncConfirm();
        }
    };
    const list = el('div', 'choice-list');
    for (const opt of options) {
        const btn = el('button', 'choice-opt', '');
        btn.type = 'button';
        btn.dataset.value = opt.label;
        btn.appendChild(el('span', 'choice-label', opt.label));
        if (opt.description)
            btn.appendChild(el('span', 'choice-desc', opt.description));
        if (!multiple)
            btn.classList.add('single');
        btn.addEventListener('click', () => {
            if (!multiple) {
                chosen.clear();
                chosen.add(opt.label);
                void submit(customInput ? customInput.value.trim() : '');
                return;
            }
            if (chosen.has(opt.label)) {
                chosen.delete(opt.label);
                btn.classList.remove('on');
            }
            else {
                chosen.add(opt.label);
                btn.classList.add('on');
            }
            syncConfirm();
        });
        buttons.push(btn);
        list.appendChild(btn);
    }
    card.appendChild(list);
    if (multiple || allowCustom) {
        const foot = el('div', 'choice-foot');
        if (allowCustom) {
            customInput = el('input', 'choice-custom');
            customInput.type = 'text';
            customInput.maxLength = 2000;
            customInput.placeholder = multiple ? tr('或者自己填写（与所选一起提交）') : tr('或者自己填写其他内容');
            customInput.addEventListener('input', syncConfirm);
            customInput.addEventListener('keydown', (ev) => {
                if (ev.key !== 'Enter' || !customInput)
                    return;
                ev.preventDefault();
                const typed = customInput.value.trim();
                if (!typed && chosen.size === 0)
                    return;
                void submit(typed);
            });
            foot.appendChild(customInput);
        }
        confirmBtn = el('button', 'btn primary', multiple ? '确定' : '提交');
        confirmBtn.type = 'button';
        confirmBtn.disabled = true;
        confirmBtn.addEventListener('click', () => void submit(customInput ? customInput.value.trim() : ''));
        foot.appendChild(confirmBtn);
        card.appendChild(foot);
    }
    host.appendChild(card);
    syncConfirm();
}
function renderItem(item) {
    let node;
    switch (item.kind) {
        case 'user': {
            node = el('div', 'item user');
            const bubble = el('div', 'bubble');
            bubble.appendChild(document.createTextNode(item.text));
            if (item.attachments && item.attachments.length > 0) {
                const list = el('div', 'att-list');
                for (const a of item.attachments) {
                    const chip = el('span', 'att-chip', (a.kind === 'image' ? '\u{1F5BC} ' : '\u{1F4C4} ') + a.name);
                    chip.title = a.mime + ' · ' + fmtBytes(a.size);
                    list.appendChild(chip);
                }
                bubble.appendChild(list);
            }
            node.appendChild(bubble);
            if (item.imageUrl) {
                const img = el('img', 'att-thumb');
                img.src = item.imageUrl;
                img.alt = '附件图片';
                img.addEventListener('click', () => window.open(item.imageUrl, '_blank'));
                node.appendChild(img);
            }
            break;
        }
        case 'assistant': {
            node = el('div', 'item assistant');
            const content = el('div', 'content md' + (item.streaming ? ' streaming' : ''));
            content.innerHTML = renderMarkdown(item.text);
            node.appendChild(content);
            if (item.text.trim() && !item.streaming) {
                const foot = el('div', 'msg-foot');
                const play = el('button', 'play-btn', '\u{1F50A} 朗读');
                play.type = 'button';
                play.title = tr('朗读这条回复');
                play.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    toggleSpeak(item, play);
                });
                foot.appendChild(play);
                if (item.usage) {
                    const usageEl = el('span', 'msg-usage', usageText(item.usage));
                    usageEl.title = usageTitle(item.usage);
                    foot.appendChild(usageEl);
                    const cost = fmtCost(item.usage);
                    if (cost)
                        foot.appendChild(el('span', 'msg-cost', cost));
                }
                node.appendChild(foot);
            }
            break;
        }
        case 'thinking':
            node = thinkingCard(item);
            break;
        case 'access':
            node = accessCard(item);
            break;
        case 'tool':
            node = toolCard(item);
            break;
        case 'error': {
            node = el('div', 'item error');
            const box = el('div', 'errbox');
            box.textContent = item.text;
            node.appendChild(box);
            break;
        }
        default: {
            node = el('div', 'item system');
            const tag = el('span', 'tag', systemItemText(item.text));
            node.appendChild(tag);
            break;
        }
    }
    node.dataset.id = item.id;
    return node;
}
function timelineEl() {
    return $('timeline');
}
function isNearBottom() {
    const t = timelineEl();
    return t.scrollHeight - t.scrollTop - t.clientHeight < 120;
}
function scrollToBottom(force = false) {
    const t = timelineEl();
    if (force || isNearBottom())
        t.scrollTop = t.scrollHeight;
}
function renderTimeline(items, forceScroll = false) {
    const host = timelineEl();
    host.innerHTML = '';
    itemEls.clear();
    streamRenderers.clear();
    thinkRenderers.clear();
    pendingPatches.clear();
    if (frameHandle) {
        cancelAnimationFrame(frameHandle);
        frameHandle = 0;
    }
    const visible = items.filter((item) => !isHiddenItem(item));
    if (visible.length === 0) {
        host.appendChild(emptyHint());
        renderChoiceTray();
        return;
    }
    const frag = document.createDocumentFragment();
    for (const item of visible) {
        const node = renderItem(item);
        itemEls.set(item.id, node);
        frag.appendChild(node);
    }
    host.appendChild(frag);
    if (forceScroll)
        host.scrollTop = host.scrollHeight;
    renderChoiceTray();
}
function upsertItem(item, forceScroll = false) {
    if (isHiddenItem(item)) {
        renderChoiceTray();
        return;
    }
    const host = timelineEl();
    if (itemEls.size === 0 && host.querySelector('.empty-hint'))
        host.innerHTML = '';
    const old = itemEls.get(item.id);
    const node = renderItem(item);
    itemEls.set(item.id, node);
    if (old && old.parentElement)
        old.parentElement.replaceChild(node, old);
    else
        host.appendChild(node);
    scrollToBottom(forceScroll);
    renderChoiceTray();
}
function patchItem(id, patch) {
    const cur = pendingPatches.get(id);
    pendingPatches.set(id, cur ? { ...cur, ...patch } : { ...patch });
    if (frameHandle)
        return;
    frameHandle = requestAnimationFrame(() => {
        frameHandle = 0;
        flushPatches();
    });
}
function flushPatches() {
    if (pendingPatches.size === 0)
        return;
    const batch = [...pendingPatches];
    pendingPatches.clear();
    // 流式文本追加时保持折叠状态与滚动位置
    const wasNear = isNearBottom();
    for (const [id, patch] of batch)
        applyPatch(id, patch);
    if (wasNear)
        scrollToBottom(true);
}
function applyPatch(id, patch) {
    const item = state === null || state === void 0 ? void 0 : state.timeline.find((i) => i.id === id);
    if (!item)
        return;
    Object.assign(item, patch);
    const old = itemEls.get(id);
    if (isHiddenItem(item)) {
        if (old) {
            old.remove();
            itemEls.delete(id);
        }
        renderChoiceTray();
        return;
    }
    // 流式追加：只就地更新文本节点，不重建整段 DOM
    if (old && patch.streaming !== false && updateStreamingNode(old, item))
        return;
    streamRenderers.delete(item.id);
    thinkRenderers.delete(item.id);
    const node = renderItem(item);
    itemEls.set(id, node);
    if (old && old.parentElement)
        old.parentElement.replaceChild(node, old);
    else
        insertByOrder(node, id);
    if (item.kind === 'assistant' && patch.streaming === false && item.text.trim()) {
        resetSpeakButtons();
    }
    renderChoiceTray();
}
/**
 * 把新建的节点按时间线顺序插入：用于「原本被隐藏、后来转为可见」的项。
 * 这类项在隐藏期间没有 DOM，patch 到达时无处可落，必须补一次插入（否则选项记录永远不出现）。
 */
function insertByOrder(node, id) {
    const host = timelineEl();
    const items = state ? state.timeline : [];
    const idx = items.findIndex((i) => i.id === id);
    for (let i = idx + 1; i >= 0 && i < items.length; i++) {
        const next = itemEls.get(items[i].id);
        if (next && next.parentElement === host) {
            host.insertBefore(node, next);
            return;
        }
    }
    host.appendChild(node);
}
/** 就地更新流式文本节点；不支持就地更新的类型返回 false（回退为整节点重建）。 */
function updateStreamingNode(node, item) {
    if (item.kind === 'assistant') {
        const content = node.querySelector('.content');
        if (!content)
            return false;
        let renderer = streamRenderers.get(item.id);
        if (!renderer) {
            renderer = new MarkdownStream();
            streamRenderers.set(item.id, renderer);
        }
        content.classList.add('streaming');
        content.innerHTML = renderer.push(item.text);
        return true;
    }
    if (item.kind === 'thinking') {
        const body = node.querySelector('.thinking-body');
        if (!body)
            return false;
        let renderer = thinkRenderers.get(item.id);
        if (!renderer) {
            renderer = new MarkdownStream();
            thinkRenderers.set(item.id, renderer);
        }
        body.innerHTML = renderer.push(item.text);
        return true;
    }
    return false;
}
// ---------------------------------------------------------------- 状态栏 / 文档
/** 服务端状态串（'空闲' / '运行中 · 第 3 轮' …）按语言展示；分支判定仍用原始串。 */
function trStatus(raw) {
    const m = /^运行中 · 第 (\d+) 轮$/.exec(raw);
    if (m)
        return tf('运行中 · 第 {n} 轮', { n: m[1] });
    return tr(raw);
}
function applyStatus() {
    var _a;
    if (!state)
        return;
    const chip = $('statusChip');
    const rawStatus = state.status.status || '空闲';
    const text = trStatus(rawStatus);
    chip.textContent = text;
    chip.className = 'status ' + (state.status.running ? 'running'
        : /已完成/.test(rawStatus) ? 'done'
            : /错误|停止/.test(rawStatus) ? 'error' : 'idle');
    if (rawStatus !== lastStatusText) {
        if (/已完成/.test(rawStatus))
            toast('\u2705 模型确认任务完成，运行已停止');
        lastStatusText = rawStatus;
    }
    const inTok = fmtNum(state.status.promptTokens);
    const outTok = fmtNum(state.status.completionTokens);
    // 单价未配置时 fmtCost 返回空串，状态栏保持原样
    const totalCost = fmtCost({
        promptTokens: state.status.promptTokens,
        completionTokens: state.status.completionTokens,
        cachedTokens: state.status.cachedTokens,
    });
    const costSuffix = totalCost ? ' · ' + totalCost : '';
    // 输入拆成两段展示：命中缓存的部分与未命中（走输入单价）的部分，与价格明细一一对应
    const hitTok = Number((_a = state.status.cacheHitTokens) !== null && _a !== void 0 ? _a : state.status.cachedTokens) || 0;
    const missTok = Math.max(0, state.status.promptTokens - hitTok);
    const cacheSuffix = hitTok > 0 ? tf('（命中 {hit} / 未命中 {miss}）', { hit: fmtNum(hitTok), miss: fmtNum(missTok) }) : '';
    const usageEl = $('usage');
    usageEl.textContent = tr('入 ') + inTok + cacheSuffix + tr(' · 出 ') + outTok + ' tokens' + costSuffix;
    usageEl.title = tr('输入合计 ') + inTok + tr(' = 缓存命中 ') + fmtNum(hitTok) + tr(' + 未命中 ') + fmtNum(missTok) +
        tr('；输出 ') + outTok + ' tokens';
    // 输入框下方只留「入 · 出 · 金额」，命中/未命中明细放进悬浮提示（顶部 #usage 仍保留明细）
    const meter = document.getElementById('tokenMeter');
    if (meter) {
        meter.textContent = tr('入 ') + inTok + tr(' · 出 ') + outTok + costSuffix;
        meter.title = usageEl.title;
    }
    // 价格左侧：当前工具场景档位（含注入开关状态），随状态刷新同步
    renderSceneMode();
    // 运行中不再禁用发送：改为「插入消息」，点了就把当前输入插进正在跑的任务（下一轮请求生效）
    const startBtn = $('startBtn');
    const running = !!state.status.running;
    startBtn.disabled = false;
    const label = running ? tr('插入消息') : tr('开始任务');
    if (startBtn.textContent !== label)
        startBtn.textContent = label;
    startBtn.title = running
        ? tr('当前任务正在运行：发送的内容会插入本任务，并在下一轮请求生效（不会打断本轮）')
        : tr('开始一个新任务');
    $('stopBtn').disabled = !state.status.running;
}
/**
 * 当前会话的工具场景。场景是**每个对话单独**的：会话有覆盖记录就用它；
 * 没有记录时回落到全局设置（新会话默认值），此时 inherited=true。
 */
function currentScene() {
    if (state && state.scene)
        return state.scene;
    const s = state ? state.settings : null;
    return {
        toolScene: s ? s.toolScene : 'general',
        sceneGuideEnabled: s ? s.sceneGuideEnabled : true,
        inherited: true,
    };
}
/** 保存会话级场景：只写当前会话的元数据，绝不改全局设置，因此不影响其它对话 */
async function saveScene(patch) {
    const sid = state ? state.session.id : '';
    if (!sid)
        return;
    try {
        const res = await api('/api/sessions/' + encodeURIComponent(sid) + '/scene', 'POST', patch);
        if (state && res && res.scene)
            state.scene = res.scene;
        renderSceneMode();
        if (!($('settingsOverlay').classList.contains('hidden')) && activeSection === 'scene')
            buildSettings();
        toast('已更新本会话的工具场景（只影响当前对话）');
    }
    catch (err) {
        let msg = err instanceof Error ? err.message : String(err);
        // 改了代码但服务端没重启时该路由还不存在：直接说清原因，别让用户看到裸的 HTTP 404
        if (/^\s*HTTP 404\s*$|not found/i.test(msg))
            msg = '服务端尚未重启，会话级场景接口暂不可用（重启后生效）';
        toast('更新场景失败：' + msg, true);
    }
}
/** 输入框下方价格左侧的场景标记：显示**当前会话**的工具场景档位，点击打开设置「工具场景」分区 */
function renderSceneMode() {
    const host = document.getElementById('sceneMode');
    if (!host || !state)
        return;
    const cur = currentScene();
    const scene = getScene(cur.toolScene);
    const general = cur.toolScene === 'general';
    const guided = !general && !!cur.sceneGuideEnabled;
    host.textContent = general
        ? tf('场景 {scene}', { scene: tr('通用') })
        : tf('场景 {scene}', { scene: tr(scene.label) }) + (cur.sceneGuideEnabled ? '' : tr('（未注入）'));
    host.classList.toggle('on', guided);
    host.classList.toggle('off', !guided);
    const scope = cur.inherited
        ? tr('；本会话尚未单独设置，沿用全局默认值（改动只影响本会话）')
        : tr('；本会话单独设置，其它对话不受影响');
    host.title = general
        ? tr('当前工具场景：通用（不注入场景工具指引，工具描述也不做场景增强；点击打开设置）') + scope
        : (cur.sceneGuideEnabled
            ? tf('当前工具场景：{scene}（{tagline}）；每轮请求会注入该场景的工具用法指引', { scene: tr(scene.label), tagline: tr(scene.tagline) }) + scope
            : tf('当前工具场景：{scene}，但注入开关已关闭，只保留工具描述增强', { scene: tr(scene.label) }) + scope);
}
function renderGrants() {
    const chip = document.getElementById('grantsChip');
    if (!chip || !state)
        return;
    const list = state.grants || [];
    const readable = state.readGrants || [];
    const count = document.getElementById('grantsCount');
    const pop = document.getElementById('grantsPop');
    const total = list.length + readable.length;
    if (total === 0) {
        chip.classList.add('hidden');
        if (count)
            count.textContent = '0';
        if (pop)
            pop.innerHTML = '';
        chip.title = '';
        return;
    }
    chip.classList.remove('hidden');
    if (count)
        count.textContent = String(total);
    if (!pop)
        return;
    const host = pop;
    host.innerHTML = '';
    host.appendChild(el('div', 'grants-pop-head', tf('本会话已授权 {n} 个目录', { n: total })));
    const addGroup = (title, items, cls) => {
        const box = el('div', 'grants-group ' + cls);
        box.appendChild(el('div', 'grants-group-title', tr(title) + ' · ' + items.length));
        for (const p of items)
            box.appendChild(el('div', 'grants-path', p));
        host.appendChild(box);
    };
    if (list.length > 0)
        addGroup('可写目录', list, 'write');
    if (readable.length > 0)
        addGroup('只读目录', readable, 'read');
    // 子会话：父会话已批准的目录自动生效（解析时合并），这里单独标出来源与「失效后立刻收回」的语义
    const inheritedW = state.grantsInherited || [];
    const inheritedR = state.readGrantsInherited || [];
    if (inheritedW.length > 0)
        addGroup('可写目录（继承自父会话）', inheritedW, 'write inherited');
    if (inheritedR.length > 0)
        addGroup('只读目录（继承自父会话）', inheritedR, 'read inherited');
    const hasInherited = inheritedW.length + inheritedR.length > 0;
    host.appendChild(el('div', 'grants-pop-foot', hasInherited
        ? '继承来的目录随父会话授权实时生效/收回；本会话自己的授权删除会话后失效'
        : '仅本会话内有效；删除会话后失效'));
}
let docTab = 'record';
/** 统计「## 任务计划」小节内的清单完成度；没有该小节时统计全文。 */
function countPlanTasks(md) {
    const lines = md.split(/\r?\n/);
    let start = -1;
    let end = lines.length;
    for (let i = 0; i < lines.length; i += 1) {
        if (!/^##\s/.test(lines[i]))
            continue;
        if (start < 0) {
            if (/^##\s*任务计划/.test(lines[i]))
                start = i + 1;
            continue;
        }
        end = i;
        break;
    }
    const scope = start >= 0 ? lines.slice(start, end) : lines;
    let done = 0;
    let total = 0;
    for (const line of scope) {
        const m = /^\s*[-*+]\s*\[([ xX])\]/.exec(line);
        if (!m)
            continue;
        total += 1;
        if (m[1] !== ' ')
            done += 1;
    }
    return { done, total };
}
/** 字符数胶囊文案：1234 → 1.2k。 */
function fmtChars(n) {
    if (n < 1000)
        return String(n);
    const k = n / 1000;
    return (k < 10 ? k.toFixed(1) : String(Math.round(k))) + 'k';
}
/** 上限展示：>0 用 k 缩写，0 显示「不限」。 */
function fmtLimit(n) {
    return n > 0 ? fmtChars(n) : tr('不限');
}
function renderDoc() {
    if (!state)
        return;
    const md = docTab === 'record' ? state.record : state.notes;
    const meta = $('docMeta');
    meta.innerHTML = '';
    let ratio = 0;
    if (docTab === 'record') {
        const pathEl = el('span', 'doc-meta-path', 'sessions/' + state.session.id + '/');
        pathEl.title = 'sessions/' + state.session.id + tr('/ · 阶段性整份覆盖');
        meta.appendChild(pathEl);
        const tasks = countPlanTasks(state.record);
        if (tasks.total > 0) {
            const allDone = tasks.done >= tasks.total;
            meta.appendChild(el('span', 'doc-meta-pill' + (allDone ? ' ok' : ''), tf('清单 {done}/{total}', { done: tasks.done, total: tasks.total })));
            ratio = tasks.done / tasks.total;
        }
        const usedRatio = state.recordMax > 0 ? state.record.length / state.recordMax : 0;
        const used = el('span', 'doc-meta-pill' + (usedRatio >= 0.9 ? ' warn' : ''), tf('{used} / {limit} 字', { used: fmtChars(state.record.length), limit: fmtLimit(state.recordMax) }));
        used.title = state.recordMax > 0
            ? tf('工作记录 {used} / {max} 字符（上限由设置里的「工作记录字数上限」决定）', { used: state.record.length, max: state.recordMax })
            : tf('工作记录 {used} 字符（上限设为 0，不限制）', { used: state.record.length });
        meta.appendChild(used);
        if (tasks.total === 0)
            ratio = Math.min(1, usedRatio);
    }
    else {
        const label = el('span', 'doc-meta-path', '长期工作笔记');
        label.title = state.notesMax > 0
            ? tf('长期工作笔记 · 上限 {n} 字符', { n: state.notesMax })
            : tr('长期工作笔记 · 不限字数');
        meta.appendChild(label);
        ratio = state.notesMax > 0 ? Math.min(1, state.notesLength / state.notesMax) : 0;
        const cls = ratio >= 0.9 ? ' warn' : ratio >= 0.7 ? ' ok' : '';
        meta.appendChild(el('span', 'doc-meta-pill' + cls, fmtChars(state.notesLength) + ' / ' + fmtLimit(state.notesMax)));
    }
    // 底部 2px 进度线：工作记录=清单完成度，工作笔记=容量占用
    const bar = el('div', 'doc-progress');
    const fill = el('i', '');
    fill.style.width = Math.round(ratio * 100) + '%';
    bar.appendChild(fill);
    meta.appendChild(bar);
    $('docView').innerHTML = renderMarkdown(md ? localizeDocSkeleton(md) : tr('（空）'));
}
function setDocTab(tab) {
    docTab = tab;
    document.querySelectorAll('.tab').forEach((b) => {
        b.classList.toggle('active', b.dataset.tab === tab);
    });
    renderDoc();
}
// ---------------------------------------------------------------- 目标窗口
function applyTarget() {
    if (!state)
        return;
    const t = state.target;
    const select = $('windowSelect');
    if (t) {
        const exists = [...select.options].some((o) => o.value === String(t.pid));
        if (!exists) {
            const opt = new Option(t.processName + ' · ' + t.title + ' (' + t.pid + ')', String(t.pid));
            select.appendChild(opt);
        }
        select.value = String(t.pid);
    }
    else {
        select.value = '';
    }
}
async function refreshWindows() {
    var _a;
    const select = $('windowSelect');
    try {
        const data = await api('/api/windows');
        const current = (_a = state === null || state === void 0 ? void 0 : state.target) === null || _a === void 0 ? void 0 : _a.pid;
        select.innerHTML = '';
        select.appendChild(new Option(tr('（未选择）'), ''));
        for (const w of data.windows) {
            const label = w.processName + ' · ' + (w.title.length > 40 ? w.title.slice(0, 40) + '…' : w.title) +
                '  (' + w.pid + ')  ' + w.width + 'x' + w.height;
            select.appendChild(new Option(label, String(w.pid)));
        }
        if (current) {
            const exists = [...select.options].some((o) => o.value === String(current));
            if (!exists)
                select.appendChild(new Option(tf('当前: PID {pid}', { pid: current }), String(current)));
            select.value = String(current);
        }
        if (state)
            state.nativeAvailable = data.nativeAvailable;
        renderNativeBanner(data.nativeAvailable, data.detail);
    }
    catch (e) {
        toast('刷新窗口失败: ' + (e instanceof Error ? e.message : String(e)), true);
    }
}
function nativeDetail() {
    return (state === null || state === void 0 ? void 0 : state.nativeDetail) || '';
}
function renderNativeBanner(available, detail) {
    var _a, _b;
    const banner = $('nativeBanner');
    if (available === undefined)
        available = (_a = state === null || state === void 0 ? void 0 : state.nativeAvailable) !== null && _a !== void 0 ? _a : false;
    const text = (_b = detail !== null && detail !== void 0 ? detail : state === null || state === void 0 ? void 0 : state.nativeDetail) !== null && _b !== void 0 ? _b : '';
    if (available) {
        banner.textContent = '';
        banner.classList.add('hidden');
        return;
    }
    banner.textContent = tr('原生控制不可用：') + (text || tr('原生桥接未启动')) + tr('（文件、记录、笔记工具仍可用）');
    banner.classList.remove('hidden');
}
// ---------------------------------------------------------------- 事件流
function handleEvent(event) {
    if (!state)
        return;
    if (event.type === 'sessions') {
        state.sessions = event.sessions;
        renderSessions();
        return;
    }
    if (event.type === 'grants') {
        state.grants = event.grants;
        renderGrants();
        return;
    }
    if (event.type === 'readGrants') {
        state.readGrants = event.readGrants;
        renderGrants();
        return;
    }
    if (event.type === 'plugins') {
        state.plugins = event.plugins;
        return;
    }
    if (event.type === 'native') {
        state.nativeAvailable = event.available;
        state.nativeDetail = event.detail;
        renderNativeBanner(event.available, event.detail);
        if (event.available)
            void refreshWindows();
        return;
    }
    // 其它事件都属于某个会话：不是当前会话就忽略（避免串台）
    if ('sessionId' in event && event.sessionId !== sessionId)
        return;
    switch (event.type) {
        case 'state':
            state.status = event.status;
            applyStatus();
            break;
        case 'item_add':
            state.timeline.push(event.item);
            if (state.timeline.length > 400)
                state.timeline.splice(0, state.timeline.length - 400);
            upsertItem(event.item);
            break;
        case 'item_update':
            patchItem(event.id, event.patch);
            break;
        case 'clear':
            state.timeline = [];
            renderTimeline([]);
            break;
        case 'record':
            state.record = event.markdown;
            if (docTab === 'record')
                renderDoc();
            break;
        case 'notes':
            state.notes = event.markdown;
            state.notesLength = event.length;
            if (docTab === 'notes')
                renderDoc();
            break;
        case 'target':
            state.target = event.target;
            applyTarget();
            break;
        case 'scene':
            // 会话级场景被改（本窗口或模型调用 set_scene）：同步标记与设置面板
            state.scene = event.scene;
            renderSceneMode();
            if (activeSection === 'scene' && !$('settingsOverlay').classList.contains('hidden'))
                buildSettings();
            break;
        default:
            break;
    }
}
function connectEvents() {
    // EventSource 不能带 header，令牌走 ?token=（服务端 requestToken() 兼容两种来源）
    const token = authToken();
    const es = new EventSource('/api/events' + (token ? '?token=' + encodeURIComponent(token) : ''));
    es.onmessage = (msg) => {
        try {
            handleEvent(JSON.parse(msg.data));
        }
        catch {
            /* ignore malformed */
        }
    };
    es.onerror = () => {
        // EventSource 会自动重连；断线期间状态以 REST 快照补齐
        window.setTimeout(() => {
            void reloadState();
        }, 3000);
    };
}
/** 价格统计的口径说明（原「价格统计」分区的说明文字，并入多模型后仍完整保留） */
const PRICING_NOTE = '价格统计：单价按「每百万 tokens」填写（与主流厂商报价口径一致），金额 = tokens / 1000000 × 单价。输入 token 拆成两段分别计价：命中的部分按「缓存命中单价」、未命中的部分按「缓存未命中单价」，输出单独计价；三项都填 0 表示不计费，界面上不显示金额。缓存命中数优先采用服务商上报值（OpenAI 的 prompt_tokens_details.cached_tokens、DeepSeek 的 prompt_cache_hit_tokens）；接口未上报时按「上一条请求的输入前缀被复用」估算，属于预估值（界面显示为 ≈）。';
/** 「关于」分区展示的版本号：与 package.json 的 version 保持一致（回归脚本会校验） */
const APP_VERSION = '1.0.0';
/** 项目主页；「关于」分区与手册链接都以它为基址 */
const APP_HOMEPAGE = 'https://github.com/abstudio-cn/ContinuousAgent';
/** 三档安全类型：一键套用一组工具权限开关（严格 / 标准 = 服务端默认值 / 宽松） */
const SECURITY_TIERS = [
    {
        id: 'strict',
        label: '严格',
        icon: '🛡',
        tagline: '越界动作一律先拦住',
        detail: [
            '允许执行命令（命令本身不受读取限制，注意输出可能带敏感信息）',
            '禁止启动任意程序',
            '禁止申请工作空间外的可写目录',
            '读取工作空间外的文件需在对话中逐次确认',
            '删除文件前需你逐次确认（仍只移入回收站 .trash）',
        ],
        settings: {
            allowShell: true,
            allowLaunch: false,
            allowDelete: true,
            allowPathRequests: false,
            strictReadMode: true,
            allowReadRequests: true,
            pluginsEnabled: false,
        },
    },
    {
        id: 'standard',
        label: '标准',
        icon: '⚖️',
        tagline: '默认档：常用能力都开着，越界动作要你确认',
        detail: [
            '允许执行命令与启动程序',
            '写工作空间外的目录需逐次申请、由你确认（仅本会话有效）',
            '读取本机文件不受限制',
            '删除文件默认不逐次确认（只移入回收站 .trash）',
            '插件关闭',
        ],
        settings: {
            allowShell: true,
            allowLaunch: true,
            allowDelete: false,
            allowPathRequests: true,
            strictReadMode: false,
            allowReadRequests: true,
            pluginsEnabled: false,
        },
    },
    {
        id: 'loose',
        label: '宽松',
        icon: '🔓',
        tagline: '在标准档基础上再放开插件',
        detail: [
            '包含标准档的全部能力',
            '启用插件（插件工具每次调用仍需你确认）',
            '删除文件仍默认不逐次确认（只移入回收站 .trash）',
            '适合长期固定使用同一批插件',
        ],
        settings: {
            allowShell: true,
            allowLaunch: true,
            allowDelete: false,
            allowPathRequests: true,
            strictReadMode: false,
            allowReadRequests: true,
            pluginsEnabled: true,
        },
    },
];
/** 按 id 取档位；未知 id 回落到「标准」 */
function securityTier(id) {
    return SECURITY_TIERS.find((t) => t.id === id) || SECURITY_TIERS[1];
}
/** 从当前设置反推最接近的档位：严格优先（strictReadMode 最能体现「收紧」），其次插件 */
function securityTierOf(s) {
    if (!s)
        return 'standard';
    if (s.strictReadMode)
        return 'strict';
    if (s.pluginsEnabled)
        return 'loose';
    return 'standard';
}
/** 界面跑在安卓 WebView 里（手机 App）时为 true；桌面浏览器为 false。 */
const IS_ANDROID_UI = /Android/i.test(navigator.userAgent);
/**
 * 同一句话给两版：桌面沿用原来的 Windows 说法，安卓换成对应的安卓说法。
 * 只影响「描述给谁看」，不动工具清单与提示词。
 */
function plat(desktop, android) {
    return IS_ANDROID_UI ? android : desktop;
}
const SECTIONS = [
    {
        id: 'account',
        title: '账户',
        note: '昵称会进入对话上下文；密码留空即免登录',
        fields: [
            {
                key: 'userName', label: '用户昵称', type: 'text',
                hint: '写入每轮上下文；agent 据此称呼你',
            },
            {
                key: 'webauthnRpId', label: 'Passkey RP ID', type: 'text',
                hint: '必填可注册域名，留空用当前访问地址的主机名',
            },
            {
                key: 'webauthnOrigins', label: 'Passkey 允许来源', type: 'textarea',
                hint: '每行一个来源，留空只接受当前访问地址',
            },
        ],
    },
    {
        id: 'appearance',
        title: '外观',
        note: '切换主题，选后先预览再保存',
        fields: [
            {
                key: 'theme', label: '主题', type: 'select',
                options: [
                    { value: 'dark', label: '深色（默认）' },
                    { value: 'light', label: '白天' },
                ],
                hint: '白天主题适合强光环境；深色主题适合长时间阅读',
            },
            {
                key: 'language', label: '界面语言', type: 'select',
                options: langOptions().map((o) => ({ value: o.id, label: o.nativeName + ' / ' + o.englishName })),
                hint: '切换后立即生效；保存设置后下次打开仍用这种语言',
            },
        ],
    },
    {
        id: 'scene',
        title: '工具场景',
        // 场景是会话级设置（每个对话各存一份），因此这里没有全局字段：控件由 buildSettings 单独渲染，
        // 改动立即写入当前会话，不经过「保存设置」按钮，也不会覆盖其它对话。
        note: '每个对话独立，改动只影响当前会话',
        fields: [],
    },
    {
        id: 'models',
        title: '多模型',
        note: '在此配置多套模型，密钥只存服务端',
        fields: [],
    },
    {
        id: 'backup',
        title: '改动备份',
        note: '改动前自动备份原文件，可查看与回滚',
        fields: [
            {
                key: 'changedBackupEnabled', label: '改动前自动备份', type: 'checkbox',
                hint: '覆盖已有文件前先备份原内容；新建文件无需备份',
            },
            {
                key: 'changedBackupMaxFiles', label: '最多保留份数', type: 'number',
                min: 1, max: 5000, step: 1, hint: '超出后按时间从旧到新删除'
            },
        ],
    },
    {
        id: 'workspace',
        title: '工作空间',
        note: '写、删与记录只限工作空间，读取默认不限',
        fields: [
            { key: 'workspacePath', label: '工作空间目录', type: 'text', hint: plat('默认 Documents 下同名目录', '默认在应用私有目录') },
            { key: 'gameRecordFileName', label: '工作记录文件名', type: 'text' },
            { key: 'gameNotesFileName', label: '工作笔记文件名', type: 'text' },
            {
                key: 'recordMaxChars', label: '工作记录字数上限（字符）', type: 'number', min: 0, max: 1000000, step: 1000,
                hint: '默认 30000，0 为不限；超限需先压缩成快照',
            },
            {
                key: 'notesMaxChars', label: '工作笔记字数上限（字符）', type: 'number', min: 0, max: 1000000, step: 1000,
                hint: '默认 100000，0 为不限；超限需先合并',
            },
            { key: 'gameSavePath', label: '存档路径提示（可选）', type: 'text', hint: '仅作为提示交给模型，不会自动写入' },
        ],
    },
    {
        id: 'tips',
        title: '全局技巧库',
        note: '跨会话共享的工具技巧，写入自动脱敏',
        fields: [
            {
                key: 'globalTipsEnabled',
                label: '把全局技巧库附加到提示词',
                type: 'checkbox',
                hint: '默认开启；关闭后不再附加，条目仍保留',
            },
        ],
    },
    {
        id: 'tools',
        title: '工具权限',
        note: plat('命令以当前 Windows 用户执行，写入需申请', '命令以安卓应用身份执行，写入需申请'),
        fields: [
            { key: 'allowShell', label: '允许执行命令（exec_command）', type: 'checkbox' },
            { key: 'shellTimeoutMs', label: '单条命令超时（毫秒）', type: 'number', min: 1000, max: 1800000, step: 1000 },
            { key: 'allowLaunch', label: '允许启动程序（launch_app）', type: 'checkbox' },
            {
                key: 'allowDelete', label: '删除前需用户确认（delete_path）', type: 'checkbox',
                hint: '勾选后每次删除都先弹卡片问你；不勾选则直接移入回收站 .trash',
            },
            {
                key: 'allowPathRequests', label: '允许申请工作空间外目录', type: 'checkbox',
                hint: '允许模型申请写目录，对话中确认一次即可',
            },
            {
                key: 'extraWritePaths', label: '永久放行的可写目录', type: 'textarea',
                hint: '每行一个绝对路径；放行即长期生效',
            },
            {
                key: 'strictReadMode', label: '读取申请（严格模式）', type: 'checkbox',
                hint: '开启后读外部路径需确认；关闭则任意可读',
            },
            {
                key: 'allowReadRequests', label: '严格模式下允许申请读取', type: 'checkbox',
                hint: '关闭后不能申请，只能靠下面的白名单',
            },
            {
                key: 'extraReadPaths', label: '永久放行的可读目录', type: 'textarea',
                hint: '每行一个绝对路径；仅严格模式生效',
            },
        ],
    },
    {
        id: 'run',
        title: '运行',
        note: '托管续跑、轮数、并发与历史压缩',
        fields: [
            { key: 'continuousMode', label: '持续托管（每轮结束后自动继续）', type: 'checkbox' },
            { key: 'continueDelayMs', label: '继续前等待（毫秒）', type: 'number', min: 300, max: 60000, step: 100 },
            { key: 'continuePrompt', label: '继续提示词', type: 'textarea' },
            { key: 'maxTurns', label: '最大轮数（0 表示不限）', type: 'number', min: 0, max: 100000, step: 1 },
            { key: 'maxConcurrentRuns', label: '并发运行上限（同时运行的会话数）', type: 'number', min: 1, max: 16, step: 1, hint: plat('建议不超过 3，避免争用窗口与文件', '建议不超过 3，避免争用屏幕与文件') },
            { key: 'historyTriggerMessages', label: '上下文丢失触发阈值（历史消息条数）', type: 'number', min: 10, max: 1000, step: 1, hint: '达到该条数才触发上下文丢失；未达到不裁剪' },
            { key: 'historyMaxMessages', label: '保留历史消息条数', type: 'number', min: 10, max: 400, step: 1, hint: '上下文丢失后保留首条 + 最近 N 条，按 user 切' },
            { key: 'clickDelayMs', label: '每个工具后的间隔（毫秒）', type: 'number', min: 0, max: 5000, step: 10 },
        ],
    },
    {
        id: 'vision',
        title: '视觉与 OCR',
        note: '截图发送、保留张数与 OCR 语言',
        fields: [
            { key: 'sendScreenshots', label: plat('把窗口截图发送给模型', '把屏幕截图发送给模型'), type: 'checkbox' },
            { key: 'screenshotBurnAfterRead', label: '截图阅后即焚（读过不再发送）', type: 'checkbox' },
            { key: 'imageKeepLast', label: '历史截图保留张数', type: 'number', min: 0, max: 8, step: 1, hint: '每次请求携带的历史截图张数，0 为不携带' },
            { key: 'maxScreenshotWidth', label: '截图最大宽度（像素）', type: 'number', min: 320, max: 2400, step: 40 },
            { key: 'ocrLanguage', label: 'OCR 语言', type: 'text', hint: '例如 zh-Hans；需已装语言包' },
        ],
    },
    {
        id: 'tts',
        title: '语音朗读',
        note: '每条回复末尾点「朗读」才朗读',
        fields: [
            { key: 'ttsEnabled', label: '启用朗读', type: 'checkbox' },
            {
                key: 'ttsEngine', label: '引擎', type: 'select',
                options: [
                    { value: 'Browser', label: '浏览器语音（离线，系统语音）' },
                    { value: 'Cloud', label: '云端接口（OpenAI 兼容）' },
                ],
            },
            { key: 'ttsVoice', label: '浏览器语音名称（可选）', type: 'text', hint: '留空使用系统默认中文语音' },
            { key: 'ttsRate', label: '语速偏移（-10 到 10）', type: 'number', min: -10, max: 10, step: 1 },
            { key: 'ttsVolume', label: '音量（0 到 1）', type: 'number', min: 0, max: 1, step: 0.05 },
            { key: 'ttsQueueMode', label: '排队策略', type: 'select', options: [
                    { value: 'latest', label: 'latest · 只读最新（忙时丢弃）' },
                    { value: 'limit', label: 'limit · 队列上限' },
                    { value: 'off', label: 'off · 全部排队' },
                ] },
            { key: 'ttsQueueLimit', label: '队列上限（limit 模式）', type: 'number', min: 1, max: 20, step: 1 },
            { key: 'cloudTtsBaseUrl', label: '云端 TTS 地址', type: 'text', hint: '例如 api.openai.com/v1' },
            { key: 'cloudTtsApiKey', label: '云端 TTS Key', type: 'password', secret: 'cloudTtsApiKey', hint: '留空表示保持当前密钥不变' },
            { key: 'cloudTtsModel', label: '云端 TTS 模型', type: 'text' },
            { key: 'cloudTtsVoice', label: '云端 TTS 音色', type: 'text' },
        ],
    },
    {
        id: 'plugins',
        title: '插件',
        note: 'JSON 清单扩展工具，执行前逐次审计',
        fields: [
            { key: 'pluginsEnabled', label: '启用插件（默认关闭）', type: 'checkbox', hint: '关闭时插件工具完全不出现在工具清单与提示词里' },
            { key: 'pluginTimeoutMs', label: '单次执行超时（毫秒）', type: 'number', min: 1000, max: 600000, step: 1000, hint: '超时会连同整棵子进程树一起终止' },
        ],
    },
    {
        id: 'about',
        title: '关于',
        // 纯展示分区：没有可保存的字段，内容由 buildSettings 单独渲染
        note: '版本与源码地址，仅展示不保存',
        fields: [],
    },
];
// 安卓 App：原「初始化」原生页（InitActivity）的能力已经并入设置面板，作为第一条分区。
// 桌面没有原生层（无障碍/屏幕读取/无线 ADB），所以整条分区都不进桌面清单。
if (IS_ANDROID_UI) {
    SECTIONS.unshift({
        id: 'init',
        title: '初始化',
        // 纯展示分区：字段为空，内容由 buildInitSection 从原生桥读取后渲染
        note: '控制方式、权限与运行位置都在这里设置',
        fields: [],
    });
}
let activeSection = 'models';
/** 手机窄屏下设置面板按「分区列表 → 分区正文」两层展示；宽屏仍是左导航 + 右正文 */
let settingsView = 'list';
/** 上次渲染采用的层次模式，窗口尺寸变化时据此判断要不要重建 */
let settingsLayeredCache = false;
/** 当前是否按手机分层方式渲染设置面板（窄屏 WebView / 拖窄的窗口） */
function settingsLayered() {
    return window.matchMedia('(max-width: 640px)').matches;
}
/** 分区列表里的副标题：说明已压到 25 字以内，直接整句展示（再长才截断），像系统设置的二级描述 */
function navSubtitle(note) {
    const text = (note || '').replace(/\s+/g, ' ').trim();
    if (!text)
        return '';
    return text.length > 25 ? text.slice(0, 25) + '…' : text;
}
/** 同步设置面板的层次：列表层隐藏正文，正文层隐藏分区导航并露出返回按钮 */
function applySettingsView() {
    const layered = settingsLayered();
    settingsLayeredCache = layered;
    const back = document.getElementById('settingsBack');
    if (back) {
        if (layered && settingsView === 'detail')
            back.classList.remove('hidden');
        else
            back.classList.add('hidden');
    }
    const bodyEl = document.querySelector('#settingsOverlay .modal-body');
    if (!bodyEl)
        return;
    if (layered)
        bodyEl.setAttribute('data-view', settingsView);
    else
        bodyEl.removeAttribute('data-view');
}
/** 设置面板「全局技巧库」分区：拉取并列出条目名单（只读，不改写磁盘）。 */
async function loadTipsList(host) {
    let data = null;
    try {
        data = await api('/api/tips');
    }
    catch (e) {
        if (!host.isConnected)
            return;
        host.innerHTML = '';
        host.appendChild(el('p', 'section-note', '读取条目失败：' + (e instanceof Error ? e.message : String(e))));
        return;
    }
    if (!host.isConnected)
        return;
    const entries = (data === null || data === void 0 ? void 0 : data.entries) || [];
    host.innerHTML = '';
    const head = el('div', 'tips-head');
    head.appendChild(el('span', 'tips-count', tf('条目名单：{n} 条（按利用频次降序）', { n: entries.length })));
    const refresh = el('button', 'tips-refresh', '刷新');
    refresh.type = 'button';
    refresh.addEventListener('click', () => void loadTipsList(host));
    head.appendChild(refresh);
    host.appendChild(head);
    if (entries.length === 0) {
        host.appendChild(el('p', 'section-note', '库里还没有条目。模型调用 global_tips {action:"add"} 写入后会出现在这里。'));
        return;
    }
    for (const t of entries) {
        const row = el('div', 'tip-row');
        const meta = el('div', 'tip-meta');
        meta.appendChild(el('span', 'tip-id', t.id));
        meta.appendChild(el('span', 'tip-uses', tf('用 {n} 次', { n: fmtNum(t.uses) })));
        meta.appendChild(el('span', 'tip-time', t.lastUsedAt ? tf('最近 {t}', { t: timeAgo(t.lastUsedAt) }) : tr('未使用')));
        row.appendChild(meta);
        const text = el('div', 'tip-text', t.text || '（空）');
        text.title = t.text || '';
        row.appendChild(text);
        host.appendChild(row);
    }
}
/** 数字型覆盖的草稿文本：undefined（没覆盖）显示为空，让用户一眼看出「用默认值」 */
function overrideNumText(v) {
    return typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
}
/** 设置面板里的多模型草稿：打开面板时从 state 同步，保存时整体回传 */
let modelDrafts = [];
/** 草稿里当前选中的模型 id（空字符串 = 用默认配置） */
let modelActiveId = '';
/** 是否真的编辑过多模型（没打开过该分区就不提交，避免误清空已有配置） */
let modelDirty = false;
/** 多模型分区是否渲染过（决定保存时是否收集 DOM 里的编辑） */
let modelSectionRendered = false;
/** 处于编辑态（展开表单）的模型 id；不在集合里且已填模型名的行折叠成简要行 */
const modelEditingIds = new Set();
/** 折叠行展示用的思考强度中文标签（'' = 不覆盖，用默认值） */
const EFFORT_LABELS = [
    ['', '默认'],
    ['auto', '自动'],
    ['minimal', '最低'],
    ['low', '低'],
    ['medium', '中'],
    ['high', '高'],
    ['max', '最高'],
];
function effortLabel(v) {
    const hit = EFFORT_LABELS.find(([key]) => key === v);
    return hit ? hit[1] : (v || '默认');
}
function syncModelDrafts() {
    const list = (state === null || state === void 0 ? void 0 : state.settings.modelProfiles) || [];
    modelDrafts = list.map((m) => ({
        id: m.id, name: m.name, apiBaseUrl: m.apiBaseUrl, model: m.model, hasApiKey: m.hasApiKey,
        reasoningEffort: m.reasoningEffort || '',
        temperature: overrideNumText(m.temperature),
        maxOutputTokens: overrideNumText(m.maxOutputTokens),
        disableThinking: m.disableThinking === undefined ? '' : (m.disableThinking ? 'on' : 'off'),
        priceCacheHit: overrideNumText(m.priceCacheHit),
        priceInput: overrideNumText(m.priceInput),
        priceOutput: overrideNumText(m.priceOutput),
        priceCurrency: m.priceCurrency || '',
    }));
    modelActiveId = (state === null || state === void 0 ? void 0 : state.settings.activeModelId) || '';
    modelDirty = false;
    // 重新同步（打开面板 / 保存后）一律回到折叠态：已配置的行只看简要信息
    modelEditingIds.clear();
}
function nextModelId() {
    let n = 1;
    while (modelDrafts.some((d) => d.id === 'm' + n))
        n += 1;
    return 'm' + n;
}
/** 把界面上的编辑读回草稿（切换分区、增删条目之前调用，避免丢编辑） */
function readModelRows() {
    const rows = document.querySelectorAll('.model-row');
    if (rows.length === 0)
        return;
    const byId = new Map();
    rows.forEach((row) => {
        var _a, _b;
        const id = row.dataset.id || '';
        if (!id)
            return;
        // 折叠行没有输入控件，读回来会把草稿字段清空 → 必须跳过
        if (!row.querySelector('.model-row-fields'))
            return;
        const get = (sel) => { var _a, _b; return ((_b = (_a = row.querySelector(sel)) === null || _a === void 0 ? void 0 : _a.value) !== null && _b !== void 0 ? _b : ''); };
        byId.set(id, {
            id,
            name: get('.model-name').trim(),
            apiBaseUrl: get('.model-base').trim(),
            model: get('.model-id').trim(),
            hasApiKey: (_b = (_a = modelDrafts.find((d) => d.id === id)) === null || _a === void 0 ? void 0 : _a.hasApiKey) !== null && _b !== void 0 ? _b : false,
            reasoningEffort: get('.model-effort'),
            temperature: get('.model-temp').trim(),
            maxOutputTokens: get('.model-out').trim(),
            disableThinking: get('.model-nothink'),
            priceCacheHit: get('.model-price-hit').trim(),
            priceInput: get('.model-price-input').trim(),
            priceOutput: get('.model-price-output').trim(),
            priceCurrency: get('.model-currency').trim(),
        });
    });
    modelDrafts = modelDrafts.map((d) => byId.get(d.id) || d);
}
function modelField(label, cls, value, placeholder, type = 'text', hint = '') {
    const wrap = el('div', 'field');
    wrap.appendChild(el('label', '', label));
    const input = el('input');
    input.type = type;
    input.className = cls;
    input.value = value;
    if (placeholder)
        input.placeholder = tr(placeholder);
    input.addEventListener('input', () => {
        modelDirty = true;
    });
    wrap.appendChild(input);
    if (hint)
        wrap.appendChild(hintEl(label, hint));
    return wrap;
}
/** 下拉型覆盖项：value 为空串 = 用默认值（与文本框留空同义） */
function modelSelect(label, cls, value, options, hint = '') {
    const wrap = el('div', 'field');
    wrap.appendChild(el('label', '', label));
    const sel = el('select');
    sel.className = cls;
    for (const [v, text] of options) {
        const opt = el('option', '', text);
        opt.value = v;
        sel.appendChild(opt);
    }
    sel.value = value;
    sel.addEventListener('change', () => {
        modelDirty = true;
    });
    wrap.appendChild(sel);
    if (hint)
        wrap.appendChild(hintEl(label, hint));
    return wrap;
}
function renderModelSection(body) {
    modelSectionRendered = true;
    body.appendChild(el('p', 'section-note', tr('保存后，聊天输入框旁会出现「模型」下拉，可随时切换，切换后下一轮请求即用新模型。' +
        '每套模型的密钥只保存在服务端；留空的项（思考强度、Temperature、最大输出 tokens、' +
        '是否关闭思考、三项单价与货币符号）用输入框占位文案里显示的默认值。')));
    const host = el('div', 'model-list');
    host.id = 'modelList';
    body.appendChild(host);
    renderModelList(host);
    // 手机端：「测试连接」从底栏收进本分区（模型清单下方），其它分区看不到它。
    // 这里必须「每次重建都新建」按钮：把 index.html 里的静态节点搬进来会随 body 重建一起被销毁，再也找不回来。
    const actions = el('div', 'model-actions');
    actions.id = 'modelActions';
    if (IS_ANDROID_UI) {
        const test = el('button', 'btn ghost', '测试连接');
        test.id = 'testConnectionInline';
        test.type = 'button';
        test.addEventListener('click', () => void runConnectionTest());
        actions.appendChild(test);
    }
    body.appendChild(actions);
    mountTestAction();
}
/**
 * 底栏那个静态「测试连接」（index.html 里属于 .modal-foot）只服务桌面：
 * 手机端把它整块藏掉，改由「多模型」分区内的 #testConnectionInline 承担同一个动作。
 * 不要把静态节点搬进 .settings-body —— 那里每次 buildSettings 都会重建，搬进去就被永久销毁。
 */
function mountTestAction() {
    const btn = document.getElementById('testConnection');
    if (!btn)
        return;
    btn.classList.toggle('hidden', IS_ANDROID_UI);
}
/**
 * 「测试连接」的实际动作：桌面走底栏按钮，手机走「多模型」分区内的按钮，共用这一份逻辑。
 * 先保存当前表单，测试才用得上刚填入的 Key。
 */
async function runConnectionTest() {
    const hint = $('settingsHint');
    hint.textContent = tr('正在测试…');
    try {
        await api('/api/settings', 'POST', collectSettings());
        const r = await api('/api/test-connection', 'POST');
        const results = r.results || [];
        // 多 API 测试：汇总写底部提示，逐条结果标在对应模型行头
        hint.textContent = r.message;
        paintTestResults(results);
        const failed = results.filter((x) => !x.ok).length;
        const title = r.ok
            ? (results.length > 1 ? tf('{n} 个 API 全部连接成功', { n: results.length }) : tr('连接成功'))
            : (results.length > 1 ? tf('{failed}/{total} 个 API 测试失败', { failed, total: results.length }) : tf('连接失败: {msg}', { msg: r.message }));
        toast(title, !r.ok);
    }
    catch (e) {
        hint.textContent = e instanceof Error ? e.message : String(e);
        toast('测试失败', true);
    }
}
/** 清掉上一次「多 API 测试」留在模型行头的标记。 */
function clearTestMarks() {
    for (const old of Array.from(document.querySelectorAll('.model-row-test')))
        old.remove();
}
/** 把每条测试结果标到对应的模型行头；清单外的目标（全局配置）只体现在面板底部汇总里。 */
function paintTestResults(results) {
    clearTestMarks();
    for (const r of results) {
        if (!r.id)
            continue;
        const row = document.querySelector('.model-row[data-id="' + r.id + '"]');
        // 折叠行没有 .model-row-head，退到简要信息块，测试结果照样能标出来
        const head = row ? (row.querySelector('.model-row-head') || row.querySelector('.model-summary')) : null;
        if (!head)
            continue;
        const tag = el('span', 'model-row-test ' + (r.ok ? 'ok' : 'bad'), (r.ok ? '可用 ' : '失败 ') + r.keyTail + ' · ' + r.ms + 'ms');
        tag.title = r.message;
        head.appendChild(tag);
    }
}
/** 只重画模型清单：增删、切换当前都不重画整个分区，避免丢掉上面字段里未保存的编辑 */
function renderModelList(host) {
    var _a, _b;
    host.innerHTML = '';
    if (modelDrafts.length === 0) {
        const empty = el('div', 'model-empty');
        empty.appendChild(el('div', 'model-empty-title', '还没有添加模型'));
        empty.appendChild(el('div', 'model-empty-text', '点下面「+ 添加模型」新增一套：填模型名、API 地址和密钥即可开始使用；名称、参数与单价可按需填写。'));
        host.appendChild(empty);
    }
    for (const d of modelDrafts) {
        // 模型名为空的行（刚新增 / 没填完）始终展开，其余按 modelEditingIds 决定形态
        const editing = modelEditingIds.has(d.id) || !d.model.trim();
        const row = el('div', 'model-row' + (d.id === modelActiveId ? ' current' : '') +
            (editing ? ' model-row-editing' : ' model-row-collapsed'));
        row.dataset.id = d.id;
        if (!editing) {
            renderModelSummary(row, d, host);
            host.appendChild(row);
            continue;
        }
        const head = el('div', 'model-row-head');
        head.appendChild(el('span', 'model-row-id', d.id));
        if (d.id === modelActiveId)
            head.appendChild(el('span', 'model-row-badge', '默认模型'));
        // 行头的密钥来源提示已按要求隐藏；同样的信息由下方密钥输入框的 placeholder 承担
        const actions = el('div', 'model-row-actions');
        const useBtn = el('button', 'model-row-btn', d.id === modelActiveId ? '已设为默认' : '设为默认');
        useBtn.type = 'button';
        useBtn.title = tr('设为默认模型：新对话与尚未单独选择模型的对话都会用它');
        useBtn.disabled = d.id === modelActiveId;
        useBtn.addEventListener('click', () => {
            readModelRows();
            modelActiveId = d.id;
            modelDirty = true;
            renderModelList(host);
        });
        const saveBtn = el('button', 'model-row-btn primary', '保存');
        saveBtn.type = 'button';
        saveBtn.title = tr('保存这套模型的配置，并折叠成简要列表行');
        saveBtn.addEventListener('click', () => { void saveModelRow(d.id); });
        const delBtn = el('button', 'model-row-btn danger', '删除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => deleteModelRow(d.id, host));
        actions.appendChild(useBtn);
        actions.appendChild(saveBtn);
        actions.appendChild(delBtn);
        head.appendChild(actions);
        row.appendChild(head);
        const fields = el('div', 'model-row-fields');
        const g = state === null || state === void 0 ? void 0 : state.settings;
        // 占位文案统一写成「默认（当前值）」：留空即用该默认值（界面上不再有独立的全局输入项）
        const defNum = (v) => '默认（' + String(v !== null && v !== void 0 ? v : 0) + '）';
        fields.appendChild(modelField('名称', 'model-name', d.name, '例如 快速 / 深思'));
        fields.appendChild(modelField('模型名', 'model-id', d.model, '必填，例如 gpt-4o-mini'));
        fields.appendChild(modelField('API 地址', 'model-base', d.apiBaseUrl, '必填，例如 https://api.deepseek.com/v1'));
        fields.appendChild(modelField('密钥', 'model-key', '', d.hasApiKey ? '已保存（留空不修改）' : '必填，例如 sk-…', 'password'));
        // ---- 可选项：留空 / 选「默认」即用括号里显示的默认值 ----
        fields.appendChild(modelSelect('思考强度', 'model-effort', d.reasoningEffort, [
            ['', '默认（' + String((g === null || g === void 0 ? void 0 : g.reasoningEffort) || 'auto') + '）'],
            ['auto', 'auto（不附带 reasoning_effort）'],
            ['minimal', 'minimal'],
            ['low', 'low'],
            ['medium', 'medium'],
            ['high', 'high'],
            ['max', 'max（部分服务商支持）'],
        ]));
        fields.appendChild(modelField('Temperature', 'model-temp', d.temperature, '默认（' + String((_a = g === null || g === void 0 ? void 0 : g.temperature) !== null && _a !== void 0 ? _a : 1) + '）', 'number', '留空 = 用默认值'));
        fields.appendChild(modelField('最大输出 tokens', 'model-out', d.maxOutputTokens, '默认（' + String((_b = g === null || g === void 0 ? void 0 : g.maxOutputTokens) !== null && _b !== void 0 ? _b : 8192) + '）', 'number', '留空 = 用默认值'));
        fields.appendChild(modelSelect('关闭模型思考', 'model-nothink', d.disableThinking, [
            ['', '默认（' + ((g === null || g === void 0 ? void 0 : g.disableThinking) ? '关闭' : '保留') + '）'],
            ['on', '关闭思考'],
            ['off', '保留思考'],
        ]));
        fields.appendChild(modelField('缓存命中输入单价', 'model-price-hit', d.priceCacheHit, defNum(g === null || g === void 0 ? void 0 : g.priceCacheHit), 'number', '每百万 tokens；留空 = 用默认值'));
        fields.appendChild(modelField('缓存未命中输入单价', 'model-price-input', d.priceInput, defNum(g === null || g === void 0 ? void 0 : g.priceInput), 'number', '每百万 tokens；留空 = 用默认值'));
        fields.appendChild(modelField('输出单价', 'model-price-output', d.priceOutput, defNum(g === null || g === void 0 ? void 0 : g.priceOutput), 'number', '每百万 tokens；留空 = 用默认值'));
        fields.appendChild(modelField('货币符号', 'model-currency', d.priceCurrency, '默认（' + String((g === null || g === void 0 ? void 0 : g.priceCurrency) || '¥') + '）', 'text', '留空 = 用默认值'));
        row.appendChild(fields);
        host.appendChild(row);
    }
    const addBtn = el('button', 'model-add', '+ 添加模型');
    addBtn.type = 'button';
    addBtn.disabled = modelDrafts.length >= 12;
    addBtn.title = modelDrafts.length >= 12 ? tr('最多 12 套配置') : tr('新增一套模型配置');
    addBtn.addEventListener('click', () => {
        readModelRows();
        modelDrafts = modelDrafts.concat({
            id: nextModelId(), name: '', apiBaseUrl: '', model: '', hasApiKey: false,
            // 新行与第一行字段完全一致，初始全部留空 = 用默认值
            reasoningEffort: '', temperature: '', maxOutputTokens: '', disableThinking: '',
            priceCacheHit: '', priceInput: '', priceOutput: '', priceCurrency: '',
        });
        modelDirty = true;
        renderModelList(host);
    });
    host.appendChild(addBtn);
}
/** 折叠态的一行：只展示 名称 / 模型名 / 思考强度，右侧「修改、删除」 */
function renderModelSummary(row, d, host) {
    const box = el('div', 'model-summary');
    const main = el('div', 'model-summary-main');
    main.appendChild(el('span', 'model-summary-name', d.name || d.id));
    if (d.id === modelActiveId)
        main.appendChild(el('span', 'model-row-badge', '默认模型'));
    box.appendChild(main);
    const item = (label, value, cls, title) => {
        const wrap = el('span', 'model-summary-item ' + cls);
        wrap.appendChild(el('span', 'model-summary-k', label));
        const v = el('span', 'model-summary-v', value);
        v.title = title;
        wrap.appendChild(v);
        return wrap;
    };
    const meta = el('div', 'model-summary-meta');
    meta.appendChild(item('模型名', d.model, 'model-summary-model', d.model));
    meta.appendChild(item('思考强度', effortLabel(d.reasoningEffort), 'model-summary-effort', d.reasoningEffort ? 'reasoning_effort=' + d.reasoningEffort : tr('未单独设置（用默认值）')));
    box.appendChild(meta);
    row.appendChild(box);
    const actions = el('div', 'model-row-actions');
    const editBtn = el('button', 'model-row-btn', '修改');
    editBtn.type = 'button';
    editBtn.title = tr('展开编辑这套模型的全部字段');
    editBtn.addEventListener('click', () => {
        modelEditingIds.add(d.id);
        renderModelList(host);
    });
    const delBtn = el('button', 'model-row-btn danger', '删除');
    delBtn.type = 'button';
    delBtn.title = tr('从清单移除（点「保存设置」后生效）');
    delBtn.addEventListener('click', () => deleteModelRow(d.id, host));
    actions.appendChild(editBtn);
    actions.appendChild(delBtn);
    row.appendChild(actions);
}
/** 删除一套配置（两种形态共用）：只改草稿，「保存设置」时才落盘 */
function deleteModelRow(id, host) {
    readModelRows();
    modelDrafts = modelDrafts.filter((x) => x.id !== id);
    modelEditingIds.delete(id);
    if (modelActiveId === id)
        modelActiveId = '';
    modelDirty = true;
    renderModelList(host);
}
/** 「保存」单个模型：提交整份多模型配置，成功后折叠为简要行 */
async function saveModelRow(id) {
    readModelRows();
    const draft = modelDrafts.find((x) => x.id === id);
    if (!draft)
        return;
    if (!draft.model.trim()) {
        toast('请先填写模型名再保存', true);
        return;
    }
    const title = draft.name || draft.model;
    const emptyOnes = modelDrafts.filter((x) => !x.model.trim());
    try {
        const data = await api('/api/settings', 'POST', collectSettings());
        state = data.state;
        syncModelDrafts();
        // 服务端会跳过没填模型名的行：把它们放回草稿并保持展开，避免用户输入被吞掉
        for (const e of emptyOnes) {
            if (!modelDrafts.some((x) => x.id === e.id))
                modelDrafts.push(e);
            modelEditingIds.add(e.id);
        }
        renderModelSelect();
        applyStatus();
        const host = document.getElementById('modelList');
        if (host)
            renderModelList(host);
        toast('已保存：' + title);
    }
    catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
    }
}
/** 收集多模型编辑结果；没碰过这个分区就返回 null（不提交，保持服务端原值） */
function collectModelProfiles() {
    if (!modelDirty && !modelSectionRendered)
        return null;
    readModelRows();
    const keyById = new Map();
    document.querySelectorAll('.model-row').forEach((row) => {
        var _a, _b;
        const id = row.dataset.id || '';
        const key = ((_b = (_a = row.querySelector('.model-key')) === null || _a === void 0 ? void 0 : _a.value) !== null && _b !== void 0 ? _b : '').trim();
        if (id && key)
            keyById.set(id, key);
    });
    const profiles = [];
    for (const d of modelDrafts) {
        if (!d.model.trim())
            continue;
        const item = {
            id: d.id, name: d.name, apiBaseUrl: d.apiBaseUrl, model: d.model,
            // 覆盖项原样回传：空串由服务端 sanitize 解析成「不覆盖（用默认值）」
            reasoningEffort: d.reasoningEffort,
            temperature: d.temperature,
            maxOutputTokens: d.maxOutputTokens,
            priceCacheHit: d.priceCacheHit,
            priceInput: d.priceInput,
            priceOutput: d.priceOutput,
            priceCurrency: d.priceCurrency,
        };
        if (d.disableThinking === 'on')
            item.disableThinking = true;
        if (d.disableThinking === 'off')
            item.disableThinking = false;
        const key = keyById.get(d.id);
        if (key)
            item.apiKey = key;
        profiles.push(item);
    }
    return { modelProfiles: profiles, activeModelId: modelActiveId };
}
// ------------------------------------------------------------ 设置：本页说明
/**
 * 设置正文里的「说明」统一搬进这个隐藏容器，再由标题栏「？」按钮的弹窗展示。
 * 两类来源：分区级说明 p.section-note（无字段标签）+ 字段级说明 .hint（带 data-hint-label）。
 */
const HELP_NOTE_SEL = 'p.section-note';
const HELP_HINT_SEL = '.hint';
const HELP_ITEM_SEL = HELP_NOTE_SEL + ', ' + HELP_HINT_SEL;
/**
 * 字段级说明（原来贴在输入框/勾选框底下）：正文里不直接展示，
 * 由 collectHelpNotes() 统一收进「？」弹窗，并用 label 标明它讲的是哪一项。
 */
function hintEl(label, text) {
    const node = el('div', 'hint', text);
    node.dataset.hintLabel = label;
    return node;
}
/** 已收进存储区的说明条目（按原文档顺序）。 */
function helpEntries() {
    const store = document.getElementById('helpStore');
    if (!store)
        return [];
    return Array.from(store.querySelectorAll(HELP_ITEM_SEL))
        .map((n) => ({
        label: (n.dataset.hintLabel || '').replace(/\s+/g, ' ').trim(),
        text: (n.textContent || '').replace(/\s+/g, ' ').trim(),
    }))
        .filter((e) => e.text.length > 0);
}
/** 说明的纯文本形态：字段级说明前置「标签：」，保证弹窗里看得出讲的是哪一项。 */
function helpEntryLine(e) {
    return e.label ? e.label + '：' + e.text : e.text;
}
/** 已收进存储区的说明文本（按原文档顺序）。 */
function helpNoteTexts() {
    return helpEntries().map(helpEntryLine);
}
/** 「？」按钮的提示与空态样式随本页说明条数变化。 */
function syncHelpButton() {
    const btn = document.getElementById('settingsHelp');
    if (!btn)
        return;
    const n = helpNoteTexts().length;
    btn.title = n > 0 ? tr('本页说明（') + n + tr(' 条）') : tr('本页说明（本页暂无说明）');
    btn.setAttribute('aria-label', btn.title);
    btn.classList.toggle('help-btn-empty', n === 0);
}
/** 把设置正文里现存的说明（分区级段落 + 字段级提示）收进隐藏存储区，并刷新按钮状态。 */
function collectHelpNotes() {
    const body = document.getElementById('settingsBody');
    const store = document.getElementById('helpStore');
    if (!body || !store)
        return;
    for (const note of Array.from(body.querySelectorAll(HELP_ITEM_SEL))) {
        if (!note.isConnected || note.closest('#helpStore'))
            continue;
        store.appendChild(note);
    }
    syncHelpButton();
}
/** 观察设置正文：异步追加的说明（技巧库名单、插件提示等）也要搬进存储区。 */
let helpObserver = null;
function watchHelpNotes() {
    if (helpObserver || typeof MutationObserver === 'undefined')
        return;
    const body = document.getElementById('settingsBody');
    if (!body)
        return;
    helpObserver = new MutationObserver(() => collectHelpNotes());
    helpObserver.observe(body, { childList: true, subtree: true });
}
/** 打开「本页说明」窗口：标题带当前分区名，逐条列出该分区的全部说明。 */
function openHelp() {
    const ov = $('helpOverlay');
    collectHelpNotes();
    const section = SECTIONS.find((s) => s.id === activeSection) || SECTIONS[0];
    const entries = helpEntries();
    ov.innerHTML = '';
    const card = el('div', 'help-card');
    const head = el('div', 'help-head');
    head.appendChild(el('h3', 'help-title', '本页说明 · ' + section.title));
    const closeBtn = el('button', 'icon-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.id = 'closeHelp';
    closeBtn.title = tr('关闭说明');
    closeBtn.addEventListener('click', () => closeHelp());
    head.appendChild(closeBtn);
    card.appendChild(head);
    const list = el('div', 'help-body');
    list.id = 'helpBody';
    if (entries.length === 0) {
        list.appendChild(el('p', 'help-empty', '本页暂无说明。'));
    }
    else {
        for (const e of entries) {
            const p = el('p', 'help-note' + (e.label ? ' help-note-field' : ''));
            if (e.label)
                p.appendChild(el('span', 'help-note-label', e.label + '：'));
            p.appendChild(el('span', 'help-note-text', e.text));
            list.appendChild(p);
        }
    }
    card.appendChild(list);
    ov.appendChild(card);
    ov.classList.remove('hidden');
    closeBtn.focus();
}
function closeHelp() {
    const ov = document.getElementById('helpOverlay');
    if (ov)
        ov.classList.add('hidden');
}
/** 说明窗口是否正开着（Esc / 关闭按钮优先关它）。 */
function helpOpen() {
    const ov = document.getElementById('helpOverlay');
    return !!ov && !ov.classList.contains('hidden');
}
function buildSettings() {
    var _a;
    if (!state)
        return;
    const nav = $('settingsNav');
    const body = $('settingsBody');
    const store = document.getElementById('helpStore');
    nav.innerHTML = '';
    body.innerHTML = '';
    if (store)
        store.innerHTML = '';
    closeHelp();
    applySettingsView();
    for (const section of SECTIONS) {
        const btn = el('button', section.id === activeSection ? 'active' : '', '');
        btn.type = 'button';
        btn.appendChild(el('span', 'nav-label', section.title));
        const sub = navSubtitle(section.note);
        if (sub)
            btn.appendChild(el('span', 'nav-sub', sub));
        btn.addEventListener('click', () => {
            if (modelSectionRendered)
                readModelRows();
            activeSection = section.id;
            // 手机上点分区 = 进入该分区正文；宽屏只是切右栏内容
            if (settingsLayered())
                settingsView = 'detail';
            buildSettings();
        });
        nav.appendChild(btn);
    }
    const section = SECTIONS.find((s) => s.id === activeSection) || SECTIONS[0];
    body.appendChild(el('h3', 'section-title', section.title));
    if (section.note)
        body.appendChild(el('p', 'section-note', section.note));
    if (section.id === 'tips' && state.tips) {
        const t = state.tips;
        body.appendChild(el('p', 'section-note', tf('当前：{count} 条 / {chars} 字符（上限 {max}）；', { count: t.count, chars: t.chars, max: t.max }) +
            (state.settings.globalTipsEnabled ? tr('已开启，会附加到每次请求末尾。') : tr('已关闭，不会附加。'))));
        body.appendChild(el('p', 'section-note', '写入时自动脱敏路径、链接、邮箱、IP、密钥与长串；含项目或环境专有信息的内容会被拒绝，只保留通用工具经验；超出上限按利用频次从低到高自动清除。'));
        const host = el('div', 'tips-list');
        host.appendChild(el('p', 'section-note', '正在读取条目名单…'));
        body.appendChild(host);
        void loadTipsList(host);
    }
    if (section.id === 'scene') {
        // 会话级场景：控件改动立即写当前会话（不走全局「保存设置」），避免多会话互相覆盖
        const cur = currentScene();
        const sc = getScene(cur.toolScene);
        const sid = state.session ? state.session.id : '';
        body.appendChild(el('p', 'section-note', tf('作用范围：仅当前会话「{title}」（{sid}）', {
            title: state.session ? (state.session.title || sid) : tr('未选择'),
            sid,
        }) +
            (cur.inherited ? tr('；尚未单独设置，当前沿用全局默认值') : tr('；已单独设置，其它对话保持各自的场景'))));
        const grid = el('div', 'settings-grid');
        const selWrap = el('div', 'field');
        const selLabel = el('label', '', '本会话场景');
        selLabel.htmlFor = 'f_scene_toolScene';
        selWrap.appendChild(selLabel);
        const sel = el('select');
        sel.id = 'f_scene_toolScene';
        for (const o of sceneSelectOptions())
            sel.appendChild(new Option(tr(o.label), o.value));
        sel.value = cur.toolScene;
        sel.addEventListener('change', () => { void saveScene({ toolScene: sel.value }); });
        selWrap.appendChild(sel);
        selWrap.appendChild(hintEl('本会话场景', '改动立即写入本会话；模型也可用 set_scene 工具在本会话内运行时切换（例如从调研转到改代码）'));
        grid.appendChild(selWrap);
        const boxWrap = el('div', 'field check');
        const box = el('input');
        box.type = 'checkbox';
        box.id = 'f_scene_guide';
        box.checked = !!cur.sceneGuideEnabled;
        box.addEventListener('change', () => { void saveScene({ sceneGuideEnabled: box.checked }); });
        const boxText = el('div', 'check-text');
        const boxLabel = el('label', '', '注入场景工具指引');
        boxLabel.htmlFor = box.id;
        boxText.appendChild(boxLabel);
        boxText.appendChild(hintEl('注入场景工具指引', '关闭后本会话只保留「按场景增强工具描述」，不再在提示词里注入场景指引段落'));
        boxWrap.appendChild(box);
        boxWrap.appendChild(boxText);
        grid.appendChild(boxWrap);
        body.appendChild(grid);
        // 预览：本会话实际会注入的内容（scenes.ts 的说明是中文常量，展示时过 tr，注入提示词仍用原文）
        body.appendChild(el('p', 'section-note', cur.toolScene === 'general'
            ? tr('当前场景：通用（不注入场景指引，工具描述也不做场景增强）')
            : (cur.sceneGuideEnabled
                ? tf('当前按「{label}」注入：{tagline}', { label: tr(sc.label), tagline: tr(sc.tagline) })
                : tf('当前档位「{label}」，但注入开关已关闭（只保留工具描述增强）', { label: tr(sc.label) }))));
        if (sc.tools.length > 0) {
            body.appendChild(el('p', 'section-note', tf('推荐工具链：{tools}', { tools: sc.tools.join(' → ') })));
        }
        if (sc.rules.length > 0) {
            body.appendChild(el('p', 'section-note', tf('操作要点：{rules}', { rules: sc.rules.map((x) => tr(x)).join(tr('；')) })));
        }
        if (sc.pitfalls.length > 0) {
            body.appendChild(el('p', 'section-note', tf('常见失效：{pitfalls}', { pitfalls: sc.pitfalls.map((x) => tr(x)).join(tr('；')) })));
        }
    }
    if (section.id === 'backup' && state.backups) {
        const b = state.backups;
        body.appendChild(el('p', 'section-note', tf('目录：{dir}；当前 {count} 份 / {size}（上限 {max} 份）', {
            dir: b.folder, count: b.count, size: fmtBytes(b.bytes), max: b.max,
        }) + (b.enabled ? tr('；已开启。') : tr('；已关闭，不再产生新备份。'))));
    }
    if (section.id === 'plugins' && state.plugins) {
        const p = state.plugins;
        body.appendChild(el('p', 'section-note', tf('目录：{dir}；插件 {plugins} 个，可用工具 {tools} 个；累计审计 {audits} 次', {
            dir: p.dir,
            plugins: p.items.length,
            tools: p.items.reduce((n, it) => n + (it.enabled ? it.tools.length : 0), 0),
            audits: p.auditCount,
        }) + (p.enabled ? tr('；已启用。') : tr('；已关闭，插件工具不会下发给模型。'))));
        body.appendChild(el('p', 'section-note', tf('每个插件可以单独开启/关闭（立即生效；关闭后其工具从工具清单与提示词中撤下），也可以删除——目录会移入回收站 {dir}，需要时可手工拷回。', { dir: p.trashDir })));
        const reloadBtn = el('button', 'tips-refresh', '重新扫描插件目录');
        reloadBtn.type = 'button';
        reloadBtn.addEventListener('click', () => {
            reloadBtn.disabled = true;
            void (async () => {
                var _a, _b;
                try {
                    const data = await api('/api/plugins/reload', 'POST', {});
                    if (state && (data === null || data === void 0 ? void 0 : data.plugins))
                        state.plugins = data.plugins;
                    buildSettings();
                    toast('已重新扫描：' + ((_b = (_a = data === null || data === void 0 ? void 0 : data.plugins) === null || _a === void 0 ? void 0 : _a.items.length) !== null && _b !== void 0 ? _b : 0) + ' 个插件');
                }
                catch (e) {
                    toast(e instanceof Error ? e.message : String(e), true);
                    reloadBtn.disabled = false;
                }
            })();
        });
        body.appendChild(reloadBtn);
        const host = el('div', 'plugin-list');
        if (p.items.length === 0) {
            host.appendChild(el('p', 'section-note', '还没有插件。在插件目录下新建 <插件id>/plugin.json 即可（可参考项目里的 examples/plugins 范本），改完点上面的「重新扫描插件目录」。'));
        }
        for (const item of p.items) {
            const row = el('div', 'plugin-row' + (item.error ? ' bad' : ''));
            const rowHead = el('div', 'plugin-row-head');
            rowHead.appendChild(el('span', 'plugin-row-name', item.name + (item.version ? ' v' + item.version : '') + '（' + item.id + '）'));
            rowHead.appendChild(el('span', 'pill ' + (item.error ? 'err' : item.enabled ? 'ok' : ''), item.error ? '加载失败' : item.enabled ? '启用' : '已禁用'));
            // 独立开关：加载失败的插件不允许开启；切换后服务端立即重建工具清单
            const toggleBtn = el('button', 'plugin-row-btn', item.enabled ? '关闭' : '开启');
            toggleBtn.type = 'button';
            toggleBtn.disabled = !!item.error;
            toggleBtn.title = item.error
                ? tr('该插件加载失败，无法开启')
                : item.enabled ? tr('关闭该插件：立即把它的工具从清单里撤下') : tr('开启该插件：立即把它的工具加入清单');
            toggleBtn.addEventListener('click', () => {
                toggleBtn.disabled = true;
                void (async () => {
                    var _a;
                    try {
                        const data = await api('/api/plugins/toggle', 'POST', { id: item.id, enabled: !item.enabled });
                        if (state && (data === null || data === void 0 ? void 0 : data.plugins))
                            state.plugins = data.plugins;
                        buildSettings();
                        toast((item.enabled ? '已关闭插件：' : '已开启插件：') + item.id +
                            '（当前可用工具 ' + ((_a = data === null || data === void 0 ? void 0 : data.availableToolCount) !== null && _a !== void 0 ? _a : 0) + ' 个）');
                    }
                    catch (e) {
                        toast(e instanceof Error ? e.message : String(e), true);
                        toggleBtn.disabled = false;
                    }
                })();
            });
            rowHead.appendChild(toggleBtn);
            // 删除：移入回收站，必须二次确认
            const delBtn = el('button', 'plugin-row-btn danger', '删除');
            delBtn.type = 'button';
            delBtn.title = tr('删除该插件：目录移入回收站，可手工找回');
            delBtn.addEventListener('click', () => {
                if (!window.confirm(tf('删除插件「{name}」（{id}）？\n插件目录会移入回收站：{dir}\n需要时可以手工拷回。', { name: item.name, id: item.id, dir: p.trashDir })))
                    return;
                delBtn.disabled = true;
                void (async () => {
                    try {
                        const data = await api('/api/plugins/remove', 'POST', { id: item.id });
                        if (state && (data === null || data === void 0 ? void 0 : data.plugins))
                            state.plugins = data.plugins;
                        buildSettings();
                        toast('已删除插件：' + item.id + '（已移入回收站，可手工找回）');
                    }
                    catch (e) {
                        toast(e instanceof Error ? e.message : String(e), true);
                        delBtn.disabled = false;
                    }
                })();
            });
            rowHead.appendChild(delBtn);
            row.appendChild(rowHead);
            row.appendChild(el('div', 'plugin-row-purpose', item.error ? tf('错误：{msg}', { msg: item.error }) : tf('用途：{text}', { text: item.purpose })));
            row.appendChild(el('div', 'plugin-row-tools', tf('工具：{list}', {
                list: item.tools.length ? item.tools.map((t) => t.globalName).join('、') : tr('（无）'),
            })));
            if (item.overridden && !item.error) {
                row.appendChild(el('div', 'plugin-row-tools', tf('开关来源：手动设置（清单声明为{state}）', { state: item.manifestEnabled ? tr('启用') : tr('禁用') })));
            }
            host.appendChild(row);
        }
        body.appendChild(host);
    }
    const grid = el('div', 'settings-grid');
    let i = 0;
    for (const f of section.fields) {
        const value = f.secret ? '' : state.settings[f.key];
        if (f.type === 'checkbox') {
            const wrap = el('div', 'field check');
            const input = el('input');
            input.type = 'checkbox';
            input.id = 'f_' + f.key;
            input.checked = !!value;
            const label = el('label', '', f.label);
            label.htmlFor = input.id;
            // 勾选框靠左，标题与说明竖排在右：长 hint 不再被丢弃
            const text = el('div', 'check-text');
            text.appendChild(label);
            if (f.hint)
                text.appendChild(hintEl(f.label, f.hint));
            wrap.appendChild(input);
            wrap.appendChild(text);
            grid.appendChild(wrap);
            continue;
        }
        const wrap = el('div', 'field');
        const label = el('label', '', f.label);
        label.htmlFor = 'f_' + f.key;
        wrap.appendChild(label);
        let input;
        if (f.type === 'select') {
            input = el('select');
            for (const o of f.options || []) {
                const opt = new Option(tr(o.label), o.value);
                input.appendChild(opt);
            }
            // 语言字段的选中值取运行时语言（settings.language 是上次保存值，重绘后会显示旧值）
            input.value = String((_a = (f.key === 'language' ? getLang() : value)) !== null && _a !== void 0 ? _a : '');
            if (f.key === 'theme') {
                // 主题不需要等保存，选完立刻预览
                input.addEventListener('change', () => applyTheme(input.value));
            }
            else if (f.key === 'language') {
                // 选完立刻切文案（页面重绘由 onLangChange 统一负责），点「保存设置」时写盘
                input.addEventListener('change', () => setLang(input.value));
            }
        }
        else if (f.type === 'textarea') {
            input = el('textarea');
            input.value = String(value !== null && value !== void 0 ? value : '');
            // 长文本跨满整行，避免被挤在半栏里
            wrap.classList.add('wide');
        }
        else {
            input = el('input');
            input.type = f.type;
            if (f.min !== undefined)
                input.min = String(f.min);
            if (f.max !== undefined)
                input.max = String(f.max);
            if (f.step !== undefined)
                input.step = String(f.step);
            if (f.secret) {
                input.value = '';
                input.placeholder = f.secret === 'apiKey'
                    ? (state.settings.hasApiKey ? tr('已保存（留空不修改）') : tr('未设置'))
                    : (state.settings.hasCloudTtsApiKey ? tr('已保存（留空不修改）') : tr('未设置'));
            }
            else {
                input.value = String(value !== null && value !== void 0 ? value : '');
            }
        }
        input.id = 'f_' + f.key;
        input.dataset.key = String(f.key);
        if (f.type === 'number')
            input.classList.add('num');
        wrap.appendChild(input);
        if (f.hint)
            wrap.appendChild(hintEl(f.label, f.hint));
        grid.appendChild(wrap);
        i++;
    }
    // 没有声明字段的分区（如「多模型」）不挂空容器，否则会渲染出一张空白边框卡片
    if (section.fields.length > 0)
        body.appendChild(grid);
    if (section.id === 'tools') {
        // 工具权限的「安全类型」快捷档：放在逐项开关之前（先套预设，再微调）
        const picker = buildSecurityTierPicker();
        if (section.fields.length > 0)
            body.insertBefore(picker, grid);
        else
            body.appendChild(picker);
    }
    if (section.id === 'models') {
        // 价格统计（原「价格统计」分区，已并入本分区）：先给口径说明，再给本次会话累计
        body.appendChild(el('p', 'section-note', PRICING_NOTE));
        const prices = priceTable();
        const st = state.status;
        if (!hasPricing(prices)) {
            body.appendChild(el('p', 'section-note', '尚未填写单价，界面不显示金额。'));
        }
        else {
            const c = computeCost({
                promptTokens: st.promptTokens,
                completionTokens: st.completionTokens,
                cachedTokens: st.cachedTokens,
            }, prices);
            const cur = state.settings.priceCurrency || '¥';
            body.appendChild(el('p', 'section-note', tf('本次会话累计：缓存命中输入 {hitIn} + 缓存未命中输入 {missIn} + 输出 {out} tokens → 合计 {total}（命中 {hitCost} + 未命中 {missCost} + 输出 {outCost}）', {
                hitIn: fmtNum(c.cacheHitTokens),
                missIn: fmtNum(c.cacheMissTokens),
                out: fmtNum(c.outputTokens),
                total: formatMoney(c.total, cur),
                hitCost: formatMoney(c.cacheCost, cur),
                missCost: formatMoney(c.inputCost, cur),
                outCost: formatMoney(c.outputCost, cur),
            })));
        }
        renderModelSection(body);
    }
    if (section.id === 'account') {
        body.appendChild(buildAccountSection());
        body.appendChild(buildFactorsCard());
    }
    if (section.id === 'init') {
        body.appendChild(buildInitSection());
    }
    if (section.id === 'about') {
        const card = el('div', 'about-card');
        const head = el('div', 'about-head');
        head.appendChild(el('div', 'about-name', 'ContinuousAgent'));
        head.appendChild(el('span', 'about-version', 'v' + APP_VERSION));
        card.appendChild(head);
        card.appendChild(el('p', 'about-desc', plat('常驻本机的 TypeScript / 浏览器版通用智能体：agent 循环 + Web UI，可直接读写文件、执行命令、抓取网页、操作桌面与剪贴板。', '常驻手机的通用智能体：agent 循环 + Web UI，可读写文件、执行命令、抓取网页、操作屏幕。')));
        card.appendChild(aboutLink('GitHub 仓库', APP_HOMEPAGE, '源码、更新记录与问题反馈'));
        card.appendChild(aboutLink('使用手册', APP_HOMEPAGE + '/blob/main/readme_for_agent.md', '完整功能说明（readme_for_agent.md）'));
        card.appendChild(aboutLink('项目介绍', APP_HOMEPAGE + '/blob/main/README.md', '定位差异、运行效率与 token 消耗'));
        body.appendChild(card);
        body.appendChild(el('p', 'section-note', plat('服务默认只监听 127.0.0.1；配置与会话数据默认存放在 %APPDATA%\\ContinuousAgent，可用环境变量 CONTINUOUS_AGENT_DATA_DIR 覆盖。', '服务只监听 127.0.0.1；数据在应用私有目录，可用 CONTINUOUS_AGENT_DATA_DIR 覆盖。')));
    }
    // 本页说明全部收进「？」弹窗，正文只留标题与控件
    collectHelpNotes();
    // 手机端：「测试连接」只跟着「多模型」分区出现；其余分区把它藏起来，底栏只剩「保存设置」
    mountTestAction();
}
function androidInitBridge() {
    const bridge = window.CAOverlay;
    if (!bridge || typeof bridge.initState !== 'function')
        return null;
    return bridge;
}
/** 读一帧状态快照；不在安卓壳里（或桥异常）时返回 null，由调用方降级成一句话 */
function readInitSnapshot() {
    const bridge = androidInitBridge();
    if (!bridge || typeof bridge.initState !== 'function')
        return null;
    try {
        const raw = String(bridge.initState() || '');
        if (!raw)
            return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    }
    catch {
        return null;
    }
}
/** 把行点击交给原生分发（a11y/cap/perms/ime/adb/local/remote） */
function sendInitAction(what) {
    const bridge = androidInitBridge();
    if (!bridge || typeof bridge.initAction !== 'function')
        return;
    try {
        bridge.initAction(what);
    }
    catch {
        /* 原生桥异常不影响网页本身 */
    }
}
/** 设置面板是否真的开着（手机上它恒带 class=overlay，只能看计算样式） */
function settingsPanelVisible() {
    const overlay = document.getElementById('settingsOverlay');
    if (!overlay)
        return false;
    const style = window.getComputedStyle(overlay);
    return style.display !== 'none' && style.visibility !== 'hidden';
}
/** 动作有异步副作用（授权回来、ADB 探测）时，稍等再重绘这一分区 */
function refreshInitPanelSoon() {
    window.setTimeout(() => {
        if (activeSection !== 'init' || !settingsPanelVisible())
            return;
        buildSettings();
    }, 700);
}
/** 原生状态变化后由 MainActivity.refreshInitPanel() 回调 */
function registerInitRefreshBridge() {
    window.__caInitRefresh = () => {
        if (!state)
            return;
        if (activeSection !== 'init')
            return;
        if (!settingsPanelVisible())
            return;
        buildSettings();
    };
}
/** 一行：标题 + 说明 + 右侧状态徽标；有 onClick 才可点 */
function initRow(label, desc, badge, tone, onClick) {
    const row = el('div', 'init-row' + (onClick ? '' : ' static'));
    const main = el('div', 'init-row-main');
    main.appendChild(el('div', 'init-row-label', label));
    main.appendChild(el('div', 'init-row-desc', desc));
    row.appendChild(main);
    if (badge)
        row.appendChild(el('span', 'init-badge ' + tone, badge));
    if (onClick) {
        row.setAttribute('role', 'button');
        row.tabIndex = 0;
        row.addEventListener('click', onClick);
        row.addEventListener('keydown', (evt) => {
            const key = evt.key;
            if (key === 'Enter' || key === ' ') {
                evt.preventDefault();
                onClick();
            }
        });
    }
    return row;
}
/** 安卓设置面板首分区「初始化」：无障碍 / 屏幕读取 / 应用权限 / 输入法 / 无线 ADB / 运行位置 / 诊断 / 刷新 */
function buildInitSection() {
    const card = el('div', 'init-card');
    const snap = readInitSnapshot();
    if (!snap) {
        card.appendChild(el('p', 'section-note', '没连上原生层：请在手机 App 里打开设置'));
        return card;
    }
    const adbBadge = {
        unknown: '未检测',
        probing: '检测中',
        closed: '未监听',
        open: '已监听未授权',
        ready: '已接通',
    };
    const adbValue = String(snap.adb || 'unknown');
    card.appendChild(initRow('无障碍服务', '读控件树、点按钮、滑动与打字', snap.a11y ? '已开启' : '未开启', snap.a11y ? 'ok' : 'warn', () => { sendInitAction('a11y'); refreshInitPanelSoon(); }));
    card.appendChild(initRow('屏幕读取', '截图与看屏幕；重启或重装后需重新授权', snap.cap ? tf('屏幕 {w}×{h}', { w: snap.capW || 0, h: snap.capH || 0 }) : '未授权', snap.cap ? 'ok' : 'warn', () => { sendInitAction('cap'); refreshInitPanelSoon(); }));
    card.appendChild(initRow('应用权限', '存储、相机、麦克风、通知等运行时权限', snap.permOk ? '已全部授予' : '有未授予项', snap.permOk ? 'ok' : 'warn', () => { sendInitAction('perms'); refreshInitPanelSoon(); }));
    card.appendChild(initRow('输入法', 'agent 写文字用的隐形输入法', snap.ime === 2 ? '已启用并选中' : snap.ime === 1 ? '已启用未选中' : '未启用', snap.ime === 2 ? 'ok' : 'warn', () => { sendInitAction('ime'); refreshInitPanelSoon(); }));
    card.appendChild(initRow('无线 ADB', '通过 adb 协议执行 shell 命令', adbBadge[adbValue] || adbBadge.unknown || '', adbValue === 'ready' ? 'ok' : adbValue === 'open' ? 'warn' : 'muted', () => { sendInitAction('adb'); refreshInitPanelSoon(); }));
    // 运行位置：本机 / 远程二选一（原原生页同一组设置），按钮直接切模式
    const modeRow = el('div', 'init-row static');
    const modeMain = el('div', 'init-row-main');
    modeMain.appendChild(el('div', 'init-row-label', '运行位置'));
    modeMain.appendChild(el('div', 'init-row-desc', '本机在手机上跑；远程连电脑上的服务'));
    modeRow.appendChild(modeMain);
    const modeBtns = el('div', 'init-mode-btns');
    const localBtn = el('button', 'init-mode-btn' + (snap.remote ? '' : ' on'), '本机');
    localBtn.type = 'button';
    localBtn.addEventListener('click', () => { sendInitAction('local'); refreshInitPanelSoon(); });
    const remoteBtn = el('button', 'init-mode-btn' + (snap.remote ? ' on' : ''), '远程');
    remoteBtn.type = 'button';
    remoteBtn.addEventListener('click', () => { sendInitAction('remote'); refreshInitPanelSoon(); });
    modeBtns.appendChild(localBtn);
    modeBtns.appendChild(remoteBtn);
    modeRow.appendChild(modeBtns);
    modeRow.appendChild(el('span', 'init-badge ok', snap.remote ? '远程连接' : '本机运行'));
    card.appendChild(modeRow);
    // 诊断：原来是 AlertDialog，这里直接摊开三行事实
    const diagRow = el('div', 'init-row static');
    const diagMain = el('div', 'init-row-main');
    diagMain.appendChild(el('div', 'init-row-label', '诊断'));
    diagMain.appendChild(el('div', 'init-row-desc', '服务地址、引擎与原生桥状态'));
    const diag = el('div', 'init-diag');
    diag.appendChild(el('div', 'init-diag-line', tf('服务地址：{url}', { url: snap.url || '—' })));
    diag.appendChild(el('div', 'init-diag-line', tf('Node 引擎：{state}', { state: tr(snap.engineReady ? '就绪' : '未就绪') })));
    diag.appendChild(el('div', 'init-diag-line', tf('原生桥：{state}', { state: tr(snap.bridgeRunning ? '运行中' : '已停止') })));
    if (snap.capError) {
        diag.appendChild(el('div', 'init-diag-line', tf('截图异常：{msg}', { msg: String(snap.capError) })));
    }
    diagMain.appendChild(diag);
    diagRow.appendChild(diagMain);
    card.appendChild(diagRow);
    card.appendChild(initRow('刷新状态', '重新读取上面各项的状态', '', 'muted', () => { buildSettings(); }));
    return card;
}
/** 「关于」分区的一行外链：左侧标签 + 可点击地址（新窗口打开）+ 可选说明 */
function aboutLink(label, href, note) {
    const row = el('div', 'about-link-row');
    row.appendChild(el('span', 'about-link-label', label));
    const a = el('a', 'about-link', href);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    row.appendChild(a);
    if (note)
        row.appendChild(el('span', 'about-link-note', note));
    return row;
}
/**
 * 「设置 → 工具权限」顶部的安全类型快捷选择。
 * 点选即批量套用该档的那组开关并落盘，然后重绘面板（逐项开关会同步变）。
 */
function buildSecurityTierPicker() {
    const box = el('div', 'security-tier');
    const curId = securityTierOf(state === null || state === void 0 ? void 0 : state.settings);
    const cur = securityTier(curId);
    const head = el('div', 'security-tier-head');
    head.appendChild(el('span', 'security-tier-title', '安全类型'));
    head.appendChild(el('span', 'security-tier-cur', tf('当前匹配：{label}（{tagline}）', { label: tr(cur.label), tagline: tr(cur.tagline) })));
    box.appendChild(head);
    const row = el('div', 'security-tier-row');
    for (const tier of SECURITY_TIERS) {
        const btn = el('button', 'security-tier-btn' + (tier.id === curId ? ' active' : ''));
        btn.type = 'button';
        btn.dataset.tier = tier.id;
        btn.title = tr(tier.tagline) + '\n' + tier.detail.map((line) => tr(line)).join('\n');
        btn.appendChild(el('span', 'security-tier-icon', tier.icon));
        btn.appendChild(el('span', 'security-tier-name', tier.label));
        btn.addEventListener('click', () => void applySecurityTier(tier.id, btn));
        row.appendChild(btn);
    }
    box.appendChild(row);
    box.appendChild(hintEl('安全类型', '点一下即套用（会把下面这组开关批量改成该档取值并保存）；下面仍可逐项微调，改完记得点「保存设置」。'));
    return box;
}
/** 套用某个安全档位：POST 设置 → 拉新状态 → 重绘面板（不依赖「保存设置」按钮） */
async function applySecurityTier(id, btn) {
    const tier = securityTier(id);
    if (btn)
        btn.disabled = true;
    try {
        await api('/api/settings', 'POST', tier.settings);
        await reloadState();
        buildSettings();
        toast('已套用安全类型：' + tier.label);
    }
    catch (e) {
        toast('套用失败：' + (e instanceof Error ? e.message : String(e)), true);
        if (btn)
            btn.disabled = false;
    }
}
/** 打开设置面板（默认分区「多模型」）；空态按钮与顶栏按钮共用 */
/** 账户分区里的一个密码输入框。 */
function accountPwdField(label, placeholder) {
    const wrap = el('label', 'account-field');
    wrap.appendChild(el('span', 'account-label', label));
    const input = document.createElement('input');
    input.type = 'password';
    input.className = 'account-input';
    input.placeholder = tr(placeholder);
    input.autocomplete = 'new-password';
    wrap.appendChild(input);
    return { wrap, input };
}
/** 设置面板「账户」分区：访问密码状态 + 修改/取消/退出登录 + 重新打开向导。 */
function buildAccountSection() {
    const card = el('div', 'account-card');
    const hasPwd = !!(state === null || state === void 0 ? void 0 : state.settings.hasPassword);
    const head = el('div', 'account-head');
    head.appendChild(el('span', 'account-state ' + (hasPwd ? 'on' : 'off'), hasPwd ? '访问密码：已设置' : '访问密码：未设置（自动登录）'));
    head.appendChild(el('span', 'account-note', hasPwd ? '打开界面需要输入密码' : '本机打开界面直接进入'));
    card.appendChild(head);
    card.appendChild(el('p', 'account-tip', '密码不存明文：服务端用 scrypt 加盐哈希保存（16 字节随机盐 + 64 字节摘要，校验用定长比较）。修改或取消密码只用下面的输入框，与「保存设置」按钮无关。'));
    const grid = el('div', 'account-grid');
    const cur = accountPwdField('当前密码', hasPwd ? '没设过就留空' : '当前没有密码，留空即可');
    const n1 = accountPwdField('新密码', '留空 = 取消密码（恢复自动登录）');
    const n2 = accountPwdField('确认新密码', '再输入一次');
    grid.appendChild(cur.wrap);
    grid.appendChild(n1.wrap);
    grid.appendChild(n2.wrap);
    card.appendChild(grid);
    const hint = el('p', 'account-hint', '');
    card.appendChild(hint);
    // 四个动作并成一行：保存密码 / 取消密码 / 重新打开欢迎向导 / 退出登录
    const actions = el('div', 'account-actions account-actions-main');
    const save = el('button', 'btn primary', '保存密码');
    save.type = 'button';
    const cancel = el('button', 'btn ghost', '取消密码（改为自动登录）');
    cancel.type = 'button';
    const reopen = el('button', 'btn ghost', '重新打开欢迎向导');
    reopen.type = 'button';
    const logout = el('button', 'btn ghost', '退出登录');
    logout.type = 'button';
    actions.appendChild(save);
    actions.appendChild(cancel);
    actions.appendChild(reopen);
    actions.appendChild(logout);
    card.appendChild(actions);
    const setHint = (text, cls) => {
        hint.textContent = text;
        hint.className = 'account-hint' + (cls ? ' ' + cls : '');
    };
    const applyPassword = async (next) => {
        const min = onboardMinLength();
        if (next && next !== n2.input.value) {
            setHint('两次输入的新密码不一致', 'err');
            return;
        }
        if (next && next.length < min) {
            setHint(tf('密码至少 {n} 位', { n: min }), 'err');
            return;
        }
        if (!next && !hasPwd) {
            setHint('当前没有密码，已经是自动登录。', '');
            return;
        }
        save.disabled = true;
        cancel.disabled = true;
        try {
            const r = await api('/api/auth/password', 'POST', {
                current: cur.input.value,
                password: next,
            });
            if (r && r.token)
                setAuthToken(r.token);
            authSnapshot = await fetchAuthSnapshot();
            const on = !!(r && r.passwordSet);
            setHint(next ? '密码已保存：下次打开界面需要输入。' : '已取消密码：恢复自动登录。', 'ok');
            const stateEl = head.querySelector('.account-state');
            if (stateEl) {
                stateEl.className = 'account-state ' + (on ? 'on' : 'off');
                stateEl.textContent = on ? tr('访问密码：已设置') : tr('访问密码：未设置（自动登录）');
            }
            const noteEl = head.querySelector('.account-note');
            if (noteEl)
                noteEl.textContent = on ? tr('打开界面需要输入密码') : tr('本机打开界面直接进入');
            cur.input.value = '';
            n1.input.value = '';
            n2.input.value = '';
            void reloadState();
        }
        catch (e) {
            setHint(e instanceof Error ? e.message : String(e), 'err');
        }
        finally {
            save.disabled = false;
            cancel.disabled = false;
        }
    };
    save.addEventListener('click', () => void applyPassword(n1.input.value));
    cancel.addEventListener('click', () => void applyPassword(''));
    reopen.addEventListener('click', () => {
        closeSettingsOverlay();
        openOnboarding();
    });
    logout.addEventListener('click', () => {
        void (async () => {
            try {
                await api('/api/auth/logout', 'POST', {});
            }
            catch {
                /* 令牌可能已失效，忽略 */
            }
            setAuthToken('');
            location.reload();
        })();
    });
    return card;
}
const FACTOR_LABELS = {
    password: '访问密码',
    passkey: 'Passkey',
    webauthn: '安全密钥',
    totp: '动态口令',
};
function factorLabel(kind) {
    return FACTOR_LABELS[kind] || kind;
}
function fmtFactoryTime(ms) {
    if (!ms)
        return '—';
    try {
        return new Date(ms).toLocaleString();
    }
    catch {
        return '—';
    }
}
/**
 * 设置面板「账户」分区的第二张卡片：登录因子清单 + 添加/删除 + 双重认证开关。
 * 所有操作完成后都重新拉一次 `/api/auth/factors`，保证界面与服务端一致。
 */
function buildFactorsCard() {
    const card = el('div', 'account-card factors-card');
    const head = el('div', 'account-head');
    head.appendChild(el('span', 'account-state', '登录因子'));
    const note = el('span', 'account-note', '正在加载…');
    head.appendChild(note);
    card.appendChild(head);
    card.appendChild(el('p', 'account-tip', tr('密码之外还可以用 Passkey（本机指纹/面容/PIN）、安全密钥（外接硬件密钥）或动态口令（TOTP）登录；' +
        '任选一种作为第一因子，另一种可设为双重认证的第二因子。私钥只留在你的设备或验证器里，服务端只保存公钥。')));
    const body = el('div', 'factors-body');
    card.appendChild(body);
    const totpBox = el('div', 'totp-box');
    card.appendChild(totpBox);
    const hint = el('p', 'account-hint', '');
    card.appendChild(hint);
    const setHint = (text, cls) => {
        hint.textContent = text;
        hint.className = 'account-hint' + (cls ? ' ' + cls : '');
    };
    /** TOTP 第一步：拿密钥与恢复码，展示后等用户输入一次动态码确认。 */
    const startTotpSetup = async () => {
        totpBox.textContent = '';
        try {
            const r = await api('/api/auth/totp/setup', 'POST', {});
            const box = el('div', 'totp-setup');
            box.appendChild(el('p', 'totp-title', '把下面的密钥加到验证器 App（Google Authenticator / 1Password / Authy 等）：'));
            const secretLine = el('div', 'totp-secret');
            secretLine.appendChild(el('code', '', r.secret));
            box.appendChild(secretLine);
            box.appendChild(el('p', 'totp-uri', '也可以直接导入：' + r.uri));
            box.appendChild(el('p', 'totp-title', '恢复码（验证器丢失时用，每个只能用一次，请现在就抄下来）：'));
            const list = el('div', 'totp-code-list');
            for (const c of r.recoveryCodes)
                list.appendChild(el('span', 'totp-code', c));
            box.appendChild(list);
            const row = el('div', 'totp-row');
            const input = document.createElement('input');
            input.className = 'account-input';
            input.type = 'text';
            input.inputMode = 'numeric';
            input.maxLength = 6;
            input.placeholder = tr('输入当前 6 位动态码');
            row.appendChild(input);
            const ok = el('button', 'btn primary', '确认启用');
            ok.type = 'button';
            ok.addEventListener('click', () => {
                void (async () => {
                    ok.disabled = true;
                    try {
                        await api('/api/auth/totp/enable', 'POST', { code: input.value.trim() });
                        setHint('动态口令已启用：下次登录可用 App 里的动态码。', 'ok');
                        totpBox.textContent = '';
                        await refresh();
                    }
                    catch (e) {
                        setHint(e instanceof Error ? e.message : String(e), 'err');
                        ok.disabled = false;
                    }
                })();
            });
            const cancel = el('button', 'btn ghost', '取消');
            cancel.type = 'button';
            cancel.addEventListener('click', () => { totpBox.textContent = ''; });
            row.appendChild(ok);
            row.appendChild(cancel);
            box.appendChild(row);
            totpBox.appendChild(box);
        }
        catch (e) {
            setHint('生成动态口令密钥失败：' + (e instanceof Error ? e.message : String(e)), 'err');
        }
    };
    /** 用浏览器认证器注册一枚新凭据。 */
    const addCredential = async (kind) => {
        setHint(kind === 'passkey'
            ? '正在等待认证器…请在系统弹窗里完成指纹/面容/PIN 验证。'
            : '请插入安全密钥并触摸它完成验证…', '');
        const r = await webauthnRegister(kind, factorLabel(kind));
        if (!r.ok) {
            setHint(r.error || '注册失败', 'err');
            return;
        }
        setHint(factorLabel(kind) + ' 已添加。', 'ok');
        await refresh();
    };
    /** 保存双重认证设置（第二因子必须已配置）。 */
    const saveTwoFactor = async (enabled, second) => {
        try {
            await api('/api/auth/2fa', 'POST', { enabled, second });
            setHint(enabled
                ? '双重认证已开启：登录时需要两步（第一因子 + ' + factorLabel(second) + '）。'
                : '双重认证已关闭：单因子即可登录。', 'ok');
            await refresh();
        }
        catch (e) {
            setHint(e instanceof Error ? e.message : String(e), 'err');
        }
    };
    /** 拉取因子状态并重绘卡片内容。 */
    async function refresh() {
        body.textContent = '';
        let f;
        try {
            f = await api('/api/auth/factors');
        }
        catch (e) {
            note.textContent = tr('读取失败');
            setHint('读取登录因子失败：' + (e instanceof Error ? e.message : String(e)), 'err');
            return;
        }
        note.textContent = f.twoFactor.enabled
            ? tf('双重认证已开启（第二因子：{f}）', { f: tr(factorLabel(f.twoFactor.second)) })
            : tr('双重认证未开启（单因子登录）');
        const pk = f.passkeys.filter((c) => c.kind === 'passkey');
        const sk = f.passkeys.filter((c) => c.kind === 'webauthn');
        const chips = el('div', 'factor-chips');
        const chip = (text, on) => el('span', 'factor-chip ' + (on ? 'on' : 'off'), text);
        chips.appendChild(chip(f.password ? tr('访问密码：已设置') : tr('访问密码：未设置'), f.password));
        chips.appendChild(chip(tf('Passkey {n} 个', { n: pk.length }), pk.length > 0));
        chips.appendChild(chip(tf('安全密钥 {n} 个', { n: sk.length }), sk.length > 0));
        chips.appendChild(chip(f.totp.enabled ? tr('动态口令：已启用') : tr('动态口令：未启用'), f.totp.enabled));
        body.appendChild(chips);
        // 当前访问地址若是 IP（或非 https 且非 localhost），浏览器根本不允许 WebAuthn：
        // 提前说明并给出可点的等价地址，免得用户点按钮只看到英文 SecurityError。
        const blocked = webAuthnBlockedNotice();
        if (blocked)
            body.appendChild(blocked);
        if (f.passkeys.length > 0) {
            const list = el('div', 'factor-list');
            for (const c of f.passkeys) {
                const row = el('div', 'factor-row');
                row.appendChild(el('span', 'factor-kind', factorLabel(c.kind)));
                row.appendChild(el('span', 'factor-label', c.label));
                row.appendChild(el('span', 'factor-time', '创建 ' + fmtFactoryTime(c.createdAt) + (c.lastUsedAt ? ' · 最近使用 ' + fmtFactoryTime(c.lastUsedAt) : '')));
                const del = el('button', 'btn ghost factor-del', '删除');
                del.type = 'button';
                del.addEventListener('click', () => {
                    void (async () => {
                        if (!window.confirm(tf('删除「{label}」？删除后无法再用它登录。', { label: c.label })))
                            return;
                        try {
                            await api('/api/auth/factors/remove', 'POST', { id: c.id });
                            setHint('已删除「' + c.label + '」。', 'ok');
                            await refresh();
                        }
                        catch (e) {
                            setHint(e instanceof Error ? e.message : String(e), 'err');
                        }
                    })();
                });
                row.appendChild(del);
                list.appendChild(row);
            }
            body.appendChild(list);
        }
        const actions = el('div', 'account-actions');
        const addPk = el('button', 'btn', '+ Passkey');
        addPk.type = 'button';
        addPk.addEventListener('click', () => void addCredential('passkey'));
        const addSk = el('button', 'btn', '+ 安全密钥');
        addSk.type = 'button';
        addSk.addEventListener('click', () => void addCredential('webauthn'));
        const addTotp = el('button', 'btn', f.totp.enabled ? '重新生成动态口令' : '+ 动态口令');
        addTotp.type = 'button';
        addTotp.addEventListener('click', () => void startTotpSetup());
        actions.appendChild(addPk);
        actions.appendChild(addSk);
        actions.appendChild(addTotp);
        if (!webauthnEnvIssue().ok) {
            addPk.disabled = true;
            addSk.disabled = true;
            addPk.title = tr('当前访问地址不支持 WebAuthn（IP 地址不能作为 rp.id）');
            addSk.title = tr('当前访问地址不支持 WebAuthn（IP 地址不能作为 rp.id）');
        }
        if (f.totp.enabled) {
            const offTotp = el('button', 'btn ghost', '停用动态口令');
            offTotp.type = 'button';
            offTotp.addEventListener('click', () => {
                void (async () => {
                    if (!window.confirm(tr('停用动态口令？停用后无法再用它作为第一因子或第二因子。')))
                        return;
                    try {
                        await api('/api/auth/totp/disable', 'POST', {});
                        setHint('动态口令已停用。', 'ok');
                        await refresh();
                    }
                    catch (e) {
                        setHint(e instanceof Error ? e.message : String(e), 'err');
                    }
                })();
            });
            actions.appendChild(offTotp);
        }
        body.appendChild(actions);
        // 双重认证：勾选框 + 第二因子下拉
        const tfa = el('div', 'factor-2fa');
        tfa.appendChild(el('p', 'factor-2fa-title', '双重认证'));
        const line = el('div', 'factor-2fa-line');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.id = 'tfaEnabled';
        check.checked = f.twoFactor.enabled;
        const checkLabel = el('label', 'factor-2fa-check');
        checkLabel.htmlFor = 'tfaEnabled';
        checkLabel.appendChild(check);
        checkLabel.appendChild(el('span', '', '开启双重认证：登录时需要两步验证'));
        line.appendChild(checkLabel);
        const sel = document.createElement('select');
        sel.className = 'account-input factor-2fa-select';
        if (f.secondFactors.length === 0) {
            const o = document.createElement('option');
            o.value = '';
            o.textContent = tr('（还没有可用的第二因子）');
            sel.appendChild(o);
            sel.disabled = true;
            check.disabled = true;
        }
        else {
            for (const k of f.secondFactors) {
                const o = document.createElement('option');
                o.value = k;
                o.textContent = factorLabel(k);
                sel.appendChild(o);
            }
            sel.value = f.twoFactor.enabled && f.secondFactors.indexOf(f.twoFactor.second) >= 0
                ? f.twoFactor.second
                : f.secondFactors[0];
        }
        line.appendChild(sel);
        tfa.appendChild(line);
        tfa.appendChild(el('p', 'account-hint', f.secondFactors.length === 0
            ? '先添加一种验证方式（Passkey / 安全密钥 / 动态口令）才能开启双重认证。'
            : '第二因子必须与登录时使用的第一因子不同；两者都通过才发放令牌。'));
        const saveTfa = el('button', 'btn primary', '保存双重认证设置');
        saveTfa.type = 'button';
        saveTfa.disabled = f.secondFactors.length === 0;
        saveTfa.addEventListener('click', () => {
            void (async () => {
                saveTfa.disabled = true;
                await saveTwoFactor(check.checked, sel.value);
                saveTfa.disabled = false;
            })();
        });
        const tfaActions = el('div', 'account-actions');
        tfaActions.appendChild(saveTfa);
        tfa.appendChild(tfaActions);
        body.appendChild(tfa);
    }
    void refresh();
    return card;
}
/** 手机壳里的设置面板是全屏的，会盖住原生浮层按钮：通知原生临时隐藏/恢复，避免误触关闭键 */
function notifyNativeOverlay(open) {
    const bridge = window.CAOverlay;
    if (!bridge || typeof bridge.setOpen !== 'function')
        return;
    try {
        bridge.setOpen(open);
    }
    catch {
        /* 原生桥异常不影响网页本身 */
    }
}
/** 关闭设置面板的统一出口（顺带恢复原生浮层按钮） */
function closeSettingsOverlay() {
    $('settingsOverlay').classList.add('hidden');
    notifyNativeOverlay(false);
}
function openSettings(openSection) {
    syncModelDrafts();
    // 从某个分区直接进入（例如输入框旁的场景 pill）：手机上直接落到该分区正文
    if (openSection) {
        activeSection = openSection;
        settingsView = 'detail';
    }
    else {
        settingsView = 'list';
    }
    buildSettings();
    $('settingsOverlay').classList.remove('hidden');
    notifyNativeOverlay(true);
}
function collectSettings() {
    const patch = {};
    for (const section of SECTIONS) {
        for (const f of section.fields) {
            const input = document.getElementById('f_' + f.key);
            if (!input)
                continue;
            if (f.type === 'checkbox') {
                patch[f.key] = input.checked;
            }
            else if (f.secret) {
                const v = input.value.trim();
                if (v)
                    patch[f.key] = v;
            }
            else if (f.type === 'number') {
                const n = Number(input.value);
                if (Number.isFinite(n))
                    patch[f.key] = n;
            }
            else {
                patch[f.key] = input.value;
            }
        }
    }
    const models = collectModelProfiles();
    if (models)
        Object.assign(patch, models);
    return patch;
}
// ---------------------------------------------------------------- 会话
function timeAgo(ms) {
    const diff = Date.now() - ms;
    if (diff < 60000)
        return tr('刚刚');
    if (diff < 3600000)
        return tf('{n} 分钟前', { n: Math.floor(diff / 60000) });
    if (diff < 86400000)
        return tf('{n} 小时前', { n: Math.floor(diff / 3600000) });
    const d = new Date(ms);
    return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function renderSessions() {
    var _a;
    const host = $('sessionList');
    if (!state)
        return;
    host.innerHTML = '';
    // 子会话按 parentId 归到各自的主会话下面，渲染成二级子项
    const byParent = new Map();
    for (const s of state.sessions) {
        if (!s.parentId)
            continue;
        const arr = byParent.get(s.parentId);
        if (arr)
            arr.push(s);
        else
            byParent.set(s.parentId, [s]);
    }
    const paint = (s, sub) => {
        const item = el('div', 'session-item' + (sub ? ' sub' : '') + (s.id === sessionId ? ' active' : ''));
        item.dataset.id = s.id;
        if (s.parentId)
            item.dataset.parent = s.parentId;
        const title = el('div', 'session-title');
        if (sub)
            title.appendChild(el('span', 'session-branch', '↳'));
        if (s.running)
            title.appendChild(el('span', 'session-dot'));
        title.appendChild(document.createTextNode(s.title === '默认会话' ? tr('默认会话') : s.title));
        if (sub)
            item.title = tr('子会话（父会话 ') + s.parentId + '）';
        const meta = el('div', 'session-meta');
        meta.appendChild(el('span', '', timeAgo(s.updatedAt)));
        meta.appendChild(el('span', '', tf('{n} 字符', { n: s.recordLength })));
        const actions = el('div', 'session-actions');
        const rename = el('button', '', '\u270E');
        rename.title = tr('重命名');
        rename.addEventListener('click', (ev) => {
            ev.stopPropagation();
            void renameSession(s.id, s.title);
        });
        const del = el('button', 'del', '\u00D7');
        del.title = tr('删除会话');
        del.addEventListener('click', (ev) => {
            ev.stopPropagation();
            void deleteSession(s.id, s.title);
        });
        actions.appendChild(rename);
        actions.appendChild(del);
        item.appendChild(title);
        item.appendChild(meta);
        item.appendChild(actions);
        item.addEventListener('click', () => void switchSession(s.id));
        host.appendChild(item);
    };
    const drawn = new Set();
    for (const s of state.sessions) {
        if (s.parentId)
            continue;
        paint(s, false);
        drawn.add(s.id);
        for (const c of (_a = byParent.get(s.id)) !== null && _a !== void 0 ? _a : []) {
            paint(c, true);
            drawn.add(c.id);
        }
    }
    // 父会话不在列表里的孤儿（父会话被删）也要显示，避免子会话凭空消失
    for (const s of state.sessions) {
        if (!s.parentId || drawn.has(s.id))
            continue;
        paint(s, true);
    }
}
async function switchSession(id) {
    if (!id || id === sessionId)
        return;
    tts.stop();
    resetSpeakButtons();
    sessionId = id;
    localStorage.setItem('continuousagent.session', id);
    itemEls.clear();
    try {
        await reloadState(id);
    }
    catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
    }
}
async function newSession() {
    try {
        const data = await api('/api/sessions', 'POST', {});
        sessionId = data.state.session.id;
        localStorage.setItem('continuousagent.session', sessionId);
        itemEls.clear();
        await reloadState(sessionId);
        toast('已新建会话，任务结束时会自动命名（也可在侧栏手动重命名）');
    }
    catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
    }
}
async function renameSession(id, current) {
    const title = window.prompt('重命名会话', current);
    if (title === null)
        return;
    try {
        await api('/api/sessions/' + encodeURIComponent(id) + '/rename', 'POST', { title });
        await reloadState(sessionId);
    }
    catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
    }
}
async function deleteSession(id, title) {
    if (!window.confirm(tf('删除会话「{title}」？\n其工作记录与笔记会移入工作空间 .trash（7 天内可恢复）。', { title })))
        return;
    try {
        const data = await api('/api/sessions/' + encodeURIComponent(id) + '/delete', 'POST');
        if (sessionId === id) {
            sessionId = data.state.session.id;
            localStorage.setItem('continuousagent.session', sessionId);
            itemEls.clear();
        }
        await reloadState(sessionId);
        toast('会话已删除');
    }
    catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
    }
}
// ---------------------------------------------------------------- 历史检索
/** 搜索请求序号：只渲染最后一次请求的结果，避免慢响应覆盖新结果。 */
let searchSeq = 0;
let searchTimer;
/** 把命中片段按关键词切成 <mark>（用文本节点拼接，不拼 HTML，天然免疫注入）。 */
function highlightSnippet(snippet, terms) {
    const box = el('span', 'search-snippet');
    const lower = snippet.toLowerCase();
    const ranges = [];
    for (const t of terms) {
        const term = t.toLowerCase();
        if (!term)
            continue;
        let from = 0;
        while (from <= lower.length) {
            const at = lower.indexOf(term, from);
            if (at < 0)
                break;
            ranges.push([at, at + term.length]);
            from = at + Math.max(1, term.length);
        }
    }
    if (ranges.length === 0) {
        box.textContent = snippet;
        return box;
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of ranges) {
        const last = merged[merged.length - 1];
        if (last && r[0] <= last[1])
            last[1] = Math.max(last[1], r[1]);
        else
            merged.push([r[0], r[1]]);
    }
    let cursor = 0;
    for (const [start, end] of merged) {
        if (start > cursor)
            box.appendChild(document.createTextNode(snippet.slice(cursor, start)));
        box.appendChild(el('mark', '', snippet.slice(start, end)));
        cursor = end;
    }
    if (cursor < snippet.length)
        box.appendChild(document.createTextNode(snippet.slice(cursor)));
    return box;
}
/** 命中来源的中文标签。 */
function hitKindLabel(kind) {
    switch (kind) {
        case 'session-title': return tr('标题');
        case 'user': return tr('我');
        case 'assistant': return tr('回复');
        case 'system': return tr('系统');
        case 'thinking': return tr('思考');
        case 'tool': return tr('工具');
        case 'record': return tr('记录');
        case 'notes': return tr('笔记');
        default: return kind;
    }
}
/** 跳到命中所属会话，并把命中条目滚到中间闪一下（记录/笔记/标题命中只切会话）。 */
async function jumpToHit(targetSession, itemId) {
    try {
        if (targetSession && targetSession !== sessionId)
            await switchSession(targetSession);
    }
    catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
        return;
    }
    if (!itemId)
        return;
    const node = itemEls.get(itemId);
    if (!node) {
        toast('该条消息已不在当前时间线（可能已被裁剪），已切换到会话', true);
        return;
    }
    node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    node.classList.remove('hit-flash');
    // 重排一次，让同一节点连续点击时动画能重新播放
    void node.offsetWidth;
    node.classList.add('hit-flash');
    window.setTimeout(() => node.classList.remove('hit-flash'), 2400);
}
/** 渲染检索结果；搜索框清空时恢复会话列表（两个容器互斥显示）。 */
function renderSearchResults(report, query) {
    const host = $('searchResults');
    const list = $('sessionList');
    host.innerHTML = '';
    host.classList.remove('hidden');
    list.classList.add('hidden');
    if (report.groups.length === 0) {
        host.appendChild(el('div', 'search-head', tf('「{q}」没有命中', { q: query })));
        const hint = el('div', 'search-empty', tf('已扫描 {n} 个会话。', { n: report.scanned }) +
            (report.scope === 'chat' ? tr('把右上角范围切到「全部」可以连工具输出与工作记录/笔记一起搜。') : tr('换个关键词试试。')));
        host.appendChild(hint);
        return;
    }
    host.appendChild(el('div', 'search-head', tf('命中 {n} 个会话 · {m} 条', { n: report.groups.length, m: report.totalHits }) +
        (report.truncated ? tr('（已截断）') : '')));
    for (const g of report.groups) {
        const box = el('div', 'search-group' + (g.sessionId === sessionId ? ' active' : ''));
        const head = el('div', 'search-group-head');
        head.appendChild(el('span', 'search-group-title', g.title)).title = g.title;
        head.appendChild(el('span', 'search-group-count', tf('{n} 条', { n: g.hitCount })));
        head.title = tr('切换到会话「') + g.title + '」';
        head.addEventListener('click', () => void jumpToHit(g.sessionId, ''));
        box.appendChild(head);
        for (const hit of g.hits) {
            const row = el('div', 'search-hit');
            const kind = hitKindLabel(hit.kind);
            row.appendChild(el('span', 'search-hit-kind', hit.time ? kind + ' ' + hit.time : kind));
            row.appendChild(highlightSnippet(hit.snippet, report.terms));
            row.title = hit.itemId ? tr('跳转并定位到这条消息') : tr('切换到该会话');
            row.addEventListener('click', () => void jumpToHit(g.sessionId, hit.itemId));
            box.appendChild(row);
        }
        if (g.hitCount > g.hits.length) {
            box.appendChild(el('div', 'search-more', tf('另有 {n} 条命中未列出', { n: g.hitCount - g.hits.length })));
        }
        host.appendChild(box);
    }
}
/** 清空检索：恢复会话列表。 */
function clearSearch() {
    searchSeq++;
    window.clearTimeout(searchTimer);
    $('sessionSearch').value = '';
    const host = $('searchResults');
    host.innerHTML = '';
    host.classList.add('hidden');
    $('sessionList').classList.remove('hidden');
}
async function runSearch() {
    const box = $('sessionSearch');
    const query = box.value.trim();
    if (!query) {
        clearSearch();
        return;
    }
    const scope = $('searchScope').value === 'all' ? 'all' : 'chat';
    const seq = ++searchSeq;
    try {
        const report = await api('/api/sessions/search?q=' + encodeURIComponent(query) + '&scope=' + scope);
        if (seq !== searchSeq)
            return; // 期间又输入了新内容，丢弃这次结果
        renderSearchResults(report, query);
    }
    catch (e) {
        if (seq !== searchSeq)
            return;
        const msg = e instanceof Error ? e.message : String(e);
        const host = $('searchResults');
        host.innerHTML = '';
        host.classList.remove('hidden');
        $('sessionList').classList.add('hidden');
        // 改了代码但服务端没重启时该路由还不存在：直接说清原因，别让用户看到裸的 HTTP 404
        if (/^\s*HTTP 404\s*$|not found/i.test(msg)) {
            host.appendChild(el('div', 'search-empty', '历史搜索要重启服务后才可用：当前服务进程还是旧版本，接口尚未注册；输入内容已保留。'));
            return;
        }
        host.appendChild(el('div', 'search-empty', '搜索失败：' + msg));
    }
}
// ---------------------------------------------------------------- 状态加载
/** 应用界面主题：写到 <html data-theme>，并镜像到 localStorage（首屏内联脚本据此防闪）。 */
function applyTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
        localStorage.setItem('continuousagent.theme', next);
    }
    catch {
        /* 隐私模式下 localStorage 可能不可写，忽略即可 */
    }
}
async function reloadState(id) {
    const target = id || sessionId;
    const fresh = await api('/api/state' + (target ? '?session=' + encodeURIComponent(target) : ''));
    const first = state === null;
    const switched = !!state && state.session.id !== fresh.session.id;
    state = fresh;
    applyTheme(fresh.settings.theme);
    // 界面语言：先定语言再渲染，避免用旧语言画一遍再被重绘（首屏会闪一下）
    setLang(fresh.settings.language);
    applyDocumentLang();
    applyStaticTexts();
    applyAndroidPlaceholder();
    sessionId = fresh.session.id;
    localStorage.setItem('continuousagent.session', sessionId);
    renderSessions();
    applyStatus();
    applyTarget();
    renderTimeline(fresh.timeline, true);
    if (switched || first)
        timelineEl().scrollTop = timelineEl().scrollHeight;
    const effort = document.getElementById('effortSelect');
    if (effort)
        effort.value = fresh.settings.reasoningEffort || 'auto';
    renderModelSelect();
    renderGrants();
    renderNativeBanner(fresh.nativeAvailable, fresh.nativeDetail);
    renderDoc();
}
// ---------------------------------------------------------------- 安卓主界面重排
/**
 * 安卓 App 里的主界面布局与桌面不同（只在这里调 DOM，桌面分支一行不动）：
 *  · 状态「空闲」挪到品牌名右侧（第一行）
 *  · 顶部 token/价格（#usage）挪出右侧按钮组，顶部单独一行靠左
 *  · 底部 token/价格（#tokenMeter）整条隐藏，只保留顶部那一份
 *  · 「场景」挪到「重置」所在按钮行的最左（视觉上左、右侧仍是重置/中断/开始）
 *  · 页面里的「⚙ 设置」文字按钮隐掉，改由原生浮层的齿轮按钮承担（同一份 openSettings）
 *  · 输入框提示换成更短的一句：手机软键盘没有 Shift，「Enter 发送 / Shift+Enter 换行」放上去只会误导
 */
/**
 * 安卓专属的输入框提示：桌面那句带 Enter/Shift+Enter，手机软键盘没有这些键，写上去只会误导。
 *
 * 为什么单独成函数：`applyStaticTexts()` 会按 `data-i18n-placeholder` 把提示重置回桌面文案，
 * 而它每次 `reloadState()` 与每次切换语言都会跑一遍 —— 启动时设一次会被重置，必须在它之后再应用。
 */
function applyAndroidPlaceholder() {
    if (!IS_ANDROID_UI)
        return;
    const box = document.getElementById('prompt');
    if (box)
        box.placeholder = tr('描述任务，例如：修好 lint 报错');
}
function applyAndroidMainLayout() {
    if (!IS_ANDROID_UI)
        return;
    document.documentElement.classList.add('android-main');
    // 1) 状态 chip → 品牌行尾部（ContinuousAgent 右侧）
    const brand = document.querySelector('.brand');
    const statusChip = document.getElementById('statusChip');
    if (brand && statusChip)
        brand.appendChild(statusChip);
    // 2) 顶部用量靠左：不动 DOM（它是 .top-right 的第一个子项），靠 CSS 让 .top-right 整行左对齐
    // 3) 底部用量整条隐藏（顶部那份还在）
    const meter = document.getElementById('tokenMeter');
    if (meter)
        meter.classList.add('hidden');
    // 4) 场景 → 按钮行最左。窄屏靠 .spacer（flex-basis:100%）换行，「重置」那一行从这里开始，
    //    所以插到 spacer 之后、resetBtn 之前，才落在「重置」这一行的行首。
    const actions = document.querySelector('.composer-actions');
    const scene = document.getElementById('sceneMode');
    if (actions && scene) {
        const spacer = actions.querySelector('.spacer');
        const anchor = spacer && spacer.nextSibling ? spacer.nextSibling : actions.firstChild;
        actions.insertBefore(scene, anchor);
    }
    // 5) 设置入口交给原生齿轮按钮
    const settingsBtn = document.getElementById('settingsBtn');
    if (settingsBtn)
        settingsBtn.classList.add('hidden');
    window.__caOpenSettings = () => openSettings();
    // 6) 输入框提示：交给 applyAndroidPlaceholder()，它可重复调用（i18n 重绘会把提示重置回桌面文案）
    applyAndroidPlaceholder();
    // 7) 输入框获得焦点或被点击：若当前默认输入法是本 App 的隐形输入法（它没有键盘 UI，用户打不了字），
    //    请原生弹一次系统输入法选择器，让用户点一下就切回系统键盘；已是系统键盘时原生什么都不做。
    //    只监听 focus 不够：输入框保持聚焦时再次点击不会再触发 focus（实测点完仍 active=prompt），
    //    所以 pointerdown 也要上报一次；原生侧有 3s 去抖，重复上报不会反复弹窗。
    const promptEl = document.getElementById('prompt');
    if (promptEl && promptEl.dataset.caFocusBound !== '1') {
        promptEl.dataset.caFocusBound = '1';
        const notifyNativeImeFocus = () => {
            const bridge = window.CAOverlay;
            if (!bridge || typeof bridge.inputFocused !== 'function')
                return;
            try {
                bridge.inputFocused();
            }
            catch {
                /* 原生桥异常不影响输入本身 */
            }
        };
        promptEl.addEventListener('focus', notifyNativeImeFocus);
        promptEl.addEventListener('pointerdown', notifyNativeImeFocus);
    }
}
// ---------------------------------------------------------------- 交互绑定
function bind() {
    $('refreshWindows').addEventListener('click', () => void refreshWindows());
    $('newSession').addEventListener('click', () => void newSession());
    // ---- 历史检索 ----
    const searchBox = $('sessionSearch');
    searchBox.addEventListener('input', () => {
        window.clearTimeout(searchTimer);
        // 空输入立刻恢复列表；有内容则防抖 220ms 再发请求，避免逐字符打服务端
        if (!searchBox.value.trim()) {
            clearSearch();
            return;
        }
        searchTimer = window.setTimeout(() => void runSearch(), 220);
    });
    searchBox.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
            ev.preventDefault();
            clearSearch();
            searchBox.blur();
        }
        else if (ev.key === 'Enter') {
            ev.preventDefault();
            window.clearTimeout(searchTimer);
            void runSearch();
        }
    });
    $('searchScope').addEventListener('change', () => {
        if (searchBox.value.trim())
            void runSearch();
    });
    $('clearWindow').addEventListener('click', async () => {
        try {
            await api('/api/window/clear', 'POST', { sessionId });
            if (state)
                state.target = null;
            applyTarget();
            toast('已清除目标窗口');
        }
        catch (e) {
            toast(e instanceof Error ? e.message : String(e), true);
        }
    });
    $('windowSelect').addEventListener('change', async (e) => {
        var _a;
        const value = e.target.value;
        if (!value)
            return;
        try {
            const data = await api('/api/window/select', 'POST', { pid: Number(value), sessionId });
            if (state)
                state.target = data.state.target;
            applyTarget();
            toast('已选择目标: ' + (((_a = data.state.target) === null || _a === void 0 ? void 0 : _a.processName) || value));
        }
        catch (err) {
            toast(err instanceof Error ? err.message : String(err), true);
        }
    });
    document.querySelectorAll('.tab').forEach((tab) => {
        tab.addEventListener('click', () => setDocTab(tab.dataset.tab === 'notes' ? 'notes' : 'record'));
    });
    $('startBtn').addEventListener('click', () => void start());
    $('stopBtn').addEventListener('click', () => void stop());
    $('resetBtn').addEventListener('click', () => void reset());
    $('prompt').addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void start();
        }
    });
    const effortSelect = $('effortSelect');
    effortSelect.addEventListener('change', async () => {
        const value = effortSelect.value;
        try {
            await api('/api/settings', 'POST', { reasoningEffort: value });
            if (state)
                state.settings.reasoningEffort = value;
            toast('思考强度已设为 ' + value);
        }
        catch (err) {
            toast(err instanceof Error ? err.message : String(err), true);
        }
    });
    const modelSelect = $('modelSelect');
    modelSelect.addEventListener('change', async () => {
        const wanted = modelSelect.value;
        modelSelect.disabled = true;
        try {
            // 会话级：带上 sessionId 只改本对话的模型，其它对话各自的模型不受影响
            const r = await api('/api/model/select', 'POST', {
                id: wanted,
                sessionId,
            });
            state = r.state;
            renderModelSelect();
            toast(wanted ? '已切换本对话的模型：' + r.model + '（下一轮生效）' : '本对话已回到默认模型：' + r.model);
        }
        catch (err) {
            // 失败时把下拉拨回服务端当前值，避免界面显示成功但实际没切换
            renderModelSelect();
            toast(err instanceof Error ? err.message : String(err), true);
        }
        finally {
            modelSelect.disabled = false;
        }
    });
    const fileInput = $('fileInput');
    $('attachBtn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
        if (fileInput.files)
            void addFiles(fileInput.files);
        fileInput.value = '';
    });
    const composer = document.querySelector('.composer');
    if (composer) {
        composer.addEventListener('dragover', (e) => {
            e.preventDefault();
            composer.classList.add('drag-over');
        });
        composer.addEventListener('dragleave', () => composer.classList.remove('drag-over'));
        composer.addEventListener('drop', (e) => {
            e.preventDefault();
            composer.classList.remove('drag-over');
            if (e.dataTransfer && e.dataTransfer.files.length > 0)
                void addFiles(e.dataTransfer.files);
        });
        document.addEventListener('paste', (e) => {
            var _a;
            const items = (_a = e.clipboardData) === null || _a === void 0 ? void 0 : _a.items;
            if (!items)
                return;
            const files = [];
            for (const item of items) {
                if (item.kind === 'file') {
                    const f = item.getAsFile();
                    if (f)
                        files.push(f);
                }
            }
            if (files.length > 0 && document.activeElement === $('prompt')) {
                e.preventDefault();
                void addFiles(files);
            }
        });
    }
    $('settingsBtn').addEventListener('click', () => openSettings());
    $('sceneMode').addEventListener('click', () => openSettings('scene'));
    $('settingsHelp').addEventListener('click', () => openHelp());
    $('helpOverlay').addEventListener('click', (e) => {
        if (e.target === $('helpOverlay'))
            closeHelp();
    });
    watchHelpNotes();
    $('closeSettings').addEventListener('click', () => {
        closeHelp();
        closeSettingsOverlay();
    });
    const settingsBack = document.getElementById('settingsBack');
    if (settingsBack) {
        settingsBack.addEventListener('click', () => {
            settingsView = 'list';
            buildSettings();
        });
    }
    // 窗口尺寸变化（拖窄浏览器 / 手机横竖屏）：在「双栏」与「分层列表」之间切换
    window.addEventListener('resize', () => {
        if ($('settingsOverlay').classList.contains('hidden'))
            return;
        if (settingsLayered() !== settingsLayeredCache)
            buildSettings();
    });
    $('settingsOverlay').addEventListener('click', (e) => {
        if (e.target === $('settingsOverlay')) {
            closeHelp();
            closeSettingsOverlay();
        }
    });
    $('saveSettings').addEventListener('click', async () => {
        try {
            const patch = collectSettings();
            const data = await api('/api/settings', 'POST', patch);
            state = data.state;
            syncModelDrafts();
            applyTheme(data.state.settings.theme);
            applyStatus();
            applyTarget();
            const effort = document.getElementById('effortSelect');
            if (effort)
                effort.value = state.settings.reasoningEffort || 'auto';
            renderModelSelect();
            buildSettings();
            renderDoc();
            // RP ID / 允许来源改完立刻刷新 WebAuthn 环境：预检文案与按钮禁用态随之更新，不必刷新页面
            authSnapshot = await fetchAuthSnapshot();
            applyStatus();
            toast('设置已保存');
        }
        catch (e) {
            toast(e instanceof Error ? e.message : String(e), true);
        }
    });
    // 桌面底栏的静态按钮；手机端它被隐藏，动作由「多模型」分区内的 #testConnectionInline 触发
    $('testConnection').addEventListener('click', () => void runConnectionTest());
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            // 说明窗口压在设置面板之上，Esc 先关它
            if (helpOpen()) {
                closeHelp();
            }
            else if (settingsLayered() && settingsView === 'detail' && !$('settingsOverlay').classList.contains('hidden')) {
                // 手机上正文层先退回分区列表，再按一次才关闭面板
                settingsView = 'list';
                buildSettings();
            }
            else {
                closeSettingsOverlay();
            }
        }
        if (e.key === 'F12' || (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'x')) {
            // 页面内中断快捷键（浏览器无法注册全局热键）
            e.preventDefault();
            void stop();
        }
    });
}
// ---------------------------------------------------------------- 附件
const TEXT_EXTS = ['txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'ts', 'tsx', 'js', 'jsx', 'css', 'html',
    'xml', 'csv', 'log', 'py', 'cs', 'cpp', 'h', 'ini', 'toml', 'sql', 'ps1', 'sh'];
function isTextFile(file) {
    if (file.type.startsWith('text/'))
        return true;
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    return TEXT_EXTS.includes(ext);
}
function renderAttachments() {
    const host = $('attachList');
    host.innerHTML = '';
    if (pendingAttachments.length === 0) {
        host.classList.add('hidden');
        return;
    }
    host.classList.remove('hidden');
    pendingAttachments.forEach((a, index) => {
        const chip = el('span', 'att-chip pending');
        chip.appendChild(document.createTextNode((a.kind === 'image' ? '\u{1F5BC} ' : '\u{1F4C4} ') + a.name));
        const size = el('span', 'att-size', fmtBytes(a.size));
        chip.appendChild(size);
        const remove = el('button', 'att-remove', '\u00D7');
        remove.type = 'button';
        remove.title = tr('移除附件');
        remove.addEventListener('click', () => {
            pendingAttachments.splice(index, 1);
            renderAttachments();
        });
        chip.appendChild(remove);
        host.appendChild(chip);
    });
    host.appendChild(el('span', 'att-hint', tf('{n} / {max} · 图片会作为图像发送，文本会拼进提示词', { n: pendingAttachments.length, max: MAX_ATTACHMENTS })));
}
async function addFiles(files) {
    const list = Array.from(files);
    for (const file of list) {
        if (pendingAttachments.length >= MAX_ATTACHMENTS) {
            toast('最多只能添加 ' + MAX_ATTACHMENTS + ' 个附件', true);
            break;
        }
        if (file.size > MAX_ATTACH_BYTES) {
            toast('附件过大（上限 6MB）：' + file.name, true);
            continue;
        }
        const mime = file.type || 'application/octet-stream';
        try {
            if (mime.startsWith('image/')) {
                const dataUrl = await readAsDataUrl(file);
                pendingAttachments.push({ name: file.name, mime, size: file.size, kind: 'image', dataUrl });
            }
            else if (isTextFile(file)) {
                const text = (await readAsText(file)).slice(0, 60000);
                pendingAttachments.push({ name: file.name, mime: mime === 'application/octet-stream' ? 'text/plain' : mime, size: file.size, kind: 'text', text });
            }
            else {
                toast('暂不支持该类型：' + file.name + '（仅图片与文本）', true);
            }
        }
        catch (err) {
            toast('读取失败: ' + file.name, true);
        }
    }
    renderAttachments();
}
function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}
function readAsText(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(file);
    });
}
async function start() {
    const box = $('prompt');
    const prompt = box.value.trim();
    if (!prompt && pendingAttachments.length === 0) {
        toast('请先描述任务', true);
        return;
    }
    const attachments = pendingAttachments.map((a) => ({ ...a }));
    if (!prompt) {
        toast('请先描述要让 ContinuousAgent 做什么', true);
        return;
    }
    // 正在跑：插入消息（不打断当前轮，下一轮请求带上）而不是开新任务
    const inserting = !!(state === null || state === void 0 ? void 0 : state.status.running);
    try {
        await api(inserting ? '/api/agent/message' : '/api/agent/start', 'POST', { prompt, sessionId, attachments });
        box.value = '';
        pendingAttachments = [];
        renderAttachments();
        if (inserting)
            toast('已插入消息，将在下一轮请求生效');
    }
    catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // 服务端进程还是旧版本（改了代码但没重启）：该路由还不存在，直接说清原因，别让用户看到裸的 404
        if (inserting && /^\s*HTTP 404\s*$|not found/i.test(msg)) {
            toast('服务端尚未重启，「插入消息」要重启服务后才可用（输入内容已保留）', true);
            return;
        }
        // 服务端说「没在运行」时（状态刚变更的竞态），退化成正常开始任务
        if (inserting && /没有运行|无法插入/.test(msg)) {
            try {
                await api('/api/agent/start', 'POST', { prompt, sessionId, attachments });
                box.value = '';
                pendingAttachments = [];
                renderAttachments();
                return;
            }
            catch (e2) {
                toast(e2 instanceof Error ? e2.message : String(e2), true);
                return;
            }
        }
        toast(msg, true);
    }
}
async function stop() {
    try {
        await api('/api/agent/stop', 'POST', { sessionId });
        tts.stop();
    }
    catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
    }
}
async function reset() {
    try {
        await api('/api/agent/reset', 'POST', { sessionId });
        tts.stop();
        itemEls.clear();
        if (state)
            state.timeline = [];
        renderTimeline([]);
        toast('已重置对话');
    }
    catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
    }
}
/* ---------------------------------------------------------------- 三栏宽度拖拽（会话列表 / 对话 / 工作记录） */
const LAYOUT_KEY = 'continuousagent.layout';
const LAYOUT_SPLIT = 14;
const LAYOUT_DEFAULTS = { sessions: 216, side: 380 };
const LAYOUT_MIN = { sessions: 150, side: 280 };
const LAYOUT_MAX = { sessions: 520, side: 820 };
const LAYOUT_CHAT_MIN = 360;
function numPx(raw, fallback) {
    const v = Number.parseFloat(raw);
    return Number.isFinite(v) ? v : fallback;
}
/** 读 localStorage 里保存的布局；坏数据/隐私模式一律回退默认值。 */
function readLayoutSize() {
    const fallback = { sessions: LAYOUT_DEFAULTS.sessions, side: LAYOUT_DEFAULTS.side };
    try {
        const raw = localStorage.getItem(LAYOUT_KEY);
        if (!raw)
            return fallback;
        const p = JSON.parse(raw);
        const pick = (v, def, pane) => {
            const n = typeof v === 'number' ? v : Number(v);
            if (!Number.isFinite(n))
                return def;
            return Math.min(LAYOUT_MAX[pane], Math.max(LAYOUT_MIN[pane], Math.round(n)));
        };
        return { sessions: pick(p === null || p === void 0 ? void 0 : p.sessions, fallback.sessions, 'sessions'), side: pick(p === null || p === void 0 ? void 0 : p.side, fallback.side, 'side') };
    }
    catch {
        return fallback;
    }
}
function saveLayoutSize(size) {
    try {
        localStorage.setItem(LAYOUT_KEY, JSON.stringify(size));
    }
    catch {
        /* 隐私模式下写不了就算了，不影响本次拖拽 */
    }
}
/** main 的可用内容宽度（已去掉左右 padding）。 */
function mainAvailWidth() {
    const main = document.querySelector('main');
    if (!main)
        return window.innerWidth;
    const cs = window.getComputedStyle(main);
    return Math.max(0, main.clientWidth - numPx(cs.paddingLeft, 0) - numPx(cs.paddingRight, 0));
}
/** 该栏在当前视口下是否真的可见（窄屏时 .side / .sessions 会被隐藏）。 */
function paneVisible(selector) {
    const el = document.querySelector(selector);
    return !!el && window.getComputedStyle(el).display !== 'none';
}
/** 夹取目标宽度：不小于本栏最小值，且给中间对话区留够 LAYOUT_CHAT_MIN。 */
function clampPaneWidth(pane, want, other) {
    const avail = mainAvailWidth();
    const otherSelector = pane === 'sessions' ? 'main > .side' : 'main > .sessions';
    const otherVisible = paneVisible(otherSelector);
    const splitters = otherVisible ? LAYOUT_SPLIT * 2 : LAYOUT_SPLIT;
    const room = avail - (otherVisible ? other : 0) - splitters - LAYOUT_CHAT_MIN;
    const max = Math.max(LAYOUT_MIN[pane], Math.min(LAYOUT_MAX[pane], room));
    return Math.round(Math.min(max, Math.max(LAYOUT_MIN[pane], want)));
}
function applyLayoutSize(size) {
    const root = document.documentElement;
    root.style.setProperty('--w-sessions', size.sessions + 'px');
    root.style.setProperty('--w-side', size.side + 'px');
}
function currentLayoutSize() {
    const cs = window.getComputedStyle(document.documentElement);
    return {
        sessions: numPx(cs.getPropertyValue('--w-sessions'), LAYOUT_DEFAULTS.sessions),
        side: numPx(cs.getPropertyValue('--w-side'), LAYOUT_DEFAULTS.side),
    };
}
/** 两个宽度都按当前视口夹取一次（窗口缩小后不能把对话区挤成 0）。 */
function fitLayoutSize(size) {
    const sessions = clampPaneWidth('sessions', size.sessions, size.side);
    const side = clampPaneWidth('side', size.side, sessions);
    return { sessions, side };
}
/** 绑定一条分隔条：拖拽改宽、双击复位、方向键微调。 */
function bindSplitter(el, pane) {
    if (!el)
        return;
    let drag = null;
    const onMove = (ev) => {
        if (!drag)
            return;
        const delta = pane === 'sessions' ? ev.clientX - drag.startX : drag.startX - ev.clientX;
        const width = clampPaneWidth(pane, drag.startW + delta, drag.other);
        const size = currentLayoutSize();
        if (pane === 'sessions')
            size.sessions = width;
        else
            size.side = width;
        applyLayoutSize(size);
    };
    const onUp = () => {
        if (!drag)
            return;
        drag = null;
        el.classList.remove('dragging');
        document.body.classList.remove('col-resizing');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        saveLayoutSize(currentLayoutSize());
    };
    el.addEventListener('mousedown', (ev) => {
        if (ev.button !== 0)
            return;
        ev.preventDefault();
        const size = currentLayoutSize();
        drag = {
            startX: ev.clientX,
            startW: pane === 'sessions' ? size.sessions : size.side,
            other: pane === 'sessions' ? size.side : size.sessions,
        };
        el.classList.add('dragging');
        document.body.classList.add('col-resizing');
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
    });
    el.addEventListener('dblclick', () => {
        const size = currentLayoutSize();
        const width = clampPaneWidth(pane, LAYOUT_DEFAULTS[pane], pane === 'sessions' ? size.side : size.sessions);
        if (pane === 'sessions')
            size.sessions = width;
        else
            size.side = width;
        applyLayoutSize(size);
        saveLayoutSize(size);
    });
    el.addEventListener('keydown', (ev) => {
        if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')
            return;
        ev.preventDefault();
        const step = (ev.shiftKey ? 48 : 16) * (ev.key === 'ArrowRight' ? 1 : -1);
        const size = currentLayoutSize();
        const width = clampPaneWidth(pane, (pane === 'sessions' ? size.sessions : size.side) + (pane === 'sessions' ? step : -step), pane === 'sessions' ? size.side : size.sessions);
        if (pane === 'sessions')
            size.sessions = width;
        else
            size.side = width;
        applyLayoutSize(size);
        saveLayoutSize(size);
    });
}
/** 初始化三栏可调宽度：恢复上次尺寸 + 绑定两条分隔条 + 视口变化时重新夹取。 */
function initLayoutResizers() {
    applyLayoutSize(fitLayoutSize(readLayoutSize()));
    bindSplitter(document.getElementById('splitterSessions'), 'sessions');
    bindSplitter(document.getElementById('splitterSide'), 'side');
    let raf = 0;
    window.addEventListener('resize', () => {
        if (raf)
            return;
        raf = window.requestAnimationFrame(() => {
            raf = 0;
            const cur = currentLayoutSize();
            const next = fitLayoutSize(cur);
            if (next.sessions !== cur.sessions || next.side !== cur.side) {
                applyLayoutSize(next);
                saveLayoutSize(next);
            }
        });
    });
}
/* ===================== 访问密码（登录） ===================== */
/** 登录令牌在浏览器端的存放位置（服务端只存 sha256，这里是本机场景的明文令牌）。 */
const AUTH_TOKEN_KEY = 'continuousagent.token';
function authToken() {
    try {
        return localStorage.getItem(AUTH_TOKEN_KEY) || '';
    }
    catch {
        return '';
    }
}
function setAuthToken(token) {
    try {
        if (token)
            localStorage.setItem(AUTH_TOKEN_KEY, token);
        else
            localStorage.removeItem(AUTH_TOKEN_KEY);
    }
    catch {
        /* 隐私模式下 localStorage 不可写，忽略 */
    }
}
let authSnapshot = null;
/** 最近一次 /api/auth/state 里的 WebAuthn 环境，供同步的预检函数使用 */
let authWebauthnEnv = null;
let loginPending = false;
let appStarted = false;
let eventsStarted = false;
async function fetchAuthSnapshot() {
    try {
        const resp = await fetch('/api/auth/state');
        if (!resp.ok)
            return null;
        const snap = (await resp.json());
        authWebauthnEnv = snap && snap.webauthn ? snap.webauthn : null;
        return snap;
    }
    catch {
        return null;
    }
}
function hideLoginGate() {
    const gate = document.getElementById('loginGate');
    if (!gate)
        return;
    gate.classList.add('hidden');
    gate.textContent = '';
}
/* ===================== WebAuthn（浏览器侧） ===================== */
/** base64url → ArrayBuffer（WebAuthn 全流程都用这个变体）。 */
function b64uToBuf(text) {
    const s = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
    const bin = atob(s + pad);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        buf[i] = bin.charCodeAt(i);
    return buf.buffer;
}
/** ArrayBuffer → base64url。 */
function bufToB64u(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++)
        bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/**
 * 浏览器 API 层面是否支持 WebAuthn。
 *
 * 注意：「支持」不等于「能用」——`http://127.0.0.1` 虽是安全上下文（`PublicKeyCredential` 存在），
 * 但浏览器校验 rp.id 时会拒绝 IP 字面量并抛 SecurityError「This is an invalid domain.」，
 * 所以调用前还要过 `webauthnEnvIssue()`。
 */
function webauthnReady() {
    const nav = navigator;
    return typeof window.PublicKeyCredential === 'function' && !!nav.credentials && !!nav.credentials.get;
}
/**
 * 当前页面地址能不能用 WebAuthn（与浏览器硬限制对齐）。
 *
 * 实测（Chrome 157）：只要页面 origin 的 host 是 IP 字面量，`navigator.credentials.create/get`
 * 就恒定失败（rp.id 取 IP / localhost / 空串 / 省略都一样），因为 WebAuthn 要求 rp.id 是
 * 可注册域名。回环 IP 总能换成等价的 localhost 入口，所以顺手给出 suggestedUrl。
 */
function webauthnEnvIssue() {
    const raw = location.hostname || '';
    const host = raw.replace(/^\[|\]$/g, '');
    const port = location.port ? ':' + location.port : '';
    const https = location.protocol === 'https:';
    const isIpv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host);
    const isIp = isIpv4 || (host.length > 0 && host.includes(':'));
    if (isIp) {
        const loopback = host === '::1' || /^127\./.test(host);
        const suggestedUrl = loopback ? (https ? 'https' : 'http') + '://localhost' + port + location.pathname : '';
        return {
            ok: false,
            hint: tf('浏览器不允许在 IP 地址（{host}）上使用 Passkey / 安全密钥：WebAuthn 要求 rp.id 是有效域名，', { host: raw })
                + tr('IP 会被判为非法域（This is an invalid domain）。')
                + (suggestedUrl
                    ? tf('请改用 {url} 访问后再试（换地址后需重新登录一次）。', { url: suggestedUrl })
                    : tr('请改用 HTTPS 域名访问。')),
            suggestedUrl,
        };
    }
    if (!https && host !== 'localhost') {
        return {
            ok: false,
            hint: tf('Passkey / 安全密钥要求安全上下文：请用 https:// 访问，或改用 http://localhost{port} 访问。', { port }),
            suggestedUrl: '',
        };
    }
    // 服务端判定兜底：它同时知道配置的 RP ID 与允许来源（多域名 / 反向代理），
    // 本地判定覆盖不到的配置场景（RP ID 不匹配、允许来源不含当前地址）交回给服务端提示
    const remote = authWebauthnEnv;
    if (remote && typeof remote.supported === 'boolean') {
        if (remote.supported)
            return { ok: true, hint: '', suggestedUrl: '' };
        return {
            ok: false,
            hint: remote.hint
                || tf('当前访问地址无法使用 Passkey：请改用 https://{host} 访问。', { host: remote.rpId || tr('域名') }),
            suggestedUrl: remote.suggestedUrl || '',
        };
    }
    return { ok: true, hint: '', suggestedUrl: '' };
}
/** 把认证器抛出的英文错误翻成可操作的中文（最常见就是 invalid domain）。 */
function webauthnErrorText(e) {
    const msg = e instanceof Error ? e.message : String(e || '');
    if (/invalid domain/i.test(msg)) {
        const env = webauthnEnvIssue();
        return env.hint
            || '浏览器拒绝当前访问地址：WebAuthn 要求 rp.id 是可注册域名，IP 地址不行；请改用 localhost 或 HTTPS 域名访问。';
    }
    return msg;
}
/**
 * 当前地址不能用 WebAuthn 时返回一条提示（含「改用等价地址打开」按钮），可用则返回 null。
 * 设置面板的因子卡片、登录遮罩、欢迎向导三处共用，文案只维护一份。
 */
function webAuthnBlockedNotice(className = 'account-hint err') {
    const env = webauthnEnvIssue();
    if (env.ok)
        return null;
    const box = el('div', className);
    box.appendChild(el('span', '', env.hint));
    if (env.suggestedUrl) {
        const go = el('button', 'btn ghost', tf('打开 {url}', { url: env.suggestedUrl }));
        go.type = 'button';
        go.addEventListener('click', () => { window.location.href = env.suggestedUrl; });
        box.appendChild(go);
    }
    return box;
}
/**
 * 登录断言（Passkey / 安全密钥）。
 * scope='login' 走第一因子接口，'twofactor' 走第二因子接口。
 */
async function webauthnAssert(kind, scope) {
    if (!webauthnReady())
        return { ok: false, error: '当前浏览器不支持 WebAuthn（需要 https 或 localhost）' };
    const env = webauthnEnvIssue();
    if (!env.ok)
        return { ok: false, error: env.hint, suggestedUrl: env.suggestedUrl };
    try {
        const optResp = await fetch('/api/auth/login/webauthn/options', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind, scope }),
        });
        const opt = await optResp.json().catch(() => null);
        if (!optResp.ok)
            return { ok: false, error: String((opt && opt.error) || '无法获取挑战值') };
        const publicKey = {
            challenge: b64uToBuf(String(opt.challenge || '')),
            rpId: String(opt.rpId || ''),
            allowCredentials: (opt.allowCredentials || []).map((c) => ({
                type: 'public-key',
                id: b64uToBuf(String(c.id)),
            })),
            userVerification: 'preferred',
            timeout: Number(opt.timeout) || 60000,
        };
        const cred = (await navigator.credentials.get({ publicKey }));
        if (!cred)
            return { ok: false, error: '认证器没有返回凭据' };
        const resp = cred.response;
        return {
            ok: true,
            result: {
                kind,
                scope,
                challenge: String(opt.challenge || ''),
                credentialId: bufToB64u(cred.rawId),
                clientDataJSON: bufToB64u(resp.clientDataJSON),
                authenticatorData: bufToB64u(resp.authenticatorData),
                signature: bufToB64u(resp.signature),
            },
        };
    }
    catch (e) {
        const now = webauthnEnvIssue();
        return {
            ok: false,
            error: '认证器操作失败：' + webauthnErrorText(e),
            suggestedUrl: now.ok ? '' : now.suggestedUrl,
        };
    }
}
/** 注册新凭据（Passkey / 安全密钥）；成功后服务端已保存公钥。 */
async function webauthnRegister(kind, label) {
    if (!webauthnReady())
        return { ok: false, error: '当前浏览器不支持 WebAuthn（需要 https 或 localhost）' };
    const env = webauthnEnvIssue();
    if (!env.ok)
        return { ok: false, error: env.hint, suggestedUrl: env.suggestedUrl };
    try {
        const optResp = await fetch('/api/auth/factors/register/options', {
            method: 'POST',
            headers: authJsonHeaders(),
            body: JSON.stringify({ kind }),
        });
        const opt = await optResp.json().catch(() => null);
        if (!optResp.ok)
            return { ok: false, error: String((opt && opt.error) || '无法获取挑战值') };
        const publicKey = {
            challenge: b64uToBuf(String(opt.challenge || '')),
            rp: { id: String(opt.rpId || ''), name: String(opt.rpName || 'ContinuousAgent') },
            user: {
                id: b64uToBuf(String(opt.userId || '')),
                name: String(opt.userName || 'local'),
                displayName: String(opt.userDisplayName || opt.userName || 'local'),
            },
            pubKeyCredParams: [
                { type: 'public-key', alg: -7 },
                { type: 'public-key', alg: -257 },
                { type: 'public-key', alg: -8 },
            ],
            authenticatorSelection: {
                authenticatorAttachment: kind === 'passkey' ? 'platform' : 'cross-platform',
                residentKey: kind === 'passkey' ? 'preferred' : 'discouraged',
                userVerification: 'preferred',
            },
            excludeCredentials: (opt.excludeCredentials || []).map((c) => ({
                type: 'public-key',
                id: b64uToBuf(String(c.id)),
            })),
            timeout: Number(opt.timeout) || 60000,
        };
        const cred = (await navigator.credentials.create({ publicKey }));
        if (!cred)
            return { ok: false, error: '认证器没有返回凭据' };
        const att = cred.response;
        const verifyResp = await fetch('/api/auth/factors/register/verify', {
            method: 'POST',
            headers: authJsonHeaders(),
            body: JSON.stringify({
                kind,
                label,
                challenge: String(opt.challenge || ''),
                clientDataJSON: bufToB64u(att.clientDataJSON),
                attestationObject: bufToB64u(att.attestationObject),
            }),
        });
        const data = await verifyResp.json().catch(() => null);
        if (!verifyResp.ok)
            return { ok: false, error: String((data && data.error) || '注册失败（HTTP ' + verifyResp.status + '）') };
        // 此前无需登录时（未设密码、首次添加因子）服务端会一并签发令牌，后续请求要靠它
        if (data && data.token)
            setAuthToken(String(data.token));
        return { ok: true, credential: data && data.credential, factors: data && data.factors };
    }
    catch (e) {
        return { ok: false, error: '认证器操作失败：' + (e instanceof Error ? e.message : String(e)) };
    }
}
/* ===================== 登录遮罩 ===================== */
/** 未登录 / 令牌失效时盖住整个界面；登录成功后继续正常启动。 */
function showLoginGate(reason) {
    const gate = document.getElementById('loginGate');
    if (!gate)
        return;
    gate.textContent = '';
    gate.classList.remove('hidden');
    const card = el('div', 'login-card');
    const logo = el('div', 'login-logo');
    const img = document.createElement('img');
    img.src = '/assets/logo.svg';
    img.alt = 'ContinuousAgent';
    logo.appendChild(img);
    card.appendChild(logo);
    card.appendChild(el('h2', 'login-title', '需要验证身份'));
    card.appendChild(el('p', 'login-note', reason || '本服务已开启登录保护，请选择一种方式完成验证。'));
    const body = el('div', 'login-body');
    card.appendChild(body);
    const hint = el('p', 'login-hint', '');
    card.appendChild(hint);
    card.appendChild(el('p', 'login-foot', '登录方式可在「设置 → 账户」里管理。'));
    gate.appendChild(card);
    let pending = false;
    const setHint = (text) => {
        hint.textContent = text;
    };
    /** 拿到令牌后收尾：存令牌、关遮罩、继续启动。 */
    const finish = async (token) => {
        setAuthToken(token);
        hideLoginGate();
        authSnapshot = await fetchAuthSnapshot();
        await startApp();
    };
    /** 登录类接口的 POST（这些接口自身不做 401 拦截）。 */
    const post = async (path, payload) => {
        const resp = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        const data = await resp.json().catch(() => null);
        return { ok: resp.ok, status: resp.status, data };
    };
    /** 第二重验证（双重认证已开启时）。 */
    const showSecondStep = (ticket, second) => {
        body.textContent = '';
        hint.textContent = '';
        body.appendChild(el('p', 'login-step', '第一重验证已通过，请完成第二重验证（该账户已开启双重认证）。'));
        if (second === 'totp') {
            const input = document.createElement('input');
            input.className = 'login-input';
            input.inputMode = 'numeric';
            input.autocomplete = 'one-time-code';
            input.placeholder = tr('6 位动态码（或恢复码）');
            body.appendChild(input);
            const btn = el('button', 'btn primary login-btn', '验证');
            btn.type = 'button';
            body.appendChild(btn);
            const submit = async () => {
                if (pending)
                    return;
                const code = input.value.trim();
                if (!code) {
                    setHint('请输入动态码或恢复码');
                    input.focus();
                    return;
                }
                pending = true;
                btn.disabled = true;
                setHint('验证中…');
                try {
                    const r = await post('/api/auth/login/2fa', { ticket, code });
                    if (!r.ok || !(r.data && r.data.token)) {
                        setHint(String((r.data && r.data.error) || '验证失败（HTTP ' + r.status + '）'));
                        return;
                    }
                    await finish(String(r.data.token));
                }
                catch (e) {
                    setHint('验证失败：' + (e instanceof Error ? e.message : String(e)));
                }
                finally {
                    pending = false;
                    btn.disabled = false;
                }
            };
            btn.addEventListener('click', () => void submit());
            input.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    void submit();
                }
            });
            window.setTimeout(() => input.focus(), 30);
            return;
        }
        const btn = el('button', 'btn primary login-btn', second === 'passkey' ? '用 Passkey 完成验证' : '用安全密钥完成验证');
        btn.type = 'button';
        body.appendChild(btn);
        btn.addEventListener('click', () => {
            void (async () => {
                if (pending)
                    return;
                pending = true;
                btn.disabled = true;
                setHint('等待认证器响应…');
                try {
                    const r = await webauthnAssert(second, 'twofactor');
                    if (!r.ok || !r.result) {
                        setHint(r.error || '验证失败');
                        return;
                    }
                    const v = await post('/api/auth/login/2fa', { ticket, ...r.result });
                    if (!v.ok || !(v.data && v.data.token)) {
                        setHint(String((v.data && v.data.error) || '验证失败（HTTP ' + v.status + '）'));
                        return;
                    }
                    await finish(String(v.data.token));
                }
                catch (e) {
                    setHint('验证失败：' + (e instanceof Error ? e.message : String(e)));
                }
                finally {
                    pending = false;
                    btn.disabled = false;
                }
            })();
        });
    };
    /** 第一重验证：按服务端给出的可用方式渲染页签与面板。 */
    const showFirstStep = (factors) => {
        body.textContent = '';
        const available = (factors && factors.firstFactors && factors.firstFactors.length ? factors.firstFactors : ['password']);
        const labels = {
            password: '密码',
            passkey: 'Passkey',
            webauthn: '安全密钥',
            totp: '动态口令',
        };
        const tabs = el('div', 'login-tabs');
        body.appendChild(tabs);
        const panel = el('div', 'login-panel');
        body.appendChild(panel);
        const bindEnter = (input, submit) => {
            input.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    void submit();
                }
            });
            window.setTimeout(() => input.focus(), 30);
        };
        const render = (method) => {
            panel.textContent = '';
            hint.textContent = '';
            Array.from(tabs.children).forEach((child) => {
                child.classList.toggle('active', child.dataset.method === method);
            });
            if (method === 'password') {
                const input = document.createElement('input');
                input.type = 'password';
                input.className = 'login-input';
                input.placeholder = tr('访问密码');
                input.autocomplete = 'current-password';
                panel.appendChild(input);
                const btn = el('button', 'btn primary login-btn', '登录');
                btn.type = 'button';
                panel.appendChild(btn);
                const submit = async () => {
                    if (pending)
                        return;
                    const password = input.value;
                    if (!password) {
                        setHint('请输入访问密码');
                        input.focus();
                        return;
                    }
                    pending = true;
                    btn.disabled = true;
                    setHint('验证中…');
                    try {
                        const r = await post('/api/auth/login', { password });
                        if (!r.ok) {
                            setHint(String((r.data && r.data.error) || '登录失败（HTTP ' + r.status + '）'));
                            return;
                        }
                        if (r.data && r.data.need2fa) {
                            showSecondStep(String(r.data.ticket || ''), String(r.data.second || 'totp'));
                            return;
                        }
                        await finish(String((r.data && r.data.token) || ''));
                    }
                    catch (e) {
                        setHint('登录失败：' + (e instanceof Error ? e.message : String(e)));
                    }
                    finally {
                        pending = false;
                        btn.disabled = false;
                    }
                };
                btn.addEventListener('click', () => void submit());
                bindEnter(input, submit);
                return;
            }
            if (method === 'totp') {
                const input = document.createElement('input');
                input.className = 'login-input';
                input.inputMode = 'numeric';
                input.autocomplete = 'one-time-code';
                input.placeholder = tr('6 位动态码');
                panel.appendChild(input);
                const btn = el('button', 'btn primary login-btn', '验证');
                btn.type = 'button';
                panel.appendChild(btn);
                const submit = async () => {
                    if (pending)
                        return;
                    const code = input.value.trim();
                    if (!code) {
                        setHint('请输入 6 位动态码');
                        input.focus();
                        return;
                    }
                    pending = true;
                    btn.disabled = true;
                    setHint('验证中…');
                    try {
                        const r = await post('/api/auth/login/totp', { code });
                        if (!r.ok) {
                            setHint(String((r.data && r.data.error) || '验证失败（HTTP ' + r.status + '）'));
                            return;
                        }
                        if (r.data && r.data.need2fa) {
                            showSecondStep(String(r.data.ticket || ''), String(r.data.second || 'totp'));
                            return;
                        }
                        await finish(String((r.data && r.data.token) || ''));
                    }
                    catch (e) {
                        setHint('验证失败：' + (e instanceof Error ? e.message : String(e)));
                    }
                    finally {
                        pending = false;
                        btn.disabled = false;
                    }
                };
                btn.addEventListener('click', () => void submit());
                bindEnter(input, submit);
                return;
            }
            // 地址不可用时（IP / 非 https）直接禁用并说明原因，避免只弹英文 SecurityError。
            const envIssue = webauthnEnvIssue();
            const blocked = webAuthnBlockedNotice('login-hint');
            if (blocked)
                panel.appendChild(blocked);
            const btn = el('button', 'btn primary login-btn', method === 'passkey' ? '使用 Passkey 登录' : '使用安全密钥登录');
            btn.type = 'button';
            btn.disabled = !envIssue.ok;
            panel.appendChild(btn);
            btn.addEventListener('click', () => {
                void (async () => {
                    if (pending)
                        return;
                    pending = true;
                    btn.disabled = true;
                    setHint('等待认证器响应…');
                    try {
                        const r = await webauthnAssert(method, 'login');
                        if (!r.ok || !r.result) {
                            setHint(r.error || '验证失败');
                            return;
                        }
                        const v = await post('/api/auth/login/webauthn/verify', r.result);
                        if (!v.ok) {
                            setHint(String((v.data && v.data.error) || '验证失败（HTTP ' + v.status + '）'));
                            return;
                        }
                        if (v.data && v.data.need2fa) {
                            showSecondStep(String(v.data.ticket || ''), String(v.data.second || 'totp'));
                            return;
                        }
                        await finish(String((v.data && v.data.token) || ''));
                    }
                    catch (e) {
                        setHint('验证失败：' + (e instanceof Error ? e.message : String(e)));
                    }
                    finally {
                        pending = false;
                        btn.disabled = false;
                    }
                })();
            });
        };
        available.forEach((method) => {
            const tab = el('button', 'login-tab', labels[method] || method);
            tab.type = 'button';
            tab.dataset.method = method;
            tab.addEventListener('click', () => render(method));
            tabs.appendChild(tab);
        });
        render(available[0] || 'password');
    };
    void (async () => {
        const snap = authSnapshot || (await fetchAuthSnapshot());
        authSnapshot = snap;
        showFirstStep(snap ? snap.factors : undefined);
    })();
}
/* ===================== 初始化欢迎向导 ===================== */
/** 快速模型设置的常见服务商预设（都是 OpenAI 兼容接口）。 */
const PROVIDER_PRESETS = [
    { value: 'openai', label: 'OpenAI', apiBaseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { value: 'deepseek', label: 'DeepSeek', apiBaseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { value: 'moonshot', label: '月之暗面 Kimi', apiBaseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    { value: 'qwen', label: '通义千问（DashScope）', apiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { value: 'zhipu', label: '智谱 GLM', apiBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    { value: 'ollama', label: '本机 Ollama', apiBaseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
    { value: 'custom', label: '自定义（OpenAI 兼容）', apiBaseUrl: '', model: '' },
];
/** 基础步骤：桌面与安卓共用 */
const ONBOARD_STEPS_BASE = ['语言', '主题', '昵称', '登录方式', '双重认证', '模型', '工作空间', '安全'];
/** 安卓端追加的两步：桌面没有「无障碍服务」「无线 ADB」这两个概念 */
const ONBOARD_ANDROID_STEPS = ['无障碍服务', '无线 ADB'];
const ONBOARD_STEPS = IS_ANDROID_UI ? ONBOARD_STEPS_BASE.concat(ONBOARD_ANDROID_STEPS) : ONBOARD_STEPS_BASE;
/** 两步的步骤号（从基础步骤长度派生，基础步骤增删后自动跟随） */
const ONBOARD_A11Y_STEP = ONBOARD_STEPS_BASE.length;
const ONBOARD_ADB_STEP = ONBOARD_STEPS_BASE.length + 1;
let onboardDraft = null;
let onboardStep = 0;
let onboardBrowsePath = '';
let onboardBrowseEl = null;
/** 向导第 3 步的五种登录方式（最后一个 = 跳过，不设密码）。 */
const ONBOARD_AUTH_OPTIONS = [
    { id: 'password', icon: '🔑', title: '设置密码', note: '用访问密码登录' },
    { id: 'passkey', icon: '🫆', title: 'Passkey', note: '本机指纹 / 面容 / PIN' },
    { id: 'webauthn', icon: '🔐', title: '安全密钥', note: '外接 USB / NFC 硬件密钥' },
    { id: 'totp', icon: '📱', title: '动态口令', note: '验证器 App 的 6 位动态码' },
    { id: 'skip', icon: '⏭️', title: '跳过，不设密码', note: '保持自动登录' },
];
/** 可作为因子的种类（密码单独处理，因为它不在 auth_factors.json 里）。 */
const ONBOARD_FACTOR_KINDS = [
    { kind: 'password', label: '访问密码' },
    { kind: 'passkey', label: 'Passkey' },
    { kind: 'webauthn', label: '安全密钥' },
    { kind: 'totp', label: '动态口令' },
];
function onboardMinLength() {
    return (authSnapshot === null || authSnapshot === void 0 ? void 0 : authSnapshot.minLength) || 6;
}
function openOnboarding() {
    const overlay = document.getElementById('onboardOverlay');
    if (!overlay)
        return;
    const s = state === null || state === void 0 ? void 0 : state.settings;
    const preset = PROVIDER_PRESETS[0];
    const factors = authSnapshot === null || authSnapshot === void 0 ? void 0 : authSnapshot.factors;
    onboardDraft = {
        language: getLang(),
        theme: (s === null || s === void 0 ? void 0 : s.theme) === 'light' ? 'light' : 'dark',
        userName: (s === null || s === void 0 ? void 0 : s.userName) || '',
        authMode: 'password',
        password: '',
        password2: '',
        addedFactors: [],
        totpSecret: '',
        totpUri: '',
        totpRecovery: [],
        twoFactor: !!(factors && factors.twoFactor && factors.twoFactor.enabled),
        twoFactorTouched: false,
        secondFactor: (factors && factors.twoFactor && factors.twoFactor.second) || '',
        provider: preset.value,
        apiBaseUrl: (s === null || s === void 0 ? void 0 : s.apiBaseUrl) || preset.apiBaseUrl,
        model: (s === null || s === void 0 ? void 0 : s.model) || preset.model,
        apiKey: '',
        skipModel: ((s === null || s === void 0 ? void 0 : s.modelProfiles) || []).length > 0,
        workspacePath: (s === null || s === void 0 ? void 0 : s.workspacePath) || '',
        security: securityTierOf(s),
        a11ySkipped: false,
        adbSkipped: false,
    };
    onboardStep = 0;
    onboardBrowsePath = '';
    onboardBrowseEl = null;
    overlay.classList.remove('hidden');
    overlay.textContent = '';
    renderOnboarding();
}
function closeOnboarding() {
    const overlay = document.getElementById('onboardOverlay');
    if (overlay) {
        overlay.classList.add('hidden');
        overlay.textContent = '';
    }
    onboardDraft = null;
    onboardBrowseEl = null;
}
function onboardHint(text, isError = false) {
    const hint = document.getElementById('onboardHint');
    if (!hint)
        return;
    hint.textContent = tr(text);
    hint.className = 'onboard-hint' + (isError ? ' err' : (text ? ' ok' : ''));
}
/** 一行输入框（label + input），输入即写回草稿（不重绘，避免失焦）。 */
function onboardInput(label, value, placeholder, type, onChange, id) {
    const field = el('label', 'onboard-field');
    field.appendChild(el('span', 'onboard-label', label));
    const input = document.createElement('input');
    input.type = type;
    input.className = 'onboard-input';
    input.value = value;
    if (id)
        input.id = id;
    if (placeholder)
        input.placeholder = tr(placeholder);
    input.spellcheck = false;
    input.addEventListener('input', () => onChange(input.value));
    field.appendChild(input);
    return field;
}
function renderOnboarding() {
    watchOnboardVisibility();
    const overlay = document.getElementById('onboardOverlay');
    const d = onboardDraft;
    if (!overlay || !d)
        return;
    overlay.textContent = '';
    const card = el('div', 'onboard-card');
    const head = el('div', 'onboard-head');
    head.appendChild(el('div', 'onboard-brand', 'ContinuousAgent 初始化'));
    const skipAll = el('button', 'onboard-skip', '跳过向导');
    skipAll.type = 'button';
    skipAll.addEventListener('click', () => void finishOnboarding(true));
    head.appendChild(skipAll);
    card.appendChild(head);
    const steps = el('div', 'onboard-steps');
    ONBOARD_STEPS.forEach((name, i) => {
        steps.appendChild(el('span', 'onboard-step' + (i === onboardStep ? ' active' : '') + (i < onboardStep ? ' done' : ''), (i + 1) + ' ' + tr(name)));
    });
    card.appendChild(steps);
    const body = el('div', 'onboard-body');
    body.appendChild(el('h3', 'onboard-title', tf('第 {n} 步 / 共 {total} 步：{name}', { n: onboardStep + 1, total: ONBOARD_STEPS.length, name: tr(ONBOARD_STEPS[onboardStep]) })));
    body.appendChild(onboardingStepBody(onboardStep));
    card.appendChild(body);
    card.appendChild(el('p', 'onboard-hint', '')).id = 'onboardHint';
    const foot = el('div', 'onboard-foot');
    const prev = el('button', 'btn ghost', '上一步');
    prev.type = 'button';
    prev.disabled = onboardStep === 0;
    prev.addEventListener('click', () => {
        if (onboardStep > 0) {
            onboardStep -= 1;
            renderOnboarding();
        }
    });
    foot.appendChild(prev);
    const last = onboardStep === ONBOARD_STEPS.length - 1;
    const next = el('button', 'btn primary', last ? '完成' : '下一步');
    next.type = 'button';
    next.id = 'onboardNext';
    next.addEventListener('click', () => void advanceOnboarding());
    foot.appendChild(next);
    card.appendChild(foot);
    overlay.appendChild(card);
}
/** 该登录方式当前可用：服务端已有配置，或本次向导里刚添加成功。 */
function onboardHasFactor(kind) {
    const d = onboardDraft;
    if (d && d.addedFactors.indexOf(kind) >= 0)
        return true;
    if (kind === 'password')
        return !!(authSnapshot === null || authSnapshot === void 0 ? void 0 : authSnapshot.passwordSet);
    const f = authSnapshot === null || authSnapshot === void 0 ? void 0 : authSnapshot.factors;
    if (!f)
        return false;
    if (kind === 'totp')
        return !!f.totpEnabled;
    return (f.firstFactors || []).indexOf(kind) >= 0;
}
/** 本步选定的第一因子（选「跳过」时不改现有配置，已有密码就仍算密码）。 */
function onboardFirstFactorKind(d) {
    if (d.authMode !== 'skip')
        return d.authMode;
    return onboardHasFactor('password') ? 'password' : '';
}
/** 向导里添加一个因子：passkey / webauthn 走认证器注册，totp 先拿密钥再输码确认。 */
async function onboardAddFactor(kind, btn) {
    const d = onboardDraft;
    if (!d)
        return;
    if (btn)
        btn.disabled = true;
    try {
        if (kind === 'totp') {
            const r = await api('/api/auth/totp/setup', 'POST', {});
            d.totpSecret = r.secret;
            d.totpUri = r.uri;
            d.totpRecovery = r.recoveryCodes || [];
            onboardHint('已生成密钥：加到验证器 App 后输入当前动态码确认。');
            renderOnboarding();
            return;
        }
        onboardHint(kind === 'passkey'
            ? '等待认证器…请在系统弹窗里完成指纹 / 面容 / PIN 验证。'
            : '请插入安全密钥并触摸它完成验证…');
        const r = await webauthnRegister(kind, factorLabel(kind));
        if (!r.ok) {
            onboardHint(r.error || '注册失败', true);
            if (btn)
                btn.disabled = false;
            return;
        }
        if (d.addedFactors.indexOf(kind) < 0)
            d.addedFactors.push(kind);
        authSnapshot = await fetchAuthSnapshot();
        onboardHint(factorLabel(kind) + ' 已添加。');
        renderOnboarding();
    }
    catch (e) {
        onboardHint('添加失败：' + (e instanceof Error ? e.message : String(e)), true);
        if (btn)
            btn.disabled = false;
    }
}
/** 向导里确认启用 TOTP：输一次正确动态码后才落盘（服务端此时可能一并签发令牌）。 */
async function onboardEnableTotp(code, btn) {
    const d = onboardDraft;
    if (!d)
        return;
    if (!code) {
        onboardHint('请输入 6 位动态码', true);
        return;
    }
    if (btn)
        btn.disabled = true;
    try {
        const r = await api('/api/auth/totp/enable', 'POST', { code });
        if (r && r.token)
            setAuthToken(r.token);
        if (d.addedFactors.indexOf('totp') < 0)
            d.addedFactors.push('totp');
        d.totpSecret = '';
        d.totpUri = '';
        d.totpRecovery = [];
        authSnapshot = await fetchAuthSnapshot();
        onboardHint('动态口令已启用。');
        renderOnboarding();
    }
    catch (e) {
        onboardHint(e instanceof Error ? e.message : String(e), true);
        if (btn)
            btn.disabled = false;
    }
}
/** 向导登录方式面板：按所选选项展开对应的设置控件。 */
function onboardAuthPanel(d) {
    const panel = el('div', 'onboard-auth-panel');
    if (d.authMode === 'password') {
        panel.appendChild(el('p', 'onboard-note dim', '密码以 scrypt 加盐哈希保存（服务端不存明文），可随时在「设置 → 账户」里修改或取消；留空则保持现状（未设密码 = 自动登录）。'));
        panel.appendChild(onboardInput('访问密码', d.password, tf('至今 {n} 位', { n: onboardMinLength() }), 'password', (v) => { d.password = v; }));
        panel.appendChild(onboardInput('确认密码', d.password2, '再输入一次', 'password', (v) => { d.password2 = v; }));
        return panel;
    }
    if (d.authMode === 'skip') {
        panel.appendChild(el('p', 'onboard-note dim', '保持自动登录：本机打开界面直接进入，不需要任何验证。适合只在个人电脑上使用；之后随时可以在「设置 → 账户」里补上密码或其它验证方式。'));
        if (onboardFirstFactorKind(d)) {
            panel.appendChild(el('p', 'onboard-note dim', '当前账户已配置其它登录方式，选「跳过」只会保持它们不变，不会删除已有凭据。'));
        }
        return panel;
    }
    if (d.authMode === 'totp') {
        panel.appendChild(el('p', 'onboard-note dim', '动态口令（TOTP）：用验证器 App（Google Authenticator / 1Password / Authy 等）导入密钥，登录时输入 App 显示的 6 位动态码。'));
        if (!d.totpSecret) {
            if (onboardHasFactor('totp')) {
                panel.appendChild(el('div', 'onboard-factor-done', '✓ 动态口令已启用'));
                return panel;
            }
            const btn = el('button', 'btn primary', '生成动态口令密钥');
            btn.type = 'button';
            btn.dataset.onboardAction = 'totp-setup';
            btn.addEventListener('click', () => void onboardAddFactor('totp', btn));
            panel.appendChild(btn);
            return panel;
        }
        panel.appendChild(el('p', 'onboard-note', '把下面的密钥加到验证器 App（或直接导入下面的链接）：'));
        const secretLine = el('div', 'onboard-secret');
        secretLine.appendChild(el('code', '', d.totpSecret));
        panel.appendChild(secretLine);
        panel.appendChild(el('p', 'onboard-uri', d.totpUri));
        panel.appendChild(el('p', 'onboard-note', '恢复码（验证器丢失时使用，每个只能用一次，请现在抄下来）：'));
        const codes = el('div', 'onboard-code-list');
        d.totpRecovery.forEach((c) => codes.appendChild(el('span', 'onboard-code', c)));
        panel.appendChild(codes);
        const row = el('div', 'onboard-actions');
        const input = document.createElement('input');
        input.className = 'onboard-input onboard-code-input';
        input.id = 'onboardTotpCode';
        input.type = 'text';
        input.inputMode = 'numeric';
        input.maxLength = 6;
        input.placeholder = tr('输入当前 6 位动态码');
        row.appendChild(input);
        const ok = el('button', 'btn primary', '确认启用');
        ok.type = 'button';
        ok.dataset.onboardAction = 'totp-enable';
        ok.addEventListener('click', () => void onboardEnableTotp(input.value.trim(), ok));
        row.appendChild(ok);
        panel.appendChild(row);
        return panel;
    }
    // passkey / webauthn：两者都用浏览器认证器注册，只是提示文案不同
    const kind = d.authMode;
    const label = factorLabel(kind);
    panel.appendChild(el('p', 'onboard-note dim', kind === 'passkey'
        ? 'Passkey：用本机的指纹 / 面容 / PIN 验证，私钥留在设备的安全芯片里，服务端只保存公钥。'
        : '安全密钥：用外接的 USB / NFC 硬件密钥（如 YubiKey）验证，私钥留在密钥里，服务端只保存公钥。'));
    if (!webauthnReady()) {
        panel.appendChild(el('p', 'onboard-note dim', '当前浏览器不支持 WebAuthn（需要 https 或 localhost 访问），可以改选密码或动态口令。'));
        return panel;
    }
    const envIssue = webauthnEnvIssue();
    if (!envIssue.ok) {
        const blocked = webAuthnBlockedNotice('onboard-note dim err');
        if (blocked)
            panel.appendChild(blocked);
        panel.appendChild(el('p', 'onboard-note dim', '也可以先跳过这一步，改选密码或动态口令。'));
        return panel;
    }
    if (onboardHasFactor(kind))
        panel.appendChild(el('div', 'onboard-factor-done', '✓ ' + label + ' 已添加'));
    const btn = el('button', 'btn primary', onboardHasFactor(kind) ? '再添加一个' + label : '现在添加' + label);
    btn.type = 'button';
    btn.dataset.onboardAction = 'factor-add';
    btn.addEventListener('click', () => void onboardAddFactor(kind, btn));
    panel.appendChild(btn);
    return panel;
}
/** 向导里「控制方式」两步：读原生真实状态，同时给出「去开启」与「暂不启用」两个出口。 */
function onboardControlStepBody(step) {
    const d = onboardDraft;
    const isA11y = step === ONBOARD_A11Y_STEP;
    const skipped = isA11y ? d.a11ySkipped : d.adbSkipped;
    const wrap = el('div', 'onboard-step-body');
    wrap.appendChild(el('p', 'onboard-note', isA11y
        ? '无障碍服务让 agent 能读控件树、点按钮、滑动与打字：它只能由你在系统设置里手动开启一次，随时可以在「设置 → 初始化」里改。'
        : '无线 ADB 让 agent 能直接执行 shell 命令：需要先在系统设置里打开「开发者选项 → 无线调试」并完成配对，再回到这里点「去开启」。暂不开启也能正常使用，只是少了这条通道。'));
    const snap = readInitSnapshot();
    const adbBadge = {
        unknown: '未检测', probing: '检测中', closed: '未监听', open: '已监听未授权', ready: '已接通',
    };
    let stateText = '无法读取（没连上原生层）';
    if (snap) {
        if (isA11y)
            stateText = snap.a11y ? '已开启' : '未开启';
        else
            stateText = adbBadge[String(snap.adb || 'unknown')] || '未检测';
    }
    const stateBox = el('div', 'onboard-control-state');
    stateBox.appendChild(el('span', 'onboard-control-state-text', tf('当前状态：{state}', { state: tr(stateText) })));
    wrap.appendChild(stateBox);
    const actions = el('div', 'onboard-actions');
    const open = el('button', 'btn primary', '去开启');
    open.type = 'button';
    open.dataset.onboardControl = isA11y ? 'a11y' : 'adb';
    open.addEventListener('click', () => { sendInitAction(isA11y ? 'a11y' : 'adb'); });
    actions.appendChild(open);
    const later = el('button', 'btn ghost', skipped ? '已选择暂不启用' : '暂不启用');
    later.type = 'button';
    later.dataset.onboardControl = isA11y ? 'a11y-skip' : 'adb-skip';
    later.disabled = skipped;
    later.addEventListener('click', () => {
        if (isA11y)
            d.a11ySkipped = true;
        else
            d.adbSkipped = true;
        renderOnboarding();
    });
    actions.appendChild(later);
    wrap.appendChild(actions);
    wrap.appendChild(el('p', 'onboard-note dim', skipped
        ? '已选择暂不启用：稍后可以在「设置 → 初始化」里开启，这一项不影响继续使用。'
        : '不确定要不要开？可以先「暂不启用」，之后在「设置 → 初始化」里随时补上。'));
    return wrap;
}
/** 从系统设置/ADB 授权页返回时重绘这两步，让状态跟着真实值走（只注册一次） */
let onboardVisibilityHooked = false;
function watchOnboardVisibility() {
    if (onboardVisibilityHooked)
        return;
    onboardVisibilityHooked = true;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible')
            return;
        if (!onboardDraft)
            return;
        if (onboardStep === ONBOARD_A11Y_STEP || onboardStep === ONBOARD_ADB_STEP)
            renderOnboarding();
    });
}
function onboardingStepBody(step) {
    if (step === ONBOARD_A11Y_STEP || step === ONBOARD_ADB_STEP)
        return onboardControlStepBody(step);
    const d = onboardDraft;
    const wrap = el('div', 'onboard-step-body');
    if (step === 0) {
        // 第 1 步：界面语言（选完即时切换，后续步骤与主界面都跟着变）
        wrap.appendChild(el('p', 'onboard-note', '界面语言：选好之后，下面的向导与主界面就会用这种语言显示；随时可以在「设置 → 外观 → 语言」里改。'));
        const row = el('div', 'onboard-choice-row');
        langOptions().forEach((lang) => {
            const btn = el('button', 'onboard-choice' + (d.language === lang.id ? ' active' : ''));
            btn.type = 'button';
            btn.dataset.lang = lang.id;
            btn.appendChild(el('div', 'onboard-choice-icon', lang.id === 'zh-CN' ? '🇨🇳' : '🌐'));
            btn.appendChild(el('div', 'onboard-choice-title', lang.nativeName));
            btn.appendChild(el('div', 'onboard-choice-note', lang.englishName));
            btn.addEventListener('click', () => {
                if (d.language === lang.id)
                    return;
                d.language = lang.id;
                setLang(lang.id); // 即时切换（会触发 wireI18nRerender 注册的重绘）
                renderOnboarding();
            });
            row.appendChild(btn);
        });
        wrap.appendChild(row);
        return wrap;
    }
    if (step === 1) {
        wrap.appendChild(el('p', 'onboard-note', '界面主题。点选立即预览，走完向导后会保存到服务端设置（也可随时在「设置 → 外观」里切换）。'));
        const row = el('div', 'onboard-choice-row');
        const themes = ['dark', 'light'];
        themes.forEach((theme) => {
            const btn = el('button', 'onboard-choice' + (d.theme === theme ? ' active' : ''));
            btn.type = 'button';
            btn.appendChild(el('div', 'onboard-choice-icon', theme === 'dark' ? '🌙' : '☀️'));
            btn.appendChild(el('div', 'onboard-choice-title', theme === 'dark' ? '深色（默认）' : '白天'));
            btn.appendChild(el('div', 'onboard-choice-note', theme === 'dark' ? '长时间阅读更舒适' : '强光环境下更清晰'));
            btn.addEventListener('click', () => {
                d.theme = theme;
                applyTheme(theme); // 即时预览，不落盘
                renderOnboarding();
            });
            row.appendChild(btn);
        });
        wrap.appendChild(row);
        return wrap;
    }
    if (step === 2) {
        wrap.appendChild(el('p', 'onboard-note', '昵称会用在 agent 对话中：每轮请求的运行时上下文都会带上它，agent 会用这个名字称呼你，它也会体现在工作记录与笔记里。'));
        wrap.appendChild(onboardInput('用户昵称', d.userName, '例如：小林（可以留空，随时在设置里填）', 'text', (v) => { d.userName = v; }));
        return wrap;
    }
    if (step === 3) {
        wrap.appendChild(el('p', 'onboard-note', '选一种登录方式：打开界面时用它证明身份。也可以选最后一个「跳过，不设密码」保持自动登录（本机打开直接进入）。'));
        const row = el('div', 'onboard-choice-row onboard-auth-row');
        ONBOARD_AUTH_OPTIONS.forEach((opt) => {
            const btn = el('button', 'onboard-choice' + (d.authMode === opt.id ? ' active' : ''));
            btn.type = 'button';
            btn.dataset.authMode = opt.id;
            btn.appendChild(el('div', 'onboard-choice-icon', opt.icon));
            btn.appendChild(el('div', 'onboard-choice-title', opt.title));
            btn.appendChild(el('div', 'onboard-choice-note', opt.note));
            btn.addEventListener('click', () => {
                if (d.authMode === opt.id)
                    return;
                d.authMode = opt.id;
                d.totpSecret = '';
                d.totpUri = '';
                d.totpRecovery = [];
                renderOnboarding();
            });
            row.appendChild(btn);
        });
        wrap.appendChild(row);
        wrap.appendChild(onboardAuthPanel(d));
        return wrap;
    }
    if (step === 4) {
        wrap.appendChild(el('p', 'onboard-note', '双重认证（2FA）：登录时先通过第一因子，再通过第二种验证方式，两者都通过才发放访问令牌。可以现在开启，也可以稍后在「设置 → 账户」里开。'));
        const first = onboardFirstFactorKind(d);
        if (!first) {
            wrap.appendChild(el('p', 'onboard-note dim', '上一步选了「跳过，不设密码」且当前没有其它登录方式，没有可依附的第一因子，所以双重认证不可用。'));
        }
        const row = el('div', 'onboard-choice-row');
        const choices = [
            { on: false, icon: '🔓', title: '不开启（推荐）', note: '单因子登录，少一步操作' },
            { on: true, icon: '🔐', title: '开启双重认证', note: '登录时需要两步验证' },
        ];
        choices.forEach((opt) => {
            const btn = el('button', 'onboard-choice' + (d.twoFactor === opt.on ? ' active' : ''));
            btn.type = 'button';
            btn.dataset.twoFactor = opt.on ? 'on' : 'off';
            btn.disabled = opt.on && !first;
            btn.appendChild(el('div', 'onboard-choice-icon', opt.icon));
            btn.appendChild(el('div', 'onboard-choice-title', opt.title));
            btn.appendChild(el('div', 'onboard-choice-note', opt.note));
            btn.addEventListener('click', () => {
                d.twoFactor = opt.on;
                d.twoFactorTouched = true;
                renderOnboarding();
            });
            row.appendChild(btn);
        });
        wrap.appendChild(row);
        if (d.twoFactor && first) {
            const candidates = ONBOARD_FACTOR_KINDS.filter((f) => f.kind !== first);
            const ready = candidates.filter((f) => onboardHasFactor(f.kind));
            if (ready.length > 0 && ready.every((f) => f.kind !== d.secondFactor))
                d.secondFactor = ready[0].kind;
            wrap.appendChild(el('p', 'onboard-note', '第二种验证方式（必须与第一因子「' + factorLabel(first) + '」不同，且需要现在就添加成功）：'));
            const list = el('div', 'onboard-factor-list');
            candidates.forEach((f) => {
                const ok = onboardHasFactor(f.kind);
                const line = el('div', 'onboard-factor-row' + (d.secondFactor === f.kind && ok ? ' active' : ''));
                line.dataset.second = f.kind;
                const main = el('div', 'onboard-factor-main');
                main.appendChild(el('div', 'onboard-factor-name', f.label));
                main.appendChild(el('div', 'onboard-factor-state' + (ok ? ' ok' : ''), ok ? '已添加，可作为第二因子' : '尚未添加'));
                line.appendChild(main);
                if (ok) {
                    const pick = el('button', 'btn' + (d.secondFactor === f.kind ? ' primary' : ''), d.secondFactor === f.kind ? '已选择' : '选它');
                    pick.type = 'button';
                    pick.dataset.onboardAction = 'second-pick';
                    pick.addEventListener('click', () => {
                        d.secondFactor = f.kind;
                        renderOnboarding();
                    });
                    line.appendChild(pick);
                }
                else if (f.kind === 'password') {
                    line.appendChild(el('span', 'onboard-factor-hint', '需在「设置 → 账户」里设置'));
                }
                else {
                    const add = el('button', 'btn', '现在添加');
                    add.type = 'button';
                    add.dataset.onboardAction = 'second-add';
                    add.addEventListener('click', () => void onboardAddFactor(f.kind, add));
                    line.appendChild(add);
                }
                list.appendChild(line);
            });
            wrap.appendChild(list);
            if (ready.length === 0) {
                wrap.appendChild(el('p', 'onboard-note dim', '还没有可用的第二因子：请在上面点「现在添加」完成注册（密码需要在设置里单独设置）。'));
            }
        }
        return wrap;
    }
    if (step === 5) {
        wrap.appendChild(el('p', 'onboard-note', '快速模型设置：选一个服务商（或自定义 OpenAI 兼容地址），填模型名与 API 密钥。完成后会新增为一个模型并设为当前使用；密钥只存在本机数据目录。'));
        const selField = el('label', 'onboard-field');
        selField.appendChild(el('span', 'onboard-label', '服务商'));
        const select = document.createElement('select');
        select.className = 'onboard-input';
        PROVIDER_PRESETS.forEach((p) => {
            const opt = document.createElement('option');
            opt.value = p.value;
            opt.textContent = tr(p.label);
            if (p.value === d.provider)
                opt.selected = true;
            select.appendChild(opt);
        });
        select.addEventListener('change', () => {
            d.provider = select.value;
            const preset = PROVIDER_PRESETS.find((p) => p.value === d.provider);
            if (preset && preset.value !== 'custom') {
                d.apiBaseUrl = preset.apiBaseUrl;
                d.model = preset.model;
                renderOnboarding();
            }
        });
        selField.appendChild(select);
        wrap.appendChild(selField);
        wrap.appendChild(onboardInput('API 地址', d.apiBaseUrl, 'https://api.openai.com/v1', 'text', (v) => { d.apiBaseUrl = v; }));
        wrap.appendChild(onboardInput('模型名', d.model, 'gpt-4o-mini / deepseek-chat / qwen-plus …', 'text', (v) => { d.model = v; }));
        wrap.appendChild(onboardInput('API 密钥', d.apiKey, 'sk-…（可留空，稍后填）', 'password', (v) => { d.apiKey = v; }));
        const check = el('label', 'onboard-check');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = d.skipModel;
        box.addEventListener('change', () => { d.skipModel = box.checked; });
        check.appendChild(box);
        const txt = el('span', 'onboard-check-text');
        txt.appendChild(el('div', '', '暂时跳过模型设置'));
        txt.appendChild(el('div', 'onboard-check-hint', ((state === null || state === void 0 ? void 0 : state.settings.modelProfiles) || []).length > 0
            ? '已有模型，可以保持现状，稍后在「设置 → 多模型」里增删。'
            : '稍后在「设置 → 多模型」里添加；未配置模型前无法开始对话。'));
        check.appendChild(txt);
        wrap.appendChild(check);
        return wrap;
    }
    if (step === 6) {
        // step 6：工作空间
        wrap.appendChild(el('p', 'onboard-note', '工作空间是 agent 唯一允许写入文件的目录：命令默认在这里执行，新建的文件、会话的工作记录与笔记也都在这里。建议选一个空目录或专门的项目目录。'));
        const field = el('label', 'onboard-field');
        field.appendChild(el('span', 'onboard-label', '工作空间路径'));
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'onboard-input';
        input.id = 'onboardWs';
        input.value = d.workspacePath;
        input.spellcheck = false;
        input.placeholder = plat(tr('例如 C:\\Users\\<你>\\Documents\\ContinuousAgentWorkspace'), tr('例如 /sdcard/ContinuousAgentWorkspace'));
        input.addEventListener('input', () => { d.workspacePath = input.value; });
        field.appendChild(input);
        wrap.appendChild(field);
        const actions = el('div', 'onboard-actions');
        const browse = el('button', 'btn ghost', '浏览…');
        browse.type = 'button';
        browse.addEventListener('click', () => void toggleOnboardBrowse(d.workspacePath || onboardBrowsePath));
        actions.appendChild(browse);
        const useDefault = el('button', 'btn ghost', '使用默认');
        useDefault.type = 'button';
        useDefault.addEventListener('click', () => void fillOnboardDefaultWorkspace());
        actions.appendChild(useDefault);
        wrap.appendChild(actions);
        return wrap;
    }
    if (step === 7) {
        // step 7：安全类型（工具权限预设）
        wrap.appendChild(el('p', 'onboard-note', '安全类型决定 agent 能做哪些「越界」动作：能不能启动程序、能不能写工作空间外的目录、能不能读本机任意文件、以及插件是否启用。点选后会在向导完成时一并保存（与「设置 → 工具权限」里的逐项开关是同一组开关）。'));
        const secRow = el('div', 'onboard-choice-row');
        SECURITY_TIERS.forEach((tier) => {
            const btn = el('button', 'onboard-choice' + (d.security === tier.id ? ' active' : ''));
            btn.type = 'button';
            btn.dataset.tier = tier.id;
            btn.title = tier.detail.map((l) => tr(l)).join('\n');
            btn.appendChild(el('div', 'onboard-choice-icon', tier.icon));
            btn.appendChild(el('div', 'onboard-choice-title', tr(tier.label) + (tier.id === 'standard' ? tr('（推荐）') : '')));
            btn.appendChild(el('div', 'onboard-choice-note', tier.tagline));
            btn.addEventListener('click', () => {
                d.security = tier.id;
                renderOnboarding();
            });
            secRow.appendChild(btn);
        });
        wrap.appendChild(secRow);
        const picked = securityTier(d.security);
        const detail = el('div', 'onboard-tier-detail');
        detail.appendChild(el('div', 'onboard-tier-head', tf('「{tier}」档的具体口径：', { tier: tr(picked.label) })));
        picked.detail.forEach((line) => detail.appendChild(el('div', 'onboard-tier-line', '· ' + tr(line))));
        wrap.appendChild(detail);
        wrap.appendChild(el('p', 'onboard-note dim', '选错了也不要紧：之后可随时在「设置 → 工具权限」里改；那里的顶部也能一键切换同一组安全类型。'));
        return wrap;
    }
    return wrap;
}
async function fillOnboardDefaultWorkspace() {
    try {
        const r = await api('/api/fs/list');
        if (!onboardDraft || !r || !r.path)
            return;
        onboardDraft.workspacePath = r.path;
        const input = document.getElementById('onboardWs');
        if (input)
            input.value = r.path;
    }
    catch (e) {
        onboardHint('获取默认工作空间失败：' + (e instanceof Error ? e.message : String(e)), true);
    }
}
async function toggleOnboardBrowse(path) {
    if (onboardBrowseEl && onboardBrowseEl.isConnected) {
        onboardBrowseEl.remove();
        onboardBrowseEl = null;
        return;
    }
    await loadOnboardBrowse(path);
}
async function loadOnboardBrowse(path) {
    const host = document.querySelector('.onboard-step-body');
    if (!host)
        return;
    if (onboardBrowseEl)
        onboardBrowseEl.remove();
    const panel = el('div', 'onboard-browse');
    panel.appendChild(el('div', 'onboard-browse-path', '读取目录…'));
    host.appendChild(panel);
    onboardBrowseEl = panel;
    try {
        const r = await api('/api/fs/list' + (path ? '?path=' + encodeURIComponent(path) : ''));
        if (!panel.isConnected)
            return;
        onboardBrowsePath = r.path;
        if (onboardDraft)
            onboardDraft.workspacePath = r.path;
        const input = document.getElementById('onboardWs');
        if (input)
            input.value = r.path;
        panel.textContent = '';
        const head = el('div', 'onboard-browse-head');
        head.appendChild(el('span', 'onboard-browse-path', r.path));
        const use = el('button', 'btn primary', '用这个目录');
        use.type = 'button';
        use.addEventListener('click', () => {
            if (onboardDraft)
                onboardDraft.workspacePath = r.path;
            renderOnboarding();
        });
        head.appendChild(use);
        panel.appendChild(head);
        if (r.error)
            panel.appendChild(el('div', 'onboard-browse-err', r.error));
        const nav = el('div', 'onboard-browse-nav');
        if (r.parent) {
            const up = el('button', 'onboard-dir up', '.. 上级目录');
            up.type = 'button';
            up.addEventListener('click', () => void loadOnboardBrowse(r.parent));
            nav.appendChild(up);
        }
        (r.shortcuts || []).forEach((s) => {
            const b = el('button', 'onboard-dir shortcut', s.label);
            b.type = 'button';
            b.addEventListener('click', () => void loadOnboardBrowse(s.path));
            nav.appendChild(b);
        });
        panel.appendChild(nav);
        const list = el('div', 'onboard-dir-list');
        (r.dirs || []).forEach((dir) => {
            const b = el('button', 'onboard-dir', dir.name);
            b.type = 'button';
            b.title = dir.path;
            b.addEventListener('click', () => void loadOnboardBrowse(dir.path));
            list.appendChild(b);
        });
        if (!r.dirs || r.dirs.length === 0)
            list.appendChild(el('div', 'onboard-dir empty', '（没有子目录）'));
        panel.appendChild(list);
    }
    catch (e) {
        panel.textContent = '';
        panel.appendChild(el('div', 'onboard-browse-err', '读取失败：' + (e instanceof Error ? e.message : String(e))));
    }
}
function validateOnboardStep(step) {
    const d = onboardDraft;
    if (!d)
        return '';
    if (step === 2 && d.userName.trim().length > 40)
        return '昵称请控制在 40 个字符内';
    if (step === 3) {
        const min = onboardMinLength();
        if (d.authMode === 'password') {
            if (d.password || d.password2) {
                if (d.password !== d.password2)
                    return '两次输入的密码不一致';
                if (d.password.length < min)
                    return tf('密码至少 {n} 位', { n: min });
            }
        }
        else if (d.authMode !== 'skip' && !onboardHasFactor(d.authMode)) {
            return '请先点「现在添加' + factorLabel(d.authMode) + '」完成注册，或改选「跳过，不设密码」';
        }
    }
    if (step === 4 && d.twoFactor) {
        const first = onboardFirstFactorKind(d);
        if (!first)
            return '没有可用的第一因子，无法开启双重认证';
        if (!d.secondFactor)
            return '请选择第二种验证方式';
        if (d.secondFactor === first)
            return '第二种验证方式必须与第一因子不同';
        if (!onboardHasFactor(d.secondFactor))
            return '第二种验证方式还没添加成功，请先完成添加';
    }
    if (step === 5 && !d.skipModel) {
        if (!/^https?:\/\//i.test(d.apiBaseUrl.trim()))
            return 'API 地址需要以 http:// 或 https:// 开头';
        if (!d.model.trim())
            return '请填模型名（例如 gpt-4o-mini）';
    }
    if (step === 6) {
        const p = d.workspacePath.trim();
        if (!p)
            return '请选择或填写工作空间路径';
        if (!/^([a-zA-Z]:[\\/]|\\)/.test(p) && !p.startsWith('/'))
            return plat('请填写绝对路径（例如 C:\\Users\\<你>\\Documents\\ContinuousAgentWorkspace）', '请填写绝对路径（例如 /sdcard/ContinuousAgentWorkspace）');
    }
    return '';
}
async function advanceOnboarding() {
    const err = validateOnboardStep(onboardStep);
    if (err) {
        onboardHint(err, true);
        return;
    }
    onboardHint('');
    if (onboardStep < ONBOARD_STEPS.length - 1) {
        onboardStep += 1;
        renderOnboarding();
        return;
    }
    await finishOnboarding(false);
}
/** 走完（或跳过）向导：把草稿写进服务端设置；密码走独立接口（不经过 /api/settings）。 */
async function finishOnboarding(skip) {
    var _a, _b;
    const d = onboardDraft;
    const btn = document.getElementById('onboardNext');
    if (btn)
        btn.disabled = true;
    try {
        if (skip || !d) {
            // 跳过向导也要记住第一页选过的语言，否则刷新后退回默认中文
            await api('/api/settings', 'POST', { onboarded: true, language: getLang() });
            closeOnboarding();
            toast('已跳过欢迎向导：随时可以在「设置 → 账户 → 重新打开欢迎向导」里继续配置。');
            return;
        }
        const min = onboardMinLength();
        // 安全类型：把该档对应的工具权限开关一并写入（与「设置 → 工具权限」里的逐项开关同一组）
        const patch = { onboarded: true, language: d.language, theme: d.theme, ...securityTier(d.security).settings };
        const name = d.userName.trim();
        if (name)
            patch.userName = name;
        const ws = d.workspacePath.trim();
        if (ws)
            patch.workspacePath = ws;
        // 1) 密码：只有登录方式选了「设置密码」才写；其它模式不动现有密码
        if (d.authMode === 'password' && d.password) {
            if (d.password !== d.password2)
                throw new Error('两次输入的密码不一致');
            if (d.password.length < min)
                throw new Error(tf('密码至少 {n} 位', { n: min }));
            const r = await api('/api/auth/password', 'POST', { current: '', password: d.password });
            if (r && r.token)
                setAuthToken(r.token);
            authSnapshot = await fetchAuthSnapshot();
        }
        // 2) 设置：主题 / 昵称 / 工作空间 / 已初始化标记
        await api('/api/settings', 'POST', patch);
        // 3) 模型：新增一个并设为当前
        let modelNote = '';
        if (!d.skipModel) {
            const r = await api('/api/models/quick', 'POST', {
                name: d.model.trim(),
                apiBaseUrl: d.apiBaseUrl.trim(),
                model: d.model.trim(),
                apiKey: d.apiKey.trim(),
            });
            // 服务端 message 是中文原文（API 契约不变）：英文界面下按已知模式映射成当前语言。
            const rawNote = r && r.message ? String(r.message) : '';
            const addedM = /^已添加模型 (.+) 并设为当前。$/.exec(rawNote);
            const updatedM = /^已更新模型 (.+) 并设为当前。$/.exec(rawNote);
            if (addedM)
                modelNote = tf('已添加模型 {name} 并设为当前。', { name: (_a = addedM[1]) !== null && _a !== void 0 ? _a : d.model.trim() });
            else if (updatedM)
                modelNote = tf('已更新模型 {name} 并设为当前。', { name: (_b = updatedM[1]) !== null && _b !== void 0 ? _b : d.model.trim() });
            else
                modelNote = rawNote || tf('已添加模型 {name} 并设为当前。', { name: d.model.trim() });
        }
        // 4) 双重认证：只有用户在这一步做过选择才写盘，避免「未触碰」把已有配置关掉
        if (d.twoFactorTouched || d.twoFactor) {
            const first = onboardFirstFactorKind(d);
            if (d.twoFactor) {
                if (!first)
                    throw new Error('没有可用的第一因子，无法开启双重认证');
                if (!d.secondFactor || !onboardHasFactor(d.secondFactor))
                    throw new Error('第二种验证方式还没添加成功');
                if (d.secondFactor === first)
                    throw new Error('第二种验证方式必须与第一因子不同');
                await api('/api/auth/2fa', 'POST', { enabled: true, second: d.secondFactor });
            }
            else {
                await api('/api/auth/2fa', 'POST', { enabled: false, second: '' });
            }
        }
        await reloadState();
        closeOnboarding();
        applyTheme(((state === null || state === void 0 ? void 0 : state.settings.theme) === 'light' ? 'light' : d.theme));
        if (modelNote)
            toast(tf('{note} 初始化完成。', { note: modelNote }));
        else
            toast(d.skipModel ? '初始化完成（模型可稍后在「设置 → 多模型」里添加）。' : '初始化完成，可以开始对话了。');
    }
    catch (e) {
        onboardHint('保存失败：' + (e instanceof Error ? e.message : String(e)), true);
    }
    finally {
        if (btn)
            btn.disabled = false;
    }
}
/* ===================== 启动流程 ===================== */
async function reloadAndWire() {
    const params = new URLSearchParams(location.search);
    const fromUrl = params.get('session') || '';
    const saved = fromUrl || localStorage.getItem('continuousagent.session') || localStorage.getItem('gameagent.session') || '';
    try {
        await reloadState(saved || undefined);
    }
    catch (e) {
        // 401 已由 api() 弹出登录遮罩，这里不再叠一条 toast
        if (e instanceof Error && e.message.indexOf('HTTP 401') >= 0)
            return;
        toast('加载状态失败: ' + (e instanceof Error ? e.message : String(e)), true);
    }
    if (params.get('settings') === '1') {
        openSettings();
    }
    // 首次启动：还没走过欢迎向导 → 自动打开
    if (state && !state.settings.onboarded) {
        openOnboarding();
    }
    else if (state && !hasModelConfigured()) {
        toast('还没有添加模型：请在「⚙ 设置」→「多模型」点「+ 添加模型」，填模型名、API 地址与密钥后再开始对话。');
    }
    if (!state)
        return;
    if (!eventsStarted) {
        eventsStarted = true;
        connectEvents();
    }
    void refreshWindows();
    window.setInterval(() => {
        if (!(state === null || state === void 0 ? void 0 : state.status.running))
            void refreshWindows();
    }, 8000);
}
/** 切换语言后需要重绘的动态区域（静态文案由 applyStaticTexts 负责；el() 建的节点要重绘才会换语言） */
function wireI18nRerender() {
    onLangChange(() => {
        applyStaticTexts();
        applyAndroidPlaceholder();
        // 向导正开着：重绘当前步骤，整页（含步骤条）立刻换成新语言
        if (onboardDraft && document.getElementById('onboardOverlay'))
            renderOnboarding();
        if (!state)
            return;
        renderSessions();
        applyStatus();
        applyTarget();
        renderModelSelect();
        renderGrants();
        renderNativeBanner(state.nativeAvailable, state.nativeDetail);
        renderDoc();
        // 正在生成时不动时间线：流式渲染器与 DOM 有对应关系，下一轮自然用新语言渲染
        if (!state.status.running)
            renderTimeline(state.timeline, false);
        // 设置面板开着时重建（内含大量 el() 文案）
        const overlay = document.getElementById('settingsOverlay');
        if (overlay && overlay.getBoundingClientRect().height > 0)
            buildSettings();
    });
}
async function startApp() {
    appStarted = true;
    await reloadAndWire();
}
async function boot() {
    applyDocumentLang();
    wireI18nRerender();
    bind();
    applyAndroidMainLayout();
    registerInitRefreshBridge();
    initLayoutResizers();
    authSnapshot = await fetchAuthSnapshot();
    if (authSnapshot && authSnapshot.passwordSet && !authSnapshot.authenticated) {
        showLoginGate();
        return;
    }
    await startApp();
}
void boot();
//# sourceMappingURL=main.js.map