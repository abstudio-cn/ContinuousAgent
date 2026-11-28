#!/usr/bin/env node
/**
 * 任务首轮保留（first-turn pin）回归测试。
 *
 * 用法：npm run build && node scripts/first-turn-pin-test.mjs
 *
 * 覆盖：
 *  1) 单元：与旧版（无 pin）逐字节等价、首轮块被保留、removed 计数、cap 收缩到组边界、
 *     不产生重复消息、payload 不带 pinned 字段、结果合法（tool 配对完整）
 *  2) 接线：types/history/agent/sessions 源码与产物都接上了；buildMessages 不泄漏 pinned
 *  3) 端到端（真实循环 + 本地 SSE mock，隔离端口与数据目录）：
 *     a. 历史被裁到 max 之后，首轮的 user 需求与首轮 assistant 回复仍在请求体里
 *     b. DONE 之后历史里的 pinned 标记被解除
 *     c. 同一会话再开新任务：新首轮被钉住，旧首轮不再占位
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
  if (cond) {
    pass++;
    console.log('PASS  ' + name);
    return true;
  }
  fails.push(name + (detail ? ' → ' + detail : ''));
  console.log('FAIL  ' + name + (detail ? '  [' + detail + ']' : ''));
  return false;
}
function eq(actual, expected, name) {
  return ok(actual === expected, name, '实际=' + JSON.stringify(actual) + ' 期待=' + JSON.stringify(expected));
}
const countOf = (text, needle) => text.split(needle).length - 1;

const { sanitizeHistory, trimHistoryMessages } = await import(
  pathToFileURL(path.join(ROOT, 'dist/server/history.js')).href);
const { buildMessages } = await import(pathToFileURL(path.join(ROOT, 'dist/server/llm.js')).href);

const call = (id, name = 'noop') => ({ id, name, arguments: '{}' });

/** 旧版实现（保留首条 + 最近 max 条），用于「无 pin 时行为不变」的等价性对照。 */
function legacyTrim(messages, max) {
  const cleaned = sanitizeHistory(messages).messages;
  const limit = Math.min(400, Math.max(2, Math.trunc(Number.isFinite(max) ? max : 24)));
  if (cleaned.length <= limit) return { messages: cleaned, removed: 0 };
  const target = cleaned.length - limit;
  let cut = -1;
  for (let i = Math.max(1, target); i < cleaned.length; i++) {
    if (cleaned[i].role === 'user') { cut = i; break; }
  }
  if (cut < 0) {
    for (let i = Math.max(1, target); i < cleaned.length; i++) {
      if (cleaned[i].role !== 'tool') { cut = i; break; }
    }
  }
  if (cut < 0) {
    for (let i = Math.max(1, target) - 1; i >= 1; i--) {
      const m = cleaned[i];
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) { cut = i; break; }
      if (m.role !== 'tool') break;
    }
  }
  if (cut <= 1) return { messages: cleaned, removed: 0 };
  const next = [cleaned[0], ...cleaned.slice(cut)];
  return { messages: sanitizeHistory(next).messages, removed: cut - 1 };
}

/** 历史里必须没有孤儿 tool / 没有悬空 tool_calls。 */
function findIllegal(messages) {
  const problems = [];
  let pending = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      if (pending) for (const id of pending) problems.push('缺结果 ' + id);
      pending = new Set(m.toolCalls.map((c) => c.id));
      continue;
    }
    if (m.role === 'tool') {
      if (!pending) { problems.push('孤儿 tool @' + i); continue; }
      if (!pending.has(m.toolCallId)) { problems.push('id 不匹配 @' + i + ':' + m.toolCallId); continue; }
      pending.delete(m.toolCallId);
      continue;
    }
    if (pending) { for (const id of pending) problems.push('缺结果 ' + id); pending = null; }
  }
  if (pending) for (const id of pending) problems.push('缺结果 ' + id);
  return problems;
}

// ---------------------------------------------------------------- 1) 单元
console.log('== 1) 单元：裁剪语义 ==');

