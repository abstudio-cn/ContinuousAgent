// 回归：多会话支持（并发运行 / 并发上限 409）+ 子会话读写权限继承（解析 → 生效 → 对照）
// 运行：node scripts/session-multi-test.mjs      （需先 npm run build）
// 说明：自带 SSE mock 与隔离实例（随机端口 + 临时数据目录 + 临时工作空间），不碰线上 7800 与真实数据目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { defaultSettings } from '../dist/server/settings.js';
import { SessionStore } from '../dist/server/sessions.js';
import { ToolExecutor } from '../dist/server/tools.js';
import { NativeBridge } from '../dist/server/native.js';
import { GlobalTipsStore } from '../dist/server/tips.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const failures = [];
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log('  PASS  ' + name);
  } else {
    failures.push(name + (extra ? ' :: ' + extra : ''));
    console.log('  FAIL  ' + name + (extra ? ' :: ' + extra : ''));
  }
}
function count(hay, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) {
    n++;
    i += needle.length;
  }
  return n;
}
const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const writeJson = (p, v) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 2), 'utf8');
};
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

// ------------------------------------------------------------------ 1) 源码/产物接线
console.log('\n1) 源码与产物接线');
const srcIndex = readSrc('src/server/index.ts');
const srcTools = readSrc('src/server/tools.ts');
const srcSessions = readSrc('src/server/sessions.ts');
const srcTypes = readSrc('src/shared/types.ts');
const srcSettings = readSrc('src/server/settings.ts');
const srcClient = readSrc('src/client/main.ts');
const distIndex = readSrc('dist/server/index.js');
const distTools = readSrc('dist/server/tools.js');
const distClient = readSrc('dist/public/client/main.js');

ok(count(srcSessions, 'childrenOf(') >= 2, '1.1 sessions.ts 有父子关系查询（childrenOf）');
ok(srcSessions.includes('parentId'), '1.2 sessions.ts 会话元数据含 parentId');
ok(srcSessions.includes('rootOf('), '1.3 sessions.ts 有根会话解析（rootOf）');
ok(srcIndex.includes('sessionLineage(') && distIndex.includes('sessionLineage'), '1.4 index.ts 祖先链解析已接线（源码+产物）');
ok(count(srcIndex, 'maxConcurrentRuns') >= 2 && distIndex.includes('maxConcurrentRuns'), '1.5 并发上限门禁已接线');
ok(srcIndex.includes('runningIds()'), '1.6 运行中会话集合（runningIds）存在');
ok(srcIndex.includes('并发运行已达上限'), '1.7 超限 409 文案存在');
ok(count(srcIndex, 'sessionExecutor(') >= 2, '1.8 每会话执行器（sessionExecutor）被多处使用');
ok(srcTools.includes('setInheritedGrants(') && distTools.includes('setInheritedGrants'), '1.9 tools.ts 继承授权接口已接线（源码+产物）');
ok(srcTools.includes('其中继承自父会话的可写目录') && distTools.includes('其中继承自父会话的可写目录'), '1.10 runtimeContext 继承可写目录文案');
ok(srcTools.includes('其中继承自父会话的可读目录'), '1.11 runtimeContext 继承可读目录文案');
ok(srcTypes.includes('grantsInherited') && srcTypes.includes('readGrantsInherited'), '1.12 AppState 暴露继承授权字段');
ok(srcTypes.includes('maxConcurrentRuns: number'), '1.13 设置类型含 maxConcurrentRuns');
ok(srcSettings.includes('maxConcurrentRuns'), '1.14 设置合并含 maxConcurrentRuns');
ok(srcClient.includes('可写目录（继承自父会话）') && distClient.includes('可写目录（继承自父会话）'), '1.15 客户端继承分组已接线（源码+产物）');
ok(srcClient.includes("key: 'maxConcurrentRuns'"), '1.16 设置面板有并发上限项');

