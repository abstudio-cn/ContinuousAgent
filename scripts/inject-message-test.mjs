/**
 * 「执行任务时用户可插入对话继续执行」回归测试。
 *
 * 用法：npm run build && node scripts/inject-message-test.mjs
 *
 * 覆盖：
 *  1) 源码/产物接线：injectUserMessage / drainInjected / pendingInjected /
 *     POST /api/agent/message / 同会话 start 改注入 / 客户端「插入消息」
 *  2) 单元：AgentRunner.injectUserMessage 的两种拒绝分支（未运行、空内容）
 *  3) 端到端（真实循环 + SSE mock 模型，隔离 PORT 与数据目录）：
 *     a. 运行中 POST /api/agent/message → 200 injected（不再 409）
 *     b. 注入的消息出现在**后续请求体**里（历史真实包含），且首个请求不含
 *     c. 注入轮次的历史序列合法（mock 自己校验 tool_calls 配对，违规即回 400）
 *     d. 时间线里出现该用户消息
 *     e. 运行中调用 /api/agent/start（同会话）同样走注入而非 409
 *     f. 会话空闲后 /api/agent/message 回 409 notRunning，提示去 start
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const fails = [];
function ok(cond, name, detail = '') {
  if (cond) { pass++; return true; }
  fails.push(name + (detail ? ' → ' + detail : ''));
  return false;
}
function eq(actual, expected, name) {
  return ok(actual === expected, name, '实际=' + JSON.stringify(actual) + ' 期待=' + JSON.stringify(expected));
}
const countOf = (s, sub) => s.split(sub).length - 1;

const agentSrc = fs.readFileSync(path.join(ROOT, 'src/server/agent.ts'), 'utf8');
const indexSrc = fs.readFileSync(path.join(ROOT, 'src/server/index.ts'), 'utf8');
const clientSrc = fs.readFileSync(path.join(ROOT, 'src/client/main.ts'), 'utf8');
const agentJs = fs.readFileSync(path.join(ROOT, 'dist/server/agent.js'), 'utf8');
const indexJs = fs.readFileSync(path.join(ROOT, 'dist/server/index.js'), 'utf8');
const clientJs = fs.readFileSync(path.join(ROOT, 'dist/public/client/main.js'), 'utf8');
const flat = (s) => s.replace(/\s+/g, ' ');

console.log('== 1) 源码 / 产物接线 ==');
{
  eq(countOf(agentSrc, 'injectUserMessage('), 1, '1.1 服务端模块内 injectUserMessage 只定义一次');
  // 多会话改造后：路由层只剩 2 处调用（/api/agent/start 的同会话运行中分支 + /api/agent/message 专用路由），
  // 子会话不再走独立分支（每会话一个 runner，用同一套 start 路径）
  eq(countOf(indexSrc, 'injectUserMessage('), 3, '1.1b 路由层调用形成 3 处（start 运行中分支 + 专用路由 + 选项作答注入）');
  ok(/injectUserMessage\(text: string, attachments: Attachment\[\] = \[\]\)/.test(agentSrc), '1.2 签名接受文本与附件');
  eq(countOf(agentSrc, 'private drainInjected(): number'), 1, '1.3 排空方法只定义一次');
  ok(countOf(agentSrc, 'this.drainInjected();') >= 2, '1.4 循环顶部与 finally 都排空',
    'count=' + countOf(agentSrc, 'this.drainInjected();'));
  ok(/if \(!this\.running\) return \{ ok: false, reason: 'not-running' \}/.test(agentSrc), '1.5 未运行时明确拒绝');
  ok(countOf(agentSrc, 'if (completion.done && this.pendingInjected.length > 0)') === 1,
    '1.6 完成标记遇到插入消息时改判继续');
  ok(countOf(agentSrc, 'if (this.pendingInjected.length > 0) continue;') === 1,
    '1.7 单轮模式遇到插入消息时不收工');
  ok(/this\.pendingInjected = \[\];/.test(agentSrc), '1.8 reset 会清空待注入队列');

  eq(countOf(indexSrc, "/api/agent/message"), 1, '1.9 新增 /api/agent/message 路由');
  // 多会话改造后：start 分支先取该会话的 runner，再用它判运行态与注入（不再有全局 activeRun）
  ok(flat(indexSrc).includes('const runner = getRunner(sessionId);'),
    '1.10 同会话运行中改走注入（按会话取 runner）');
  ok(flat(indexSrc).includes('const injected = runner.injectUserMessage(prompt, attachments);')
    && flat(indexSrc).includes('if (runner.isRunning) {'),
    '1.10b start 分支用 runner.isRunning 判运行态并注入');
  ok(flat(indexSrc).includes("json(res, 409, { error: '该会话当前没有运行，请直接开始任务', notRunning: true });"),
    '1.11 空闲时回 409 notRunning');

  eq(clientJs.includes('插入消息') ? 1 : 0, 1, '1.12 客户端按钮文案「插入消息」');
  eq(countOf(clientJs, '/api/agent/message'), 1, '1.13 客户端调用注入接口');
  ok(!flat(clientJs).includes('startBtn.disabled = state.status.running'),
    '1.14 运行中不再禁用发送按钮');
  ok(flat(clientSrc).includes("if (inserting && /没有运行|无法插入/.test(msg))"),
    '1.15 竞态时退化为正常开始任务');
  // 过渡态：改了代码但服务端没重启时该路由是 404，必须给出可理解的提示而不是裸 404
  ok(clientSrc.includes('服务端尚未重启'), '1.15b 404 兜底有明确提示');
  ok(clientSrc.includes('HTTP 404'), '1.15c 404 兜底按状态码识别');

  ok(countOf(agentJs, 'injectUserMessage') >= 1 && countOf(indexJs, 'injectUserMessage') >= 1,
    '1.16 产物含注入能力（定义 + 路由调用）',
    'agent=' + countOf(agentJs, 'injectUserMessage') + ' index=' + countOf(indexJs, 'injectUserMessage'));
  ok(flat(agentJs).includes('检测到运行中插入的新消息，任务继续执行。'), '1.17 产物含「继续执行」提示');
  eq(countOf(indexJs, '/api/agent/message'), 1, '1.18 产物含新路由');
}

console.log('== 2) 单元：注入的拒绝分支 ==');
{
  const { AgentRunner } = await import(pathToFileURL(path.join(ROOT, 'dist/server/agent.js')).href);
  const stubTools = {
    updateSettings() {}, bindSession() {}, catalog: () => [],
    record: { read: () => '', ensureExists: () => '', buildPromptBlock: () => '' },
    notes: { ensureExists: () => '', buildPromptBlock: () => '' },
    runtimeContext: () => '',
    tips: { buildPromptBlock: () => '' },
    backups: { clear() {} },
  };
  const runner = new AgentRunner({
    sessionId: 'unit',
    getSettings: () => ({ historyMaxMessages: 50, maxTurns: 0, continuousMode: false, continueDelayMs: 300, continuePrompt: '', clickDelayMs: 0 }),
    tools: stubTools,
    emit: () => {},
    onPersist: () => {},
  });
  const r1 = runner.injectUserMessage('空闲时插入');
  eq(r1.ok, false, '2.1 未运行时注入被拒');
  eq(r1.reason, 'not-running', '2.2 拒绝原因 not-running');
  // 伪造 running：只测空内容分支
  runner.running = true;
  const r2 = runner.injectUserMessage('   ');
  eq(r2.ok, false, '2.3 空内容被拒');
  eq(r2.reason, 'empty', '2.4 拒绝原因 empty');
  const r3 = runner.injectUserMessage('  正常内容  ');
  eq(r3.ok, true, '2.5 运行中非空内容可插入');
  eq(runner.timeline.items.filter((i) => i.kind === 'user').length, 1, '2.6 时间线立即出现该消息');
  eq(runner.timeline.items.find((i) => i.kind === 'user').text, '正常内容', '2.7 文本已 trim');
  // 排空：并入历史后队列清空
  const drained = runner.drainInjected();
  eq(drained, 1, '2.8 drainInjected 返回并入条数');
  eq(runner.history.filter((m) => m.role === 'user').length, 1, '2.9 消息已进入历史');
  eq(runner.drainInjected(), 0, '2.10 队列已空，重复排空返回 0');
}

console.log('== 3) 端到端：真实循环 + SSE mock 模型 ==');
const waitPort = (port, ms = 20000) => new Promise((resolve, reject) => {
  const deadline = Date.now() + ms;
  const tick = () => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/state', timeout: 1500 }, (res) => {
      res.resume();
      if (res.statusCode === 200) resolve(true);
      else retry();
    });
    req.on('error', retry);
    req.on('timeout', () => req.destroy());
    function retry() {
      if (Date.now() > deadline) reject(new Error('等待端口 ' + port + ' 超时'));
      else setTimeout(tick, 250);
    }
  };
  tick();
});
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-inject-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(ws, { recursive: true });
const probeFile = path.join(ws, 'probe.txt');
fs.writeFileSync(probeFile, 'INJECT_PROBE', 'utf8');

const post = (port, p, body) => new Promise((resolve, reject) => {
  const data = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', timeout: 10000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
    let t = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (t += c));
    res.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(t || '{}'); } catch { parsed = { raw: t }; }
      resolve({ status: res.statusCode, body: parsed });
    });
  });
  req.on('error', reject);
  req.on('timeout', () => req.destroy(new Error('POST 超时 ' + p)));
  req.end(data);
});
const getJson = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, timeout: 10000 }, (res) => {
    let t = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (t += c));
    res.on('end', () => {
      try { resolve(JSON.parse(t || '{}')); } catch { reject(new Error('非 JSON: ' + t.slice(0, 200))); }
    });
  }).on('error', reject);
});

let mockMode = 'loop';
let mockRequests = 0;
const seen = [];          // 每次请求的 body 文本
const badHistory = [];
const findDanglingToolCalls = (bodyText) => {
  let parsed;
  try { parsed = JSON.parse(bodyText); } catch { return null; }
  const msgs = parsed?.messages;
  if (!Array.isArray(msgs)) return null;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    const got = new Set();
    for (let j = i + 1; j < msgs.length && msgs[j].role === 'tool'; j++) got.add(msgs[j].tool_call_id);
    for (const c of m.tool_calls) if (!got.has(c.id)) return c.id;
  }
  return null;
};

const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    mockRequests++;
    seen.push(body);
    const dangling = findDanglingToolCalls(body);
    if (dangling) {
      badHistory.push(dangling);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'HTTP 400 非法历史: tool_call ' + dangling + ' 没有对应结果' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    // 留出注入窗口：每次响应延迟 250ms，便于「运行中」插入
    setTimeout(() => {
      if (mockMode === 'finish') {
        send({ choices: [{ delta: { content: '完成，收尾 [[DONE]]' } }] });
        send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      } else {
        send({ choices: [{ delta: { content: '继续读取探测文件。' } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_' + mockRequests, type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: probeFile }) } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      }
      send({ usage: { prompt_tokens: 1000, completion_tokens: 12 } });
      res.write('data: [DONE]\n\n');
      res.end();
    }, 250);
  });
});

let srv = null;
const cleanup = () => {
  try { if (srv && !srv.killed) execFileSync('taskkill', ['/PID', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
  try { mock.close(); } catch { /* ignore */ }
};