const mkHistory = ({ turns, pinFirst }) => {
  const h = [{ role: 'user', content: '任务：修复登录', ...(pinFirst ? { pinned: true } : {}) }];
  if (pinFirst) {
    h.push({ role: 'assistant', content: '我先看代码。', pinned: true });
    h.push({ role: 'user', content: '继续', pinned: true });
    h.push({ role: 'assistant', content: '', toolCalls: [call('k1'), call('k2')], pinned: true });
    h.push({ role: 'tool', toolCallId: 'k1', content: '结果一', pinned: true });
    h.push({ role: 'tool', toolCallId: 'k2', content: '结果二', pinned: true });
  }
  for (let i = 0; i < turns; i++) {
    h.push({ role: 'user', content: '继续 ' + i });
    h.push({ role: 'assistant', content: '第 ' + i + ' 轮回复' });
  }
  return h;
};

{
  // 无 pin：与旧版逐条等价（内容、顺序、removed 全一致）
  let allSame = true;
  let detail = '';
  for (const max of [2, 5, 10, 24, 40]) {
    const h = mkHistory({ turns: 30, pinFirst: false });
    const a = trimHistoryMessages(h, max);
    const b = legacyTrim(h, max);
    const same = a.removed === b.removed &&
      a.messages.length === b.messages.length &&
      a.messages.every((m, i) => m.content === b.messages[i].content && m.role === b.messages[i].role);
    if (!same) { allSame = false; detail = 'max=' + max + ' new=' + a.messages.length + '/removed' + a.removed +
      ' old=' + b.messages.length + '/removed' + b.removed; break; }
  }
  ok(allSame, '1.1 没有 pinned 时与旧版逐条等价（max=2/5/10/24/40）', detail);
}

{
  const h = mkHistory({ turns: 30, pinFirst: true });
  const r = trimHistoryMessages(h, 10);
  const has = (t) => r.messages.some((m) => m.content === t);
  ok(r.removed > 0, '1.2 长历史确实触发裁剪', 'removed=' + r.removed);
  ok(has('任务：修复登录'), '1.3 首轮用户需求被保留');
  ok(has('我先看代码。'), '1.4 首轮 assistant 回复被保留');
  ok(has('结果一') && has('结果二'), '1.5 首轮的工具结果被保留');
  ok(r.messages.filter((m) => m.pinned === true).length >= 6, '1.6 首轮块整体打标保留',
    'pinned=' + r.messages.filter((m) => m.pinned === true).length);
  eq(findIllegal(r.messages).length, 0, '1.7 裁剪结果序列合法（tool 配对完整）');
  eq(r.removed, h.length - r.messages.length, '1.8 removed 等于真实删除条数');
  ok(r.messages.length <= 10 + 6, '1.9 总条数 = 最近窗口 + 首轮块（首轮额外保留）', 'out=' + r.messages.length);
  const again = trimHistoryMessages(r.messages, 10);
  eq(again.messages.length, r.messages.length, '1.10 再次裁剪幂等（条数不变）');
}

{
  // 短历史：不裁剪
  const h = mkHistory({ turns: 1, pinFirst: true });
  const r = trimHistoryMessages(h, 24);
  eq(r.removed, 0, '1.11 未超限时不裁剪');
  eq(r.messages.length, h.length, '1.12 未超限时条数不变');
}

{
  // 首轮恰好落在最近窗口内：不能出现同一条消息两次
  const h = [{ role: 'user', content: '目标', pinned: true }];
  for (let i = 0; i < 8; i++) {
    h.push({ role: 'user', content: 'u' + i, pinned: i === 0 ? true : undefined });
    h.push({ role: 'assistant', content: 'a' + i, pinned: i === 0 ? true : undefined });
  }
  const r = trimHistoryMessages(h, 10);
  const keys = r.messages.map((m) => m.role + '|' + m.content);
  eq(new Set(keys).size, keys.length, '1.13 结果里没有重复消息');
  eq(findIllegal(r.messages).length, 0, '1.14 结果合法');
}

