import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDirPath, getSettings, updateSettings, setPasswordHash, resolveModelSettings } from './settings.js';
import { AuthSessions, LoginThrottle, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, hashPassword, verifyPassword } from './auth.js';
import { defaultWorkspace, normalizePath } from './paths.js';
import { AgentRunner } from './agent.js';
import { ToolExecutor } from './tools.js';
import { PluginRegistry, PluginSwitchStore } from './plugins.js';
import { NativeBridge } from './native.js';
import { SessionStore, deriveTitleFromPrompt, isDefaultTitle } from './sessions.js';
import { GlobalTipsStore } from './tips.js';
import { getImage } from './imagestore.js';
import { testConnections } from './llm.js';
import { splitInputTokens } from '../shared/pricing.js';
import { ChallengeStore, normalizeOrigin, sameOrigin, verifyAssertion, verifyRegistration } from './webauthn.js';
import { AuthFactorsStore, TOTP_DIGITS, generateRecoveryCodes, generateTotpSecret, totpUri, verifyTotp, } from './authext.js';
const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..', '..'); // dist/server -> 项目根
const publicDir = path.join(webRoot, 'public');
const clientDir = path.join(webRoot, 'dist', 'public');
const PORT = Number.parseInt(process.env.PORT || '7800', 10);
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN = (process.env.CONTINUOUS_AGENT_TOKEN || process.env.GAMEAGENT_TOKEN || '').trim();
/** 校验并裁剪浏览器提交的附件，避免超大 base64 进入内存与磁盘。 */
function parseAttachments(input) {
    if (!Array.isArray(input))
        return [];
    const out = [];
    for (const raw of input.slice(0, 12)) {
        if (!raw || typeof raw !== 'object')
            continue;
        const a = raw;
        const name = typeof a.name === 'string' ? a.name.slice(0, 200) : 'attachment';
        const mime = typeof a.mime === 'string' ? a.mime.slice(0, 120) : 'application/octet-stream';
        const size = typeof a.size === 'number' && Number.isFinite(a.size) ? Math.max(0, Math.trunc(a.size)) : 0;
        const kind = a.kind === 'image' ? 'image' : a.kind === 'text' ? 'text' : '';
        if (!kind)
            continue;
        if (kind === 'image') {
            const dataUrl = typeof a.dataUrl === 'string' ? a.dataUrl : '';
            if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl))
                continue;
            if (dataUrl.length > 9_000_000)
                continue;
            out.push({ name, mime, size, kind, dataUrl });
        }
        else {
            const text = typeof a.text === 'string' ? a.text.slice(0, 60_000) : '';
            if (!text)
                continue;
            out.push({ name, mime, size, kind, text });
        }
    }
    return out;
}
const native = new NativeBridge();
// 全局技巧库：跨会话共享，落在数据目录（不随会话隔离）
const tips = new GlobalTipsStore(path.join(dataDirPath(), 'global_tips.json'), () => {
    const s = getSettings();
    const ws = s.workspacePath || '';
    const dd = dataDirPath();
    const cwd = process.cwd();
    return [ws, path.basename(ws), dd, path.basename(dd), cwd, path.basename(cwd)].filter((x) => !!x);
});
const tools = new ToolExecutor(getSettings(), native, tips);
const sessions = new SessionStore(path.join(dataDirPath(), 'sessions'), getSettings);
// 模型可在收尾时用 rename_session 自行命名会话：写回元数据并广播侧栏
tools.setSessionRenamer((sessionId, title) => {
    const meta = sessions.rename(sessionId, title);
    if (!meta)
        return null;
    broadcastSessions();
    return meta.title;
});
// 模型可用 search_sessions 跨会话检索历史对话（只读，用于对比过往做法）
tools.setSessionSearcher((query, opts) => sessions.search(query, opts));
// 工具场景改为**会话级**：每个对话单独持有档位与「注入指引」开关，多会话并行互不影响。
// 全局 settings 里的 toolScene/sceneGuideEnabled 只作新会话默认值（旧会话未设置时也回落到它）。
tools.setSceneResolver((sessionId) => sessions.sceneOf(sessionId));
tools.setSceneApplier((sessionId, scene) => {
    const next = sessions.setScene(sessionId, { toolScene: scene });
    if (!next)
        return '';
    broadcastSessions();
    broadcast({ type: 'scene', sessionId, scene: next });
    return next.toolScene;
});
// 子会话：主会话用 spawn_sub_session 派发异步子任务（子会话执行器里 spawn 能力被禁用，只允许一层）。
// spawnSubSession / subSessionProgress 是函数声明，注册时还未执行，闭包内调用即可。
tools.setSubSessionSpawner((parentId, req) => spawnSubSession(parentId, req));
tools.setSubSessionLister((id) => subSessionProgress(id));
// 插件系统：清单 + 子进程，与核心完全隔离（见 server/plugins.ts 顶部说明）
const pluginSwitches = new PluginSwitchStore(path.join(dataDirPath(), 'plugins_state.json'));
pluginSwitches.load();
const pluginRegistry = new PluginRegistry(path.join(dataDirPath(), 'plugins'), () => getSettings().pluginTimeoutMs, [], pluginSwitches);
tools.setPluginRegistry(pluginRegistry);
try {
    pluginRegistry.reload();
}
catch {
    /* 插件系统初始化失败不能影响核心启动 */
}
const clients = new Set();
const runners = new Map();
let lastSessionId = '';
// ---------------------------------------------------------------- 事件
function broadcast(event) {
    const payload = 'data: ' + JSON.stringify(event) + '\n\n';
    for (const res of clients) {
        try {
            res.write(payload);
        }
        catch {
            clients.delete(res);
        }
    }
}
function runningIds() {
    const set = new Set();
    for (const [id, runner] of runners)
        if (runner.isRunning)
            set.add(id);
    return set;
}
let sessionsTimer = null;
/** 合并高频刷新（运行中每次状态变化都会触发），400ms 内只推一次列表。 */
function broadcastSessions() {
    if (sessionsTimer)
        return;
    sessionsTimer = setTimeout(() => {
        sessionsTimer = null;
        broadcast({ type: 'sessions', sessions: sessions.infos(runningIds()) });
    }, 400);
}
// ---------------------------------------------------------------- 会话
function ensureSession(id) {
    if (id && sessions.get(id))
        return id;
    if (lastSessionId && sessions.get(lastSessionId))
        return lastSessionId;
    return sessions.ensureDefault().id;
}
/** 模型没有在收尾时自行命名、且标题仍是默认值时，用首条用户消息补一个可读标题。 */
function autoNameSession(sessionId, prompt) {
    const meta = sessions.get(sessionId);
    if (!meta || !isDefaultTitle(meta.title))
        return;
    const title = deriveTitleFromPrompt(prompt);
    if (!title)
        return;
    sessions.rename(sessionId, title);
}
const persistTimers = new Map();
// ---------------------------------------------------------------- 目录授权（会话级白名单）
const accessGrants = new Map();
const readAccessGrants = new Map();
const pendingAccess = new Map();
function grantsFile(sessionId) {
    return path.join(dataDirPath(), 'sessions', sessionId, 'grants.json');
}
function readGrantsFile(sessionId) {
    return path.join(dataDirPath(), 'sessions', sessionId, 'read_grants.json');
}
function readGrantsFor(sessionId) {
    const cached = readAccessGrants.get(sessionId);
    if (cached)
        return cached;
    let list = [];
    try {
        const raw = JSON.parse(fs.readFileSync(readGrantsFile(sessionId), 'utf8'));
        if (Array.isArray(raw))
            list = raw.filter((x) => typeof x === 'string');
    }
    catch {
        /* 还没有可读授权文件 */
    }
    readAccessGrants.set(sessionId, list);
    return list;
}
function saveReadGrants(sessionId, list) {
    readAccessGrants.set(sessionId, list);
    try {
        const file = readGrantsFile(sessionId);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
    }
    catch {
        /* 落盘失败不影响当前会话 */
    }
    broadcast({ type: 'readGrants', sessionId, readGrants: list });
}
function grantsFor(sessionId) {
    const cached = accessGrants.get(sessionId);
    if (cached)
        return cached;
    let list = [];
    try {
        const raw = JSON.parse(fs.readFileSync(grantsFile(sessionId), 'utf8'));
        if (Array.isArray(raw))
            list = raw.filter((x) => typeof x === 'string');
    }
    catch {
        /* 还没有授权文件 */
    }
    accessGrants.set(sessionId, list);
    return list;
}
function saveGrants(sessionId, list) {
    accessGrants.set(sessionId, list);
    try {
        const file = grantsFile(sessionId);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
    }
    catch {
        /* 落盘失败不影响当前会话 */
    }
    broadcast({ type: 'grants', sessionId, grants: list });
}
/** 授权继承的最大祖先链深度（防环、防异常深的会话树）。 */
const MAX_GRANT_CHAIN = 8;
/**
 * 会话祖先链（从自己到根）。
 * 子会话的读/写授权用「解析时合并」继承父会话已批准的目录，而不是把父会话的授权复制成
 * 子会话自己的 grants 文件——这样父会话批准/撤销后立即对所有子孙会话生效，也不会留下
 * 「父会话已撤销、子会话还留着」的过期副本。
 */
function sessionLineage(sessionId) {
    const chain = [];
    let cur = sessions.get(sessionId) ?? null;
    while (cur && chain.length < MAX_GRANT_CHAIN) {
        chain.push(cur);
        cur = cur.parentId ? sessions.get(cur.parentId) ?? null : null;
    }
    return chain;
}
/** 合并多份路径列表（大小写不敏感去重，保留首次出现的写法）。 */
function mergePaths(lists) {
    const out = [];
    for (const list of lists) {
        for (const p of list) {
            if (!p)
                continue;
            if (!out.some((x) => x.toLowerCase() === p.toLowerCase()))
                out.push(p);
        }
    }
    return out;
}
/**
 * 生效授权：自己 + 祖先链上所有会话的并集。
 * `inherited*` 是「自己没直接批准、来自祖先」的那部分（只有子会话才可能非空）。
 */
function grantScope(sessionId) {
    const chain = sessionLineage(sessionId);
    const ownWritable = grantsFor(sessionId);
    const ownReadable = readGrantsFor(sessionId);
    const ancestorWritable = chain.slice(1).map((m) => grantsFor(m.id));
    const ancestorReadable = chain.slice(1).map((m) => readGrantsFor(m.id));
    const notOwn = (list, own) => list.filter((p) => !own.some((x) => x.toLowerCase() === p.toLowerCase()));
    const isSub = chain.length > 1;
    return {
        writable: mergePaths([ownWritable, ...ancestorWritable]),
        readable: mergePaths([ownReadable, ...ancestorReadable]),
        ownWritable,
        ownReadable,
        inheritedWritable: isSub ? notOwn(mergePaths(ancestorWritable), ownWritable) : [],
        inheritedReadable: isSub ? notOwn(mergePaths(ancestorReadable), ownReadable) : [],
    };
}
/** 把生效授权（含继承自父会话的部分）同步给某个会话的执行器。 */
function applyGrantsToExecutor(sessionId, ex) {
    const scope = grantScope(sessionId);
    ex.setGrants(scope.writable);
    ex.setReadGrants(scope.readable);
    ex.setInheritedGrants(scope.inheritedWritable, scope.inheritedReadable);
}
/** 某会话的全部子孙会话 id（含更深层，最多 MAX_GRANT_CHAIN 轮）。 */
function descendantsOf(sessionId) {
    const out = [];
    const queue = [sessionId];
    let guard = 0;
    while (queue.length > 0 && guard < 500) {
        guard++;
        const cur = queue.shift();
        let kids = [];
        try {
            kids = sessions.childrenOf(cur);
        }
        catch {
            kids = [];
        }
        for (const k of kids) {
            if (k.id === sessionId || out.includes(k.id))
                continue;
            out.push(k.id);
            queue.push(k.id);
        }
    }
    return out;
}
/** 授权变化后刷新执行器：本会话 + 全部子孙会话（父会话刚批准的目录立刻对已在跑的子孙生效）。 */
function refreshGrants(sessionId) {
    for (const id of [sessionId, ...descendantsOf(sessionId)]) {
        const ex = executors.get(id);
        if (ex)
            applyGrantsToExecutor(id, ex);
    }
}
/** 授权类别的文案：卡片标题、按钮与结果文案共用同一份口径 */
function accessVerb(kind) {
    return kind === 'read' ? '读取' : kind === 'write' ? '写入' : '删除';
}
/**
 * 收尾一次授权申请：从挂起表摘除 → 清定时器（如有） → 更新卡片并广播 → resolve。
 * 用户点选与服务中断都走这里，保证两条路径的卡片口径一致。
 */
