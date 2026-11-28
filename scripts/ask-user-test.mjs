/**
 * ask_user（向用户弹选项）回归测试 —— 非阻塞版。
 *
 * 用法：npm run build && node scripts/ask-user-test.mjs
 *
 * 语义（2026-11 改造后）：ask_user **立即返回**，问题与候选登记成一张时间线卡片
 * （界面渲染到聊天输入框**上方**的选择面板），本轮照常收尾；用户点选后由服务端
 * 自动带着选择开启新一轮（运行中则注入）。
 *
 * 覆盖：
 *  1) 接线：源码 / index.html 位置 / 产物 / TTL 源码断言
 *  2) e2e a：单选 —— 不阻塞（卡片 pending 时 running=false）+ 点选后自动续跑 + 选择作为用户消息回传
 *  3) e2e b：多选 + 自定义补充
 *  4) e2e c：并发上限拦截（mode=blocked，不绕过 maxConcurrentRuns）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const fails = [];
function ok(cond, name, detail = '') {
  if (cond) {
    pass++;
    return true;
  }
  fails.push(name + (detail ? ' → ' + detail : ''));
  return false;
}
function eq(actual, expected, name) {
  return ok(actual === expected, name, '实际=' + JSON.stringify(actual) + ' 期待=' + JSON.stringify(expected));
}
const countOf = (s, sub) => s.split(sub).length - 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('== 1) 接线：源码 / HTML 位置 / 产物 ==');
const typesTs = fs.readFileSync(path.join(ROOT, 'src/shared/types.ts'), 'utf8');
const toolsTs = fs.readFileSync(path.join(ROOT, 'src/server/tools.ts'), 'utf8');
const indexTs = fs.readFileSync(path.join(ROOT, 'src/server/index.ts'), 'utf8');
const mainTs = fs.readFileSync(path.join(ROOT, 'src/client/main.ts'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

ok(/'read' \| 'write' \| 'delete' \| 'plugin' \| 'choice'/.test(typesTs), '1.1 accessKind 含 choice');
ok(typesTs.includes('choiceOptions?'), '1.2 ChatItem 有 choiceOptions');
ok(/export type ChoiceStatus/.test(typesTs), '1.3 导出 ChoiceStatus');
ok(toolsTs.includes("case 'ask_user'"), '1.4 工具分派含 ask_user');
ok(toolsTs.includes('setChoiceBroker('), '1.5 有 setChoiceBroker');
ok(countOf(toolsTs, "'ask_user'") >= 2, '1.6 ask_user 在清单与分派都出现', '次数=' + countOf(toolsTs, "'ask_user'"));
ok(toolsTs.includes('function normalizeChoiceOptions'), '1.7 有候选规范化函数');
// 非阻塞的关键接线：askUser 不再 await broker，且接口签名同步返回
ok(!toolsTs.includes('await this.choiceBroker.ask'), '1.8 askUser 不再 await 用户作答');
ok(toolsTs.includes('private askUser(args: Record<string, unknown>): ToolResult'), '1.9 askUser 改为同步返回');
ok(toolsTs.includes('ask(req: ChoiceRequest): ChoiceAnswer;'), '1.10 ChoiceBroker.ask 同步签名');
ok(toolsTs.includes("'pending'"), '1.11 ChoiceAnswer 收录 pending 状态');
ok(toolsTs.includes('立刻结束本轮'), '1.12 工具结果明确要求模型结束本轮');
ok(toolsTs.includes('上方'), '1.13 工具结果说明面板在输入框上方');
// TTL：不再阻塞后「超时」变成「选项保留时长」，短超时不可再用于 e2e 等待
ok(toolsTs.includes('ASK_USER_DEFAULT_TIMEOUT_MS = 1_800_000'), '1.14 默认保留 30 分钟');
ok(toolsTs.includes('ASK_USER_MIN_TIMEOUT_MS = 600_000'), '1.15 保留时长下限 10 分钟');
ok(/setTimeout\(\(\) => \{[\s\S]{0,400}?choiceStatus: 'timeout'/.test(indexTs), '1.16 过期定时器把卡片标 timeout');
ok(indexTs.includes("'/api/choice/respond'"), '1.17 有响应路由');
ok(indexTs.includes('function withChoiceExpiry'), '1.18 重启后未决卡片标过期');
ok(indexTs.includes('function startRun('), '1.19 抽出公共 startRun');
ok(indexTs.includes('function choiceToUserMessage('), '1.20 选择包装成用户消息');
ok(indexTs.includes('injectUserMessage'), '1.21 运行中走注入');
ok(indexTs.includes("mode === 'started'"), '1.22 空闲时新起一轮');
ok(indexTs.includes('自动继续失败'), '1.23 起跑失败有提示');
eq(countOf(indexTs, 'setChoiceBroker(makeChoiceBroker'), 2, '1.24 全局与按会话两处注入');
// 客户端：面板在输入框上方
ok(html.includes('id="choiceTray"'), '1.25 index.html 有 choiceTray 容器');
ok(
  html.indexOf('id="choiceTray"') > html.indexOf('id="attachList"') &&
    html.indexOf('id="choiceTray"') < html.indexOf('id="prompt"'),
  '1.26 choiceTray 位于输入框（#prompt）之前',
);
ok(mainTs.includes("accessKind === 'choice'"), '1.27 客户端按 choice 分派');
ok(mainTs.includes('function renderChoiceTray'), '1.28 有 renderChoiceTray');
ok(mainTs.includes('function pendingChoiceItem'), '1.29 有 pendingChoiceItem');
ok(countOf(mainTs, 'renderChoiceTray()') >= 5, '1.30 多处渲染入口都调用面板', '次数=' + countOf(mainTs, 'renderChoiceTray()'));
ok(/"pending'\)? return true/.test(mainTs) || mainTs.includes("if (st === 'pending') return true;"), '1.31 待选卡片从聊天流隐藏');
ok(mainTs.includes('/api/choice/respond'), '1.32 客户端提交到 choice 路由');
ok(css.includes('.choice-tray-card'), '1.33 面板有样式');
ok(css.includes('.choice-tray-q'), '1.34 面板问题行有样式');

const toolsJs = fs.readFileSync(path.join(ROOT, 'dist/server/tools.js'), 'utf8');
const indexJs = fs.readFileSync(path.join(ROOT, 'dist/server/index.js'), 'utf8');
const mainJs = fs.readFileSync(path.join(ROOT, 'dist/public/client/main.js'), 'utf8');
ok(toolsJs.includes("case 'ask_user'"), '1.35 产物工具分派');
ok(!/await\s+this\.choiceBroker\.ask/.test(toolsJs), '1.36 产物里 askUser 不 await');
ok(toolsJs.includes('立刻结束本轮'), '1.37 产物含「立刻结束本轮」');
ok(indexJs.includes('/api/choice/respond'), '1.38 产物路由');
ok(indexJs.includes('startRun'), '1.39 产物含 startRun');
ok(indexJs.includes('【用户已选择】'), '1.40 产物含选择回传文案');
ok(mainJs.includes('renderChoiceTray'), '1.41 产物客户端含面板渲染');
ok(mainJs.includes('choiceTray'), '1.42 产物客户端引用 choiceTray 容器');
ok(mainJs.includes('/api/choice/respond'), '1.43 产物客户端提交');

console.log('== 2) e2e：不阻塞 + 自动续跑 ==');
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const waitPort = (port, ms = 30000) => new Promise((resolve, reject) => {
  const end = Date.now() + ms;
  const tick = () => {
    const sock = net.connect(port, '127.0.0.1');
    sock.on('connect', () => {
      sock.destroy();
      resolve();
    });
    sock.on('error', () => {
      sock.destroy();
      if (Date.now() > end) reject(new Error('端口未就绪: ' + port));
      else setTimeout(tick, 200);
    });
  };
  tick();
});
const request = (port, method, p, body) => new Promise((resolve, reject) => {
  const data = body === undefined ? '' : JSON.stringify(body);
  const headers = body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) };
  const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (text += c));
    res.on('end', () => {
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      const out = json && typeof json === 'object' ? json : { raw: text };
      out.__status = res.statusCode;
      resolve(out);
    });
  });
  req.on('error', reject);
  req.end(data);
});
const post = (port, p, body) => request(port, 'POST', p, body === undefined ? {} : body);
const getJson = (port, p) => request(port, 'GET', p, undefined);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-choose-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(ws, { recursive: true });

let scenario = 'single';
const bodies = [];
const parseBody = (t) => { try { return JSON.parse(t); } catch { return null; } };
const msgsOf = (t) => {
  const j = parseBody(t);
  return Array.isArray(j?.messages) ? j.messages : [];
};
const msgText = (m) => (Array.isArray(m?.content)
  ? m.content.map((c) => (typeof c === 'string' ? c : String(c?.text || ''))).join('\n')
  : String(m?.content || ''));
const roleTexts = (t, role) => msgsOf(t).filter((m) => m.role === role).map(msgText);
const toolContents = (t) => roleTexts(t, 'tool');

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
    const tools = toolContents(body);
    const reply = () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
      if (tools.length > 0 || body.includes('__SLOW__')) {
        send({ choices: [{ delta: { content: '已收到用户选择，收尾 [[DONE]]' } }] });
        send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
        send({ usage: { prompt_tokens: 1200, completion_tokens: 18 } });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const args = scenario === 'multi'
        ? {
          question: '这次改动要包含哪些内容？',
          options: [
            { label: '方案A', description: '只改后端' },
            { label: '方案B', description: '只改前端' },
            { label: '方案C', description: '前后端都改' },
          ],
          allow_multiple: true,
          allow_custom: true,
        }
        : {
          question: '选哪个方案？',
          options: [{ label: '方案A', description: '快但粗糙' }, { label: '方案B', description: '慢但稳' }],
          allow_multiple: false,
          allow_custom: true,
        };
      send({ choices: [{ delta: { content: '这一步需要你来定。' } }] });
      send({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_choose_' + bodies.length,
              type: 'function',
              function: { name: 'ask_user', arguments: JSON.stringify(args) },
            }],
          },
        }],
      });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      send({ usage: { prompt_tokens: 1000, completion_tokens: 22 } });
      res.write('data: [DONE]\n\n');
      res.end();
    };
    // 慢分支：让某个会话保持 running，用于验证并发上限拦截
    if (body.includes('__SLOW__')) setTimeout(reply, 8000);
    else reply();
  });
});

let srv = null;
const cleanup = () => {
  try { if (srv && !srv.killed) execFileSync('taskkill', ['/PID', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
  try { mock.close(); } catch { /* 已关闭 */ }
};

