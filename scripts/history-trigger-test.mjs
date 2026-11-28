/**
 * 两段式上下文压缩回归：触发阈值 historyTriggerMessages（默认 45）+ 保留条数 historyMaxMessages（默认 20）。
 *
 * 1) 源码 / 产物接线：字段存在、默认值、阈值判定与兜底
 * 2) 设置层：默认值 + clamp + 缺字段不改变
 * 3) e2e（真实循环 + 自写 SSE mock + 隔离实例）：
 *    阶段 A 阈值未达（trigger=40）→ 不裁剪、无「已压缩」提示，历史条数随轮次增长；
 *    阶段 B 阈值较低（trigger=12）→ 达到阈值后裁剪到 keep=10、时间线出现「已压缩较早的对话历史」。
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
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass++;
    console.log('PASS ' + name);
  } else {
    fail++;
    console.log('FAIL ' + name + (extra ? ' | ' + extra : ''));
  }
};
const eq = (a, b, name) => ok(a === b, name, 'got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b));
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const count = (s, sub) => s.split(sub).length - 1;

/* ---------- 1) 源码与产物接线 ---------- */
{
  const types = read('src/shared/types.ts');
  ok(/historyTriggerMessages\s*:\s*number/.test(types), '1.1 types.ts 声明 historyTriggerMessages: number');
  ok(count(types, 'historyTriggerMessages') >= 1, '1.2 types.ts 注释/字段含新字段名');

  const settings = read('src/server/settings.ts');
  ok(/historyMaxMessages:\s*20\b/.test(settings), '1.3 settings.ts 默认保留条数 20');
  ok(/historyTriggerMessages:\s*45\b/.test(settings), '1.4 settings.ts 默认触发阈值 45');
  ok(/clampInt\(p\.historyTriggerMessages,\s*s\.historyTriggerMessages,\s*10,\s*1000\)/.test(settings),
    '1.5 mergeSettings 对触发阈值 clamp(10..1000)');

  const agent = read('src/server/agent.ts');
  ok(/DEFAULT_HISTORY_TRIGGER\s*=\s*45/.test(agent), '1.6 agent.ts 兜底常量 45');
  ok(/const gate = Math\.max\(trigger, keep \+ 1\)/.test(agent), '1.7 阈值与保留条数做 max 兜底');
  ok(/this\.history\.length < gate\) return;/.test(agent), '1.8 未达阈值直接返回（不裁剪）');
  ok(count(agent, 'trimHistoryMessages(this.history, keep)') === 1, '1.9 裁剪仍调用 trimHistoryMessages(keep)');

  const client = read('src/client/main.ts');
  ok(count(client, "key: 'historyTriggerMessages'") === 1, '1.10 设置面板含触发阈值字段');
  ok(count(client, "key: 'historyMaxMessages'") === 1, '1.11 设置面板保留条数字段未被改动');

  const distAgent = read('dist/server/agent.js');
  ok(count(distAgent, 'DEFAULT_HISTORY_TRIGGER') === 2, '1.12 产物 agent.js 含兜底常量（定义+使用）');
  ok(/< gate/.test(distAgent), '1.13 产物 agent.js 含阈值判定');
  const distSettings = read('dist/server/settings.js');
  ok(/historyTriggerMessages:\s*45/.test(distSettings), '1.14 产物 settings.js 默认触发阈值 45');
  ok(/historyMaxMessages:\s*20/.test(distSettings), '1.15 产物 settings.js 默认保留条数 20');
  const distClient = read('dist/public/client/main.js');
  ok(count(distClient, 'historyTriggerMessages') >= 1, '1.16 客户端产物含触发阈值字段');
}