function settleAccess(requestId, allow, text) {
    const pending = pendingAccess.get(requestId);
    if (!pending)
        return false;
    pendingAccess.delete(requestId);
    if (pending.timer)
        clearTimeout(pending.timer);
    const verb = accessVerb(pending.kind);
    const patch = {
        accessStatus: allow ? 'granted' : 'denied',
        text: text || (allow ? '已授权' : '已拒绝') + verb + '：' + pending.path,
    };
    getRunner(pending.sessionId).timeline.update(requestId, patch);
    broadcast({ type: 'item_update', sessionId: pending.sessionId, id: requestId, patch });
    pending.resolve(allow);
    return true;
}
/**
 * 模型申请工作空间外目录（read/write）或删除文件（delete）时：在时间线里放一张确认卡片，等用户点「允许/拒绝」。
 * bound 给子会话用：卡片必须落在它自己的时间线里，不能借用「最近活跃会话」。
 *
 * 授权**不倒计时**：不设超时定时器，一直等用户选。
 * 唯一的自动收尾是「本轮运行被中断」（signal）——此时把卡片标为已中断并返回拒绝，避免工具调用永久挂起。
 */
function makeAccessBroker(bound) {
    return {
        ask: (target, reason, kind, signal) => new Promise((resolve) => {
            const sessionId = bound || ensureSession(lastSessionId || undefined);
            const runner = getRunner(sessionId);
            const verb = accessVerb(kind);
            const item = runner.timeline.add('access', '申请' + verb + '：' + target, {
                accessPath: target,
                accessReason: reason,
                accessKind: kind,
                accessStatus: 'pending',
                accessRequestId: '',
            });
            item.accessRequestId = item.id;
            pendingAccess.set(item.id, { sessionId, path: target, kind, resolve });
            broadcast({ type: 'item_add', sessionId, item });
            if (signal) {
                const onAbort = () => {
                    settleAccess(item.id, false, verb + '授权申请已中断（本轮运行已停止）');
                };
                if (signal.aborted)
                    onAbort();
                else
                    signal.addEventListener('abort', onAbort, { once: true });
            }
        }),
    };
}
const pendingChoices = new Map();
/**
 * 选项交互代理：把模型给的候选登记成一张时间线卡片（界面渲染到聊天输入框**上方**的选择面板），
 * **登记即返回**，不阻塞本轮运行。三条结束路径：用户点选（/api/choice/respond，由该路由负责自动续跑）/
 * 过期（本函数的定时器）/ 服务重启（withChoiceExpiry 兜底）。
 */
function makeChoiceBroker(bound) {
    return {
        ask: (req) => {
            const sessionId = bound || ensureSession(lastSessionId || undefined);
            const runner = getRunner(sessionId);
            const item = runner.timeline.add('access', req.question, {
                accessKind: 'choice',
                accessStatus: 'pending',
                accessRequestId: '',
                choiceOptions: req.options,
                choiceMultiple: req.multiple,
                choiceAllowCustom: req.allowCustom,
                choiceStatus: 'pending',
                choiceSelected: [],
            });
            item.accessRequestId = item.id;
            const timer = setTimeout(() => {
                const cur = pendingChoices.get(item.id);
                if (!cur)
                    return;
                pendingChoices.delete(item.id);
                const patch = {
                    accessStatus: 'denied',
                    choiceStatus: 'timeout',
                    text: req.question + '（选项已过期：' + Math.max(1, Math.round(req.timeoutMs / 60000)) + ' 分钟内未选择）',
                };
                runner.timeline.update(item.id, patch);
                broadcast({ type: 'item_update', sessionId, id: item.id, patch });
            }, req.timeoutMs);
            timer.unref?.();
            pendingChoices.set(item.id, {
                sessionId,
                timer,
                question: req.question,
                options: req.options,
                multiple: req.multiple,
                allowCustom: req.allowCustom,
            });
            broadcast({ type: 'item_add', sessionId, item });
            return { status: 'pending', selected: [], custom: '' };
        },
    };
}
/** 把用户点选结果包装成一条用户消息（自动续跑时注入或开新一轮） */
function choiceToUserMessage(question, picked, custom) {
    const parts = [];
    if (picked.length > 0)
        parts.push('选项：' + picked.map((o) => o.label).join('、'));
    if (custom)
        parts.push('补充：' + custom);
    return '【用户已选择】关于「' + question.slice(0, 200) + '」——' + (parts.join('；') || '（未选具体项）') +
        '\n请按这个选择继续执行，不要再追问同一个问题。';
}
/** 起跑一个会话：/api/agent/start 与「选项自动续跑」共用同一套并发上限与启动参数 */
function startRun(sessionId, prompt, attachments) {
    const runner = getRunner(sessionId);
    const running = runningIds();
    const limit = Math.max(1, getSettings().maxConcurrentRuns);
    if (running.size >= limit) {
        return {
            ok: false,
            code: 409,
            error: '并发运行已达上限（' + limit + ' 个会话）：请等其中一个结束，或在设置里调高「并发运行上限」',
            running: [...running],
            maxConcurrentRuns: limit,
        };
    }
    const meta = sessions.get(sessionId) ?? sessions.ensureDefault();
    const isSub = !!meta.parentId;
    // 子会话并行运行：不占「最近活跃会话」、也不自动改名（名字由父会话给）
    if (!isSub)
        lastSessionId = sessionId;
    void runner.start(prompt, {
        title: meta.title,
        recordPath: sessions.recordPath(sessionId),
        notesPath: sessions.notesPath(sessionId),
        sharedNotes: isSub,
        subSession: isSub,
    }, attachments ?? []).finally(() => {
        if (!isSub)
            autoNameSession(sessionId, prompt);
        broadcastSessions();
    });
    return { ok: true };
}
/** 把重启/结束后仍然挂着的选项卡片标为失效（否则界面会留下点不动的按钮） */
function withChoiceExpiry(items) {
    return items.map((it) => {
        if (it.kind !== 'access' || it.accessKind !== 'choice' || it.accessStatus !== 'pending')
            return it;
        if (pendingChoices.has(it.id))
            return it;
        return {
            ...it,
            accessStatus: 'denied',
            choiceStatus: 'timeout',
            text: it.text + '（选项已失效：服务已重启或本次运行已结束）',
        };
    });
}
const accessBroker = makeAccessBroker();
tools.setAccessBroker(accessBroker);
tools.setChoiceBroker(makeChoiceBroker());
// ---------------------------------------------------------------- 插件调用审计
/** 待确认的插件调用：key = 时间线卡片 id */
const pendingPluginAudits = new Map();
/** 用户选择「本会话内允许该插件」的集合：仍逐次写审计日志 */
const sessionPluginAllow = new Map();
let pluginAuditCount = 0;
function pluginAuditFile() {
    return path.join(dataDirPath(), 'plugin_audit.jsonl');
}
function countPluginAudit() {
    try {
        const raw = fs.readFileSync(pluginAuditFile(), 'utf8');
        return raw.split('\n').filter((l) => l.trim()).length;
    }
    catch {
        return 0;
    }
}
/** 审计日志：一次插件调用一行 JSON；写盘失败不影响调用本身。 */
function logPluginAudit(entry) {
    try {
        const file = pluginAuditFile();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify({ at: Date.now(), ...entry }) + '\n', 'utf8');
        pluginAuditCount++;
    }
    catch {
        /* ignore */
    }
}
pluginAuditCount = countPluginAudit();
function pluginState() {
    let items = [];
    try {
        items = pluginRegistry.list();
    }
    catch {
        items = [];
    }
    return {
        enabled: !!getSettings().pluginsEnabled,
        dir: pluginRegistry.directory,
        trashDir: pluginRegistry.trashDirectory,
        auditCount: pluginAuditCount,
        items,
    };
}
/**
 * 插件调用审计：每次执行前都在时间线上放一张卡片，写明插件用途、工具、参数与将执行的命令，
 * 等用户点「允许本次 / 本会话允许 / 拒绝」。没有界面或出错时一律拒绝——审计不可绕过。
 * 审计**不倒计时**：一直等用户选；本轮运行被中断时由 signal 收尾。
 */
/** 收尾一次插件审计：摘除挂起项 → 更新卡片并广播 → resolve（用户点选与服务中断共用） */
function settlePluginAudit(requestId, allow, text) {
    const pending = pendingPluginAudits.get(requestId);
    if (!pending)
        return false;
    pendingPluginAudits.delete(requestId);
    if (pending.timer)
        clearTimeout(pending.timer);
    const patch = { accessStatus: allow ? 'granted' : 'denied', text };
    getRunner(pending.sessionId).timeline.update(requestId, patch);
    broadcast({ type: 'item_update', sessionId: pending.sessionId, id: requestId, patch });
    pending.resolve(allow);
    return true;
}
/** 插件调用审计代理；bound 给子会话用（卡片落它自己的时间线）。 */
function makePluginAuditor(bound) {
    return (req, signal) => new Promise((resolve) => {
        try {
            const sessionId = bound || ensureSession(lastSessionId || undefined);
            const allowed = sessionPluginAllow.get(sessionId);
            if (allowed && allowed.has(req.pluginId)) {
                logPluginAudit({
                    sessionId, pluginId: req.pluginId, pluginName: req.pluginName, tool: req.tool,
                    args: req.argsJson, command: req.command, decision: 'session-allow',
                });
                resolve(true);
                return;
            }
            const runner = getRunner(sessionId);
            const item = runner.timeline.add('access', '插件调用审计：' + req.pluginName + ' / ' + req.tool, {
                accessKind: 'plugin',
                accessStatus: 'pending',
                accessRequestId: '',
                accessReason: req.purpose,
                pluginId: req.pluginId,
                pluginName: req.pluginName,
                pluginVersion: req.version,
                pluginPurpose: req.purpose,
                pluginTool: req.tool,
                pluginCommand: req.command,
                pluginArgs: req.argsJson,
                pluginDir: req.dir,
            });
            item.accessRequestId = item.id;
            logPluginAudit({
                sessionId, pluginId: req.pluginId, pluginName: req.pluginName, tool: req.tool,
                args: req.argsJson, command: req.command, decision: 'ask',
            });
            pendingPluginAudits.set(item.id, { sessionId, pluginId: req.pluginId, tool: req.tool, resolve });
            broadcast({ type: 'item_add', sessionId, item });
            if (signal) {
                const onAbort = () => {
                    if (settlePluginAudit(item.id, false, '插件调用审计已中断（本轮运行已停止）')) {
                        logPluginAudit({ sessionId, pluginId: req.pluginId, tool: req.tool, decision: 'aborted' });
                    }
                };
                if (signal.aborted)
                    onAbort();
                else
                    signal.addEventListener('abort', onAbort, { once: true });
            }
        }
        catch {
            // 审计链路自身异常：保守拒绝，绝不静默放行
            resolve(false);
        }
    });
}
tools.setPluginAuditor(makePluginAuditor());
// ---------------------------------------------------------------- 会话执行器
/**
 * 每个会话一个独立执行器：`bindSession` 是「最近绑定」语义，多会话（含父子）并发运行会串
 * 工作记录 / 笔记 / 授权白名单 / 场景。服务级 `tools` 只服务 REST 侧不绑定会话的调用
 * （目标窗口查询、备份仓库统计、设置同步），也是各执行器共享目标窗口与备份仓库的宿主。
 */
