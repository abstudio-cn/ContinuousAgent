// 回归：思考模式（DeepSeek）要求把历史 assistant 的 reasoning_content 原样回传
//
// ① buildMessages 默认不带该字段（向后兼容既有脚本），开启后三个 assistant 出口都带；
// ② shouldSendReasoningContent 按服务商/模型判定，普通 OpenAI 端点保持不发；
// ③ 裁剪链路（sanitizeHistory / trimHistoryMessages）不丢 reasoning；
// ④ mock 服务端：不认识该字段 → 去掉后重试成功；DeepSeek 的 must-be-passed-back
//    不触发误回退（必须一次抛错，不能把真问题当成「字段不支持」）。
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const PROJ = 'C:/Users/abstudio/Documents/ContinuousAgent';
const imp = (p) => import(pathToFileURL(path.join(PROJ, p)).href);

const { streamChat, buildMessages, shouldSendReasoningContent, LlmError } = await imp('dist/server/llm.js');
const { sanitizeHistory, trimHistoryMessages } = await imp('dist/server/history.js');
const { defaultSettings, mergeSettings } = await imp('dist/server/settings.js');

let pass = 0;
const fails = [];
const ok = (name, cond, extra) => {
  if (cond) { pass++; return; }
  fails.push(name + (extra ? ' → ' + extra : ''));
};
const eq = (name, actual, expected) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));

// ---------- 1) buildMessages 单元 ----------
function mkHistory() {
  return [
    { role: 'user', content: '跑个命令' },
    {
      role: 'assistant',
      content: '',
      reasoning: '先看看目录里有什么',
      toolCalls: [{ id: 'c1', name: 'exec_command', arguments: '{"command":"echo hi"}' }],
    },
    { role: 'tool', toolCallId: 'c1', content: 'hi', images: null },
    { role: 'assistant', content: '好了', reasoning: '总结一下结果' },
  ];
}

const legacy = buildMessages(mkHistory(), true, true);
const assistantsLegacy = legacy.filter((m) => m.role === 'assistant');
eq('1a 默认（3 参）assistant 条数', assistantsLegacy.length, 2);
ok('1b 默认不带 reasoning_content（向后兼容）',
  assistantsLegacy.every((m) => !('reasoning_content' in m)),
  JSON.stringify(assistantsLegacy));

const withR = buildMessages(mkHistory(), true, true, true);
const a0 = withR.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
const a1 = withR.filter((m) => m.role === 'assistant')[1];
eq('1c 带 tool_calls 的 assistant 回传 reasoning_content', a0?.reasoning_content, '先看看目录里有什么');
eq('1d 同一消息的 tool_calls 没被吃掉', a0?.tool_calls?.length, 1);
eq('1e 纯文本 assistant 也回传 reasoning_content', a1?.reasoning_content, '总结一下结果');
ok('1f tool 消息不带 reasoning_content',
  withR.filter((m) => m.role === 'tool').every((m) => !('reasoning_content' in m)));

const blank = buildMessages([
  { role: 'user', content: 'x' },
  { role: 'assistant', content: 'y', reasoning: '   ' },
  { role: 'assistant', content: 'z' },
], true, true, true).filter((m) => m.role === 'assistant');
ok('1g 空白/null reasoning 不产生空字段', blank.every((m) => !('reasoning_content' in m)),
  JSON.stringify(blank));

// ---------- 2) shouldSendReasoningContent ----------
const sDeepseek = mergeSettings(defaultSettings(), {
  apiBaseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat',
});
const sOpenai = mergeSettings(defaultSettings(), {
  apiBaseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
});
const sByModel = mergeSettings(defaultSettings(), {
  apiBaseUrl: 'https://gw.example.com/v1', model: 'deepseek-reasoner',
});
const sLocal = mergeSettings(defaultSettings(), {
  apiBaseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3-8b',
});
ok('2a deepseek 端点 → 回传', shouldSendReasoningContent(sDeepseek) === true);
ok('2b OpenAI 端点 → 不回传（避免未知字段 400）', shouldSendReasoningContent(sOpenai) === false);
ok('2c 模型名含 deepseek → 回传', shouldSendReasoningContent(sByModel) === true);
ok('2d 本地 llama.cpp + qwen → 不回传', shouldSendReasoningContent(sLocal) === false);