{
  // cap：首轮异常庞大（120 条）→ 收缩到完整组边界，不拆工具组
  const h = [{ role: 'user', content: '大任务', pinned: true }];
  for (let i = 0; i < 60; i++) {
    h.push({ role: 'assistant', content: '', toolCalls: [call('c' + i)], pinned: true });
    h.push({ role: 'tool', toolCallId: 'c' + i, content: 'x' + i, pinned: true });
  }
  for (let i = 0; i < 20; i++) {
    h.push({ role: 'user', content: 'tail ' + i });
    h.push({ role: 'assistant', content: 'ok ' + i });
  }
  const r = trimHistoryMessages(h, 24);
  const pinnedKept = r.messages.filter((m) => m.pinned === true);
  ok(pinnedKept.length > 1 && pinnedKept.length <= 40, '1.15 首轮块被收缩到上限内（>1 且 <=40）',
    'pinned=' + pinnedKept.length);
  const lastPinned = pinnedKept[pinnedKept.length - 1];
  const endsLegal = !(lastPinned.role === 'assistant' && lastPinned.toolCalls && lastPinned.toolCalls.length > 0);
  ok(endsLegal, '1.16 首轮块不以「悬空 tool_calls」结尾', 'last role=' + lastPinned.role);
  eq(findIllegal(r.messages).length, 0, '1.17 收缩后序列依旧合法');
  ok(r.messages.some((m) => m.content === '大任务'), '1.18 首条需求仍在');
}

{
  // payload 不泄漏 pinned
  const h = mkHistory({ turns: 3, pinFirst: true });
  const payload = buildMessages(h, false);
  const leaked = payload.filter((m) => Object.prototype.hasOwnProperty.call(m, 'pinned'));
  eq(leaked.length, 0, '1.19 请求体不含 pinned 字段');
  const trimmedPayload = buildMessages(trimHistoryMessages(mkHistory({ turns: 30, pinFirst: true }), 10).messages, false);
  ok(trimmedPayload.length > 0 && trimmedPayload.every((m) => !('pinned' in m)), '1.20 裁剪后的请求体也不含 pinned');
}

// ---------------------------------------------------------------- 2) 接线
console.log('== 2) 接线：源码与产物 ==');
const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const typesSrc = readSrc('src/shared/types.ts');
const historySrc = readSrc('src/server/history.ts');
const agentSrc = readSrc('src/server/agent.ts');
const sessionsSrc = readSrc('src/server/sessions.ts');
const historyJs = readSrc('dist/server/history.js');
const agentJs = readSrc('dist/server/agent.js');
const sessionsJs = readSrc('dist/server/sessions.js');
const typesJs = readSrc('dist/shared/types.js');

ok(/pinned\?: boolean;/.test(typesSrc), '2.1 ChatMessage 有 pinned 字段');
ok(countOf(historySrc, 'MAX_PINNED_MESSAGES') >= 2, '2.2 history.ts 有首轮上限常量',
  'count=' + countOf(historySrc, 'MAX_PINNED_MESSAGES'));
ok(countOf(historySrc, 'function capPinned(') === 1, '2.3 history.ts 有 capPinned（唯一）');
ok(countOf(historySrc, 'pinnedSet') >= 2, '2.4 history.ts 用 pinnedSet 去重',
  'count=' + countOf(historySrc, 'pinnedSet'));
eq(countOf(agentSrc, 'private pinnedTurn = 0;'), 1, '2.5 agent.ts 有 pinnedTurn 字段');
eq(countOf(agentSrc, 'pinThisTurn'), 5, '2.6 agent.ts 用 pinThisTurn 声明+四处打标（共 5 处）');
eq(countOf(agentSrc, 'this.pinnedTurn = this.turn + 1;'), 1, '2.7 启动时把下一轮标记为首轮');
eq(countOf(agentSrc, 'if (m.pinned) delete m.pinned;'), 2, '2.8 新任务开始与 DONE 两处解除保留');
ok(/pinned: true/.test(agentSrc), '2.9 用户消息与 planHint 带 pinned');
ok(/pinned: m\.pinned \?\? null/.test(sessionsSrc), '2.10 pinned 随 history 落盘');
ok(countOf(historyJs, 'pinned') >= 3, '2.11 产物 history.js 含 pinned 逻辑');
ok(/pinThisTurn/.test(agentJs) && /pinnedTurn/.test(agentJs), '2.12 产物 agent.js 含首轮打标');
ok(/pinned: m\.pinned \?\? null/.test(sessionsJs), '2.13 产物 sessions.js 落盘 pinned');
ok(countOf(typesJs, 'pinned') === 0, '2.14 类型产物无运行时代码（预期 0）');