const executors = new Map();
/** 会话执行器接线：与全局执行器同一套能力，broker / 审计 / 改名 / 场景都绑定到该会话。 */
function wireSessionExecutor(sessionId) {
    const ex = new ToolExecutor(getSettings(), native, tips);
    ex.shareDesktopState(tools); // 同一台桌面、同一个备份仓库：各会话看到的目标窗口与备份列表一致
    ex.setAccessBroker(makeAccessBroker(sessionId));
    ex.setChoiceBroker(makeChoiceBroker(sessionId));
    ex.setPluginRegistry(pluginRegistry);
    ex.setPluginAuditor(makePluginAuditor(sessionId));
    ex.setSessionRenamer((id, title) => {
        const meta = sessions.rename(id, title);
        if (!meta)
            return null;
        broadcastSessions();
        return meta.title;
    });
    ex.setSessionSearcher((query, opts) => sessions.search(query, opts));
    ex.setSceneResolver((id) => sessions.sceneOf(id));
    ex.setSceneApplier((id, scene) => {
        const next = sessions.setScene(id, { toolScene: scene });
        if (!next)
            return '';
        broadcastSessions();
        broadcast({ type: 'scene', sessionId: id, scene: next });
        return next.toolScene;
    });
    if (sessions.isSubSession(sessionId)) {
        ex.setSubSessionSpawner(null); // 只允许一层：子会话不能再发布子会话
    }
    else {
        ex.setSubSessionSpawner((parentId, req) => spawnSubSession(parentId, req));
    }
    ex.setSubSessionLister((id) => subSessionProgress(id));
    executors.set(sessionId, ex);
    applyGrantsToExecutor(sessionId, ex); // 生效授权（含继承自父会话的部分）
    return ex;
}
/** 取某会话的执行器（不存在就按该会话接线创建）。 */
function sessionExecutor(sessionId) {
    return executors.get(sessionId) ?? wireSessionExecutor(sessionId);
}
/** 最近一条 assistant 文本的摘要（进度回传用）。 */
function lastAssistantText(items) {
    for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (!it || it.kind !== 'assistant')
            continue;
        const text = String(it.text || '').replace(/\s+/g, ' ').trim();
        if (!text)
            continue;
        return text.length > 80 ? text.slice(0, 80) + '…' : text;
    }
    return '';
}
/** 子会话进度快照（sub_session_status 的汇总来源）。 */
function subSessionProgress(parentId) {
    let metas = [];
    try {
        metas = sessions.childrenOf(parentId);
    }
    catch {
        metas = [];
    }
    const out = [];
    for (const meta of metas) {
        const runner = runners.get(meta.id);
        let items = [];
        let turn = 0;
        try {
            items = runner ? runner.timeline.items : sessions.loadTimeline(meta.id);
            turn = runner ? runner.currentTurn : sessions.loadRuntime(meta.id).turn;
        }
        catch {
            items = [];
            turn = 0;
        }
        out.push({
            id: meta.id,
            title: meta.title,
            running: !!runner?.isRunning,
            status: runner ? runner.currentStatus : '空闲',
            turn,
            lastText: lastAssistantText(items),
        });
    }
    return out;
}
/**
 * 把子会话的进度回传给主会话：只回传里程碑（轮次推进 / 结束 / 出错），
 * 以 system 项进主会话时间线，同时注入下一轮请求的上下文——主会话不必轮询。
 */
function relayChildProgress(childId, text) {
    const meta = sessions.get(childId);
    if (!meta || !meta.parentId)
        return;
    const line = '【子会话「' + meta.title + '」】' + text;
    try {
        getRunner(meta.parentId).injectSystemNote(line);
    }
    catch {
        /* 回传失败不影响子会话本身 */
    }
}
/** 每个子会话最近回传到的轮次（-1 = 结束已回传），用于去重。 */
const childRelayMark = new Map();
/** 子会话状态变化时按里程碑回传父会话（同一轮只回传一次，结束时只回传一次）。 */
function relayStateToParent(sessionId, event) {
    if (event.type !== 'state')
        return;
    const meta = sessions.get(sessionId);
    if (!meta || !meta.parentId)
        return;
    const st = event.status;
    const prev = childRelayMark.get(sessionId);
    if (!st.running) {
        if (prev === -1)
            return;
        childRelayMark.set(sessionId, -1);
        let tail = '';
        try {
            tail = lastAssistantText(getRunner(sessionId).timeline.items);
        }
        catch {
            tail = '';
        }
        // 不用再前置「已」：收尾态文案本身已是「已完成 / 已停止 / 连续错误，已停止」这类完成时，
        // 早期写成 '已' + st.status 会渲染出「已已完成」。
        relayChildProgress(sessionId, (st.status || '已停止') + '（共 ' + st.turn + ' 轮）' + (tail ? '。最近输出：' + tail : ''));
        return;
    }
    if (!st.turn || prev === st.turn)
        return;
    childRelayMark.set(sessionId, st.turn);
    relayChildProgress(sessionId, '第 ' + st.turn + ' 轮进行中（' + st.status + '）');
}
/** 主会话发布子会话：建会话 + 独立执行器 + 异步启动，立刻返回，不等待子会话结果。 */
function spawnSubSession(parentId, req) {
    const parent = sessions.get(parentId);
    if (!parent)
        return { ok: false, error: '父会话不存在。' };
    if (parent.parentId)
        return { ok: false, error: '子会话不能再发布子会话（只允许一层）。' };
    const prompt = (req.prompt || '').trim();
    if (!prompt)
        return { ok: false, error: 'prompt 不能为空。' };
    const meta = sessions.create(req.title, parentId);
    // 子会话的读/写授权由 grantScope() 「解析时合并」父会话链得到：这里只把关好执行器，
    // 不往子会话里复制父会话的授权（父会话批准/撤销后要立即对所有子孙生效）。
    sessionExecutor(meta.id);
    const childRunner = getRunner(meta.id);
    const scene = sessions.sceneOf(meta.id);
    broadcastSessions();
    void childRunner
        .start(prompt, {
        title: meta.title,
        recordPath: sessions.recordPath(meta.id),
        notesPath: sessions.notesPath(meta.id),
        sharedNotes: true,
        subSession: true,
    })
        .catch((e) => {
        relayChildProgress(meta.id, '启动失败：' + (e instanceof Error ? e.message : String(e)));
    })
        .finally(() => broadcastSessions());
    return { ok: true, sessionId: meta.id, title: meta.title, scene: scene.toolScene };
}
function schedulePersist(sessionId, snapshot) {
    const existing = persistTimers.get(sessionId);
    if (existing)
        clearTimeout(existing);
    persistTimers.set(sessionId, setTimeout(() => {
        persistTimers.delete(sessionId);
        sessions.saveTimeline(sessionId, snapshot.timeline);
        sessions.saveHistory(sessionId, snapshot.history);
        sessions.saveRuntime(sessionId, {
            turn: snapshot.turn,
            promptTokens: snapshot.promptTokens,
            completionTokens: snapshot.completionTokens,
            cachedTokens: snapshot.cachedTokens,
        });
        sessions.touch(sessionId);
    }, 600));
}
function getRunner(sessionId) {
    const existing = runners.get(sessionId);
    if (existing)
        return existing;
    const meta = sessions.get(sessionId);
    const runtime = sessions.loadRuntime(sessionId);
    // 每个会话一个独立执行器：多会话（含父子）并发运行时不能共用「最近绑定」的那一个
    const executor = sessionExecutor(sessionId);
    const runner = new AgentRunner({
        sessionId,
        getSettings,
        // 会话级模型：每轮取一次，切模型只影响后续轮次
        getModelId: () => sessions.modelOf(sessionId).modelId,
        tools: executor,
        emit: (event) => {
            broadcast(event);
            if (event.type === 'state')
                broadcastSessions();
            relayStateToParent(sessionId, event);
        },
        onPersist: (snapshot) => schedulePersist(sessionId, snapshot),
    }, {
        timeline: sessions.loadTimeline(sessionId),
        history: sessions.loadHistory(sessionId),
        turn: runtime.turn,
        promptTokens: runtime.promptTokens,
        completionTokens: runtime.completionTokens,
        cachedTokens: runtime.cachedTokens,
    });
    if (!meta)
        runner.reset();
    runners.set(sessionId, runner);
    return runner;
}
function sessionRecord(sessionId) {
    return sessions.readRecord(sessionId);
}
function sessionNotes(sessionId) {
    return sessions.readNotes(sessionId);
}
function currentState(sessionId) {
    const s = getSettings();
    const id = ensureSession(sessionId);
    lastSessionId = id;
    const meta = sessions.get(id);
    const runner = getRunner(id);
    const t = tools.target;
    const target = t
        ? { pid: t.pid, hwnd: t.hwnd, title: t.title, processName: t.processName, width: t.width, height: t.height }
        : null;
    const record = sessionRecord(id);
    const notes = sessionNotes(id);
    // 授权按会话下发：含从父会话继承来的目录（只有子会话才可能非空）
    const scope = grantScope(id);
    const tipsSummary = tips.stats();
    const backupStats = tools.backups.stats();
    return {
        session: { id, title: meta.title },
        grants: scope.writable,
        readGrants: scope.readable,
        grantsOwn: scope.ownWritable,
        readGrantsOwn: scope.ownReadable,
        grantsInherited: scope.inheritedWritable,
        readGrantsInherited: scope.inheritedReadable,
        sessions: sessions.infos(runningIds()),
        settings: publicSettings(s),
        status: (() => {
            // 输入拆成两段下发：命中 / 未命中（与 AgentRunner.setState 同一口径，均来自 splitInputTokens）
            const input = splitInputTokens({
                promptTokens: runner.usage.promptTokens,
                cachedTokens: runner.usage.cachedTokens,
            });
            return {
                running: runner.isRunning,
                status: runner.currentStatus,
                turn: runner.currentTurn,
                promptTokens: runner.usage.promptTokens,
                completionTokens: runner.usage.completionTokens,
                cachedTokens: runner.usage.cachedTokens,
                cacheHitTokens: input.hitTokens,
                cacheMissTokens: input.missTokens,
                hasSession: runner.hasSession,
            };
        })(),
        scene: sessions.sceneOf(id),
        model: sessions.modelOf(id),
        target,
        record,
        notes,
        notesLength: notes.length,
        notesMax: s.notesMaxChars,
        recordMax: s.recordMaxChars,
        tips: { count: tipsSummary.count, chars: tipsSummary.chars, max: tipsSummary.max },
        backups: {
            count: backupStats.count,
            bytes: backupStats.bytes,
            folder: backupStats.folder,
            max: backupStats.max,
            enabled: backupStats.enabled,
        },
        plugins: pluginState(),
        // 历史里残留的“待确认”授权卡（进程重启后已无对应会话）标记为失效
        // 选项卡片（accessKind='choice'）的失效判定只在 withChoiceExpiry 里做，这里必须排除，
        // 否则待作答的选项卡片会被当成「没有对应挂起项的授权申请」而误标为失效
        timeline: withChoiceExpiry(runner.timeline.items).map((it) => it.kind === 'access' && it.accessKind !== 'choice' && it.accessStatus === 'pending'
            && !pendingAccess.has(it.id) && !pendingPluginAudits.has(it.id)
            ? { ...it, accessStatus: 'denied', text: it.text + '（申请已失效，请重试）' }
            : it),
        platform: process.platform,
        nativeAvailable: native.available,
        nativeDetail: native.detail,
    };
}
function publicSettings(s) {
    const { apiKey, cloudTtsApiKey, modelProfiles, passwordHash, ...rest } = s;
    return {
        ...rest,
        // 多模型：逐个剔掉密钥，只留「已保存」标记；其余字段（含逐项覆盖项）原样透传，
        // 客户端据此回填「留空 = 沿用全局」的表单，无需猜测缺省语义
        modelProfiles: modelProfiles.map(({ apiKey, ...rest }) => ({
            ...rest,
            hasApiKey: !!apiKey.trim(),
        })),
        hasApiKey: !!apiKey.trim(),
        hasCloudTtsApiKey: !!cloudTtsApiKey.trim(),
        hasPassword: !!passwordHash,
    };
}
function json(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
}
async function readBody(req, limit = 4 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) {
                reject(new Error('请求体过大'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (!text.trim())
                return resolve({});
            try {
                resolve(JSON.parse(text));
            }
            catch (e) {
                reject(new Error('JSON 解析失败: ' + (e instanceof Error ? e.message : String(e))));
            }
        });
        req.on('error', reject);
    });
}
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
};
/**
 * 静态文件服务：一次 stat + ETag/Last-Modified 条件请求。
 * 原实现对 JS/CSS 发 no-store，刷新就要重新下载 40KB+ 脚本；
 * 改成 no-cache（可缓存、每次回源校验）后，命中时只回一个空 304。
 */