// ---------- 3) 裁剪链路不丢 reasoning ----------
const fixed = sanitizeHistory(mkHistory()).messages;
eq('3a sanitizeHistory 保留带 tool_calls 消息的 reasoning', fixed[1]?.reasoning, '先看看目录里有什么');
eq('3b sanitizeHistory 保留纯文本 assistant 的 reasoning', fixed[3]?.reasoning, '总结一下结果');

const long = [];
for (let i = 0; i < 30; i++) {
  long.push({ role: 'user', content: 'u' + i });
  long.push({ role: 'assistant', content: 'a' + i, reasoning: 'r' + i });
}
const trimmed = trimHistoryMessages(long, 8).messages;
ok('3c trimHistoryMessages 确实裁剪了', trimmed.length < long.length,
  'trimmed=' + trimmed.length + ' all=' + long.length);
ok('3d 裁剪后所有 assistant 仍带 reasoning',
  trimmed.filter((m) => m.role === 'assistant').every((m) => /^r\d+$/.test(String(m.reasoning))),
  JSON.stringify(trimmed.filter((m) => m.role === 'assistant').map((m) => m.reasoning)));

// ---------- 4) mock 服务端回退 ----------
const requests = [];
/** normal | reject-unknown | deepseek-need */
let mode = 'normal';

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    requests.push(body);
    const msgs = Array.isArray(body.messages) ? body.messages : [];

    if (mode === 'reject-unknown' && JSON.stringify(msgs).includes('reasoning_content')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unrecognized request argument supplied: reasoning_content' } }));
      return;
    }
    if (mode === 'deepseek-need') {
      // 模拟 DeepSeek 思考模式：历史里带 tool_calls 的 assistant 缺 reasoning_content 就 400
      const bad = msgs.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && !m.reasoning_content);
      if (bad) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: 'The `reasoning_content` in the thinking mode must be passed back to the API. (request_id abc)' },
        }));
        return;
      }
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    send({ choices: [{ index: 0, delta: { content: 'OK' } }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port + '/v1';

function mkSettings(extra = {}) {
  return mergeSettings(defaultSettings(), {
    apiBaseUrl: BASE,
    apiKey: 'test-key',
    model: 'deepseek-chat',
    maxOutputTokens: 2000,
    ...extra,
  });
}

async function collect(settings, messages) {
  const events = [];
  for await (const ev of streamChat(settings, messages, [], new AbortController().signal)) events.push(ev);
  return events;
}
const finished = (events) => events.some((e) => e.type === 'finished');

// 4a：服务商不认该字段 → 自动去掉重试一次并成功
// 用独立 model 名：回退会记住「该端点拒绝过」，共用的 key 会污染后面的 4b/4c
const sReject = mkSettings({ model: 'deepseek-chat-reject-probe' });
requests.length = 0;
mode = 'reject-unknown';
let resA = null;
let errA = null;
try { resA = await collect(sReject, mkHistory()); } catch (e) { errA = e; }
eq('4a1 回退后只发两次请求', requests.length, 2);
ok('4a2 第一次带 reasoning_content',
  JSON.stringify(requests[0]?.messages ?? []).includes('reasoning_content'));
ok('4a3 第二次已去掉 reasoning_content',
  !JSON.stringify(requests[1]?.messages ?? []).includes('reasoning_content'));
ok('4a4 最终成功结束（无异常）', !errA && finished(resA), errA ? String(errA.message) : '');

// 4a5：同一端点已记住「拒绝过」，下一轮不再先发一次再回退
requests.length = 0;
const resA2 = await collect(sReject, mkHistory());
eq('4a5 已记忆后只发一次', requests.length, 1);
ok('4a6 已记忆后不再携带该字段',
  !JSON.stringify(requests[0]?.messages ?? []).includes('reasoning_content'));
ok('4a7 已记忆后仍然成功', finished(resA2));

// 4b：DeepSeek 的 must-be-passed-back 不触发回退（历史里确实缺 reasoning）
requests.length = 0;
mode = 'deepseek-need';
const missingReasoning = [
  { role: 'user', content: '旧历史' },
  {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'c9', name: 'exec_command', arguments: '{"command":"ls"}' }],
  },
  { role: 'tool', toolCallId: 'c9', content: 'a.txt', images: null },
  { role: 'user', content: '继续' },
];
let errB = null;
try { await collect(mkSettings(), missingReasoning); } catch (e) { errB = e; }
eq('4b1 只发一次（不误回退）', requests.length, 1);
ok('4b2 抛 LlmError', errB instanceof LlmError, errB ? String(errB.message) : 'no error');
ok('4b3 错误文案保留服务端原文', /must be passed back/i.test(String(errB?.message ?? '')));

// 4c：完整历史（带 reasoning）→ 一次成功，请求体确实回传
requests.length = 0;
mode = 'deepseek-need';
const resC = await collect(mkSettings(), mkHistory());
eq('4c1 只发一次', requests.length, 1);
ok('4c2 携带 reasoning_content 且成功',
  finished(resC) && JSON.stringify(requests[0]?.messages ?? []).includes('reasoning_content'));

// 4d：历史里没有 reasoning → 非 DeepSeek 端点不揣测、不发该字段
requests.length = 0;
mode = 'normal';
await collect(mkSettings({ apiBaseUrl: BASE, model: 'gpt-4o-mini' }), [
  { role: 'user', content: '你好' },
]);
ok('4d1 无 reasoning 事实时 OpenAI 风格端点不带该字段',
  !JSON.stringify(requests[0]?.messages ?? []).includes('reasoning_content'));

// 4e：base/model 名都不含 deepseek（代理转发），但历史确实收到过 reasoning
// → 按事实判断也要回传（否则这类部署在严格校验下会 400，而名字匹配永远救不了它）
requests.length = 0;
mode = 'normal';
const resE = await collect(mkSettings({ apiBaseUrl: BASE, model: 'llama-3.1-8b' }), mkHistory());
ok('4e1 代理端点靠事实判断会回传',
  JSON.stringify(requests[0]?.messages ?? []).includes('reasoning_content'));
ok('4e2 且正常结束', finished(resE));

server.close();

// ---------- 5) 源码/产物接线 ----------
const src = fs.readFileSync(path.join(PROJ, 'src/server/llm.ts'), 'utf8');
ok('5a 源码 buildMessages 新增第 4 参', /sendReasoning = false,/.test(src));
ok('5b 源码含 shouldSendReasoningContent', src.includes('export function shouldSendReasoningContent'));
ok('5c 源码 assistant 出口统一补 reasoning_content', src.includes('o.reasoning_content = prior'));
ok('5d 源码回退分支存在', src.includes("服务端不接受 reasoning_content"));
ok('5e streamChat 每次重建 messages', src.includes('attemptBody.messages = buildMessages('));
ok('5f 源码含 historyHasReasoning', src.includes('export function historyHasReasoning'));
ok('5g 源码含拒绝记忆', src.includes('reasoningRejected.add(reasoningId)'));
ok('5h streamChat 组合双判据', src.includes('shouldSendReasoningContent(settings) || historyHasReasoning(messages)'));

const dist = fs.readFileSync(path.join(PROJ, 'dist/server/llm.js'), 'utf8');
ok('5i 产物含 reasoning_content 赋值', dist.includes('reasoning_content = prior'));
ok('5j 产物含 shouldSendReasoningContent 定义', /function shouldSendReasoningContent/.test(dist));
ok('5k 产物含超预算重建传参（不带图 + 保持 reasoning 透传 + 显式关闭图片模式）', /buildMessages\(messages, false, true, sendReasoning, 0, 'payload-off'\)/.test(dist));
ok('5l 产物含 historyHasReasoning 定义', /function historyHasReasoning/.test(dist));

// ---------- 汇总 ----------
console.log('PASS=' + pass + ' FAIL=' + fails.length);
if (fails.length > 0) {
  for (const f of fails) console.log('  FAIL: ' + f);
  process.exitCode = 1;
}