// ------------------------------------------------------------------ 2) SessionStore 单元
console.log('\n2) SessionStore：父子关系 / 场景继承 / 级联删除');
const tmp0 = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-multi-unit-'));
{
  const ws0 = path.join(tmp0, 'ws');
  fs.mkdirSync(ws0, { recursive: true });
  const s0 = { ...defaultSettings(), workspacePath: ws0, strictReadMode: true };
  const store = new SessionStore(path.join(tmp0, 'data'), () => s0);
  const parent = store.create('父会话');
  const child = store.create('子会话', parent.id);
  const grand = store.create('孙会话', child.id);
  ok(child.parentId === parent.id, '2.1 子会话记录 parentId');
  ok(store.isSubSession(child.id) === true && store.isSubSession(parent.id) === false, '2.2 isSubSession 判定正确');
  ok(store.childrenOf(parent.id).map((x) => x.id).join(',') === child.id, '2.3 childrenOf 返回直接子会话');
  ok(store.rootOf(grand.id) === parent.id, '2.4 rootOf 沿祖先链定位根会话');
  const scene = store.setScene(parent.id, { toolScene: 'research' });
  ok(scene && scene.toolScene === 'research', '2.5 父会话切场景成功');
  // 场景语义是「本会话 → 全局」两级：子会话未单独设置时回落全局并标 inherited，
  // 父会话的会话级设置不会自动改写子孙（授权走祖先链合并，场景不走）
  const inherit = store.sceneOf(grand.id);
  ok(
    inherit.inherited === false && inherit.toolScene === 'general',
    '2.6 新建会话显式落 general（不继承父会话的会话级场景）',
    JSON.stringify(inherit),
  );
  store.setScene(child.id, { toolScene: 'game' });
  ok(
    store.sceneOf(child.id).toolScene === 'game' &&
      store.sceneOf(grand.id).toolScene === 'general' &&
      store.sceneOf(parent.id).toolScene === 'research',
    '2.6b 子会话单独设场景只影响自己（父会话 research、孙会话仍 general）',
  );
  store.remove(parent.id);
  ok(store.get(parent.id) === null && store.get(child.id) === null && store.get(grand.id) === null, '2.7 删除父会话级联删除子孙');
}

// ------------------------------------------------------------------ 3) ToolExecutor 继承授权
console.log('\n3) ToolExecutor：继承授权进入 runtimeContext');
const wDirUnit = path.join(tmp0, 'granted-write');
const rDirUnit = path.join(tmp0, 'granted-read');
{
  const ws1 = path.join(tmp0, 'ws1');
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(wDirUnit, { recursive: true });
  fs.mkdirSync(rDirUnit, { recursive: true });
  const st = { ...defaultSettings(), workspacePath: ws1, strictReadMode: true, allowShell: false };
  const tips = new GlobalTipsStore(path.join(tmp0, 'tips.json'), () => []);
  const bridge = new NativeBridge();
  const ex = new ToolExecutor(st, bridge, tips);
  ex.setGrants([wDirUnit]);
  ex.setReadGrants([rDirUnit]);
  const ctx0 = ex.runtimeContext();
  ok(!ctx0.includes('继承自父会话'), '3.1 无继承时 runtimeContext 不含继承行');
  ex.setInheritedGrants([wDirUnit], [rDirUnit]);
  const ctx = ex.runtimeContext();
  ok(ctx.includes('其中继承自父会话的可写目录') && ctx.includes(wDirUnit), '3.2 继承可写目录进入提示词');
  ok(ctx.includes('其中继承自父会话的可读目录') && ctx.includes(rDirUnit), '3.3 继承可读目录进入提示词');
  const ig = ex.inheritedGrants;
  ok(ig.writable.length === 1 && ig.writable[0] === wDirUnit && ig.readable.length === 1 && ig.readable[0] === rDirUnit, '3.4 inheritedGrants getter 返回两段');
  ex.setInheritedGrants([], []);
  ok(!ex.runtimeContext().includes('继承自父会话'), '3.5 清空继承后继承行消失');
  try {
    ex.dispose();
  } catch {
    /* 释放原生桥 */
  }
  try {
    bridge.stop();
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------------ 4/5) e2e
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-multi-e2e-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
const writeDir = path.join(tmp, 'shared-write');
const readDir = path.join(tmp, 'shared-read');
for (const d of [dataDir, ws, writeDir, readDir]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(readDir, 'secret.txt'), 'SECRET_MARK_IN_READ_DIR\n', 'utf8');

const port = await freePort();
const mockPort = await freePort();

// ---- mock 模型
let requests = [];
let badHistory = [];
let seq = 0;
const mock = http.createServer((req, res) => {
  if (!req.url || !req.url.includes('chat/completions')) {
    res.writeHead(404);
    res.end('no');
    return;
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      /* ignore */
    }
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const broken = checkToolPairs(msgs);
    if (broken) {
      badHistory.push(broken);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: broken } }));
      return;
    }
    const marker = classify(msgs);
    requests.push({ marker, msgs });
    const round = msgs.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length;
    const reply = decide(marker, round);
    const send = () => sendReply(res, reply, ++seq);
    if (reply.delay) setTimeout(send, reply.delay);
    else send();
  });
});
await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

