#!/usr/bin/env node
// 子会话（sub-session）回归：源码/产物接线 + 场景白名单 + 真实循环 e2e。
// 运行：node scripts/sub-session-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const fails = [];
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fails.push(name); console.log('  FAIL ' + name + (extra === undefined ? '' : ' → ' + extra)); }
}
const eq = (a, b, name) => ok(a === b, name, 'got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b));
const inc = (hay, needle, name) => ok(typeof hay === 'string' && hay.includes(needle), name, 'missing: ' + needle);
const count = (hay, needle) => (typeof hay === 'string' ? hay.split(needle).length - 1 : 0);
const atLeast = (hay, needle, n, name) => {
  const c = count(hay, needle);
  ok(c >= n, name, 'count=' + c + ' want>=' + n + ' (' + needle + ')');
};

const rel = {
  sessions: 'src/server/sessions.ts',
  index: 'src/server/index.ts',
  tools: 'src/server/tools.ts',
  agent: 'src/server/agent.ts',
  scenes: 'src/shared/scenes.ts',
  types: 'src/shared/types.ts',
  client: 'src/client/main.ts',
  css: 'public/styles.css',
};
const src = {};
for (const [k, p] of Object.entries(rel)) src[k] = fs.readFileSync(path.join(ROOT, p), 'utf8');

// ---------- 1) 源码接线 ----------
console.log('\n[1] 源码接线');
inc(src.types, 'parentId: string | null;', '1.1 types: SessionInfo.parentId');
inc(src.sessions, 'parentId?: string', '1.2 sessions: SessionMeta.parentId');
inc(src.sessions, 'rootOf(id: string): string', '1.3 sessions: rootOf');
inc(src.sessions, 'childrenOf(id: string): SessionMeta[]', '1.4 sessions: childrenOf');
inc(src.sessions, 'isSubSession(id: string): boolean', '1.5 sessions: isSubSession');
inc(src.sessions, 'create(title?: string, parentId?: string): SessionMeta', '1.6 sessions: create 支持 parentId');
inc(src.sessions, 'toolScene: parent ? this.sceneOf(parent.id).toolScene : DEFAULT_SCENE', '1.7 sessions: 子会话继承父场景');
atLeast(src.sessions, 'this.rootOf(id)', 1, '1.8 sessions: notesPath 指向根会话');
inc(src.sessions, 'this.childrenOf(id)', '1.9 sessions: 删除时级联处理子会话');
inc(src.sessions, 'parentId: m.parentId ?? null', '1.10 sessions: 下发 parentId');

inc(src.scenes, 'subSessions: boolean', '1.11 scenes: subSessions 字段');
inc(src.scenes, 'subSessionBrief: string', '1.12 scenes: subSessionBrief 字段');
eq(count(src.scenes, 'subSessions:'), 9, '1.13 scenes: 8 档都声明 subSessions（+1 处接口定义）');
eq(count(src.scenes, 'subSessionBrief:'), 9, '1.14 scenes: 8 档都有 brief（+1 处接口定义）');
ok(/id: 'game',[\s\S]{0,400}?subSessions: false/.test(src.scenes), '1.15 scenes: game 禁用子会话');
ok(/id: 'chat',[\s\S]{0,400}?subSessions: false/.test(src.scenes), '1.16 scenes: chat 禁用子会话');
ok(/id: 'coding',[\s\S]{0,400}?subSessions: true/.test(src.scenes), '1.17 scenes: coding 可用');
ok(/id: 'slides',[\s\S]{0,400}?subSessions: true/.test(src.scenes), '1.18 scenes: slides 可用');
ok(/id: 'security',[\s\S]{0,400}?subSessions: true/.test(src.scenes), '1.19 scenes: security 可用');
ok(/id: 'research',[\s\S]{0,400}?subSessions: true/.test(src.scenes), '1.20 scenes: research 可用');

// 多会话改造后：子会话不再有独立执行器池，改为「每会话一个执行器」（executors Map + sessionExecutor）
atLeast(src.index, 'sessionExecutor(', 3, '1.21 index: 每会话执行器 sessionExecutor（多会话）');
atLeast(src.index, 'wireSessionExecutor', 2, '1.22 index: wireSessionExecutor 接线');
inc(src.index, 'executors.set(', '1.22b index: executors 按会话缓存执行器');
inc(src.index, 'setSubSessionSpawner(null)', '1.23 index: 子会话不能再发布子会话');
atLeast(src.index, 'sharedNotes: true', 1, '1.24 index: 子会话共享笔记');
atLeast(src.index, 'subSession: true', 1, '1.25 index: 子会话标记');
atLeast(src.index, 'relayChildProgress', 2, '1.26 index: 进度回传');
atLeast(src.index, 'relayStateToParent', 2, '1.27 index: 状态回传');
atLeast(src.index, 'subSessionProgress', 2, '1.28 index: 进度汇总');
ok(/void\s+this\.runners|void\s+runner\.start|void\s+this\.runners\.get/.test(src.index) || /void\s+\w+\.start\(/.test(src.index), '1.29 index: 子会话启动不 await（异步）');
inc(src.index, "isSubSession(sessionId)", '1.30 index: getRunner 按 isSubSession 分流');

atLeast(src.tools, 'spawn_sub_session', 4, '1.31 tools: spawn_sub_session 工具');
atLeast(src.tools, 'sub_session_status', 4, '1.32 tools: sub_session_status 工具');
inc(src.tools, '子会话不能再发布子会话', '1.33 tools: 一层限制文案');
inc(src.tools, '子会话不能修改工作笔记', '1.34 tools: 笔记只读（覆盖）');
inc(src.tools, '子会话不能追加工作笔记', '1.35 tools: 笔记只读（追加）');
inc(src.tools, '子会话对全局技巧库只读', '1.36 tools: 技巧库只读');
inc(src.tools, '不使用子会话', '1.37 tools: 场景禁用文案');
atLeast(src.tools, 'this.session.sharedNotes', 2, '1.38 tools: 笔记只读判定');
atLeast(src.tools, 'this.subSessionSpawner', 2, '1.39 tools: spawn 回调');
atLeast(src.tools, 'this.subSessionLister', 2, '1.40 tools: lister 回调');
inc(src.tools, '统一要求（已随任务同步给子会话）', '1.41 tools: 回显统一要求');

atLeast(src.agent, 'injectSystemNote', 1, '1.42 agent: 定义 injectSystemNote');
atLeast(src.index, 'injectSystemNote', 1, '1.42b index: 进度回传注入 system 项');
atLeast(src.index, 'tools.setSubSessionSpawner(', 1, '1.42c index: 主会话执行器注册真实 spawner');
atLeast(src.index, 'tools.setSubSessionLister(', 1, '1.42d index: 主会话执行器注册 lister');
inc(src.agent, 'subSession: !!', '1.43 agent: 启动时绑定 subSession');

inc(src.client, "'session-item' + (sub ? ' sub' : '')", '1.44 client: 二级子项类名');
inc(src.client, "'session-branch'", '1.45 client: 分支标记');
inc(src.client, 'dataset.parent', '1.46 client: 标记父会话');
inc(src.css, '.session-item.sub', '1.47 css: 子会话样式');
inc(src.css, '.session-branch', '1.48 css: 分支标记样式');

// ---------- 2) 编译产物接线 ----------
console.log('\n[2] 编译产物');
const distFiles = {
  sessions: 'dist/server/sessions.js',
  index: 'dist/server/index.js',
  tools: 'dist/server/tools.js',
  agent: 'dist/server/agent.js',
  scenes: 'dist/shared/scenes.js',
  client: 'dist/public/client/main.js',
  css: 'public/styles.css',
};
const dist = {};
let distReady = true;
for (const [k, p] of Object.entries(distFiles)) {
  const full = path.join(ROOT, p);
  if (!fs.existsSync(full)) { distReady = false; console.log('  MISSING ' + p); continue; }
  dist[k] = fs.readFileSync(full, 'utf8');
}
ok(distReady, '2.1 全部产物存在（先 npm run build）');
if (distReady) {
  inc(dist.sessions, 'rootOf', '2.2 dist sessions: rootOf');
  inc(dist.sessions, 'childrenOf', '2.3 dist sessions: childrenOf');
  inc(dist.sessions, 'isSubSession', '2.4 dist sessions: isSubSession');
  inc(dist.sessions, 'parentId', '2.5 dist sessions: parentId');
  inc(dist.index, 'sessionExecutor(', '2.6 dist index: sessionExecutor');
  inc(dist.index, 'wireSessionExecutor', '2.7 dist index: wireSessionExecutor');
  inc(dist.index, 'spawnSubSession', '2.8 dist index: spawnSubSession');
  inc(dist.index, 'relayChildProgress', '2.9 dist index: relayChildProgress');
  inc(dist.tools, 'spawn_sub_session', '2.10 dist tools: spawn_sub_session');
  inc(dist.tools, 'sub_session_status', '2.11 dist tools: sub_session_status');
  inc(dist.tools, '子会话对全局技巧库只读', '2.12 dist tools: 技巧库只读文案');
  inc(dist.agent, 'injectSystemNote', '2.13 dist agent: injectSystemNote');
  inc(dist.client, 'session-branch', '2.14 dist client: session-branch');
  inc(dist.client, "sub ? ' sub' : ''", '2.15 dist client: 二级子项类名');
  inc(dist.css, '.session-item.sub', '2.16 css: 子会话样式');
}

// ---------- 3) 场景数据单测 ----------
console.log('\n[3] 场景白名单（dist/shared/scenes.js）');
const scenesMod = await import(pathToFileURL(path.join(ROOT, 'dist/shared/scenes.js')).href);
const allScenes = scenesMod.SCENES;
eq(allScenes.length, 8, '3.1 共 8 档场景');
const allow = allScenes.filter((s) => s.subSessions).map((s) => s.id).sort();
const deny = allScenes.filter((s) => !s.subSessions).map((s) => s.id).sort();
eq(deny.join(','), 'chat,game', '3.2 禁用档只有 chat / game');
eq(allow.join(','), 'coding,general,office,research,security,slides', '3.3 其余 6 档可用');
ok(allScenes.every((s) => (s.subSessions ? String(s.subSessionBrief || '').trim().length > 10 : s.subSessionBrief === '')), '3.4 可用档必有 brief、禁用档为空');
const codingBrief = scenesMod.getScene('coding').subSessionBrief;
ok(codingBrief.includes('风格') && codingBrief.includes('文件范围'), '3.5 coding brief 覆盖范围与风格统一');
const slidesBrief = scenesMod.getScene('slides').subSessionBrief;
ok(slidesBrief.includes('大纲') && slidesBrief.includes('模板'), '3.6 slides brief 覆盖主体性与版式统一');
const secBrief = scenesMod.getScene('security').subSessionBrief;
ok(secBrief.includes('知识库') && secBrief.includes('行动'), '3.7 security brief 覆盖知识库与行动');
const resBrief = scenesMod.getScene('research').subSessionBrief;
ok(resBrief.includes('检索') && resBrief.includes('来源'), '3.8 research brief 覆盖检索与来源风格');

// ---------- 4) e2e：真实循环 + SSE mock ----------
console.log('\n[4] e2e：异步子会话 + 进度回传 + 只读约束');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAIN_PROMPT = 'MAIN_TASK_MARK 主会话：请派发一个子任务并汇总进度。';
const CHILD_PROMPT = 'SUB_TASK_MARK 子会话：把 CHILD_RECORD_MARK 写进自己的工作记录，并尝试改笔记与技巧库。';
const GAME_PROMPT = 'GAME_TASK_MARK 游戏任务：试试发布子会话。';

let mockRequests = 0;
let callSeq = 0;
const flows = { main: 0, child: 0, game: 0 };
const badHistory = [];

function classify(messages) {
  const userText = messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  if (userText.includes('SUB_TASK_MARK')) return 'child';
  if (userText.includes('GAME_TASK_MARK')) return 'game';
  return 'main';
}
// 自校验：assistant.tool_calls 必须有齐全的 tool 结果，否则回 400（与真实服务端一致）
function historyBroken(messages) {
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const ids = m.tool_calls.map((c) => c.id);
      let j = i + 1;
      const got = new Set();
      while (j < messages.length && messages[j].role === 'tool') { got.add(messages[j].tool_call_id); j++; }
      const missing = ids.filter((x) => !got.has(x));
      if (missing.length > 0) return 'tool_calls 缺结果: ' + missing.join(',');
      i = j;
      continue;
    }
    i++;
  }
  return null;
}

