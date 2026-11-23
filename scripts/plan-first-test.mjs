/**
 * 「开工先规划 + 逐步回写」回归测试。
 *
 * 用法：npm run build && node scripts/plan-first-test.mjs
 *
 * 覆盖：
 *  1) 提示词：核心循环含「开工先规划 / 逐步回写」，工作记录标题清单 7 节且顺序正确
 *  2) 模板：RECORD_TEMPLATE 含「## 任务计划」与 `- [ ] P1` 占位，且占位不算「已规划」
 *  3) 解析：hasTaskPlan / hasOpenPlanStep / planNudge 的分支与边界
 *  4) 接线：dist 产物里 agent 主循环在首次请求前调用 planNudge
 *  5) 端到端（真实循环 + SSE mock 模型）：未规划 → 首轮请求带提醒；已规划 → 不提醒；计划全勾 → 提醒重新规划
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

const promptMod = await import(pathToFileURL(path.join(ROOT, 'dist/shared/prompt.js')).href);
const recordMod = await import(pathToFileURL(path.join(ROOT, 'dist/server/record.js')).href);
const { STATIC_SYSTEM_PROMPT, RECORD_TEMPLATE } = promptMod;
const { hasTaskPlan, hasOpenPlanStep, planNudge, taskPlanLines } = recordMod;

console.log('== 1) 提示词：开工先规划 / 逐步回写 ==');
ok(STATIC_SYSTEM_PROMPT.includes('开工先规划'), '1.1 核心循环含「开工先规划」');
ok(STATIC_SYSTEM_PROMPT.includes('计划没有落盘之前，不许改文件'), '1.2 明确「计划未落盘不许动手」');
ok(STATIC_SYSTEM_PROMPT.includes('逐步回写'), '1.3 核心循环含「逐步回写」');
ok(STATIC_SYSTEM_PROMPT.includes('每完成一个计划步骤后，立即调用 update_work_record'), '1.4 逐步回写写清触发时机');
ok(STATIC_SYSTEM_PROMPT.includes('改 `- [x]`') || STATIC_SYSTEM_PROMPT.includes('该步改成 `- [x]`'), '1.5 说明完成一步要打勾');
ok(STATIC_SYSTEM_PROMPT.includes('不保留与实际不符的计划'), '1.6 计划变更也要即时更新');
{
  const nums = [...STATIC_SYSTEM_PROMPT.matchAll(/^([1-9])\. /gm)].map((m) => m[1]);
  const loopStart = STATIC_SYSTEM_PROMPT.indexOf('# 核心循环');
  const loopEnd = STATIC_SYSTEM_PROMPT.indexOf('# 工具速查');
  const loop = STATIC_SYSTEM_PROMPT.slice(loopStart, loopEnd);
  const loopNums = [...loop.matchAll(/^([1-9])\. /gm)].map((m) => Number(m[1]));
  ok(nums.length > 0, '1.7 提示词含有序步骤');
  eq(loopNums.join(','), '1,2,3,4,5,6', '1.8 核心循环为 1~6 连续编号');
}
{
  // 工作记录强制段里的标题清单：从「必须包含这些二级标题」起到下一个非缩进行
  const sec = STATIC_SYSTEM_PROMPT.slice(STATIC_SYSTEM_PROMPT.indexOf('必须包含这些二级标题'));
  const list = [];
  for (const line of sec.split('\n').slice(1)) {
    const m = /^\s+## (\S.*)$/.exec(line);
    if (!m) break;
    list.push(m[1].trim());
  }
  eq(list.join('|'), '任务目标|任务计划|当前进度|关键环境|已改动文件|待办|决策与风险', '1.9 标题清单 7 节且顺序正确');
}
ok(STATIC_SYSTEM_PROMPT.includes('首次规划'), '1.10 工作记录段含「首次规划」规则');
ok(STATIC_SYSTEM_PROMPT.includes('这是**每一步**的固定动作'), '1.11 明确「每一步」而非仅轮末');
ok(STATIC_SYSTEM_PROMPT.includes('没有遗留未勾选的步骤'), '1.12 收尾步骤要求核对计划勾选状态');

console.log('== 2) 模板：RECORD_TEMPLATE ==');
{
  const heads = [...RECORD_TEMPLATE.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
  eq(heads.join('|'), '任务目标|任务计划|当前进度|关键环境|已改动文件|待办|决策与风险', '2.1 模板 7 节且顺序正确');
}
ok(RECORD_TEMPLATE.includes('- [ ] P1'), '2.2 模板给出 `- [ ] P1` 占位');
ok(RECORD_TEMPLATE.includes('先把「任务计划」写出来'), '2.3 待办首条指向写计划');
eq(hasTaskPlan(RECORD_TEMPLATE), false, '2.4 模板占位不算「已规划」');
ok((planNudge(RECORD_TEMPLATE) || '').includes('先别动手'), '2.5 模板状态触发「先规划」提醒');

console.log('== 3) 解析：hasTaskPlan / hasOpenPlanStep / planNudge ==');
const PLANNED = [
  '## 任务目标',
  '- 用户请求：改点东西',
  '',
  '## 任务计划',
  '- [x] P1 侦察现状',
  '- [ ] P2 改代码',
  '- [ ] P3 构建回归',
  '',
  '## 当前进度',
  '- 进行中：P1 完成',
].join('\n');
eq(hasTaskPlan(PLANNED), true, '3.1 有勾选项即算已规划');
eq(hasOpenPlanStep(PLANNED), true, '3.2 存在未勾选项');
eq(planNudge(PLANNED), null, '3.3 计划未完成时不提醒');
eq(taskPlanLines(PLANNED).length, 4, '3.4 只取本节正文（含空行，遇下一个 ## 截止）');

const ALLDONE = PLANNED.replace('- [ ] P2', '- [x] P2').replace('- [ ] P3', '- [x] P3');
eq(hasTaskPlan(ALLDONE), true, '3.5 全部勾选仍算已规划');
eq(hasOpenPlanStep(ALLDONE), false, '3.6 全部勾选后无未完成项');
ok((planNudge(ALLDONE) || '').includes('已全部勾选'), '3.7 全勾选时提醒重新规划');

const NO_SECTION = '## 任务目标\n- 只有目标\n\n## 当前进度\n- 无\n';
eq(hasTaskPlan(NO_SECTION), false, '3.8 缺小节 → 未规划');
ok((planNudge(NO_SECTION) || '').includes('先别动手'), '3.9 缺小节触发提醒');

const AT_EOF = '## 任务目标\n- x\n\n## 任务计划\n- [ ] P1 干活\n';
eq(hasTaskPlan(AT_EOF), true, '3.10 小节在文末（无后续标题）也能解析');
eq(hasOpenPlanStep(AT_EOF), true, '3.11 文末小节仍能读到未勾项');

const CRLF = PLANNED.replace(/\n/g, '\r\n');
eq(hasTaskPlan(CRLF), true, '3.12 CRLF 兼容');
eq(hasOpenPlanStep(CRLF), true, '3.13 CRLF 下的未勾项');

eq(hasOpenPlanStep('## 任务计划\n- [X] P1 大写勾选\n'), false, '3.14 `- [X]` 大写算已勾');
eq(hasTaskPlan('## 任务计划\n* [ ] P1 星号列表\n'), true, '3.15 `*` 列表也算步骤');
eq(hasTaskPlan('## 任务计划（本轮）\n- [ ] P1 带后缀标题\n'), true, '3.16 标题带后缀也能识别');
{
  const quoted = '## 任务计划\n> 完成一步改成 - [x] 说明文字\n';
  eq(hasTaskPlan(quoted), false, '3.17 引用说明行不算步骤');
}
eq(hasTaskPlan('## 任务计划\n\n## 当前进度\n- x\n'), false, '3.18 空小节不算规划');
{
  // 小节之后紧跟另一个二级标题，不能把后面的勾选项算进来
  const after = '## 任务计划\n- [ ] P1 真正的一步\n\n## 待办\n- [ ] 这不是计划步骤\n';
  eq(taskPlanLines(after).filter((l) => l.includes('[')).length, 1, '3.19 不跨节收集勾选项');
}

console.log('== 4) 接线：产物里确实接上了守卫 ==');
const agentJs = fs.readFileSync(path.join(ROOT, 'dist/server/agent.js'), 'utf8');
const toolsJs = fs.readFileSync(path.join(ROOT, 'dist/server/tools.js'), 'utf8');
const promptJs = fs.readFileSync(path.join(ROOT, 'dist/shared/prompt.js'), 'utf8');
eq(countOf(agentJs, 'planNudge'), 2, '4.1 主循环只调一次 planNudge（导入 1 + 调用 1）');
ok(agentJs.includes('提醒模型先规划任务'), '4.2 会生成系统提示项');
ok(agentJs.includes("typeof record_js_1.planNudge === 'function'") || agentJs.includes('planNudge'), '4.3 从 record 模块引入');
{
  const flat = agentJs.replace(/\s+/g, ' ');
  const iNudge = flat.indexOf('planNudge');
  const iBuild = flat.indexOf('buildRequestMessages');
  ok(iNudge > 0 && iBuild > 0 && iNudge < iBuild, '4.4 守卫在首次请求之前生效');
}
ok(toolsJs.includes('任务目标、任务计划、当前进度'), '4.5 工具描述已同步新标题清单');
ok(toolsJs.includes('每完成一步把该步改成'), '4.6 工具描述说明了逐步打勾');
ok(countOf(promptJs, '## 任务计划') >= 3, '4.7 提示词/模板都含「## 任务计划」', String(countOf(promptJs, '## 任务计划')));

console.log('== 5) 端到端：真实循环 + SSE mock 模型 ==');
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
  const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', timeout: 15000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
    let t = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (t += c));
    res.on('end', () => {
      try { resolve(JSON.parse(t || '{}')); } catch { resolve({ raw: t }); }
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

const bodies = [];
const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    bodies.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    // 只收尾：本测试关心的是「首个请求里带了什么」，不需要模型真的干活
    send({ choices: [{ delta: { content: '收到 [[DONE]]' } }] });
    send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    send({ usage: { prompt_tokens: 1200, completion_tokens: 8 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-plan-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(ws, { recursive: true });

let srv = null;
const cleanup = () => {
  try { if (srv && !srv.killed) execFileSync('taskkill', ['/PID', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  try { mock.close(); } catch {}
};

try {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  const settings = {
    apiBaseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
    apiKey: 'test-key',
    model: 'mock-model',
    workspacePath: ws,
    continuousMode: false,
    maxTurns: 0,
    clickDelayMs: 0,
    sendScreenshots: false,
    screenshotBurnAfterRead: false,
    ttsEnabled: false,
    changedBackupEnabled: false,
    shellTimeoutMs: 20000,
    gameRecordFileName: 'work_state.md',
    gameNotesFileName: 'work_notes.md',
  };
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');

  const port = await freePort();
  srv = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stderr.on('data', () => {});
  await waitPort(port);
  ok(true, '5.1 隔离实例已启动');

  /** 新建会话 → 可选预置工作记录 → start → 等 running=false，返回首个请求体与时间线 */
  const runOnce = async (title, presetRecord) => {
    const created = await post(port, '/api/sessions', { title });
    const sessionId = created?.session?.id || created?.state?.session?.id;
    if (!sessionId) throw new Error('建会话失败: ' + JSON.stringify(created).slice(0, 200));
    const recordFile = path.join(ws, 'sessions', sessionId, 'work_state.md');
    if (presetRecord !== undefined) {
      fs.mkdirSync(path.dirname(recordFile), { recursive: true });
      fs.writeFileSync(recordFile, presetRecord, 'utf8');
    }
    const before = bodies.length;
    await post(port, '/api/agent/start', { sessionId, prompt: '测试一下' });
    const deadline = Date.now() + 60000;
    let state = null;
    while (Date.now() < deadline) {
      state = await getJson(port, '/api/state?session=' + encodeURIComponent(sessionId));
      const st = state.status || {};
      if (st.running === false && (st.turn || 0) > 0) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    return { sessionId, state, body: bodies.slice(before).join('\n'), bodyCount: bodies.length - before };
  };

  // a) 新会话（工作记录仍是模板）→ 首个请求必须带「先规划」提醒
  const a = await runOnce('plan-fresh');
  eq(a.bodyCount, 1, '5.2 首轮只发了一次请求');
  ok(a.body.includes('先别动手'), '5.3 未规划时首轮请求带「先别动手」提醒');
  ok(a.body.includes('## 任务计划'), '5.4 提醒文案指向「## 任务计划」小节');
  {
    const tl = a.state.timeline || [];
    ok(tl.some((i) => i.kind === 'system' && String(i.text).includes('提醒模型先规划任务')),
      '5.5 时间线出现系统提示项', JSON.stringify(tl.map((i) => i.kind)).slice(0, 160));
  }
  // 断言提示词本身不含该短语，证明命中只可能来自守卫（避免假阳性）
  ok(!STATIC_SYSTEM_PROMPT.includes('先别动手'), '5.6 静态提示词不含「先别动手」（提醒来自守卫）');

  // b) 已规划且有待办步骤 → 不应再催
  const b = await runOnce('plan-done-plan', PLANNED);
  ok(!b.body.includes('先别动手'), '5.7 已有计划时首轮不再催规划');
  ok(!b.body.includes('已全部勾选'), '5.8 有未勾步骤时不提示重新规划');

  // c) 计划全部勾选 → 提醒重新规划（新任务）
  const c = await runOnce('plan-all-done', ALLDONE);
  ok(c.body.includes('已全部勾选'), '5.9 计划全勾时提醒重新规划');
  ok(!c.body.includes('先别动手'), '5.10 全勾时用另一条文案，不重复催“先规划”');
} finally {
  cleanup();
}

console.log('');
if (fails.length === 0) {
  console.log('PLAN-FIRST OK: ' + pass + ' 项全部通过');
  process.exit(0);
}
console.log('PLAN-FIRST FAIL: ' + fails.length + ' 项失败 / 共 ' + (pass + fails.length));
for (const f of fails) console.log('  ✗ ' + f);
process.exit(1);
