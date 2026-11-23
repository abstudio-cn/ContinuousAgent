// 回归：① 流式请求必须带 stream_options.include_usage 并能产出 usage 事件
//       ② 服务端拒绝可选字段时能自动去掉重试（不抛错）
//       ③ disableThinking 时请求体带 chat_template_kwargs.enable_thinking=false
//       ④ 与字段无关的 400（如鉴权失败）必须照旧抛 LlmError、且只发一次
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PROJ = 'C:/Users/abstudio/Documents/ContinuousAgent';
const imp = (p) => import(pathToFileURL(path.join(PROJ, p)).href);

const { streamChat, LlmError } = await imp('dist/server/llm.js');
const { defaultSettings, mergeSettings } = await imp('dist/server/settings.js');

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; return; }
  fails.push(name + (extra ? ' → ' + extra : ''));
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), 'actual=' + JSON.stringify(actual));
}

// ---- mock 服务端 ----
const requests = [];
let mode = 'normal';
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    requests.push(body);

    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
    const marker = typeof lastUser?.content === 'string' ? lastUser.content : '';

    if (marker.includes('REJECT_AUTH')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    if (marker.includes('REJECT_STREAM_OPTIONS') && body.stream_options) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unrecognized request argument supplied: stream_options' } }));
      return;
    }
    if (marker.includes('REJECT_TEMPLATE_KWARGS') && body.chat_template_kwargs) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unknown field chat_template_kwargs' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    send({ choices: [{ index: 0, delta: { content: 'OK' } }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    if (body.stream_options?.include_usage) {
      send({
        choices: [],
        usage: { prompt_tokens: 56, completion_tokens: 25, total_tokens: 81, prompt_tokens_details: { cached_tokens: 52 } },
      });
    }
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
    model: 'mock',
    maxOutputTokens: 30000,
    ...extra,
  });
}

async function run(settings, userText, tools = []) {
  const events = [];
  for await (const ev of streamChat(settings, [{ role: 'user', content: userText }], tools, new AbortController().signal)) {
    events.push(ev);
  }
  return events;
}

// ---- 0) 设置默认值与合并 ----
eq('默认 disableThinking=false', defaultSettings().disableThinking, false);
eq('merge true', mergeSettings(defaultSettings(), { disableThinking: true }).disableThinking, true);
eq('merge 非布尔保持默认', mergeSettings(defaultSettings(), { disableThinking: 'yes' }).disableThinking, false);

// ---- 1) 正常请求：带 include_usage，产出 usage ----
requests.length = 0;
let events = await run(mkSettings(), '列目录');
eq('1 请求数=1', requests.length, 1);
eq('1 带 stream_options.include_usage', requests[0].stream_options, { include_usage: true });
const usage = events.find((e) => e.type === 'usage');
ok('1 产出 usage 事件', !!usage);
eq('1 promptTokens', usage?.promptTokens, 56);
eq('1 completionTokens', usage?.completionTokens, 25);
eq('1 cachedTokens', usage?.cachedTokens, 52);
ok('1 有 finished', !!events.find((e) => e.type === 'finished'));

// ---- 2) 服务端拒绝 stream_options → 自动回退 ----
requests.length = 0;
events = await run(mkSettings(), 'REJECT_STREAM_OPTIONS');
eq('2 重试后请求数=2', requests.length, 2);
ok('2 首次带 stream_options', !!requests[0].stream_options);
ok('2 重试已去掉 stream_options', !('stream_options' in requests[1]));
ok('2 回退后仍有正文', events.some((e) => e.type === 'text' && e.text === 'OK'));
ok('2 回退后不抛错', events.some((e) => e.type === 'finished'));
ok('2 回退后没有 usage（服务端未提供）', !events.some((e) => e.type === 'usage'));

// ---- 3) disableThinking 发 chat_template_kwargs ----
requests.length = 0;
await run(mkSettings({ disableThinking: true }), '列目录');
eq('3 chat_template_kwargs', requests[0].chat_template_kwargs, { enable_thinking: false });
requests.length = 0;
await run(mkSettings({ disableThinking: false }), '列目录');
ok('3 关闭开关时不带该字段', !('chat_template_kwargs' in requests[0]));

// ---- 4) 同时开开关且服务端拒绝该字段 → 只去掉被拒字段 ----
requests.length = 0;
events = await run(mkSettings({ disableThinking: true }), 'REJECT_TEMPLATE_KWARGS');
eq('4 请求数=2', requests.length, 2);
ok('4 重试已去掉 chat_template_kwargs', !('chat_template_kwargs' in requests[1]));
ok('4 重试仍保留 stream_options', !!requests[1].stream_options);
ok('4 拿到 usage', !!events.find((e) => e.type === 'usage'));

// ---- 5) 与可选字段无关的 401 必须照旧失败、且不重试 ----
requests.length = 0;
let threw = null;
try {
  await run(mkSettings(), 'REJECT_AUTH');
} catch (e) {
  threw = e;
}
ok('5 抛 LlmError', threw instanceof LlmError, threw?.constructor?.name);
ok('5 错误信息含状态码', /^HTTP 401/.test(String(threw?.message || '')), threw?.message);
eq('5 不重试（请求数=1）', requests.length, 1);

// ---- 6) 工具清单照旧透传（避免回退逻辑误删 tools）----
requests.length = 0;
await run(mkSettings(), '列目录', [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }]);
ok('6 tools 透传', Array.isArray(requests[0].tools) && requests[0].tools.length === 1);
eq('6 tool_choice', requests[0].tool_choice, 'auto');

server.close();
console.log('\n通过 ' + pass + ' 项' + (fails.length ? '，失败 ' + fails.length + ' 项：' : '，全部通过'));
for (const f of fails) console.log('  FAIL ' + f);
process.exit(fails.length ? 1 : 0);
