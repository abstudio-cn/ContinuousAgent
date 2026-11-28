// 端到端断言：同一轮次里连续看多张图，请求体必须把它们**全部**带上
//   node scripts/image-multi-e2e.mjs
//
// 为什么要有这个：旧实现把「本轮新截图」与「历史截图」混在同一个保留窗口里，
// 一旦本轮产生 3 张图，最后一张就把前两张挤掉，于是模型收到「已载入图片」却看不到图，
// 转头去说「The image was loaded but 旧截图已省略」。
// 这里用自建 SSE mock 驱动真实服务跑一轮 3 次 view_image，抓真实请求体逐次断言。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn, execFileSync } from 'node:child_process';

const ROOT = 'C:/Users/abstudio/Documents/ContinuousAgent';
const results = { pass: 0, fails: [] };
function ok(cond, name, detail = '') {
  if (cond) { results.pass++; return true; }
  results.fails.push(name + (detail ? ' → ' + detail : ''));
  return false;
}

// ---------- 造真实 PNG（随机像素，压缩后 ~200KB，接近真截图的量级） ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makePng(w, h, seed) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let s = seed >>> 0 || 12345;
  for (let y = 0; y < h; y++) {
    const off = y * (w * 3 + 1);
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      s = (s * 1664525 + 1013904223) >>> 0;
      raw[off + 1 + x * 3] = s & 0xff;
      raw[off + 2 + x * 3] = (s >>> 8) & 0xff;
      raw[off + 3 + x * 3] = (s >>> 16) & 0xff;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = http.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const post = (base, p, body) => fetch(base + p, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }));
async function waitFor(fn, ms, label) {
  const start = Date.now();
  for (;;) {
    let v = false;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timeout: ' + label);
    await sleep(120);
  }
}
const countImageParts = (body) => {
  const msgs = (body && body.messages) || [];
  let n = 0;
  for (const m of msgs) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) if (part && part.type === 'image_url') n++;
  }
  return n;
};
const imageUrls = (body) => {
  const msgs = (body && body.messages) || [];
  const out = [];
  for (const m of msgs) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part && part.type === 'image_url') out.push(String(part.image_url && part.image_url.url || ''));
    }
  }
  return out;
};
const flatBody = (body) => JSON.stringify(body || {});
/**
 * 模拟真实服务商的图片校验：data URL 的 MIME 标签必须与字节魔数一致，且只接受 PNG/JPEG。
 * 任何不符都回 400 —— 这正是线上那条 `You have uploaded an unsupported image` 的形态。
 * 有了它，"全程没报 400" 才能说明"发出去的图真的合法"，而不是只证明"请求里有图"。
 */
const findBadImage = (body) => {
  const msgs = (body && body.messages) || [];
  for (const m of msgs) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (!part || part.type !== 'image_url') continue;
      const url = String((part.image_url && part.image_url.url) || '');
      const hit = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]*)$/.exec(url);
      if (!hit) return { reason: 'data-url-shape', sample: url.slice(0, 40) };
      const mime = hit[1];
      const head = Buffer.from(hit[2].slice(0, 24), 'base64');
      const isPng = head.length >= 4 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
      const isJpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
      if (mime === 'image/png' && isPng) continue;
      if (mime === 'image/jpeg' && isJpeg) continue;
      return { reason: 'mime-mismatch', mime, head: Array.from(head.slice(0, 4)) };
    }
  }
  return null;
};
const badImageHits = [];

