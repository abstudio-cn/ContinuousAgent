// 端到端断言：请求体的消息顺序 = [静态系统提示][笔记 + 工具场景][对话历史…][工作记录 + 运行上下文 + 技巧库]
//   node scripts/prompt-order-test.mjs
//
// 为什么要有这个断言：动态块若排在对话历史之后，历史每轮增长会把它的起点一路后推，
// 于是内容一字未改也永远不可能是任何一次请求的前缀 → 每次都按「未命中」计费。
// 这里用自建 SSE mock + 隔离数据目录起真实服务，抓真实请求体，断言「前置块位置固定 + 前缀逐字节稳定」。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { STATIC_SYSTEM_PROMPT } from '../dist/shared/prompt.js';

const ROOT = 'C:/Users/abstudio/Documents/ContinuousAgent';
const PORT = 7815;
const BASE = 'http://127.0.0.1:' + PORT;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-order-e2e-'));
const results = [];
let failed = 0;
function check(name, cond, extra) {
  results.push(!!cond);
  if (!cond) {
    failed += 1;
    console.log('FAIL ' + name + (extra !== undefined ? '\n     ' + String(extra).slice(0, 600) : ''));
  }
}

// ---------------- mock 模型：记录请求体，直接回完成标记
const bodies = [];
const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    try { bodies.push(JSON.parse(raw)); } catch { bodies.push({ raw }); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const base = { id: 'mock-1', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'mock' };
    res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '[[DONE]]' }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3 } }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sidOf = (r) => (typeof (r && r.session) === 'string' ? r.session : ((r && r.session && r.session.id) || (r && r.id)));
async function waitFor(fn, ms, label) {
  const start = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timeout: ' + label);
    await sleep(120);
  }
}
const writeJson = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
const msgs = (body) => (body.messages || []);
const sysIdx = (body) => msgs(body).map((m, i) => (m.role === 'system' ? i : -1)).filter((i) => i >= 0);
const firstUserIdx = (body) => { const i = msgs(body).findIndex((m) => m.role === 'user'); return i; };
const text = (m) => String((m && m.content) || '');

async function startRun(sid, prompt) {
  const before = bodies.length;
  await fetch(BASE + '/api/agent/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sid, prompt }),
  });
  await waitFor(() => bodies.length > before, 30000, 'request captured');
  return bodies[bodies.length - 1];
}