const waitIdle = async (port, sessionId, minTurn, ms = 60000) => {
  const deadline = Date.now() + ms;
  let st = {};
  let timeline = [];
  while (Date.now() < deadline) {
    const state = await getJson(port, '/api/state?session=' + encodeURIComponent(sessionId));
    st = state.status || {};
    timeline = state.timeline || [];
    if (st.running === false && (st.turn || 0) >= minTurn) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  if (timeline.length === 0) {
    const state = await getJson(port, '/api/state?session=' + encodeURIComponent(sessionId));
    timeline = state.timeline || [];
  }
  return { status: st, timeline };
};

const waitRunning = async (port, sessionId, ms = 20000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const state = await getJson(port, '/api/state?session=' + encodeURIComponent(sessionId));
    if ((state.status || {}).running === true) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

try {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  const settings = {
    apiBaseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
    apiKey: 'test-key',
    model: 'mock-model',
    workspacePath: ws,
    continuousMode: true,
    maxTurns: 0,
    clickDelayMs: 0,
    sendScreenshots: false,
    screenshotBurnAfterRead: false,
    ttsEnabled: false,
    changedBackupEnabled: false,
    globalTipsEnabled: false,
    shellTimeoutMs: 20000,
  };
  // 无 BOM 的 UTF-8，settings.json 才能被 JSON.parse
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');

  const port = await freePort();
  srv = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvErr = '';
  srv.stderr.on('data', (c) => (srvErr += c.toString()));
  await waitPort(port);
  ok(true, '3.1 隔离实例已启动');

  const created = await post(port, '/api/sessions', { title: 'inject-e2e' });
  const sessionId = created.body?.session?.id || created.body?.state?.session?.id;
  ok(!!sessionId, '3.2 新建会话', JSON.stringify(created.body).slice(0, 160));

  // ---- a/b/c/d：运行中注入 ----
  const MARK = 'INJECT_MARKER_ALPHA 请停下重复读取，改为总结当前进度';
  await post(port, '/api/agent/start', { sessionId, prompt: '重复读取探测文件' });
  ok(await waitRunning(port, sessionId), '3.3 任务进入运行中');
  // 等首个请求确实发出后再注入：这样才能证明注入是「后续轮次生效」，而不是首轮被回填
  {
    const deadline = Date.now() + 15000;
    while (mockRequests < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  }
  const beforeInject = mockRequests;
  const injected = await post(port, '/api/agent/message', { sessionId, prompt: MARK });
  eq(injected.status, 200, '3.4 运行中插入消息返回 200（不再 409）');
  eq(injected.body?.injected, true, '3.5 响应标记 injected=true');
  eq(typeof injected.body?.turn, 'number', '3.6 响应带当前轮次');
  ok(beforeInject >= 1, '3.7 注入前已有请求发出（确认是后续轮次生效）', 'requests=' + beforeInject);

  // 让下一轮收尾，使注入的消息被真正消费
  mockMode = 'finish';
  const a = await waitIdle(port, sessionId, 2);
  eq(a.status.running, false, '3.8 注入后任务能正常结束');
  eq(a.status.status, '已完成', '3.9 状态为已完成');
  ok(mockRequests > beforeInject, '3.10 注入后仍有后续请求', beforeInject + '→' + mockRequests);

  const firstBody = seen[0] || '';
  ok(!firstBody.includes('INJECT_MARKER_ALPHA'), '3.11 注入前的首个请求不含该消息（不是回填）');
  const laterHit = seen.slice(1).filter((b) => b.includes('INJECT_MARKER_ALPHA'));
  ok(laterHit.length >= 1, '3.12 后续请求体里出现注入的消息（历史真实包含）', 'hit=' + laterHit.length);
  {
    const parsed = JSON.parse(laterHit[laterHit.length - 1]);
    const hits = parsed.messages.filter((m) => m.role === 'user' && String(m.content || '').includes('INJECT_MARKER_ALPHA'));
    eq(hits.length, 1, '3.13 注入消息在历史里只出现一次（不重复堆积）');
  }
  eq(badHistory.length, 0, '3.14 注入轮次的历史序列合法（无悬空 tool_call）');

  const userItems = a.timeline.filter((it) => it.kind === 'user' && String(it.text || '').includes('INJECT_MARKER_ALPHA'));
  eq(userItems.length, 1, '3.15 时间线里出现该用户消息');
  ok(!a.timeline.some((it) => it.kind === 'error'), '3.16 全程没有错误项');

  // ---- e：运行中调 /api/agent/start（同会话）也走注入 ----
  mockMode = 'loop';
  const MARK2 = 'INJECT_MARKER_BETA 换条路插入';
  await post(port, '/api/agent/start', { sessionId, prompt: '再跑一轮' });
  ok(await waitRunning(port, sessionId), '3.17 第二次进入运行中');
  const viaStart = await post(port, '/api/agent/start', { sessionId, prompt: MARK2 });
  eq(viaStart.status, 200, '3.18 运行中调用 start 不再 409');
  eq(viaStart.body?.injected, true, '3.19 start 走的也是注入分支');
  mockMode = 'finish';
  const b = await waitIdle(port, sessionId, (a.status.turn || 0) + 1);
  ok(seen.some((s) => s.includes('INJECT_MARKER_BETA')), '3.20 第二条消息也进入后续请求');
  eq(b.status.status, '已完成', '3.21 第二次运行正常结束');
  eq(badHistory.length, 0, '3.22 全程历史序列始终合法');

  // ---- f：空闲时插入 → 409 notRunning ----
  const idle = await post(port, '/api/agent/message', { sessionId, prompt: '空闲时插一条' });
  eq(idle.status, 409, '3.23 空闲时插入回 409');
  eq(idle.body?.notRunning, true, '3.24 409 带 notRunning 标记供客户端退化');

  ok(!/\bError\b/.test(srvErr), '3.25 服务端 stderr 无 Error', srvErr.slice(0, 300));
} finally {
  cleanup();
  if (fails.length === 0) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('（临时数据保留以便排查：' + tmp + '）');
  }
}

console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
if (fails.length > 0) {
  for (const f of fails) console.log('  FAIL ' + f);
  process.exitCode = 1;
} else {
  console.log('全部通过');
}