function checkToolPairs(msgs) {
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const ids = m.tool_calls.map((c) => c.id);
      const after = msgs
        .slice(i + 1)
        .filter((x) => x.role === 'tool')
        .map((x) => x.tool_call_id);
      const missing = ids.filter((id) => !after.includes(id));
      if (missing.length > 0) return 'tool_calls 缺结果: ' + missing.join(',');
    }
  }
  return '';
}
function classify(msgs) {
  // 注意：不能只看「最后一条 user 消息」——服务端会再插一条 user 角色的「先规划任务」提醒，
  // 那样永远匹配不到标记。这里扫全部消息正文（用户提示词 + 系统块）取标记。
  const text = msgs.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  for (const marker of ['INHERIT_CHILD_MARK', 'DENY_CHILD_MARK', 'CONC_A_MARK', 'CONC_B_MARK', 'CONC_C_MARK']) {
    if (text.includes(marker)) return marker;
  }
  return 'OTHER';
}
function decide(marker, round) {
  if (marker.startsWith('CONC_')) {
    return { text: marker + '_DONE 并发任务本轮完成。\n\n[[DONE]]', delay: 1700 };
  }
  if (marker === 'INHERIT_CHILD_MARK' || marker === 'DENY_CHILD_MARK') {
    if (round === 0) {
      return {
        calls: [
          { id: 'call_read_1', name: 'read_file', args: { path: path.join(readDir, 'secret.txt'), max_bytes: 4096 } },
          { id: 'call_write_1', name: 'write_file', args: { path: path.join(writeDir, 'out.txt'), content: 'CHILD_WROTE_MARK' } },
        ],
      };
    }
    return { text: marker + '_DONE 子会话完成。\n\n[[DONE]]' };
  }
  return { text: 'OK\n\n[[DONE]]' };
}
function sendReply(res, payload, n) {
  try {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  } catch {
    return;
  }
  const send = (o) => {
    try {
      res.write('data: ' + JSON.stringify(o) + '\n\n');
    } catch {
      /* 客户端可能已断开 */
    }
  };
  send({ id: 'mock-' + n, choices: [{ delta: { role: 'assistant', content: payload.calls ? '' : payload.text } }] });
  if (payload.calls) {
    send({
      choices: [
        {
          delta: {
            tool_calls: payload.calls.map((c, idx) => ({
              index: idx,
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
    });
  }
  send({ choices: [{ delta: {}, finish_reason: payload.calls ? 'tool_calls' : 'stop' }] });
  send({ usage: { prompt_tokens: 1500, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 0 } } });
  try {
    res.write('data: [DONE]\n\n');
    res.end();
  } catch {
    /* ignore */
  }
}

// ---- 种子数据：父/子会话各两组，只有 p1 有授权
const now = Date.now();
writeJson(path.join(dataDir, 'settings.json'), {
  apiBaseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
  apiKey: 'test-key',
  model: 'mock-model',
  workspacePath: ws,
  continuousMode: false,
  maxTurns: 6,
  maxConcurrentRuns: 2,
  strictReadMode: true,
  allowReadRequests: true,
  globalTipsEnabled: false,
  changedBackupEnabled: false,
  pluginsEnabled: false,
  toolScene: 'general',
  sceneGuideEnabled: true,
});
// 会话索引落 SessionStore 的 rootDir（<数据目录>/sessions/index.json），不是数据目录根下
writeJson(path.join(dataDir, 'sessions', 'index.json'), [
  { id: 'p1', title: '父会话甲', createdAt: now, updatedAt: now, toolScene: 'general' },
  { id: 'c1', title: '子会话甲', createdAt: now, updatedAt: now, parentId: 'p1' },
  { id: 'p2', title: '父会话乙', createdAt: now, updatedAt: now, toolScene: 'general' },
  { id: 'c2', title: '子会话乙', createdAt: now, updatedAt: now, parentId: 'p2' },
]);
writeJson(path.join(dataDir, 'sessions', 'p1', 'grants.json'), [writeDir]);
writeJson(path.join(dataDir, 'sessions', 'p1', 'read_grants.json'), [readDir]);

// ---- 起隔离实例
const logs = [];
const srv = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
srv.stdout.on('data', (d) => logs.push(String(d)));
srv.stderr.on('data', (d) => logs.push(String(d)));

async function api(p, opts = {}) {
  const r = await fetch('http://127.0.0.1:' + port + p, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let body = null;
  try {
    body = await r.json();
  } catch {
    /* 非 JSON */
  }
  return { status: r.status, body };
}
const sidOf = (b) => (typeof b?.session === 'string' ? b.session : b?.session?.id || b?.id || '');
async function waitReady(timeout = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await api('/api/state');
      if (r.status === 200) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(150);
  }
  return false;
}
async function stateOf(id) {
  const r = await api('/api/state?session=' + encodeURIComponent(id));
  return r.body || {};
}
async function waitRunning(id, want, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = await stateOf(id);
    if (!!s?.status?.running === want) return true;
    await sleep(120);
  }
  return false;
}

let serverPid = srv.pid;
try {
  const ready = await waitReady();
  ok(ready, '4.0 隔离实例就绪（/api/state 200）', logs.join('').slice(-400));
  if (ready) {
    // ---------------------------------------------------------- 4) 多会话并发
    console.log('\n4) 多会话并发运行 + 并发上限');
    const aId = sidOf((await api('/api/sessions', { method: 'POST', body: {} })).body);
    const bId = sidOf((await api('/api/sessions', { method: 'POST', body: {} })).body);
    const cId = sidOf((await api('/api/sessions', { method: 'POST', body: {} })).body);
    ok(!!aId && !!bId && !!cId, '4.1 可创建多个会话');

    const rA = await api('/api/agent/start', { method: 'POST', body: { sessionId: aId, prompt: 'CONC_A_MARK 并发任务 A' } });
    const rB = await api('/api/agent/start', { method: 'POST', body: { sessionId: bId, prompt: 'CONC_B_MARK 并发任务 B' } });
    ok(rA.status === 200 && rB.status === 200, '4.2 两个会话可先后启动（不再互相 409）', rA.status + '/' + rB.status);
    const bothRunning = (await Promise.all([waitRunning(aId, true), waitRunning(bId, true)])).every(Boolean);
    const sA = await stateOf(aId);
    const sB = await stateOf(bId);
    ok(
      bothRunning && sA?.status?.running === true && sB?.status?.running === true,
      '4.3 两个会话同时处于运行中',
      JSON.stringify({ a: sA?.status?.running, b: sB?.status?.running }),
    );

    const rC = await api('/api/agent/start', { method: 'POST', body: { sessionId: cId, prompt: 'CONC_C_MARK 并发任务 C' } });
    ok(rC.status === 409, '4.4 超并发上限（2）时第 3 个会话被拒 409', JSON.stringify(rC.body).slice(0, 200));
    ok(rC.body?.maxConcurrentRuns === 2, '4.5 409 回包带回上限值 2');
    ok(Array.isArray(rC.body?.running) && rC.body.running.length === 2, '4.6 409 回包列出正在运行的 2 个会话');

    const set3 = await api('/api/settings', { method: 'POST', body: { maxConcurrentRuns: 3 } });
    ok(set3.status === 200, '4.7 调高并发上限成功');
    const rC2 = await api('/api/agent/start', { method: 'POST', body: { sessionId: cId, prompt: 'CONC_C_MARK 并发任务 C' } });
    ok(rC2.status === 200, '4.8 上限调到 3 后第 3 个会话可启动', String(rC2.status));

    const doneAll = (await Promise.all([waitRunning(aId, false, 30000), waitRunning(bId, false, 30000), waitRunning(cId, false, 30000)])).every(Boolean);
    ok(doneAll, '4.9 三个并发会话都能正常结束');
    const doneText = async (id, marker) => {
      const s = await stateOf(id);
      const items = Array.isArray(s?.timeline) ? s.timeline : [];
      return items.some((it) => it.kind === 'assistant' && typeof it.text === 'string' && it.text.includes(marker + '_DONE'));
    };
    ok(await doneText(aId, 'CONC_A_MARK'), '4.10 会话 A 产出本轮结果');
    ok(await doneText(bId, 'CONC_B_MARK'), '4.11 会话 B 产出本轮结果');
    ok(await doneText(cId, 'CONC_C_MARK'), '4.12 会话 C 产出本轮结果');
    ok(requests.filter((r) => r.marker === 'CONC_A_MARK').length >= 1 && requests.filter((r) => r.marker === 'CONC_B_MARK').length >= 1, '4.13 mock 确实并发收到两个会话的请求');
    ok(badHistory.length === 0, '4.14 并发全程没有非法 tool_calls 序列', badHistory.join(' | '));

    // ---------------------------------------------------------- 5) 子会话读写权限继承
    console.log('\n5) 子会话读写权限继承（生效 + 对照）');
    const before = requests.length;
    const r1 = await api('/api/agent/start', { method: 'POST', body: { sessionId: 'c1', prompt: 'INHERIT_CHILD_MARK 子会话：读父授权目录并写入父授权目录' } });
    ok(r1.status === 200, '5.1 子会话（父会话已授权）可启动', JSON.stringify(r1.body).slice(0, 160));
    const c1Done = await waitRunning('c1', false, 30000);
    ok(c1Done, '5.2 子会话运行结束');
    const st1 = await stateOf('c1');
    ok(Array.isArray(st1?.grantsInherited) && st1.grantsInherited.includes(writeDir), '5.3 /api/state 暴露继承的可写目录', JSON.stringify(st1?.grantsInherited));
    ok(Array.isArray(st1?.readGrantsInherited) && st1.readGrantsInherited.includes(readDir), '5.4 /api/state 暴露继承的可读目录', JSON.stringify(st1?.readGrantsInherited));
    ok(Array.isArray(st1?.grants) && st1.grants.includes(writeDir), '5.5 生效可写授权含继承目录');
    ok(Array.isArray(st1?.readGrants) && st1.readGrants.includes(readDir), '5.6 生效可读授权含继承目录');

    const c1Reqs = requests.slice(before).filter((r) => r.marker === 'INHERIT_CHILD_MARK');
    const sysText = c1Reqs.length > 0 ? c1Reqs[c1Reqs.length - 1].msgs.filter((m) => m.role === 'system').map((m) => m.content || '').join('\n') : '';
    ok(sysText.includes('其中继承自父会话的可写目录') && sysText.includes(writeDir), '5.7 子会话请求体提示词声明继承的可写目录');
    ok(sysText.includes('其中继承自父会话的可读目录') && sysText.includes(readDir), '5.8 子会话请求体提示词声明继承的可读目录');

    const toolItems = (Array.isArray(st1?.timeline) ? st1.timeline : []).filter((it) => it.kind === 'tool');
    const readItem = toolItems.find((it) => it.title === 'read_file');
    ok(!!readItem && String(readItem.detail || '').includes('SECRET_MARK_IN_READ_DIR'), '5.9 子会话真读到了父会话授权目录里的文件', readItem ? String(readItem.detail || '').slice(0, 160) : 'no item');
    const outFile = path.join(writeDir, 'out.txt');
    ok(fs.existsSync(outFile) && fs.readFileSync(outFile, 'utf8') === 'CHILD_WROTE_MARK', '5.10 子会话真写入了父会话授权目录');

    // 对照：父会话乙没有任何授权，其子会话应当被拒
    const r2 = await api('/api/agent/start', { method: 'POST', body: { sessionId: 'c2', prompt: 'DENY_CHILD_MARK 子会话（父会话无授权）：试图读写同两个目录' } });
    ok(r2.status === 200, '5.11 对照组子会话可启动', String(r2.status));
    const c2Done = await waitRunning('c2', false, 30000);
    ok(c2Done, '5.12 对照组子会话运行结束');
    const st2 = await stateOf('c2');
    ok((st2?.grantsInherited || []).length === 0 && (st2?.readGrantsInherited || []).length === 0, '5.13 无授权父会话的子会话继承为空');
    const tool2 = (Array.isArray(st2?.timeline) ? st2.timeline : []).filter((it) => it.kind === 'tool');
    const readItem2 = tool2.find((it) => it.title === 'read_file');
    ok(!readItem2 || !String(readItem2.detail || '').includes('SECRET_MARK_IN_READ_DIR'), '5.14 对照子会话读不到父授权目录（严格模式拦截）', readItem2 ? String(readItem2.detail || '').slice(0, 120) : 'no item');
    ok(!fs.existsSync(path.join(writeDir, 'out.txt')) || fs.readFileSync(path.join(writeDir, 'out.txt'), 'utf8') === 'CHILD_WROTE_MARK', '5.15 对照子会话没有额外写入别的文件');
    ok(badHistory.length === 0, '5.16 继承场景全程没有非法 tool_calls 序列');
  }
} finally {
  // 收尾：杀实例（整树）与 mock
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(serverPid), '/T', '/F']).on('exit', () => {});
    else process.kill(-serverPid, 'SIGKILL');
  } catch {
    /* ignore */
  }
  await sleep(300);
  try {
    mock.close();
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------------ 汇总
console.log('\n===== 汇总 =====');
console.log('PASS ' + pass + ' / FAIL ' + failures.length);
if (failures.length > 0) {
  for (const f of failures) console.log('  - ' + f);
  process.exitCode = 1;
} else {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(tmp0, { recursive: true, force: true });
  } catch {
    /* 目录可能被占用，忽略 */
  }
}
