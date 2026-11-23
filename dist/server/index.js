import http from 'node:http';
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
/**
 * 模型申请工作空间外目录时：在时间线里放一张确认卡片，等用户点“允许/拒绝”。
 * bound 给子会话用：卡片必须落在它自己的时间线里，不能借用「最近活跃会话」。
 */
function makeAccessBroker(bound) {
    return {
        ask: (target, reason, kind) => new Promise((resolve) => {
            const sessionId = bound || ensureSession(lastSessionId || undefined);
            const runner = getRunner(sessionId);
            const verb = kind === 'read' ? '读取' : '写入';
            const item = runner.timeline.add('access', '申请' + verb + '：' + target, {
                accessPath: target,
                accessReason: reason,
                accessKind: kind,
                accessStatus: 'pending',
                accessRequestId: '',
            });
            item.accessRequestId = item.id;
            const timer = setTimeout(() => {
                pendingAccess.delete(item.id);
                const patch = { accessStatus: 'denied', text: verb + '授权申请已超时（5 分钟未确认）' };
                runner.timeline.update(item.id, patch);
                broadcast({ type: 'item_update', sessionId, id: item.id, patch });
                resolve(false);
            }, 5 * 60_000);
            pendingAccess.set(item.id, { sessionId, path: target, kind, resolve, timer });
            broadcast({ type: 'item_add', sessionId, item });
        }),
    };
}
/** 主会话（全局执行器）的目录授权代理。 */
const accessBroker = makeAccessBroker();
tools.setAccessBroker(accessBroker);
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
 */
/** 插件调用审计代理；bound 给子会话用（卡片落它自己的时间线）。 */
function makePluginAuditor(bound) {
    return (req) => new Promise((resolve) => {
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
            const timer = setTimeout(() => {
                pendingPluginAudits.delete(item.id);
                const patch = {
                    accessStatus: 'denied',
                    text: '插件调用审计超时（2 分钟未确认），已拒绝执行：' + req.pluginName + ' / ' + req.tool,
                };
                runner.timeline.update(item.id, patch);
                broadcast({ type: 'item_update', sessionId, id: item.id, patch });
                logPluginAudit({ sessionId, pluginId: req.pluginId, tool: req.tool, decision: 'timeout' });
                resolve(false);
            }, 2 * 60_000);
            pendingPluginAudits.set(item.id, { sessionId, pluginId: req.pluginId, tool: req.tool, resolve, timer });
            broadcast({ type: 'item_add', sessionId, item });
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
        timeline: runner.timeline.items.map((it) => it.kind === 'access' && it.accessStatus === 'pending' && !pendingAccess.has(it.id) && !pendingPluginAudits.has(it.id)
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
const AUTH_OPEN_PATHS = new Set(['/api/auth/state', '/api/auth/login']);
/** 密码登录后的会话令牌仓库（落 <DATA_DIR>/auth_sessions.json，只存 sha256）。 */
const authSessions = new AuthSessions(path.join(dataDirPath(), 'auth_sessions.json'));
/** 登录失败节流（纯内存，重启即清）。 */
const loginThrottle = new LoginThrottle();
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
    const passwordSet = !!getSettings().passwordHash;
    // 1) 环境变量令牌（CONTINUOUS_AGENT_TOKEN）始终有效，向后兼容
    if (TOKEN && token === TOKEN)
        return true;
    // 2) 密码登录换来的会话令牌
    if (authSessions.check(token))
        return true;
    // 3) 既没设环境令牌也没设密码 = 自动登录
    if (!TOKEN && !passwordSet)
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
            json(res, 200, {
                passwordSet: !!getSettings().passwordHash,
                authenticated: authorized(req, url),
                envToken: !!TOKEN,
                minLength: PASSWORD_MIN_LENGTH,
                sessions: authSessions.count(),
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
            if (stored && !verifyPassword(password, stored)) {
                loginThrottle.fail(key);
                json(res, 401, { error: '密码不正确' });
                return;
            }
            loginThrottle.reset(key);
            const token = authSessions.issue();
            json(res, 200, { ok: true, token, passwordSet: !!stored });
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
            // 并发上限：多个会话可以同时跑，但要有上限，否则会同时争用同一目标窗口 / 同一批文件
            const running = runningIds();
            const limit = Math.max(1, getSettings().maxConcurrentRuns);
            if (running.size >= limit) {
                json(res, 409, {
                    error: '并发运行已达上限（' + limit + ' 个会话）：请等其中一个结束，或在设置里调高「并发运行上限」',
                    running: [...running],
                    maxConcurrentRuns: limit,
                });
                return;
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
            }, attachments).finally(() => {
                if (!isSub)
                    autoNameSession(sessionId, prompt);
                broadcastSessions();
            });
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
                json(res, 404, { error: '该授权申请已过期或不存在' });
                return;
            }
            pendingAccess.delete(requestId);
            clearTimeout(pending.timer);
            const sessionId = pending.sessionId;
            const runner = getRunner(sessionId);
            const verb = pending.kind === 'read' ? '读取' : '写入';
            if (allow) {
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
            const patch = allow
                ? { accessStatus: 'granted', text: '已授权' + verb + '：' + pending.path }
                : { accessStatus: 'denied', text: '已拒绝' + verb + '：' + pending.path };
            runner.timeline.update(requestId, patch);
            broadcast({ type: 'item_update', sessionId, id: requestId, patch });
            pending.resolve(allow);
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
                json(res, 404, { error: '该审计请求已过期或不存在' });
                return;
            }
            pendingPluginAudits.delete(requestId);
            clearTimeout(pending.timer);
            const sessionId = pending.sessionId;
            const runner = getRunner(sessionId);
            const patch = decision === 'deny'
                ? { accessStatus: 'denied', text: '已拒绝该插件调用' }
                : { accessStatus: 'granted', text: decision === 'session' ? '已允许（本会话内该插件不再逐次询问，仍写审计日志）' : '已允许本次调用' };
            if (decision === 'session') {
                const set = sessionPluginAllow.get(sessionId) || new Set();
                set.add(pending.pluginId);
                sessionPluginAllow.set(sessionId, set);
            }
            runner.timeline.update(requestId, patch);
            broadcast({ type: 'item_update', sessionId, id: requestId, patch });
            logPluginAudit({ sessionId, pluginId: pending.pluginId, tool: pending.tool, decision: 'user-' + decision });
            pending.resolve(decision !== 'deny');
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