function toolCall(name, args) {
  return { id: 'call_' + ++callSeq, name, args };
}
function sse(res, payload, delay) {
  setTimeout(() => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    if (payload.text) send({ choices: [{ delta: { content: payload.text } }] });
    if (payload.calls) {
      send({ choices: [{ delta: { tool_calls: payload.calls.map((c, idx) => ({ index: idx, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } }] });
    }
    send({ choices: [{ delta: {}, finish_reason: payload.calls ? 'tool_calls' : 'stop' }] });
    send({ usage: { prompt_tokens: 1500, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 0 } } });
    res.write('data: [DONE]\n\n');
    res.end();
  }, delay);
}

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    mockRequests++;
    const broken = historyBroken(messages);
    if (broken) { badHistory.push(broken); res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: broken } })); return; }
    const who = classify(messages);
    const round = messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length;
    flows[who] = (flows[who] || 0) + 1;

    if (who === 'main') {
      if (round === 0) {
        sse(res, { calls: [
          toolCall('update_work_record', { content: '# 计划\n\n## 任务目标\nMAIN_RECORD_MARK 主会话记录\n\n## 任务计划\n- [ ] P1 派发子任务\n' }),
          toolCall('spawn_sub_session', { title: '子任务甲', prompt: CHILD_PROMPT }),
        ] }, 60);
        return;
      }
      if (round === 1) { sse(res, { calls: [toolCall('sub_session_status', {})] }, 60); return; }
      sse(res, { text: '主会话收尾 MAIN_DONE_MARK [[DONE]]' }, 60);
      return;
    }
    if (who === 'child') {
      if (round === 0) {
        sse(res, { calls: [
          toolCall('update_work_record', { content: '# 计划\n\n## 任务目标\nCHILD_RECORD_MARK 子会话独立记录\n\n## 任务计划\n- [ ] P1 子任务步骤\n' }),
          toolCall('update_work_notes', { content: '子会话尝试覆盖父会话笔记 NOTES_HACK_MARK' }),
          toolCall('global_tips', { action: 'add', text: '子会话尝试写入的技巧 TIPS_HACK_MARK' }),
          toolCall('spawn_sub_session', { title: '孙任务', prompt: 'NESTED_TASK_MARK' }),
        ] }, 700);
        return;
      }
      sse(res, { text: '子会话完成 CHILD_DONE_MARK [[DONE]]' }, 700);
      return;
    }
    // game
    if (round === 0) { sse(res, { calls: [toolCall('spawn_sub_session', { title: '不该出现的子会话', prompt: CHILD_PROMPT })] }, 60); return; }
    sse(res, { text: '游戏会话结束 [[DONE]]' }, 60);
  });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-sub-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(ws, { recursive: true });