let server;
try {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;

  const ws = path.join(dataDir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  writeJson(path.join(dataDir, 'settings.json'), {
    workspacePath: ws,
    apiBaseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
    apiKey: 'sk-mock',
    model: 'mock',
    maxTurns: 4,
    continuousMode: false,
    toolScene: 'coding',
    sceneGuideEnabled: true,
  });

  server = spawn(process.execPath, ['dist/server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  server.stderr.on('data', () => {});

  await waitFor(async () => (await fetch(BASE + '/api/state')).ok, 30000, 'server up');
  check('server up', true);

  const s1 = await (await fetch(BASE + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  const sid = sidOf(s1);
  // 新会话的会话级场景默认是 general（会覆盖全局 settings.toolScene），
  // 而下面 2.6/2.7 要断言「笔记 + 场景」块的内部顺序，故显式把本会话场景设为 coding。
  const sceneRes = await fetch(BASE + '/api/sessions/' + encodeURIComponent(sid) + '/scene', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ toolScene: 'coding', sceneGuideEnabled: true }),
  });
  const sceneJson = await sceneRes.json().catch(() => ({}));
  check('0.1 会话场景已设为 coding（供 2.6/2.7 断言场景块）',
    sceneRes.ok && sceneJson.scene && sceneJson.scene.toolScene === 'coding',
    'HTTP ' + sceneRes.status + ' ' + JSON.stringify(sceneJson.scene || sceneJson));
  const b1 = await startRun(sid, 'prompt order e2e 1');

  // --- 第 1 段：静态系统提示（逐字节）
  check('1.1 首条消息是 system', msgs(b1)[0] && msgs(b1)[0].role === 'system', JSON.stringify(msgs(b1)[0] || null).slice(0, 200));
  check('1.2 首条 system 与 STATIC_SYSTEM_PROMPT 逐字节相同', text(msgs(b1)[0]) === STATIC_SYSTEM_PROMPT);
  check('1.3 静态提示词只出现一次（没被拆成多条重复）',
    msgs(b1).filter((m) => m.role === 'system' && text(m) === STATIC_SYSTEM_PROMPT).length === 1);

  // --- 第 2 段：半固定块（笔记 + 场景）必须紧跟静态提示词、位于历史之前
  const idx1 = sysIdx(b1);
  check('2.1 只有 3 条 system 消息（静态 / 笔记+场景 / 记录+技巧）', idx1.length === 3, 'system idx=' + JSON.stringify(idx1));
  check('2.2 第二条消息是 system', msgs(b1)[1] && msgs(b1)[1].role === 'system', msgs(b1)[1] && msgs(b1)[1].role);
  const stable1 = text(msgs(b1)[1]);
  check('2.3 半固定块含工作笔记', stable1.includes('WORK_NOTES.md'), stable1.slice(0, 300));
  check('2.4 半固定块不含工作记录', !stable1.includes('WORK_RECORD.md'), '');
  check('2.5 半固定块不含 RUNTIME CONTEXT', !stable1.toUpperCase().includes('RUNTIME CONTEXT'), '');
  check('2.6 笔记排在场景块之前', stable1.indexOf('WORK_NOTES.md') < stable1.indexOf('## 当前工具场景'), '');
  check('2.7 半固定块含工具场景（coding）', stable1.includes('## 当前工具场景：程序开发'), stable1.slice(-300));

  // --- 历史必须排在半固定块之后（这是「前置」的核心）
  const fu1 = firstUserIdx(b1);
  check('2.8 首条 user 消息在半固定块之后', fu1 > 1, 'firstUserIdx=' + fu1);

  // --- 第 3 段：易变块（工作记录 + runtime + 技巧库）必须在最末尾
  const last1 = msgs(b1)[msgs(b1).length - 1];
  check('3.1 最后一条消息是 system', last1 && last1.role === 'system', last1 && last1.role);
  check('3.2 末尾块含工作记录', text(last1).includes('WORK_RECORD.md'), text(last1).slice(0, 300));
  check('3.3 末尾块含 RUNTIME CONTEXT', text(last1).toUpperCase().includes('RUNTIME CONTEXT'), '');
  check('3.4 末尾块不含工作笔记', !text(last1).includes('WORK_NOTES.md'), '');
  check('3.5 末尾块的索引 = 消息总数 - 1', idx1[2] === msgs(b1).length - 1, 'idx=' + idx1[2] + ' total=' + msgs(b1).length);

  // --- 第二次请求：半固定块位置不变、内容逐字节相同（= 前缀缓存真的能命中）
  const b2 = await startRun(sid, 'prompt order e2e 2');
  const idx2 = sysIdx(b2);
  check('4.1 第二次请求 system 仍是 3 条', idx2.length === 3, JSON.stringify(idx2));
  check('4.2 半固定块位置不随历史增长后移', idx2[1] === 1, 'idx=' + idx2[1]);
  check('4.3 半固定块两次请求逐字节相同', text(msgs(b2)[1]) === stable1);
  check('4.4 历史确实增长了（证明第 2 条不动不是因为没有历史）', msgs(b2).length > msgs(b1).length,
    'n1=' + msgs(b1).length + ' n2=' + msgs(b2).length);
  const prefix1 = JSON.stringify(msgs(b1).slice(0, 2));
  const prefix2 = JSON.stringify(msgs(b2).slice(0, 2));
  check('4.5 两次请求的「静态 + 半固定」前缀完全相同（可缓存前缀）', prefix1 === prefix2);
  check('4.6 末尾块仍在最后', idx2[2] === msgs(b2).length - 1, 'idx=' + idx2[2] + ' total=' + msgs(b2).length);
} catch (e) {
  check('e2e ran without exception: ' + e.message, false, e.stack);
} finally {
  try { server && server.kill('SIGKILL'); } catch { /* ignore */ }
  try { mock.close(); } catch { /* ignore */ }
}
await sleep(300);
try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
const passed = results.filter(Boolean).length;
console.log('E2E ' + JSON.stringify({ total: results.length, passed, failed }));
if (failed > 0) process.exitCode = 1;
else console.log('E2E OK ' + passed + '/' + results.length);