/* ---------- 2) 设置层（产物直调） ---------- */
{
  const mod = await import(pathToFileURL(path.join(ROOT, 'dist/server/settings.js')).href);
  const d = mod.defaultSettings();
  eq(d.historyTriggerMessages, 45, '2.1 默认触发阈值 45');
  eq(d.historyMaxMessages, 20, '2.2 默认保留条数 20');
  eq(mod.mergeSettings(d, { historyTriggerMessages: 100 }).historyTriggerMessages, 100, '2.3 可设置为 100');
  eq(mod.mergeSettings(d, { historyTriggerMessages: 5 }).historyTriggerMessages, 10, '2.4 低于下限夹到 10');
  eq(mod.mergeSettings(d, { historyTriggerMessages: 99999 }).historyTriggerMessages, 1000, '2.5 超上限夹到 1000');
  eq(mod.mergeSettings(d, { historyTriggerMessages: 'abc' }).historyTriggerMessages, 45, '2.6 非法值保留原值');
  eq(mod.mergeSettings(d, { historyTriggerMessages: '77' }).historyTriggerMessages, 77, '2.7 数字字符串可解析');
  eq(mod.mergeSettings(d, {}).historyTriggerMessages, 45, '2.8 缺字段不改变默认值');
  eq(mod.mergeSettings(d, { historyTriggerMessages: 60.7 }).historyTriggerMessages, 60, '2.9 小数取整');
  const merged = mod.mergeSettings(d, { historyMaxMessages: 30, historyTriggerMessages: 80 });
  eq(merged.historyMaxMessages, 30, '2.10 保留条数仍可单独修改');
  eq(merged.historyTriggerMessages, 80, '2.11 阈值可单独修改');
}

/* ---------- 3) e2e：真实循环两阶段 ---------- */
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

const waitPort = async (port, ms = 30000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/api/state');
      if (r.status) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
};

const getJson = async (port, p) => {
  const r = await fetch('http://127.0.0.1:' + port + p);
  return r.json();
};