// ---------------------------------------------------------------- 3) 端到端
console.log('== 3) 端到端：真实循环 + SSE mock ==');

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
const post = (port, p, body) => new Promise((resolve, reject) => {
  const data = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', timeout: 10000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
    let t = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (t += c));
    res.on('end', () => { try { resolve(JSON.parse(t || '{}')); } catch { resolve({ raw: t }); } });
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
    res.on('end', () => { try { resolve(JSON.parse(t || '{}')); } catch { reject(new Error('非 JSON')); } });
  }).on('error', reject);
});

const MARK_A = 'ALPHA_MARKER_首轮回复';
/** 中间轮次的独特文本：用来证明“旧内容确实被裁掉了”，而首轮没被裁 */
const MARK_MID = 'MIDDLE_MARKER_中间回复';
const MARK_B = 'BETA_NEW_TASK_新任务';
const MARK_B_REPLY = 'BETA_MARKER_新首轮回复';
const PROBE = 'PROBE_FILE_CONTENT_XYZ';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-pin-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(ws, 'sessions'), { recursive: true });
const probeFile = path.join(ws, 'probe.txt');
fs.writeFileSync(probeFile, PROBE, 'utf8');

let mockMode = 'long';
/** 任务一 / 任务二各自的请求计数：每个任务都从 1 开始，便于“首轮”判定 */
let taskRequests = 0;
let taskNo = 1;
/** 每次请求的观测：消息条数 / 是否含各标记 / 是否含工具结果 */
const observations = [];