const sidOf = (r) => (typeof r?.session === 'string' ? r.session : (r?.session?.id || r?.id || ''));
const findCard = (st) => (Array.isArray(st?.timeline) ? st.timeline.filter((it) => it.kind === 'access' && it.accessKind === 'choice') : []).slice(-1)[0];
const waitFor = async (fn, ms = 25000, label = '') => {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(150);
  }
  throw new Error('等待超时 ' + (label || '') + '，最后=' + String(last && last.message ? last.message : JSON.stringify(last)).slice(0, 300));
};

try {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const port = await freePort();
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
    onboarded: true,
  };
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');
  srv = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
    stdio: 'ignore',
  });
  await waitPort(port, 30000);
  const stateOf = (sid) => getJson(port, '/api/state?session=' + encodeURIComponent(sid));
  const cardOf = async (sid) => findCard(await stateOf(sid));
  const pendingCard = (sid, label) => waitFor(async () => {
    const c = await cardOf(sid);
    return c && c.choiceStatus === 'pending' ? c : null;
  }, 25000, label);
  const idleState = (sid, label, ms = 40000) => waitFor(async () => {
    const st = await stateOf(sid);
    return st && st.status && st.status.running === false ? st : null;
  }, ms, label);
  const runningState = (sid, label, ms = 20000) => waitFor(async () => {
    const st = await stateOf(sid);
    return st && st.status && st.status.running === true ? st : null;
  }, ms, label);

  // ---- a. 单选：不阻塞 + 自动续跑 ----
  const fromA = bodies.length;
  const a = await post(port, '/api/sessions', {});
  const sidA = sidOf(a);
  ok(!!sidA, '2.1 建会话 A 成功', JSON.stringify(a).slice(0, 160));
  await post(port, '/api/agent/start', { session: sidA, prompt: '请先问我选哪个方案' });
  const cardA = await pendingCard(sidA, 'A 卡片 pending');
  eq(cardA.text, '选哪个方案？', '2.2 卡片展示问题原文');
  eq(cardA.kind, 'access', '2.3 卡片走 access 项');
  eq(cardA.choiceOptions.length, 2, '2.4 两个候选');
  eq(cardA.choiceOptions[1].label, '方案B', '2.5 候选标签正确');
  eq(cardA.choiceOptions[0].description, '快但粗糙', '2.6 候选描述保留');
  eq(cardA.choiceMultiple, false, '2.7 单选标记');
  eq(cardA.choiceAllowCustom, true, '2.8 允许自定义');
  eq(cardA.accessStatus, 'pending', '2.9 卡片待作答');
  eq(cardA.accessRequestId, cardA.id, '2.10 卡片 id 可用作 requestId');

  // 核心：不阻塞 —— 卡片 pending 时本轮已经收尾（第 2 次请求是「工具结果回给模型后立刻收尾」）
  const idleA = await idleState(sidA, 'A 不阻塞（运行应已结束）', 15000);
  ok(!!idleA, '2.11 ask_user 立即返回：卡片 pending 时会话已空闲');
  const turnA = bodies.length - fromA;
  ok(turnA >= 1 && turnA <= 2, '2.12 本轮只有 1~2 次请求（未为等待用户额外挂住）', '请求数=' + turnA);
  const firstTools = toolContents(bodies[fromA + 1] || '');
  ok(firstTools.some((t) => t.includes('选项已登记')), '2.13 工具结果告知“选项已登记”', JSON.stringify(firstTools).slice(0, 240));
  ok(firstTools.some((t) => t.includes('立刻结束本轮')), '2.14 工具结果要求结束本轮');
  ok(firstTools.some((t) => t.includes('不阻塞')), '2.15 工具结果说明不阻塞');
  ok(firstTools.some((t) => t.includes('上方')), '2.16 工具结果说明面板位置');

  const bad = await post(port, '/api/choice/respond', { requestId: cardA.id, selected: [] });
  eq(bad.__status, 400, '2.17 空选择被拒为 400');
  ok(/请选择一个选项/.test(bad.error || ''), '2.18 空选择给出提示', JSON.stringify(bad).slice(0, 160));
  const ghost = await post(port, '/api/choice/respond', { requestId: 'nope-not-exist', selected: ['方案A'] });
  eq(ghost.__status, 404, '2.19 无效 requestId 返回 404');
  ok(/失效|不存在/.test(ghost.error || ''), '2.20 无效 requestId 文案可读');

  const fromA2 = bodies.length;
  const okA = await post(port, '/api/choice/respond', { requestId: cardA.id, selected: ['方案B'] });
  eq(okA.__status, 200, '2.21 提交返回 200');
  eq((okA.selected || []).join(','), '方案B', '2.22 响应回显选中项');
  eq(okA.mode, 'started', '2.23 空闲会话点选后新起一轮');
  eq(okA.sessionId, sidA, '2.24 响应回带会话 id');

  const doneA = await idleState(sidA, 'A 自动续跑结束');
  const cardA2 = findCard(doneA);
  eq(cardA2.choiceStatus, 'answered', '2.25 卡片转已作答');
  eq(cardA2.accessStatus, 'granted', '2.26 卡片不再待确认');
  eq((cardA2.choiceSelected || []).join(','), '方案B', '2.27 卡片记录所选选项');
  ok(bodies.length - fromA2 >= 1, '2.28 点选后确实发了新一轮请求', '请求数=' + (bodies.length - fromA2));
  const userTexts = roleTexts(bodies[bodies.length - 1] || '', 'user');
  ok(userTexts.some((t) => t.includes('【用户已选择】')), '2.29 选择以用户消息回传模型', JSON.stringify(userTexts).slice(-300));
  ok(userTexts.some((t) => t.includes('选项：方案B')), '2.30 用户消息含所选项');
  ok(userTexts.some((t) => t.includes('不要再追问同一个问题')), '2.31 用户消息含"不要再追问"指引');

  // ---- b. 多选 + 自定义 ----
  scenario = 'multi';
  const fromB = bodies.length;
  const b = await post(port, '/api/sessions', {});
  const sidB = sidOf(b);
  await post(port, '/api/agent/start', { session: sidB, prompt: '问我这次改动的范围' });
  const cardB = await pendingCard(sidB, 'B 卡片 pending');
  eq(cardB.choiceOptions.length, 3, '3.1 三个候选');
  eq(cardB.choiceMultiple, true, '3.2 多选标记');
  await idleState(sidB, 'B 不阻塞', 15000);
  const okB = await post(port, '/api/choice/respond', {
    requestId: cardB.id, selected: ['方案A', '方案C'], custom: '顺便把日志也带上',
  });
  eq(okB.__status, 200, '3.3 多选提交返回 200');
  eq((okB.selected || []).join(','), '方案A,方案C', '3.4 响应回显两个选项');
  eq(okB.mode, 'started', '3.5 多选同样自动续跑');
  const doneB = await idleState(sidB, 'B 自动续跑结束');
  const cardB2 = findCard(doneB);
  eq((cardB2.choiceSelected || []).join(','), '方案A,方案C', '3.6 卡片记录两个选项');
  eq(cardB2.choiceCustomText, '顺便把日志也带上', '3.7 卡片记录自定义补充');
  const userB = roleTexts(bodies[bodies.length - 1] || '', 'user');
  ok(userB.some((t) => t.includes('选项：方案A、方案C')), '3.8 用户消息含多选项');
  ok(userB.some((t) => t.includes('补充：顺便把日志也带上')), '3.9 用户消息含自定义补充');

  // ---- c. 并发上限：点选后不能绕过 maxConcurrentRuns ----
  scenario = 'single';
  await post(port, '/api/settings', { maxConcurrentRuns: 1 });
  const f = await post(port, '/api/sessions', {});
  const sidF = sidOf(f);
  await post(port, '/api/agent/start', { session: sidF, prompt: '先问我一个方案（并发测试）' });
  const cardF = await pendingCard(sidF, 'F 卡片 pending');
  await idleState(sidF, 'F 不阻塞', 15000);
  const e = await post(port, '/api/sessions', {});
  const sidE = sidOf(e);
  const startE = await post(port, '/api/agent/start', { session: sidE, prompt: '__SLOW__ 慢任务占住唯一的并发槽' });
  eq(startE.__status, 200, '4.1 慢任务占住唯一并发槽');
  await runningState(sidE, 'E 正在运行');
  const blocked = await post(port, '/api/choice/respond', { requestId: cardF.id, selected: ['方案A'] });
  eq(blocked.__status, 200, '4.2 点选本身仍然记录成功');
  eq(blocked.mode, 'blocked', '4.3 并发已满时不自动起跑');
  ok(/并发运行已达上限/.test(blocked.warning || ''), '4.4 返回并发上限提示', JSON.stringify(blocked).slice(0, 200));
  const fState = await stateOf(sidF);
  ok((fState.timeline || []).some((it) => it.kind === 'system' && String(it.text || '').includes('自动继续失败')), '4.5 时间线提示自动继续失败');
  eq(findCard(fState).choiceStatus, 'answered', '4.6 选择仍被记录');
  eq(fState.status.running, false, '4.7 该会话没有被强行起跑');
  await idleState(sidE, 'E 慢任务结束', 30000);
  await post(port, '/api/settings', { maxConcurrentRuns: 3 });
  eq((await getJson(port, '/api/state')).settings.maxConcurrentRuns, 3, '4.8 并发上限已恢复');
} finally {
  cleanup();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

console.log('');
if (fails.length === 0) {
  console.log('ALL PASS：' + pass + ' 项');
} else {
  console.log('FAIL ' + fails.length + ' 项 / PASS ' + pass + ' 项');
  for (const f of fails) console.log('  - ' + f);
  process.exitCode = 1;
}