const findDangling = (body) => {
  const msgs = (body && body.messages) || [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    const got = new Set();
    for (let j = i + 1; j < msgs.length && msgs[j].role === 'tool'; j++) got.add(msgs[j].tool_call_id);
    for (const c of m.tool_calls) if (!got.has(c.id)) return c.id;
  }
  return null;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-img-e2e-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(ws, { recursive: true });
const pngs = [1, 2, 3].map((i) => {
  const p = path.join(tmp, 'shot-' + i + '.png');
  const buf = makePng(500, 340, i * 7919);
  fs.writeFileSync(p, buf);
  return p;
});
const pngSizes = pngs.map((p) => fs.statSync(p).size);

const bodies = [];
let mockRequests = 0;
const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    mockRequests++;
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* ignore */ }
    bodies.push(parsed || { raw });
    // 线上真实形态：格式不合法 → 400 unsupported image
    const badImage = findBadImage(parsed);
    if (badImage) {
      badImageHits.push(badImage);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'You have uploaded an unsupported image' } }));
      return;
    }
    const dangling = findDangling(parsed);
    if (dangling) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '非法历史：tool_call ' + dangling + ' 缺结果' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    const toolCount = ((parsed && parsed.messages) || []).filter((m) => m.role === 'tool').length;
    if (toolCount < 3) {
      send({ choices: [{ delta: { content: '看第 ' + (toolCount + 1) + ' 张截图。' } }] });
      send({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0, id: 'call_' + mockRequests, type: 'function',
              function: { name: 'view_image', arguments: JSON.stringify({ path: pngs[toolCount] }) },
            }],
          },
        }],
      });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      send({ choices: [{ delta: { content: '三张都看过了。[[DONE]]' } }] });
      send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    send({ usage: { prompt_tokens: 1000, completion_tokens: 12 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

let srv = null;
const cleanup = () => {
  try { if (srv && !srv.killed) execFileSync('taskkill', ['/PID', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
  try { mock.close(); } catch { /* ignore */ }
};

try {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const PORT = await freePort();
  const BASE = 'http://127.0.0.1:' + PORT;

  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
    workspacePath: ws,
    apiBaseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
    apiKey: 'sk-mock',
    model: 'mock',
    continuousMode: false,
    maxTurns: 8,
    onboarded: true,
    sendScreenshots: true,
    screenshotBurnAfterRead: false,
    imageKeepLast: 2,
    toolScene: 'general',
  }, null, 2), 'utf8');

  srv = spawn(process.execPath, ['dist/server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  srv.stderr.on('data', () => {});
  await waitFor(async () => (await fetch(BASE + '/api/state')).ok, 30000, 'server up');
  ok(true, '0.1 隔离实例启动');

  const created = await post(BASE, '/api/sessions', {});
  const sid = typeof created.json.session === 'string' ? created.json.session : (created.json.session && created.json.session.id) || created.json.id;
  ok(!!sid, '0.2 建会话', JSON.stringify(created.json).slice(0, 200));

  // mock 的图片校验必须先自证「有牙齿」，否则「全程没报 400」毫无说服力
  const realPngB64 = fs.readFileSync(pngs[0]).toString('base64');
  const gifB64 = (() => { const b = Buffer.alloc(2048, 0x41); b.write('GIF89a', 0, 'ascii'); return b.toString('base64'); })();
  const probeImg = (url) => findBadImage({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] });
  ok(probeImg('data:image/png;base64,' + realPngB64) === null, '0.3 mock 校验接受真实 PNG');
  ok(probeImg('data:image/png;base64,' + gifB64) !== null, '0.4 mock 判「GIF 贴 PNG 标签」为 unsupported（校验有牙齿）');
  ok(probeImg('data:image/jpeg;base64,' + realPngB64) !== null, '0.5 mock 判「PNG 贴 JPEG 标签」为 unsupported');
  ok(probeImg('data:image/png;base64,AAAA') !== null, '0.6 mock 拒绝过短/坏数据');
  ok(probeImg('data:text/plain;base64,' + realPngB64) !== null, '0.7 mock 拒绝非图片 MIME');

  // ---- 第一轮：一次 run 内看 3 张图 ----
  await post(BASE, '/api/agent/start', { session: sid, prompt: '连续看 3 张截图，逐次调用 view_image。' });
  await waitFor(() => bodies.length >= 4, 60000, '4 次请求（3 工具 + 1 收尾）');
  ok(bodies.length >= 4, '1.1 一轮内产生 4 次模型请求', 'bodies=' + bodies.length);
  ok(pngSizes.every((s) => s > 200_000), '1.2 测试图片体积接近真截图（>200KB）', JSON.stringify(pngSizes));

  const b1 = bodies[0];
  const b2 = bodies[1];
  const b3 = bodies[2];
  const b4 = bodies[bodies.length - 1];
  // 第 1 次请求发生在任何 view_image 之前，本来就没有图；之后每调用一张就多一张。
  ok(countImageParts(b1) === 0, '1.3 第 1 次请求尚无图（view_image 还没执行）', 'got=' + countImageParts(b1));
  ok(countImageParts(b2) === 1, '1.4 第 2 次请求带 1 张图', 'got=' + countImageParts(b2));
  ok(countImageParts(b3) === 2, '1.5 第 3 次请求带 2 张图（本轮已产生的都在）', 'got=' + countImageParts(b3));
  ok(countImageParts(b4) === 3, '1.6 收尾请求仍带 3 张图（本轮图一张不丢）', 'got=' + countImageParts(b4));

  const urls = imageUrls(b4);
  ok(urls.length === 3 && urls.every((u) => u.startsWith('data:image/png;base64,')),
    '1.7 三张都是 data:image/png;base64 形态', JSON.stringify(urls.map((u) => u.slice(0, 24))));
  ok(urls.every((u) => u.length > 200_000), '1.8 图片数据是完整的 base64（不是占位串）',
    JSON.stringify(urls.map((u) => u.length)));

  // 本轮内任何一次请求都不应出现「旧截图已省略」（本轮图不该被当成历史）
  const roundOneText = bodies.slice(0, 4).map(flatBody).join('\n');
  ok(!roundOneText.includes('旧截图已省略'), '1.9 本轮请求体里没有任何「旧截图已省略」说明');
  // 工具结果文案必须与事实一致
  const toolMsgs = ((b4.messages) || []).filter((m) => m.role === 'tool');
  ok(toolMsgs.length === 3, '1.10 收尾请求里 3 条工具结果都在', 'got=' + toolMsgs.length);
  ok(toolMsgs.every((m) => JSON.stringify(m).includes('已随本条工具结果一起发送')),
    '1.11 每条工具结果都声明「已随本条工具结果一起发送」（与事实一致）',
    JSON.stringify(toolMsgs.map((m) => String(m.content).slice(0, 80))));

  // ---- 第二轮：上一轮的 3 张图变成历史，keepLast=2 应只带最新 2 张并说明 ----
  const before = bodies.length;
  await post(BASE, '/api/agent/start', { session: sid, prompt: '顺便总结一下。' });
  await waitFor(() => bodies.length > before, 60000, '第二轮首个请求');
  const b5 = bodies[bodies.length - 1];
  ok(countImageParts(b5) === 2, '2.1 历史 3 张图按 imageKeepLast=2 只带最新 2 张', 'got=' + countImageParts(b5));
  const noteHit = /历史[^\]]{0,20}保留最近 2 张/.test(flatBody(b5));
  ok(noteHit, '2.2 历史省略有明确说明（含保留张数）',
    '缺少说明：' + (flatBody(b5).match(/\[[^\]]*截图[^\]]*\]/g) || ['(无任何截图说明)']).join(' | ').slice(0, 300));
  ok(countImageParts(b5) >= 1, '2.3 历史限额没有把图全部丢掉');

  // ---- 界面对齐：时间线里工具结果不带「未随本条消息发送」这类误导 ----
  const st = await (await fetch(BASE + '/api/state?session=' + encodeURIComponent(sid))).json();
  const timeline = st.timeline || [];
  const toolItems = timeline.filter((it) => it.kind === 'tool');
  ok(toolItems.length >= 3, '3.1 时间线记录了 3 条工具项', 'got=' + toolItems.length);
  const misleading = toolItems.filter((it) => JSON.stringify(it).includes('未随本条消息发送'));
  ok(misleading.length === 0, '3.2 时间线里没有「未随本条消息发送」的截图项', JSON.stringify(misleading).slice(0, 300));
} catch (err) {
  ok(false, '异常', err && err.message ? err.message : String(err));
} finally {
  cleanup();
}

ok(badImageHits.length === 0, '9.1 全程没有出现「unsupported image」400（发出去的图格式都合法）',
  JSON.stringify(badImageHits.slice(0, 2)));

console.log('\nPASS=' + results.pass + ' FAIL=' + results.fails.length);
for (const f of results.fails) console.log('  FAIL: ' + f);
process.exit(results.fails.length === 0 ? 0 : 1);