const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    taskRequests++;
    const n = taskRequests;
    let msgs = [];
    try { msgs = JSON.parse(body).messages ?? []; } catch { /* 忽略 */ }
    const allJoined = msgs.map((m) => String(m.content ?? '')).join('\n');
    // 语义口径：只看**对话历史**（排除 system）。system 消息里有会话标题（由首个 prompt
    // 自动派生），它天然带任务 A 的文字，用它判「历史里还留着旧任务」会永远为真。
    const histJoined = msgs.filter((m) => m.role !== 'system')
      .map((m) => String(m.content ?? '')).join('\n');
    observations.push({
      task: taskNo,
      index: n,
      count: msgs.length,
      hasMarkA: histJoined.includes(MARK_A),
      hasMarkMid: histJoined.includes(MARK_MID),
      hasMarkB: histJoined.includes(MARK_B_REPLY),
      hasTaskA: histJoined.includes('ALPHA_TASK_请修复登录问题'),
      hasTaskB: histJoined.includes(MARK_B),
      hasToolResult: msgs.some((m) => m.role === 'tool'),
      /** 诊断：任务 A 的需求文本出现在哪几条消息里（下标:role） */
      aLocs: msgs
        .map((m, i) => (String(m.content ?? '').includes('ALPHA_TASK_请修复登录问题') ? i + ':' + m.role : ''))
        .filter(Boolean)
        .join(','),
      /** 诊断：整份请求体（含 system）里是否还出现任务 A 的文本 */
      inSystemOnly: allJoined.includes('ALPHA_TASK_请修复登录问题') &&
        !histJoined.includes('ALPHA_TASK_请修复登录问题'),
    });

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    const text = (t) => {
      send({ choices: [{ delta: { content: t } }] });
      send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    };
    const tool = () => {
      send({ choices: [{ delta: { content: '我读一下文件。' } }] });
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_t' + taskNo + '_' + n, type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path: probeFile }) } }] } }] });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    };

    const firstReply = taskNo === 1 ? MARK_A : MARK_B_REPLY;
    if (n >= 11) {
      text('收尾 [[DONE]]');          // 第 11 次请求收尾 → 任务结束
    } else if (n === 1) {
      text(firstReply);               // 首轮只回文本：这一轮整体应被钉住
    } else if (n === 3) {
      text(MARK_MID);                 // 中间轮次的独特文本：之后应被裁掉
    } else if (n % 2 === 0) {
      tool();                         // 偶发工具调用（追加 assistant+tool）
    } else {
      text('第 ' + n + ' 次回复');
    }
    send({ usage: { prompt_tokens: 1000, completion_tokens: 12 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

let srv = null;
const cleanup = () => {
  try { if (srv && !srv.killed) execFileSync('taskkill', ['/PID', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  try { mock.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
};

const waitIdle = async (port, sid, ms = 90000) => {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    last = await getJson(port, '/api/state?session=' + encodeURIComponent(sid));
    if (last?.status && last.status.running === false) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  return last;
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
    continueDelayMs: 300,
    maxTurns: 0,
    historyMaxMessages: 10,
    historyTriggerMessages: 11,
    clickDelayMs: 0,
    sendScreenshots: false,
    screenshotBurnAfterRead: false,
    ttsEnabled: false,
    changedBackupEnabled: false,
    shellTimeoutMs: 20000,
  };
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

  const created = await post(port, '/api/sessions', {});
  const sid = created?.session?.id || created?.id || created?.sessionId;
  ok(!!sid, '3.2 已创建会话', 'sid=' + sid);

  await post(port, '/api/agent/start', { sessionId: sid, prompt: 'ALPHA_TASK_请修复登录问题' });
  const state1 = await waitIdle(port, sid);
  ok(state1?.status?.running === false, '3.3 首个任务已结束', 'status=' + JSON.stringify(state1?.status));
  ok(/已完成/.test(state1?.status?.status || ''), '3.4 结束状态为已完成', state1?.status?.status);
  ok(taskRequests >= 11, '3.5 跑满了预期轮数（裁剪确有机会发生）', 'requests=' + taskRequests);

  const lastObs = observations[observations.length - 1];
  // 预算 = 系统提示（静态 + 记录/笔记块）+ historyMaxMessages(10) + 首轮保留块（3 条：需求/planHint/首回复）
  ok(lastObs.count <= 22, '3.6 历史确实被裁剪过（末次请求条数受限）', 'count=' + lastObs.count);
  ok(lastObs.hasTaskA, '3.7 裁剪后首轮用户需求仍在请求体里');
  ok(lastObs.hasMarkA, '3.8 裁剪后首轮 assistant 回复仍在请求体里（旧实现会丢）');
  ok(!lastObs.hasMarkMid, '3.9 中间轮次的独特文本已被裁掉（证明确实裁过）');
  ok(lastObs.hasToolResult, '3.10 后续工具结果仍在（裁剪没把工具组切坏）');
  const anyBad = observations.filter((o) => o.count > 26);
  eq(anyBad.length, 0, '3.11 全程请求条数未失控（无一次超过 26 条）');

  // DONE 之后：pinned 标记被解除
  await new Promise((r) => setTimeout(r, 2500));
  const histPath = path.join(dataDir, 'sessions', sid, 'history.json');
  ok(fs.existsSync(histPath), '3.12 history.json 已落盘');
  const hist1 = JSON.parse(fs.readFileSync(histPath, 'utf8'));
  eq(hist1.filter((m) => m.pinned === true).length, 0, '3.13 DONE 后 pinned 标记已解除');
  ok(hist1.some((m) => String(m.content || '').includes(MARK_A)), '3.14 解除标记后首轮内容仍留在历史里');

  // 同一会话再开新任务：新首轮被钉住，旧任务内容让位
  taskNo = 2;
  taskRequests = 0;
  observations.length = 0;
  await post(port, '/api/agent/start', { sessionId: sid, prompt: MARK_B });
  const state2 = await waitIdle(port, sid);
  ok(state2?.status?.running === false, '3.15 第二个任务已结束', 'status=' + JSON.stringify(state2?.status));
  const lastObs2 = observations[observations.length - 1];
  ok(lastObs2.hasTaskB, '3.16 新任务的需求在请求体里');
  ok(lastObs2.hasMarkB, '3.17 新任务的首轮回复被钉住（裁剪后仍在）');
  ok(!lastObs2.hasTaskA, '3.18 旧任务的需求已不再保留（上一个任务的 pin 已解除）',
    'aLocs=' + (lastObs2.aLocs || '') + ' count=' + lastObs2.count);
  await new Promise((r) => setTimeout(r, 2500));
  const hist2 = JSON.parse(fs.readFileSync(histPath, 'utf8'));
  eq(hist2.filter((m) => m.pinned === true).length, 0, '3.19 第二个任务 DONE 后同样解除 pin');
  const illegal = findIllegal(sanitizeHistory(hist2).messages);
  eq(illegal.length, 0, '3.20 落盘历史合法（tool 配对完整）');
} finally {
  cleanup();
}

console.log('\n' + (fails.length === 0
  ? 'OK: ' + pass + '/' + pass + ' 项通过'
  : 'FAILED: ' + fails.length + ' 项失败\n  - ' + fails.join('\n  - ')));
process.exit(fails.length === 0 ? 0 : 1);