function serveFile(req, res, file) {
    let stat;
    try {
        stat = fs.statSync(file);
    }
    catch {
        return false;
    }
    if (!stat.isFile())
        return false;
    const ext = path.extname(file).toLowerCase();
    const mtimeMs = Math.round(stat.mtimeMs);
    const etag = 'W/"' + stat.size.toString(16) + '-' + mtimeMs.toString(16) + '"';
    const cacheHeaders = {
        ETag: etag,
        'Last-Modified': new Date(mtimeMs).toUTCString(),
        'Cache-Control': 'no-cache',
    };
    const inm = req.headers['if-none-match'];
    const ims = req.headers['if-modified-since'];
    const fresh = typeof inm === 'string'
        ? inm.split(',').some((v) => v.trim() === etag)
        : typeof ims === 'string' && Date.parse(ims) >= Math.floor(mtimeMs / 1000) * 1000;
    if (fresh) {
        res.writeHead(304, cacheHeaders);
        res.end();
        return true;
    }
    res.writeHead(200, {
        ...cacheHeaders,
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
    });
    if (req.method === 'HEAD') {
        res.end();
        return true;
    }
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return true;
}
/** 匿名可访问的接口：登录页自身要用（只需知道有没有设密码、现在是否已登录）。 */
const AUTH_OPEN_PATHS = new Set([
    '/api/auth/state',
    '/api/auth/login',
    '/api/auth/login/totp',
    '/api/auth/login/webauthn/options',
    '/api/auth/login/webauthn/verify',
    '/api/auth/login/2fa',
]);
/** 密码登录后的会话令牌仓库（落 <DATA_DIR>/auth_sessions.json，只存 sha256）。 */
const authSessions = new AuthSessions(path.join(dataDirPath(), 'auth_sessions.json'));
/** 登录失败节流（纯内存，重启即清）。 */
const loginThrottle = new LoginThrottle();
/** 登录因子（Passkey / 安全密钥 / TOTP）与双重认证配置（落 <DATA_DIR>/auth_factors.json）。 */
const authFactors = new AuthFactorsStore(path.join(dataDirPath(), 'auth_factors.json'));
/** WebAuthn challenge 仓库（一次性、5 分钟过期、上限 64 条）。 */
const authChallenges = new ChallengeStore();
/** 第一因子已通过、等第二因子的短时票据（纯内存，不落盘）。 */
const pendingTwoFactor = new Map();
/** 已生成但用户尚未用动态码确认的 TOTP 密钥（内存，10 分钟过期）。 */
let pendingTotp = null;
/** 是否配置了「密码以外」的登录因子（决定是否需要登录，而不是直接自动登录）。 */
function hasExtraFactors() {
    return authFactors.credentials().length > 0 || !!authFactors.totp();
}
/** 是否需要登录：设了密码或配了任何其它因子。 */
function loginRequired() {
    return !!getSettings().passwordHash || hasExtraFactors();
}
/** 去掉端口与 IPv6 方括号：`[::1]:7800` → `::1`。 */
function bareHost(host) {
    return host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
}
/** 是否是 IP 字面量（IPv4 / IPv6）。 */
function isIpLiteralHost(hostname) {
    const h = bareHost(hostname);
    if (!h)
        return false;
    if (h.includes(':'))
        return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    return !!m && [1, 2, 3, 4].every((i) => Number(m[i]) <= 255);
}
/** 回环地址（127.0.0.0/8、::1）——它们总能换成等价的 localhost 访问入口。 */
function isLoopbackHost(hostname) {
    const h = bareHost(hostname);
    return h === '::1' || /^127\./.test(h);
}
/** 配置里的 RP ID：只接受主机名形态（去协议 / 端口 / 路径 / 根点）；非法返回空串（回退自动推导）。 */
function parseRpId(raw) {
    const s = String(raw || '').trim().toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
        .replace(/[/?#].*$/, '')
        .replace(/:\d+$/, '')
        .replace(/\.+$/, '');
    if (!s || s.length > 253)
        return '';
    if (s === 'localhost')
        return s;
    if (isIpLiteralHost(s))
        return '';
    const labels = s.split('.');
    if (labels.length < 2)
        return '';
    if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)))
        return '';
    return s;
}
/** 配置里的允许来源：每行或逗号一个 origin（可省略协议，默认 https），非法项丢弃。 */
function parseAllowedOrigins(raw) {
    const out = [];
    for (const item of String(raw || '').split(/[\n,]/)) {
        const v = item.trim().toLowerCase();
        if (!v || v.length > 200)
            continue;
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(v) ? v : 'https://' + v;
        if (!/^https?:\/\/[^\s/?#]+$/i.test(withScheme))
            continue;
        const norm = normalizeOrigin(withScheme);
        if (!out.includes(norm))
            out.push(norm);
    }
    return out.slice(0, 12);
}
/**
 * WebAuthn 的 rpId、可接受的 origin，以及「当前访问地址能不能用 WebAuthn」。
 *
 * rpId 默认取请求 Host 的主机名；设置里配了 webauthnRpId 就用配置值（多子域共用一套凭据的前提）。
 * origin 默认接受当前地址的 http/https 两种写法；配了 webauthnOrigins 就只认列表里的地址。
 *
 * supported 判的是**浏览器侧**的硬限制（实测 Chrome 157：在 IP 字面量 origin 上调用
 * navigator.credentials.create/get，无论 rp.id 取 IP、localhost、空串还是省略，一律抛
 * SecurityError「This is an invalid domain.」）。所以这类地址不是「rpId 怎么拼」能救的，
 * 只能引导用户换访问入口；服务端提前讲清楚，避免用户只看到英文报错。
 */
function webAuthnContext(req) {
    const host = String(req.headers.host || '127.0.0.1').trim().toLowerCase();
    const hostname = host.replace(/:\d+$/, '');
    const plain = bareHost(host);
    const https = !!req.socket.encrypted
        || /^https$/i.test(String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim());
    const portMatch = /:(\d+)$/.exec(host);
    const portSuffix = portMatch ? portMatch[0] : '';
    const currentOrigin = (https ? 'https://' : 'http://') + host;
    const settings = getSettings();
    const configuredRpId = parseRpId(settings.webauthnRpId);
    const configuredOrigins = parseAllowedOrigins(settings.webauthnOrigins);
    const rpId = configuredRpId || hostname;
    const origin = configuredOrigins.length > 0 ? configuredOrigins : ['http://' + host, 'https://' + host];
    const base = { rpId, origin, configuredRpId, currentOrigin };
    // 1) IP 字面量：浏览器一律拒绝，任何配置都救不了
    if (isIpLiteralHost(plain)) {
        let suggestedUrl = '';
        let tail = '请改用 HTTPS 域名访问。';
        if (configuredRpId && configuredRpId !== 'localhost') {
            tail = '请改用 https://' + configuredRpId + portSuffix + ' 访问（把该域名解析到本机并配好 HTTPS）。';
        }
        else if (isLoopbackHost(plain)) {
            suggestedUrl = (https ? 'https' : 'http') + '://localhost' + portSuffix;
            tail = '请改用 ' + suggestedUrl + ' 访问后再试。';
        }
        return {
            ...base,
            supported: false,
            hint: '浏览器不允许在 IP 地址（' + plain + '）上使用 Passkey / 安全密钥：WebAuthn 要求 rp.id 是有效域名，IP 会被判为非法域。' + tail,
            suggestedUrl,
        };
    }
    // 2) 配了 RP ID，但当前域名不在它名下（浏览器只认 RP ID 本身及其子域）
    if (configuredRpId && hostname !== configuredRpId && !hostname.endsWith('.' + configuredRpId)) {
        return {
            ...base,
            supported: false,
            hint: '当前访问地址（' + hostname + '）不在 RP ID（' + configuredRpId + '）名下：浏览器只允许 RP ID 等于访问域名本身或它的子域。'
                + '请改用 https://' + configuredRpId + portSuffix + ' 访问，或把设置里的 RP ID 改回 ' + hostname + '。',
            suggestedUrl: '',
        };
    }
    // 3) 配了允许来源，但当前地址不在列表里（注册会成功、校验必失败，提前拦住）
    if (configuredOrigins.length > 0 && !sameOrigin(currentOrigin, configuredOrigins)) {
        return {
            ...base,
            supported: false,
            hint: '当前地址（' + currentOrigin + '）不在「允许来源」列表里：注册/登录会因 origin 不匹配被拒绝。'
                + '请把它加进设置的允许来源，或改用列表里的地址访问。',
            suggestedUrl: '',
        };
    }
    // 4) 非安全上下文：https 或 localhost 才能用（显式写进允许来源的地址视为用户已确认可用）
    const trustedByConfig = configuredOrigins.length > 0 && sameOrigin(currentOrigin, configuredOrigins);
    if (!https && plain !== 'localhost' && !trustedByConfig) {
        return {
            ...base,
            supported: false,
            hint: 'Passkey / 安全密钥要求安全上下文：请用 https:// 访问，或改用 http://localhost' + portSuffix + ' 访问。',
            suggestedUrl: '',
        };
    }
    return { ...base, supported: true, hint: '', suggestedUrl: '' };
}
/** 把「第一因子已通过」转换成响应体：2FA 开启时发票据，否则直接发令牌。 */
function afterFirstFactor(req, res, method) {
    const twoFactor = authFactors.twoFactor();
    if (twoFactor.enabled && method !== twoFactor.second) {
        const ticket = crypto.randomBytes(24).toString('hex');
        pendingTwoFactor.clear();
        pendingTwoFactor.set(ticket, { exp: Date.now() + 120_000, method, ip: clientKey(req) });
        json(res, 200, {
            ok: false,
            need2fa: true,
            ticket,
            firstMethod: method,
            second: twoFactor.second,
            expiresIn: 120,
        });
        return;
    }
    loginThrottle.reset(clientKey(req));
    const token = authSessions.issue();
    json(res, 200, { ok: true, token, passwordSet: !!getSettings().passwordHash });
}
/** 取并消费 2FA 票据（一次性、120 秒、来源地址必须一致）。 */
function takeTwoFactorTicket(ticket, ip) {
    const hit = pendingTwoFactor.get(ticket);
    if (!hit)
        return null;
    pendingTwoFactor.delete(ticket);
    if (hit.exp <= Date.now())
        return null;
    if (hit.ip !== ip)
        return null;
    return hit;
}
/** 取请求携带的令牌：Authorization: Bearer 优先，其次 ?token=（EventSource / <img> 无法带 header）。 */
function requestToken(req, url) {
    const header = (req.headers.authorization || '').trim();
    if (/^bearer\s+/i.test(header))
        return header.replace(/^bearer\s+/i, '').trim();
    return (url.searchParams.get('token') || '').trim();
}
/** 登录节流的来源键：本机场景按连接对端地址即可。 */
function clientKey(req) {
    return (req.socket && req.socket.remoteAddress) || 'local';
}
function authorized(req, url) {
    const token = requestToken(req, url);
    // 1) 环境变量令牌（CONTINUOUS_AGENT_TOKEN）始终有效，向后兼容
    if (TOKEN && token === TOKEN)
        return true;
    // 2) 登录换来的会话令牌
    if (authSessions.check(token))
        return true;
    // 3) 既没设环境令牌、也没配任何登录因子 = 自动登录
    if (!TOKEN && !loginRequired())
        return true;
    return false;
}
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': req.headers.origin || '*',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
    }
    if (pathname.startsWith('/api/') && !AUTH_OPEN_PATHS.has(pathname) && !authorized(req, url)) {
        json(res, 401, { error: '需要登录：请先输入访问密码', needLogin: true });
        return;
    }
    try {
        // ---- 静态资源 ----
        if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
            if (serveFile(req, res, path.join(publicDir, 'index.html')))
                return;
            res.writeHead(404).end('index.html 缺失，请先 npm run build');
            return;
        }
        if (req.method === 'GET' && pathname.startsWith('/app/')) {
            const rel = pathname.slice('/app/'.length);
            const file = path.join(clientDir, rel);
            if (!file.startsWith(clientDir)) {
                res.writeHead(403).end('forbidden');
                return;
            }
            if (serveFile(req, res, file))
                return;
            res.writeHead(404).end('not found');
            return;
        }
        if (req.method === 'GET' && (pathname === '/styles.css' || pathname === '/favicon.ico' || pathname.startsWith('/assets/'))) {
            const rel = pathname.slice(1);
            if (serveFile(req, res, path.join(publicDir, rel)))
                return;
            res.writeHead(404).end('not found');
            return;
        }
        // ---- 状态与事件 ----
        // ---- 访问密码（登录）----
        if (req.method === 'GET' && pathname === '/api/auth/state') {
            const ctx = webAuthnContext(req);
            const passwordSet = !!getSettings().passwordHash;
            const factorState = authFactors.summary(passwordSet);
            json(res, 200, {
                passwordSet,
                authenticated: authorized(req, url),
                envToken: !!TOKEN,
                minLength: PASSWORD_MIN_LENGTH,
                sessions: authSessions.count(),
                // 公开视图：登录页需要知道「有哪些方式可用」，但不暴露凭据 id/label 与公钥
                loginRequired: loginRequired(),
                factors: {
                    firstFactors: factorState.firstFactors,
                    secondFactors: factorState.secondFactors,
                    totpEnabled: factorState.totp.enabled,
                    twoFactor: factorState.twoFactor,
                },
                // WebAuthn 环境：当前生效的 RP ID / 允许来源（给客户端做中文引导；不含任何凭据信息）
                webauthn: {
                    rpId: ctx.rpId,
                    origins: ctx.origin,
                    configuredRpId: ctx.configuredRpId,
                    currentOrigin: ctx.currentOrigin,
                    supported: ctx.supported,
                    hint: ctx.hint,
                    suggestedUrl: ctx.suggestedUrl,
                },
            });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/auth/login') {
            const key = clientKey(req);
            if (!loginThrottle.allow(key)) {
                const wait = loginThrottle.retryAfterSeconds(key);
                json(res, 429, { error: '尝试次数过多，请 ' + wait + ' 秒后再试', retryAfter: wait });
                return;
            }
            const body = await readBody(req, 8 * 1024);
            const password = typeof body?.password === 'string' ? body.password.slice(0, PASSWORD_MAX_LENGTH) : '';
            const stored = getSettings().passwordHash;
            if (!stored) {
                // 没设密码就不存在「密码登录」这条通道：否则配了其它因子时，任意密码都能换到令牌。
                json(res, 400, { error: '尚未设置访问密码，请改用其它登录方式' });
                return;
            }
            if (!verifyPassword(password, stored)) {
                loginThrottle.fail(key);
                json(res, 401, { error: '密码不正确' });
                return;
            }
            loginThrottle.reset(key);
            // 第一因子通过后统一走 afterFirstFactor：开了双重认证就只发二次验证票据，第二因子通过才给令牌。
            afterFirstFactor(req, res, 'password');
            return;
        }
        if (req.method === 'POST' && pathname === '/api/auth/logout') {
            authSessions.revoke(requestToken(req, url));
            json(res, 200, { ok: true });
            return;
        }
        // 设置/修改/取消访问密码：只此一个入口（哈希在服务端算，通用设置接口不接受 passwordHash）
        if (req.method === 'POST' && pathname === '/api/auth/password') {
            const body = await readBody(req, 8 * 1024);
            const stored = getSettings().passwordHash;
            const current = typeof body?.current === 'string' ? body.current.slice(0, PASSWORD_MAX_LENGTH) : '';
            if (stored && !verifyPassword(current, stored)) {
                json(res, 403, { error: '当前密码不正确' });
                return;
            }
            const next = typeof body?.password === 'string' ? body.password : '';
            if (next && (next.length < PASSWORD_MIN_LENGTH || next.length > PASSWORD_MAX_LENGTH)) {
                json(res, 400, { error: '密码长度需为 ' + PASSWORD_MIN_LENGTH + '~' + PASSWORD_MAX_LENGTH + ' 位' });
                return;
            }
            setPasswordHash(next ? hashPassword(next) : '');
            // 密码变更后作废全部旧令牌，并给当前客户端重新发一枚（避免把自己踢下线）
            authSessions.revokeAll();
            const token = authSessions.issue();
            json(res, 200, { ok: true, passwordSet: !!next, token });
            return;
        }
        // ---- 登录因子：Passkey / 安全密钥 / TOTP / 双重认证 ----
        if (req.method === 'GET' && pathname === '/api/auth/factors') {
            json(res, 200, {
                ...authFactors.summary(!!getSettings().passwordHash),
                remainingRecoveryCodes: authFactors.remainingRecoveryCodes(),
            });
            return;
        }
        // 注册新因子第一步：下发 challenge（浏览器用它调 navigator.credentials.create）
        if (req.method === 'POST' && pathname === '/api/auth/factors/register/options') {
            const body = await readBody(req, 8 * 1024);
            const kind = body?.kind === 'passkey' ? 'passkey' : 'webauthn';
            const ctx = webAuthnContext(req);
            const account = (getSettings().userName || '').trim() || '本机用户';
            json(res, 200, {
                kind,
                challenge: authChallenges.issue('register'),
                rpId: ctx.rpId,
                configuredRpId: ctx.configuredRpId,
                currentOrigin: ctx.currentOrigin,
                supported: ctx.supported,
                hint: ctx.hint,
                suggestedUrl: ctx.suggestedUrl,
                rpName: 'ContinuousAgent',
                userId: crypto.randomBytes(16).toString('base64url'),
                userName: account,
                userDisplayName: account,
                excludeCredentials: authFactors.credentials().map((c) => ({ id: c.id, type: 'public-key' })),
                timeout: 60000,
            });
            return;
        }
        // 注册新因子第二步：校验 attestation 并保存公钥
        if (req.method === 'POST' && pathname === '/api/auth/factors/register/verify') {
            const body = await readBody(req, 256 * 1024);
            const kind = body?.kind === 'passkey' ? 'passkey' : 'webauthn';
            const challenge = typeof body?.challenge === 'string' ? body.challenge : '';
            if (!challenge || !authChallenges.consume(challenge, 'register')) {
                json(res, 400, { error: 'challenge 无效或已过期，请重新开始注册' });
                return;
            }
            const ctx = webAuthnContext(req);
            const result = verifyRegistration({
                clientDataJSON: typeof body?.clientDataJSON === 'string' ? body.clientDataJSON : '',
                attestationObject: typeof body?.attestationObject === 'string' ? body.attestationObject : '',
                challenge,
                origin: ctx.origin,
                rpId: ctx.rpId,
            });
            if (!result.ok || !result.credential) {
                json(res, 400, { error: result.error || '注册校验失败' });
                return;
            }
            const fallbackLabel = kind === 'passkey' ? '本机 Passkey' : '安全密钥';
            const label = (typeof body?.label === 'string' ? body.label.trim().slice(0, 40) : '') || fallbackLabel;
            // 记录「加因子之前是否需要登录」：首次配置时由自动登录变成需要登录，
            // 此时浏览器还没有令牌，需一并签发，否则后续 /api/auth/2fa、/api/settings 会 401。
            const needLoginBefore = loginRequired();
            const saved = authFactors.addCredential({
                id: result.credential.id,
                publicKeyJwk: result.credential.publicKeyJwk,
                alg: result.credential.alg,
                counter: result.credential.counter,
                kind,
                label,
            });
            json(res, 200, {
                ok: true,
                credential: { id: saved.id, kind: saved.kind, label: saved.label },
                factors: authFactors.summary(!!getSettings().passwordHash),
                ...(needLoginBefore ? {} : { token: authSessions.issue() }),
            });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/auth/factors/remove') {
            const body = await readBody(req, 16 * 1024);
            const id = typeof body?.id === 'string' ? body.id.trim() : '';
            if (!id) {
                json(res, 400, { error: '缺少凭据 id' });
                return;
            }
            const ok = authFactors.removeCredential(id);
            json(res, ok ? 200 : 404, { ok, factors: authFactors.summary(!!getSettings().passwordHash) });
            return;
        }
        // TOTP 第一步：生成密钥（先不落盘，等用户输入一次正确动态码才启用）
        if (req.method === 'POST' && pathname === '/api/auth/totp/setup') {
            const secret = generateTotpSecret();
            const account = (getSettings().userName || '').trim() || '本机用户';
            const recovery = generateRecoveryCodes();
            pendingTotp = { secret, account, recovery, exp: Date.now() + 10 * 60_000 };
            json(res, 200, {
                ok: true,
                secret,
                uri: totpUri({ secret, account, issuer: 'ContinuousAgent' }),
                digits: TOTP_DIGITS,
                period: 30,
                recoveryCodes: recovery,
            });
            return;
        }
        // TOTP 第二步：用一次正确动态码确认后落盘
        if (req.method === 'POST' && pathname === '/api/auth/totp/enable') {
            const body = await readBody(req, 8 * 1024);
            if (!pendingTotp || pendingTotp.exp <= Date.now()) {
                json(res, 400, { error: '密钥已过期或尚未生成，请重新开始' });
                return;
            }
            const check = verifyTotp(pendingTotp.secret, typeof body?.code === 'string' ? body.code : '', { lastStep: 0 });
            if (!check.ok || typeof check.step !== 'number') {
                json(res, 400, { error: check.error || '动态码不正确' });
                return;
            }
            const needLoginBeforeTotp = loginRequired();
            authFactors.setTotp(pendingTotp.secret, pendingTotp.account, pendingTotp.recovery);
            authFactors.markTotpStep(check.step);
            pendingTotp = null;
            json(res, 200, {
                ok: true,
                factors: authFactors.summary(!!getSettings().passwordHash),
                ...(needLoginBeforeTotp ? {} : { token: authSessions.issue() }),
            });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/auth/totp/disable') {
            authFactors.clearTotp();
            pendingTotp = null;
            json(res, 200, { ok: true, factors: authFactors.summary(!!getSettings().passwordHash) });
            return;
        }
        // 双重认证开关：second 必须已经配置，且不能与「唯一的第一因子」相同
        if (req.method === 'POST' && pathname === '/api/auth/2fa') {
            const body = await readBody(req, 16 * 1024);
            const enabled = body?.enabled === true;
            const rawSecond = typeof body?.second === 'string' ? body.second : '';
            const second = rawSecond === 'totp' || rawSecond === 'passkey' || rawSecond === 'webauthn' ? rawSecond : null;
            if (enabled && !second) {
                json(res, 400, { error: '请指定第二种验证方式' });
                return;
            }
            const next = authFactors.setTwoFactor(enabled, second || authFactors.twoFactor().second);
            if (!next) {
                json(res, 400, { error: '该方式尚未配置，无法作为第二种验证方式' });
                return;
            }
            json(res, 200, { ok: true, twoFactor: next, factors: authFactors.summary(!!getSettings().passwordHash) });
            return;
        }
        // 登录第一因子：TOTP 动态口令
        if (req.method === 'POST' && pathname === '/api/auth/login/totp') {
            const key = clientKey(req);
            if (!loginThrottle.allow(key)) {
                const wait = loginThrottle.retryAfterSeconds(key);
                json(res, 429, { error: '尝试次数过多，请 ' + wait + ' 秒后再试', retryAfter: wait });
                return;
            }
            const record = authFactors.totp();
            if (!record) {
                json(res, 400, { error: '尚未配置 TOTP 动态口令' });
                return;
            }
            const twoFactor = authFactors.twoFactor();
            if (twoFactor.enabled && twoFactor.second === 'totp') {
                json(res, 400, { error: 'TOTP 已被设为第二因子，请改用密码或 Passkey 登录' });
                return;
            }
            const body = await readBody(req, 8 * 1024);
            const check = verifyTotp(record.secret, typeof body?.code === 'string' ? body.code : '', { lastStep: record.lastStep });
            if (!check.ok || typeof check.step !== 'number') {
                loginThrottle.fail(key);
                json(res, 401, { error: check.error || '动态码不正确' });
                return;
            }
            authFactors.markTotpStep(check.step);
            afterFirstFactor(req, res, 'totp');
            return;
        }
        // 登录第一因子（或第二因子）的 WebAuthn options
        if (req.method === 'POST' && pathname === '/api/auth/login/webauthn/options') {
            const body = await readBody(req, 8 * 1024);
            const scope = body?.scope === 'twofactor' ? 'twofactor' : 'login';
            const want = body?.kind === 'passkey' || body?.kind === 'webauthn' ? body.kind : '';
            let creds = authFactors.credentials().filter((c) => (want ? c.kind === want : true));
            if (scope === 'twofactor') {
                const second = authFactors.twoFactor().second;
                creds = creds.filter((c) => c.kind === second);
            }
            if (creds.length === 0) {
                json(res, 400, { error: '该方式还没有注册任何凭据' });
                return;
            }
            const ctx = webAuthnContext(req);
            json(res, 200, {
                scope,
                challenge: authChallenges.issue(scope),
                rpId: ctx.rpId,
                configuredRpId: ctx.configuredRpId,
                currentOrigin: ctx.currentOrigin,
                supported: ctx.supported,
                hint: ctx.hint,
                suggestedUrl: ctx.suggestedUrl,
                allowCredentials: creds.map((c) => ({ id: c.id, type: 'public-key' })),
                userVerification: 'preferred',
                timeout: 60000,
            });
            return;
        }
        // 登录第一因子：Passkey / 安全密钥断言校验
        if (req.method === 'POST' && pathname === '/api/auth/login/webauthn/verify') {
            const key = clientKey(req);
            if (!loginThrottle.allow(key)) {
                const wait = loginThrottle.retryAfterSeconds(key);
                json(res, 429, { error: '尝试次数过多，请 ' + wait + ' 秒后再试', retryAfter: wait });
                return;
            }
            const body = await readBody(req, 128 * 1024);
            const credentialId = typeof body?.credentialId === 'string' ? body.credentialId : '';
            const stored = authFactors.findCredential(credentialId);
            if (!stored) {
                loginThrottle.fail(key);
                json(res, 401, { error: '该凭据尚未注册' });
                return;
            }
            const challenge = typeof body?.challenge === 'string' ? body.challenge : '';
            if (!challenge || !authChallenges.consume(challenge, 'login')) {
                json(res, 400, { error: 'challenge 无效或已过期，请重新登录' });
                return;
            }
            const twoFactor = authFactors.twoFactor();
            if (twoFactor.enabled && twoFactor.second === stored.kind) {
                json(res, 400, { error: '该方式已被设为第二因子，请换一种第一因子登录' });
                return;
            }
            const ctx = webAuthnContext(req);
            const result = verifyAssertion({
                credentialId: stored.id,
                clientDataJSON: typeof body?.clientDataJSON === 'string' ? body.clientDataJSON : '',
                authenticatorData: typeof body?.authenticatorData === 'string' ? body.authenticatorData : '',
                signature: typeof body?.signature === 'string' ? body.signature : '',
                credential: stored,
                challenge,
                origin: ctx.origin,
                rpId: ctx.rpId,
            });
            if (!result.ok) {
                loginThrottle.fail(key);
                json(res, 401, { error: result.error || '安全密钥校验失败' });
                return;
            }
            authFactors.markCredentialUsed(stored.id, typeof result.counter === 'number' ? result.counter : stored.counter);
            afterFirstFactor(req, res, stored.kind);
            return;
        }
        // 登录第二因子：动态码 / 恢复码 / WebAuthn 断言
        if (req.method === 'POST' && pathname === '/api/auth/login/2fa') {
            const key = clientKey(req);
            if (!loginThrottle.allow(key)) {
                const wait = loginThrottle.retryAfterSeconds(key);
                json(res, 429, { error: '尝试次数过多，请 ' + wait + ' 秒后再试', retryAfter: wait });
                return;
            }
            const body = await readBody(req, 256 * 1024);
            const pending = takeTwoFactorTicket(typeof body?.ticket === 'string' ? body.ticket : '', key);
            if (!pending) {
                loginThrottle.fail(key);
                json(res, 400, { error: '验证票据无效或已过期，请重新登录' });
                return;
            }
            if (pending.method === authFactors.twoFactor().second) {
                json(res, 400, { error: '第一因子与第二因子相同，请在设置里调整双重认证配置' });
                return;
            }
            const hasAssertion = typeof body?.clientDataJSON === 'string' && !!body.clientDataJSON;
            if (hasAssertion) {
                const stored = authFactors.findCredential(typeof body?.credentialId === 'string' ? body.credentialId : '');
                if (!stored) {
                    loginThrottle.fail(key);
                    json(res, 401, { error: '该凭据尚未注册' });
                    return;
                }
                const challenge = typeof body?.challenge === 'string' ? body.challenge : '';
                if (!challenge || !authChallenges.consume(challenge, 'twofactor')) {
                    json(res, 400, { error: 'challenge 无效或已过期，请重试' });
                    return;
                }
                const ctx = webAuthnContext(req);
                const result = verifyAssertion({
                    credentialId: stored.id,
                    clientDataJSON: body.clientDataJSON,
                    authenticatorData: typeof body?.authenticatorData === 'string' ? body.authenticatorData : '',
                    signature: typeof body?.signature === 'string' ? body.signature : '',
                    credential: stored,
                    challenge,
                    origin: ctx.origin,
                    rpId: ctx.rpId,
                });
                if (!result.ok) {
                    loginThrottle.fail(key);
                    json(res, 401, { error: result.error || '安全密钥校验失败' });
                    return;
                }
                authFactors.markCredentialUsed(stored.id, typeof result.counter === 'number' ? result.counter : stored.counter);
            }
            else {
                const code = typeof body?.code === 'string' ? body.code.trim() : '';
                if (!code) {
                    json(res, 400, { error: '请提交动态码或使用安全密钥' });
                    return;
                }
                // 恢复码优先（一次性），失败再按 TOTP 动态码校验
                let passed = authFactors.consumeRecoveryCode(code);
                if (!passed) {
                    const record = authFactors.totp();
                    if (!record) {
                        loginThrottle.fail(key);
                        json(res, 401, { error: '动态码不正确' });
                        return;
                    }
                    const check = verifyTotp(record.secret, code, { lastStep: record.lastStep });
                    if (!check.ok || typeof check.step !== 'number') {
                        loginThrottle.fail(key);
                        json(res, 401, { error: check.error || '动态码不正确' });
                        return;
                    }
                    authFactors.markTotpStep(check.step);
                    passed = true;
                }
                if (!passed) {
                    loginThrottle.fail(key);
                    json(res, 401, { error: '动态码不正确' });
                    return;
                }
            }
            loginThrottle.reset(key);
            const token = authSessions.issue();
            json(res, 200, { ok: true, token, passwordSet: !!getSettings().passwordHash });
            return;
        }
        // ---- 目录浏览（初始化向导选工作空间）----
        if (req.method === 'GET' && pathname === '/api/fs/list') {
            const raw = (url.searchParams.get('path') || '').trim();
            // 无参时以「当前设置的工作空间」作为浏览起点与「默认工作空间」快捷入口：
            // 用户改过工作空间后，向导里的「使用默认」应当回到自己配置的目录，而不是被重置成程序内置目录。
            const workspaceRoot = (getSettings().workspacePath || '').trim() || defaultWorkspace();
            let target = '';
            try {
                target = raw ? normalizePath(raw) : workspaceRoot;
            }
            catch {
                json(res, 400, { error: '路径无法解析：' + raw });
                return;
            }
            let isDir = false;
            try {
                isDir = fs.statSync(target).isDirectory();
            }
            catch {
                /* 不存在：仍然回上级与常用位置，前端可提示 */
            }
            let dirs = [];
            let error = '';
            if (isDir) {
                try {
                    dirs = fs.readdirSync(target, { withFileTypes: true })
                        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
                        .map((d) => ({ name: d.name, path: path.join(target, d.name) }))
                        .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
                        .slice(0, 300);
                }
                catch (err) {
                    error = '无法读取目录：' + (err instanceof Error ? err.message : String(err));
                }
            }
            else if (raw) {
                error = '目录不存在或不可访问：' + target;
            }
            const parent = path.dirname(target);
            json(res, 200, {
                path: target,
                exists: isDir,
                parent: parent && parent !== target ? parent : '',
                dirs,
                error,
                shortcuts: [
                    { label: '默认工作空间', path: workspaceRoot },
                    { label: '主目录', path: os.homedir() },
                    { label: '文档', path: path.join(os.homedir(), 'Documents') },
                ],
            });
            return;
        }
        // ---- 状态与事件 ----
        if (req.method === 'GET' && pathname === '/api/state') {
            json(res, 200, currentState(url.searchParams.get('session') || undefined));
            return;
        }
        if (req.method === 'GET' && pathname === '/api/events') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
            });
            res.write('retry: 3000\n\n');
            clients.add(res);
            res.write('data: ' + JSON.stringify({ type: 'sessions', sessions: sessions.infos(runningIds()) }) + '\n\n');
            const hb = setInterval(() => {
                try {
                    res.write(': ping\n\n');
                }
                catch {
                    clearInterval(hb);
                }
            }, 15_000);
            req.on('close', () => {
                clearInterval(hb);
                clients.delete(res);
            });
            return;
        }
        if (req.method === 'GET' && pathname.startsWith('/api/images/')) {
            const id = pathname.slice('/api/images/'.length);
            const img = getImage(id);
            if (!img) {
                res.writeHead(404).end('not found');
                return;
            }
            res.writeHead(200, {
                'Content-Type': img.mime,
                'Cache-Control': 'private, max-age=300',
                'Content-Length': img.data.length,
            });
            res.end(img.data);
            return;
        }
        // ---- 会话 CRUD ----
        if (req.method === 'GET' && pathname === '/api/sessions') {
            json(res, 200, { sessions: sessions.infos(runningIds()) });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/sessions') {
            const body = await readBody(req);
            const meta = sessions.create(typeof body?.title === 'string' ? body.title : undefined);
            broadcastSessions();
            json(res, 200, { ok: true, session: meta, state: currentState(meta.id) });
            return;
        }
        // ---- 历史检索（只读）：跨会话搜索对话，供界面与 agent 对比过往做法 ----
        if (req.method === 'GET' && pathname === '/api/sessions/search') {
            const q = (url.searchParams.get('q') || '').trim();
            if (!q) {
                json(res, 400, { error: '缺少查询关键词 q。用法：/api/sessions/search?q=关键词&scope=chat|all' });
                return;
            }
            const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'chat';
            const report = sessions.search(q, {
                scope,
                maxGroups: Number(url.searchParams.get('max') || '') || undefined,
                maxPerSession: Number(url.searchParams.get('per') || '') || undefined,
            });
            json(res, 200, { ok: true, ...report });
            return;
        }
        if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/rename$/.test(pathname)) {
            const id = pathname.split('/')[3] || '';
            const body = await readBody(req);
            const meta = sessions.rename(id, String(body?.title ?? ''));
            if (!meta) {
                json(res, 404, { error: '会话不存在' });
                return;
            }
            broadcastSessions();
            json(res, 200, { ok: true, session: meta });
            return;
        }
        // ---- 会话级工具场景：界面「工具场景」分区与输入框下方 pill 的保存入口 ----
        if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/scene$/.test(pathname)) {
            const id = pathname.split('/')[3] || '';
            const body = await readBody(req);
            const next = sessions.setScene(id, {
                toolScene: body && typeof body === 'object' ? body.toolScene : undefined,
                sceneGuideEnabled: body && typeof body === 'object' ? body.sceneGuideEnabled : undefined,
            });
            if (!next) {
                json(res, 404, { error: '会话不存在' });
                return;
            }
            broadcast({ type: 'scene', sessionId: id, scene: next });
            json(res, 200, { ok: true, scene: next, state: currentState(id) });
            return;
        }
        if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/delete$/.test(pathname)) {
            const id = pathname.split('/')[3] || '';
            if (!sessions.get(id)) {
                json(res, 404, { error: '会话不存在' });
                return;
            }
            const runner = runners.get(id);
            if (runner?.isRunning) {
                runner.stop();
                await new Promise((r) => setTimeout(r, 300));
            }
            runners.delete(id);
            accessGrants.delete(id);
            readAccessGrants.delete(id);
            sessionPluginAllow.delete(id);
            // 会话删了：它名下还没点选的选项面板一并失效（否则界面会留点不动的东西）
            for (const [choiceId, pending] of pendingChoices) {
                if (pending.sessionId !== id)
                    continue;
                clearTimeout(pending.timer);
                pendingChoices.delete(choiceId);
            }
            persistTimers.get(id) && clearTimeout(persistTimers.get(id));
            persistTimers.delete(id);
            sessions.remove(id);
            const droppedExec = executors.get(id);
            executors.delete(id);
            try {
                droppedExec?.dispose(); // 会话没了：连带终止它名下的后台命令
            }
            catch {
                /* ignore */
            }
            if (lastSessionId === id)
                lastSessionId = '';
            broadcastSessions();
            json(res, 200, { ok: true, state: currentState() });
            return;
        }
        // ---- 全局技巧库（跨会话）----
        if (req.method === 'GET' && pathname === '/api/tips') {
            const st = tips.stats();
            json(res, 200, {
                enabled: getSettings().globalTipsEnabled,
                stats: st,
                entries: tips.list().map((t) => ({
                    id: t.id, text: t.text, uses: t.uses, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt,
                })),
            });
            return;
        }
        // ---- 设置 ----
        if (req.method === 'POST' && pathname === '/api/settings') {
            const body = await readBody(req);
            const workspaceBefore = getSettings().workspacePath;
            const next = updateSettings(body && typeof body === 'object' ? body : {});
            tools.updateSettings(next);
            // 每个会话执行器各持一份设置副本：一并同步，否则并发会话里的开关/单价不生效
            for (const ex of executors.values())
                ex.updateSettings(next);
            // 插件总开关/超时可能刚被改过：重扫一次清单（失败也不影响设置保存）
            try {
                pluginRegistry.reload();
                broadcast({ type: 'plugins', plugins: pluginState() });
            }
            catch {
                /* ignore */
            }
            if (!fs.existsSync(next.workspacePath)) {
                try {
                    fs.mkdirSync(next.workspacePath, { recursive: true });
                }
                catch {
                    /* ignore */
                }
            }
            // 工作空间换了：执行器的记录/笔记路径是 bindSession 时按旧工作空间固化的，
            // 不重绑会让记录服务判「路径不在工作空间内」，读写工作记录/笔记直接失败。
            if (next.workspacePath !== workspaceBefore) {
                const rebind = (target, sid) => {
                    const meta = sessions.get(sid);
                    if (!meta)
                        return;
                    target.bindSession({
                        id: sid,
                        title: meta.title,
                        recordPath: sessions.recordPath(sid),
                        notesPath: sessions.notesPath(sid),
                    });
                };
                for (const [sid, ex] of Array.from(executors)) {
                    // 子会话的笔记共享父会话（sharedNotes），重绑会破坏该语义，跳过
                    if (ex.isSubSession)
                        continue;
                    rebind(ex, sid);
                }
                if (tools.sessionId)
                    rebind(tools, tools.sessionId);
            }
            json(res, 200, { ok: true, state: currentState() });
            return;
        }
        // ---- 快速添加模型（初始化向导第 4 步：填完即用，不必进设置逐项添加）----
        if (req.method === 'POST' && pathname === '/api/models/quick') {
            const body = await readBody(req, 16 * 1024);
            const raw = body && typeof body === 'object' ? body : {};
            const pick = (key) => (typeof raw[key] === 'string' ? raw[key].trim() : '');
            const model = pick('model');
            const apiBaseUrl = pick('apiBaseUrl');
            const apiKey = pick('apiKey');
            const name = pick('name') || model;
            if (!model) {
                json(res, 400, { error: '请填写模型名' });
                return;
            }
            const current = getSettings();
            // 同一模型名 + 同一 API 地址视为同一个模型：复用该行（补密钥/改名），不重复添加
            const exist = current.modelProfiles.find((m) => m.model === model && (m.apiBaseUrl || current.apiBaseUrl) === (apiBaseUrl || current.apiBaseUrl));
            const id = exist ? exist.id : 'm' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
            const rows = exist
                ? current.modelProfiles.map((m) => (m.id === id ? { ...m, name, apiKey: apiKey || m.apiKey } : m))
                : [...current.modelProfiles, { id, name, apiBaseUrl, model, apiKey }];
            const next = updateSettings({ modelProfiles: rows, activeModelId: id });
            tools.updateSettings(next);
            for (const ex of executors.values())
                ex.updateSettings(next);
            json(res, 200, {
                ok: true,
                id,
                reused: !!exist,
                message: (exist ? '已更新模型 ' : '已添加模型 ') + name + ' 并设为当前。',
                state: currentState(),
            });
            return;
        }
        // ---- 切换模型（对话框里的下拉）----
        // 带 sessionId = 只改该会话的模型（多对话各记各的）；不带 = 改全局默认模型。
        if (req.method === 'POST' && pathname === '/api/model/select') {
            const body = await readBody(req);
            const raw = body && typeof body === 'object' ? body : {};
            const id = typeof raw.id === 'string' ? raw.id : '';
            const wantedSession = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
            if (wantedSession) {
                const model = sessions.setModel(wantedSession, id);
                if (!model) {
                    json(res, 404, { error: '会话不存在' });
                    return;
                }
                const active = resolveModelSettings({ ...getSettings(), activeModelId: model.modelId });
                broadcast({ type: 'model', sessionId: wantedSession, model });
                json(res, 200, {
                    ok: true,
                    sessionId: wantedSession,
                    modelId: model.modelId,
                    inherited: model.inherited,
                    // 实际生效的模型名（id 无效时会回落为默认模型，界面据此纠正下拉框）
                    model: active.model,
                    state: currentState(wantedSession),
                });
                return;
            }
            const next = updateSettings({ activeModelId: id });
            tools.updateSettings(next);
            const active = resolveModelSettings(next);
            json(res, 200, {
                ok: true,
                activeModelId: next.activeModelId,
                // 实际生效的模型名（id 无效时会回落为全局模型，界面据此纠正下拉框）
                model: active.model,
                state: currentState(),
            });
            return;
        }
        // ---- 窗口 ----
        if (req.method === 'GET' && pathname === '/api/windows') {
            if (!native.available) {
                json(res, 200, { windows: [], nativeAvailable: false, detail: native.detail });
                return;
            }
            try {
                const windows = await native.listWindows();
                json(res, 200, { windows, nativeAvailable: true });
            }
            catch (e) {
                json(res, 200, { windows: [], nativeAvailable: false, detail: e instanceof Error ? e.message : String(e) });
            }
            return;
        }
        if (req.method === 'POST' && pathname === '/api/window/select') {
            const body = await readBody(req);
            const pid = Number(body?.pid) || 0;
            const host = native.available
                ? await tools.selectWindow(pid, typeof body?.title === 'string' ? body.title : undefined)
                : null;
            if (!host) {
                json(res, 400, { error: native.available ? '未找到该窗口' : '原生桥接不可用：' + native.detail });
                return;
            }
            const target = {
                pid: host.pid, hwnd: host.hwnd, title: host.title,
                processName: host.processName, width: host.width, height: host.height,
            };
            broadcast({ type: 'target', sessionId: ensureSession(body?.sessionId), target });
            json(res, 200, { ok: true, target, state: currentState(body?.sessionId) });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/window/clear') {
            tools.clearWindow();
            const body = await readBody(req).catch(() => ({}));
            broadcast({ type: 'target', sessionId: ensureSession(body?.sessionId), target: null });
            json(res, 200, { ok: true });
            return;
        }
        // ---- 运行控制 ----
        if (req.method === 'POST' && pathname === '/api/agent/start') {
            const body = await readBody(req, 24 * 1024 * 1024);
            const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
            const sessionId = ensureSession(body?.sessionId);
            if (!prompt) {
                json(res, 400, { error: '请输入任务描述' });
                return;
            }
            // 多会话：不再限制「只允许一个会话托管窗口」，只需注意同一会话重复提交时注入而不是重开
            const runner = getRunner(sessionId);
            const attachments = parseAttachments(body?.attachments);
            if (runner.isRunning) {
                // 同一个会话正在跑：不拒绝，把这条消息插进正在跑的循环，下一轮请求生效
                const injected = runner.injectUserMessage(prompt, attachments);
                if (injected.ok) {
                    json(res, 200, {
                        ok: true,
                        sessionId,
                        injected: true,
                        turn: runner.currentTurn,
                        state: currentState(sessionId),
                    });
                    return;
                }
                json(res, 400, { error: '无法插入消息（该会话可能已结束，请重新提交）' });
                return;
            }
            // 并发上限 / 起跑逻辑与「选项自动续跑」共用，避免两处口径分叉
            const started = startRun(sessionId, prompt, attachments);
            if (!started.ok) {
                json(res, started.code || 409, {
                    error: started.error,
                    running: started.running,
                    maxConcurrentRuns: started.maxConcurrentRuns,
                });
                return;
            }
            json(res, 200, { ok: true, sessionId });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/agent/message') {
            const body = await readBody(req, 24 * 1024 * 1024);
            const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
            const sessionId = ensureSession(body?.sessionId);
            const runner = runners.get(sessionId);
            if (!prompt) {
                json(res, 400, { error: '请输入要插入的内容' });
                return;
            }
            if (!runner || !runner.isRunning) {
                json(res, 409, { error: '该会话当前没有运行，请直接开始任务', notRunning: true });
                return;
            }
            const injected = runner.injectUserMessage(prompt, parseAttachments(body?.attachments));
            if (!injected.ok) {
                json(res, 400, { error: injected.reason === 'empty' ? '请输入要插入的内容' : '无法插入消息' });
                return;
            }
            json(res, 200, { ok: true, sessionId, injected: true, turn: runner.currentTurn, state: currentState(sessionId) });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/agent/stop') {
            const body = await readBody(req).catch(() => ({}));
            const sessionId = ensureSession(body?.sessionId);
            runners.get(sessionId)?.stop();
            broadcastSessions(); // 侧栏的「运行中」标记要及时消失
            json(res, 200, { ok: true });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/agent/reset') {
            const body = await readBody(req).catch(() => ({}));
            const sessionId = ensureSession(body?.sessionId);
            getRunner(sessionId).reset();
            broadcastSessions();
            json(res, 200, { ok: true, state: currentState(sessionId) });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/agent/clear-timeline') {
            const body = await readBody(req).catch(() => ({}));
            const sessionId = ensureSession(body?.sessionId);
            const runner = getRunner(sessionId);
            runner.timeline.clear();
            broadcast({ type: 'clear', sessionId });
            json(res, 200, { ok: true });
            return;
        }
        // ---- 目录授权响应 ----
        if (req.method === 'POST' && pathname === '/api/access/respond') {
            const body = await readBody(req);
            const requestId = typeof body?.requestId === 'string' ? body.requestId : '';
            const allow = body?.allow === true;
            const pending = pendingAccess.get(requestId);
            if (!pending) {
                json(res, 404, { error: '该授权申请已失效或不存在（服务可能已重启，请重新发起）' });
                return;
            }
            const sessionId = pending.sessionId;
            const verb = accessVerb(pending.kind);
            // 删除授权是一次一议，不写进目录白名单
            if (allow && pending.kind !== 'delete') {
                const list = (pending.kind === 'read' ? readGrantsFor(sessionId) : grantsFor(sessionId)).slice();
                if (!list.some((p) => p.toLowerCase() === pending.path.toLowerCase()))
                    list.push(pending.path);
                if (pending.kind === 'read') {
                    saveReadGrants(sessionId, list);
                }
                else {
                    saveGrants(sessionId, list);
                }
                // 只刷新「被批准的这个会话」及其子孙会话的执行器：其它会话不该拿到这次授权
                refreshGrants(sessionId);
            }
            settleAccess(requestId, allow, (allow ? '已授权' : '已拒绝') + verb + '：' + pending.path);
            const scope = grantScope(sessionId);
            json(res, 200, {
                ok: true,
                grants: scope.writable,
                readGrants: scope.readable,
                grantsInherited: scope.inheritedWritable,
                readGrantsInherited: scope.inheritedReadable,
            });
            return;
        }
        // ---- 插件 ----
        // ---- 选项卡片响应（用户在界面上点选）----
        if (req.method === 'POST' && pathname === '/api/choice/respond') {
            const body = await readBody(req);
            const requestId = typeof body?.requestId === 'string' ? body.requestId : '';
            const pending = pendingChoices.get(requestId);
            if (!pending) {
                json(res, 404, { error: '该选项请求已失效或不存在' });
                return;
            }
            const picked = [];
            const rawSelected = Array.isArray(body?.selected) ? body.selected : [];
            for (const v of rawSelected) {
                const key = typeof v === 'string' ? v.trim() : '';
                if (!key)
                    continue;
                const hit = pending.options.find((o) => o.label === key || (o.value && o.value === key));
                if (hit && !picked.some((p) => p.label === hit.label))
                    picked.push(hit);
                if (!pending.multiple && picked.length >= 1)
                    break;
            }
            const customRaw = pending.allowCustom && typeof body?.custom === 'string' ? body.custom.trim() : '';
            const custom = customRaw.slice(0, 2000);
            if (picked.length === 0 && !custom) {
                json(res, 400, {
                    error: '请选择一个选项（或填写自定义内容）',
                    options: pending.options.map((o) => o.label),
                    multiple: pending.multiple,
                });
                return;
            }
            const patch = {
                accessStatus: 'granted',
                choiceStatus: 'answered',
                choiceSelected: picked.map((o) => o.label),
                text: pending.question,
            };
            if (custom)
                patch.choiceCustomText = custom;
            pendingChoices.delete(requestId);
            clearTimeout(pending.timer);
            const runner = getRunner(pending.sessionId);
            runner.timeline.update(requestId, patch);
            broadcast({ type: 'item_update', sessionId: pending.sessionId, id: requestId, patch });
            // 服务端自动带着选择续跑：页面关掉也不影响（在跑就注入，空闲就新起一轮）
            const answerText = choiceToUserMessage(pending.question, picked, custom);
            let mode = 'started';
            let warning = '';
            if (runner.isRunning) {
                const injected = runner.injectUserMessage(answerText);
                mode = injected.ok ? 'injected' : 'started';
            }
            if (mode === 'started') {
                const started = startRun(pending.sessionId, answerText);
                if (!started.ok) {
                    mode = 'blocked';
                    warning = started.error || '无法自动继续';
                    runner.timeline.add('system', '选项已记录，但自动继续失败：' + warning + '（可手动发一条消息继续）');
                    broadcastSessions();
                }
            }
            json(res, 200, {
                ok: true,
                selected: picked.map((o) => o.label),
                custom,
                sessionId: pending.sessionId,
                mode,
                warning,
            });
            return;
        }
        if (req.method === 'GET' && pathname === '/api/plugins') {
            json(res, 200, pluginState());
            return;
        }
        if (req.method === 'POST' && pathname === '/api/plugins/reload') {
            try {
                pluginRegistry.reload();
            }
            catch {
                /* 重载失败保持原清单，核心不受影响 */
            }
            const payload = pluginState();
            broadcast({ type: 'plugins', plugins: payload });
            json(res, 200, { ok: true, plugins: payload });
            return;
        }
        // ---- 单个插件：独立开启 / 关闭 ----
        if (req.method === 'POST' && pathname === '/api/plugins/toggle') {
            const body = await readBody(req);
            const id = typeof body?.id === 'string' ? body.id.trim() : '';
            if (!id) {
                json(res, 400, { error: '缺少插件 id' });
                return;
            }
            const enabled = body?.enabled === true;
            const r = pluginRegistry.setEnabled(id, enabled);
            const payload = pluginState();
            broadcast({ type: 'plugins', plugins: payload });
            if (!r.ok) {
                json(res, 400, { error: r.error, plugins: payload });
                return;
            }
            json(res, 200, { ok: true, id, enabled, availableToolCount: pluginRegistry.availableToolCount, plugins: payload });
            return;
        }
        // ---- 单个插件：删除（移入回收站，可手工找回）----
        if (req.method === 'POST' && pathname === '/api/plugins/remove') {
            const body = await readBody(req);
            const id = typeof body?.id === 'string' ? body.id.trim() : '';
            if (!id) {
                json(res, 400, { error: '缺少插件 id' });
                return;
            }
            const r = pluginRegistry.remove(id);
            const payload = pluginState();
            broadcast({ type: 'plugins', plugins: payload });
            if (!r.ok) {
                json(res, 400, { error: r.error, plugins: payload });
                return;
            }
            json(res, 200, { ok: true, id, movedTo: r.movedTo, availableToolCount: pluginRegistry.availableToolCount, plugins: payload });
            return;
        }
        // ---- 插件调用审计响应 ----
        if (req.method === 'POST' && pathname === '/api/plugin/respond') {
            const body = await readBody(req);
            const requestId = typeof body?.requestId === 'string' ? body.requestId : '';
            const decision = body?.decision === 'allow' ? 'allow' : body?.decision === 'session' ? 'session' : 'deny';
            const pending = pendingPluginAudits.get(requestId);
            if (!pending) {
                json(res, 404, { error: '该审计请求已失效或不存在（服务可能已重启，请重新发起）' });
                return;
            }
            const sessionId = pending.sessionId;
            if (decision === 'session') {
                const set = sessionPluginAllow.get(sessionId) || new Set();
                set.add(pending.pluginId);
                sessionPluginAllow.set(sessionId, set);
            }
            logPluginAudit({ sessionId, pluginId: pending.pluginId, tool: pending.tool, decision: 'user-' + decision });
            settlePluginAudit(requestId, decision !== 'deny', decision === 'deny'
                ? '已拒绝该插件调用'
                : (decision === 'session' ? '已允许（本会话内该插件不再逐次询问，仍写审计日志）' : '已允许本次调用'));
            json(res, 200, { ok: true });
            return;
        }
        if (req.method === 'POST' && pathname === '/api/test-connection') {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 40_000);
            try {
                const result = await testConnections(getSettings(), controller.signal);
                json(res, 200, result);
            }
            finally {
                clearTimeout(timer);
            }
            return;
        }
        // ---- TTS 代理 ----
        if (req.method === 'POST' && pathname === '/api/tts') {
            const body = await readBody(req, 200_000);
            const text = typeof body?.text === 'string' ? body.text.trim() : '';
            if (!text) {
                json(res, 400, { error: 'text 为空' });
                return;
            }
            const s = getSettings();
            if (!s.cloudTtsBaseUrl.trim()) {
                json(res, 400, { error: '未配置云端 TTS 地址（设置 → 语音）' });
                return;
            }
            const base = s.cloudTtsBaseUrl.trim().replace(/\/+$/, '');
            const target = /\/audio\/speech$/.test(base) ? base : base + '/audio/speech';
            const headers = { 'Content-Type': 'application/json' };
            if (s.cloudTtsApiKey.trim())
                headers.Authorization = 'Bearer ' + s.cloudTtsApiKey.trim();
            const upstream = await fetch(target, {
                method: 'POST',
                headers,
                body: JSON.stringify({ model: s.cloudTtsModel, voice: s.cloudTtsVoice, input: text, response_format: 'wav' }),
            });
            if (!upstream.ok) {
                const msg = await upstream.text().catch(() => '');
                json(res, 502, { error: '上游 TTS 失败: HTTP ' + upstream.status + ' ' + msg.slice(0, 300) });
                return;
            }
            const buf = Buffer.from(await upstream.arrayBuffer());
            res.writeHead(200, {
                'Content-Type': upstream.headers.get('content-type') || 'audio/wav',
                'Cache-Control': 'no-store',
                'Content-Length': buf.length,
            });
            res.end(buf);
            return;
        }
        // ---- 单个会话的文档 ----
        if (req.method === 'GET' && pathname === '/api/record') {
            const id = ensureSession(url.searchParams.get('session') || undefined);
            json(res, 200, { markdown: sessionRecord(id), path: sessions.recordPath(id), sessionId: id });
            return;
        }
        if (req.method === 'GET' && pathname === '/api/notes') {
            const id = ensureSession(url.searchParams.get('session') || undefined);
            const md = sessionNotes(id);
            json(res, 200, { markdown: md, length: md.length, max: getSettings().notesMaxChars, path: sessions.notesPath(id), sessionId: id });
            return;
        }
        json(res, 404, { error: 'not found' });
    }
    catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (!res.headersSent)
            json(res, 500, { error: message });
        else
            res.end();
    }
});
server.listen(PORT, HOST, () => {
    const s = getSettings();
    if (!fs.existsSync(s.workspacePath)) {
        try {
            fs.mkdirSync(s.workspacePath, { recursive: true });
        }
        catch {
            /* ignore */
        }
    }
    const first = sessions.ensureDefault();
    tools.bindSession({
        id: first.id,
        title: first.title,
        recordPath: sessions.recordPath(first.id),
        notesPath: sessions.notesPath(first.id),
    });
    console.log('ContinuousAgent 已启动: http://' + HOST + ':' + PORT);
    console.log('数据目录: ' + dataDirPath());
    console.log('工作空间: ' + (s.workspacePath || defaultWorkspace()));
    console.log('会话: ' + sessions.list().length + ' 个（记录与笔记按会话隔离在 sessions/<id>/）');
    if (!native.supported) {
        console.log('原生桥接不可用：当前平台 ' + process.platform);
    }
    else {
        // 掉线 / 自动重启都要推给前端：否则横幅会永久停在「原生控制不可用」，
        // 直到用户手动重启服务（这正是本次故障暴露的问题）
        native.setChangeListener((available, detail) => {
            broadcast({ type: 'native', available, detail });
            console.log((available ? '原生桥接已连接：' : '原生桥接不可用：') + detail);
        });
        native.start().then((ok) => {
            console.log(ok ? '原生桥接已就绪：' + native.detail : '原生桥接启动失败：' + native.detail);
            broadcast({ type: 'native', available: native.available, detail: native.detail });
        });
    }
});
const shutdown = () => {
    console.log('正在退出…');
    for (const [id, timer] of persistTimers) {
        clearTimeout(timer);
        const runner = runners.get(id);
        if (runner) {
            const snap = runner.snapshot();
            sessions.saveTimeline(id, snap.timeline);
            sessions.saveHistory(id, snap.history);
            sessions.saveRuntime(id, {
                turn: snap.turn,
                promptTokens: snap.promptTokens,
                completionTokens: snap.completionTokens,
                cachedTokens: snap.cachedTokens,
            });
        }
    }
    tools.dispose();
    for (const ex of executors.values()) {
        try {
            ex.dispose();
        }
        catch {
            /* ignore */
        }
    }
    executors.clear();
    native.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
//# sourceMappingURL=index.js.map