const writeJson = (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8');

const mockPort = await freePort();
const port = await freePort();
await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

writeJson(path.join(dataDir, 'settings.json'), {
  apiBaseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
  apiKey: 'test-key',
  model: 'mock-model',
  workspacePath: ws,
  continuousMode: false,
  maxTurns: 8,
  toolScene: 'coding',
  sceneGuideEnabled: true,
  globalTipsEnabled: true,
  changedBackupEnabled: false,
});

const server = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += String(d); });
server.stderr.on('data', (d) => { serverLog += String(d); });

const base = 'http://127.0.0.1:' + port;
async function api(pathname, init) {
  const r = await fetch(base + pathname, init);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}
async function waitReady(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await api('/api/state'); if (r.status === 200) return true; } catch { /* retry */ }
    await sleep(200);
  }
  return false;
}
const sidOf = (r) => (typeof r?.session === 'string' ? r.session : (r?.session?.id || r?.id || ''));

let serverPid = server.pid;
try {
  eq(await waitReady(), true, '4.1 隔离实例就绪');
  if (serverLog) console.log('  服务日志片段：' + serverLog.slice(0, 300).replace(/\n/g, ' | '));

  // 主会话（coding 场景）
  const created = await api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const mainId = sidOf(created.json);
  ok(!!mainId, '4.2 创建主会话', created.text.slice(0, 120));
  const sceneRes = await api('/api/sessions/' + mainId + '/scene', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ toolScene: 'coding' }) });
  eq(sceneRes.json?.scene?.toolScene, 'coding', '4.3 主会话场景设为 coding');

  const started = await api('/api/agent/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: mainId, prompt: MAIN_PROMPT }) });
  eq(started.status, 200, '4.4 启动主会话');

  const stateOf = async (id) => (await api('/api/state?session=' + encodeURIComponent(id))).json;
  const waitTurn = async (id, pred, timeoutMs) => {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < timeoutMs) {
      last = await stateOf(id);
      if (pred(last)) return last;
      await sleep(150);
    }
    return last;
  };

  // 等到主会话结束
  const mainEnd = await waitTurn(mainId, (s) => s?.status && s.status.running === false && /完成|结束|最大轮数|错误|中断/.test(String(s.status.detail || s.status.state || '')), 30000);
  const mainStatus = mainEnd?.status || {};
  ok(mainStatus.running === false, '4.5 主会话已结束（不等待子会话也收尾）', JSON.stringify(mainStatus));
  const st = await stateOf(mainId);
  const mainStates = (st.timeline || []).filter((x) => x.kind === 'system').map((x) => String(x.text || ''));

  // 子会话存在且挂在主会话下
  const childMeta = (st.sessions || []).find((x) => x.parentId === mainId);
  ok(!!childMeta, '4.6 会话列表里有子会话（parentId 指向主会话）', JSON.stringify((st.sessions || []).map((x) => [x.id, x.parentId])));
  const childId = childMeta?.id || '';

  // 主会话时间线：spawn 结果 + 进度回传
  const mainTools = (st.timeline || []).filter((x) => x.kind === 'tool');
  const spawnTool = mainTools.find((x) => x.title === 'spawn_sub_session');
  ok(!!spawnTool, '4.7 主会话调用了 spawn_sub_session');
  ok(String(spawnTool?.detail || '').includes('不必等待'), '4.8 spawn 结果说明「不必等待」', String(spawnTool?.detail || '').slice(0, 200));
  ok(String(spawnTool?.detail || '').includes('统一要求'), '4.9 spawn 结果回显场景统一要求');
  ok(/统一要求[^\n]*文件范围/.test(String(spawnTool?.detail || '')), '4.10 统一要求含 coding 的文件范围与风格口径');
  ok(mainStates.some((t) => t.includes('【子会话「')), '4.11 主会话时间线收到子会话进度 system 项', mainStates.slice(-3).join(' / ').slice(0, 240));
  ok(mainStates.some((t) => t.includes('第 1 轮进行中') || t.includes('轮进行中')), '4.12 进度项含轮次信息');
  const statusTool = mainTools.find((x) => x.title === 'sub_session_status');
  ok(!!statusTool && String(statusTool.detail || '').includes('子会话进度'), '4.13 sub_session_status 可用');
  ok(!!childId && !!statusTool && String(statusTool.detail || '').includes(childId), '4.14 进度汇总里含子会话 id');
  ok(!!childId && !!statusTool && /运行中|已停止/.test(String(statusTool.detail || '')), '4.15 进度汇总含运行状态');

  // 等子会话结束
  const childEnd = childId ? await waitTurn(childId, (s) => s?.status && s.status.running === false && /完成|结束|错误|中断|最大轮数/.test(String(s.status.detail || s.status.state || '')), 30000) : null;
  const childSt = childId ? await stateOf(childId) : null;
  ok(!!childId && childEnd?.status?.running === false, '4.16 子会话已结束', JSON.stringify(childEnd?.status));
  ok(!!childId && !!childEnd?.status, '4.17 子会话有独立状态', JSON.stringify(childEnd?.status));

  // 主会话先结束、子会话后结束 → 异步不阻塞
  ok(flows.child >= 2, '4.18 mock 收到子会话请求（真的跑起来了）', 'child=' + flows.child);

  // 进度回传最终态
  const st2 = await stateOf(mainId);
  const mainStates2 = (st2.timeline || []).filter((x) => x.kind === 'system').map((x) => String(x.text || ''));
  ok(mainStates2.some((t) => t.includes('【子会话「') && /已完成|已结束|出错|已停止|中断/.test(t)), '4.19 子会话结束后向主会话回传终态', mainStates2.slice(-3).join(' / ').slice(0, 240));

  // 场景继承
  eq(String(childSt?.scene?.toolScene || ''), 'coding', '4.20 子会话继承父会话场景 coding');

  // 独立工作记录 + 共享只读笔记
  const recMain = path.join(ws, 'sessions', mainId, 'work_state.md');
  const recChild = path.join(ws, 'sessions', childId, 'work_state.md');
  const notesMain = path.join(ws, 'sessions', mainId, 'work_notes.md');
  const notesChildDir = path.join(ws, 'sessions', childId, 'work_notes.md');
  ok(fs.existsSync(recMain) && fs.existsSync(recChild), '4.21 父子各有独立工作记录文件');
  const recMainText = fs.existsSync(recMain) ? fs.readFileSync(recMain, 'utf8') : '';
  const recChildText = fs.existsSync(recChild) ? fs.readFileSync(recChild, 'utf8') : '';
  inc(recMainText, 'MAIN_RECORD_MARK', '4.22 主会话记录含自己的内容');
  ok(!recMainText.includes('CHILD_RECORD_MARK'), '4.23 主会话记录未被子会话污染');
  inc(recChildText, 'CHILD_RECORD_MARK', '4.24 子会话记录独立写入');
  ok(!recChildText.includes('MAIN_RECORD_MARK'), '4.25 子会话记录不含主会话内容');
  ok(fs.existsSync(notesMain), '4.26 父会话笔记存在');
  ok(!fs.existsSync(notesChildDir), '4.27 子会话目录里没有独立笔记文件（共享父会话）');
  const notesText = fs.existsSync(notesMain) ? fs.readFileSync(notesMain, 'utf8') : '';
  ok(!notesText.includes('NOTES_HACK_MARK'), '4.28 子会话改笔记被拒绝（内容未落盘）');

  // 只读拒绝证据（子会话时间线）
  const childTools = (childSt.timeline || []).filter((x) => x.kind === 'tool');
  const byTitle = (n) => childTools.filter((x) => x.title === n);
  const noteTool = byTitle('update_work_notes')[0];
  ok(!!noteTool && String(noteTool.detail || '').includes('子会话不能修改工作笔记'), '4.29 子会话改笔记被硬拒绝', String(noteTool?.detail || '').slice(0, 160));
  eq(String(noteTool?.status || ''), '失败', '4.30 笔记写入工具标记失败');
  const tipsTool = byTitle('global_tips')[0];
  ok(!!tipsTool && String(tipsTool.detail || '').includes('子会话对全局技巧库只读'), '4.31 子会话写技巧库被硬拒绝', String(tipsTool?.detail || '').slice(0, 160));
  const nested = byTitle('spawn_sub_session')[0];
  ok(!!nested && String(nested.detail || '').includes('子会话不能再发布子会话'), '4.32 一层限制生效', String(nested?.detail || '').slice(0, 160));
  ok(!fs.existsSync(path.join(ws, 'sessions', childId, 'work_notes.md')), '4.33 子会话未生成笔记文件');

  // 游戏场景禁用
  const gameCreated = await api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const gameId = sidOf(gameCreated.json);
  await api('/api/sessions/' + gameId + '/scene', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ toolScene: 'game' }) });
  await api('/api/agent/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: gameId, prompt: GAME_PROMPT }) });
  const gameEnd = await waitTurn(gameId, (s) => s?.status && s.status.running === false, 30000);
  const gameSt = gameEnd || (await stateOf(gameId));
  const gameTool = (gameSt.timeline || []).find((x) => x.kind === 'tool' && x.title === 'spawn_sub_session');
  ok(!!gameTool && String(gameTool.detail || '').includes('不使用子会话'), '4.34 游戏场景禁用子会话', String(gameTool?.detail || '').slice(0, 160));
  ok(!(gameSt.sessions || []).some((x) => x.parentId === gameId), '4.35 游戏会话没有产生子会话');

  // 历史序列合法性（mock 自校验）+ 请求计数
  eq(badHistory.length, 0, '4.36 全程没有非法 tool_calls 序列（mock 未回 400）', badHistory.join(' | '));
  ok(mockRequests >= 6, '4.37 mock 收到足够请求（说明多会话并行）', String(mockRequests));

  // 清理探针会话
  for (const id of [childId, mainId, gameId]) {
    if (!id) continue;
    await api('/api/sessions/' + encodeURIComponent(id) + '/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  }
  const after = (await api('/api/state')).json;
  ok(!(after?.sessions || []).some((x) => [childId, mainId, gameId].includes(x.id)), '4.38 删除主会话级联清掉子会话');
} catch (e) {
  ok(false, '4.x e2e 异常', e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e));
} finally {
  try { process.kill(-serverPid, 'SIGKILL'); } catch { /* ignore */ }
  try { server.kill('SIGKILL'); } catch { /* ignore */ }
  try { mock.close(); } catch { /* ignore */ }
  if (process.platform === 'win32') {
    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('taskkill', ['/PID', String(serverPid), '/T', '/F'], { stdio: 'ignore' });
    } catch { /* ignore */ }
  }
  await sleep(300);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ---------- 汇总 ----------
console.log('\n===== 汇总 =====');
console.log('PASS ' + pass + ' / ' + (pass + fails.length));
if (fails.length > 0) {
  console.log('FAIL 列表：');
  for (const f of fails) console.log(' - ' + f);
  process.exit(1);
}
console.log('全部通过。');