const post = async (port, p, body) => {
  const r = await fetch('http://127.0.0.1:' + port + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  let j = null;
  try { j = await r.json(); } catch { /* 空体 */ }
  return { status: r.status, json: j };
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-hist-trigger-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(ws, 'sessions'), { recursive: true });

let taskNo = 1;
let totalReqs = 0;
const perTask = { 1: 0, 2: 0 };
const LIMIT = { 1: 15, 2: 22 };
const obs = [];

const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    totalReqs++;
    let msgs = [];
    try { msgs = JSON.parse(body).messages ?? []; } catch { /* 忽略 */ }
    const n = ++perTask[taskNo];
    obs.push({
      task: taskNo,
      n,
      total: totalReqs,
      count: msgs.length,
      histLen: msgs.filter((m) => m.role !== 'system').length,
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    const text = (t) => {
      send({ choices: [{ delta: { content: t } }] });
      send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    };
    if (n === LIMIT[taskNo]) text('收尾 [[DONE]]');
    else text('第 ' + n + ' 轮回复 MARK_T' + taskNo + '_' + n);
    send({ usage: { prompt_tokens: 1000, completion_tokens: 12 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

let srv = null;
const cleanup = () => {
  try { if (srv && !srv.killed) execFileSync('taskkill', ['/PID', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
  try { mock.close(); } catch { /* 已关闭 */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
};

const waitIdle = async (port, sid, ms = 90000) => {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    last = await getJson(port, '/api/state?session=' + encodeURIComponent(sid));
    if (last?.status && last.status.running === false) return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  return last;
};

try {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  // 阶段 A：阈值远高于本轮历史长度（40），保留条数 10 —— 应完全不裁剪
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
    apiBaseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
    apiKey: 'test-key',
    model: 'mock-model',
    workspacePath: ws,
    continuousMode: true,
    continueDelayMs: 120,
    maxTurns: 0,
    historyMaxMessages: 10,
    historyTriggerMessages: 40,
    sendScreenshots: false,
    ttsEnabled: false,
    changedBackupEnabled: false,
    shellTimeoutMs: 20000,
  }, null, 2), 'utf8');

  const port = await freePort();
  srv = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvErr = '';
  srv.stderr.on('data', (c) => (srvErr += c.toString()));
  ok(await waitPort(port), '3.1 隔离实例已启动', srvErr.slice(0, 300));

  // ---- 阶段 A ----
  const createdA = await post(port, '/api/sessions', {});
  const sidA = createdA?.json?.session?.id || createdA?.json?.id || createdA?.json?.sessionId;
  ok(!!sidA, '3.2 阶段 A 会话已创建', JSON.stringify(createdA).slice(0, 200));

  await post(port, '/api/agent/start', { sessionId: sidA, prompt: 'ALPHA_TRIGGER_HIGH_请检查触发阈值' });
  const stateA = await waitIdle(port, sidA);
  eq(stateA?.status?.running, false, '3.3 阶段 A 任务已结束');

  const obsA = obs.filter((o) => o.task === 1);
  eq(obsA.length, 15, '3.4 阶段 A 共 15 次请求');
  const sysA = (stateA?.timeline ?? []).filter((x) => x.kind === 'system' && String(x.text || '').includes('已压缩较早的对话历史'));
  eq(sysA.length, 0, '3.5 未达阈值时不出现「已压缩」提示', sysA.map((x) => x.text).join(' | '));
  const lastA = obsA[obsA.length - 1];
  ok(lastA.histLen >= 15, '3.6 阶段 A 历史随轮次增长未被裁剪', 'histLen=' + lastA.histLen);
  const growA = obsA.every((o, i) => i === 0 || o.histLen >= obsA[i - 1].histLen);
  ok(growA, '3.7 阶段 A 历史条数单调不减（未发生裁剪）', obsA.map((o) => o.histLen).join(','));

  // ---- 阶段 B：把触发阈值降到 12（keep 仍为 10），新会话再跑 ----
  const setB = await post(port, '/api/settings', { historyTriggerMessages: 12 });
  eq(setB.status, 200, '3.8 触发阈值设置请求返回 200');
  const stateAfterSet = await getJson(port, '/api/state');
  eq(stateAfterSet?.settings?.historyTriggerMessages, 12, '3.8b /api/state 的 settings 已反映触发阈值 12');
  const diskB = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  eq(diskB.historyTriggerMessages, 12, '3.9 触发阈值已落盘');
  eq(diskB.historyMaxMessages, 10, '3.10 保留条数保持 10 未被波及');

  taskNo = 2;
  const createdB = await post(port, '/api/sessions', {});
  const sidB = createdB?.json?.session?.id || createdB?.json?.id || createdB?.json?.sessionId;
  ok(!!sidB, '3.11 阶段 B 会话已创建');

  await post(port, '/api/agent/start', { sessionId: sidB, prompt: 'BETA_TRIGGER_LOW_请验证裁剪' });
  const stateB = await waitIdle(port, sidB);
  eq(stateB?.status?.running, false, '3.12 阶段 B 任务已结束');

  const obsB = obs.filter((o) => o.task === 2);
  eq(obsB.length, 22, '3.13 阶段 B 共 22 次请求');
  const sysB = (stateB?.timeline ?? []).filter((x) => x.kind === 'system' && String(x.text || '').includes('已压缩较早的对话历史'));
  ok(sysB.length >= 1, '3.14 达到阈值后出现「已压缩」提示', 'hits=' + sysB.length);
  const m = sysB.length ? /保留最近 (\d+) 条/.exec(String(sysB[0].text || '')) : null;
  eq(m ? Number(m[1]) : -1, 10, '3.15 提示里的保留条数 = keep(10)');
  const removedOk = sysB.length ? /移除 (\d+) 条/.exec(String(sysB[0].text || '')) : null;
  ok(removedOk && Number(removedOk[1]) > 0, '3.16 提示里的移除条数 > 0', String(sysB[0]?.text || ''));

  const maxB = Math.max(...obsB.map((o) => o.histLen));
  ok(maxB <= 13, '3.17 阶段 B 历史条数被阈值压住（<=13）', 'max=' + maxB + ' seq=' + obsB.map((o) => o.histLen).join(','));
  // 阈值 12 / 保留 10、且每轮历史 +2：裁剪点正好落在两轮之间，请求时看到的条数会稳定在 12 而不再增长
  const plateau = obsB.some((o, i) => i > 0 && o.histLen === obsB[i - 1].histLen);
  ok(plateau && obsB[obsB.length - 1].histLen === maxB,
    '3.18 阶段 B 历史条数被截住不再增长（证明裁剪生效）', obsB.map((o) => o.histLen).join(','));
  ok(obsB[obsB.length - 1].histLen <= 12, '3.19 阶段 B 末次请求仍在阈值内', 'histLen=' + obsB[obsB.length - 1].histLen);
  ok(obsB[obsB.length - 1].count < lastA.count, '3.20 阶段 B 末次请求总条数少于阶段 A（裁剪生效）',
    'B=' + obsB[obsB.length - 1].count + ' A=' + lastA.count);
} catch (e) {
  ok(false, '3.99 未抛出异常', String(e && e.stack ? e.stack.split('\n')[0] : e));
} finally {
  cleanup();
}

console.log('\n== 结果：' + pass + ' 项通过 / ' + fail + ' 项失败 ==');
process.exit(fail ? 1 : 0);
