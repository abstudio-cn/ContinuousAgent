#!/usr/bin/env node
/**
 * 图片「真的随请求发送」回归（image delivery）。
 *
 * 背景：旧实现把「条数 + 250KB 总量」一刀切地套在**所有**带图消息上，
 * 于是同一轮连拍 3 张就会把其中一张替换成「旧截图已省略」——工具结果说"已载入"、
 * 请求里却没图，模型只能在正文里解释"看不到"。本套件锁住新口径：
 *
 *   1. 本轮（最后一条 user 起）的图全部携带，只有本轮总预算兜底，且最新一张必带；
 *   2. 历史轮仍受 imageKeepLast 条数 + 250KB 字节双限；
 *   3. 带图正文明确写「图片已随本条消息发送」；不带时按原因给可操作说明；
 *   4. 请求体降级分两级（先省历史、再全省），对应文案各不相同。
 *
 * 用法：npm run build && node scripts/image-delivery-test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const llm = await import(pathToFileURL(path.join(root, 'dist/server/llm.js')).href);
const { buildMessages } = llm;

/**
 * 预算常量从**产物**读取，而不是写死在断言里。
 * 从前 U2b/U3/S7 写死了 250KB / 1.5MB / 8MB，一调预算就红一片，
 * 而它们真正要锁住的是「超预算时如何降级」这个行为，不是具体数值。
 */
const llmSource = fs.readFileSync(path.join(root, 'dist/server/llm.js'), 'utf8');
const numConst = (name, dflt) => {
  const m = new RegExp(name + '\\s*=\\s*([0-9_]+)').exec(llmSource);
  return m ? Number(m[1].replace(/_/g, '')) : dflt;
};
const MAX_HIST_BYTES = numConst('MAX_IMAGE_BYTES', 3_000_000);
const MAX_TURN_BYTES = numConst('MAX_TURN_IMAGE_BYTES', 8_000_000);
const MAX_PAYLOAD_LIMIT = numConst('MAX_PAYLOAD_BYTES', 16_000_000);

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) {
    pass++;
    console.log('  PASS ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (extra === '' ? '' : ' :: ' + extra));
  }
};

const KB = 1024;
/**
 * 造一张「真实形状的 PNG」：PNG 魔数 + IHDR 头 + 填充到目标长度。
 *
 * 不能再用 'A'.repeat() 充数：发送层现在按**字节魔数**识别格式，只有 PNG/JPEG 才真的进
 * 请求体（其余格式宁可不发 + 给文案，也不发一张标签错误的图——那会让服务商 400 掉整轮）。
 * 用假串会让本套件退化成「全部被格式过滤」，锁不住预算与降级行为。
 */
const PNG_HEAD = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG 魔数
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR 长度 + 类型
]);
const b64Of = (bytes) => {
  const n = Math.max(PNG_HEAD.length + 16, Math.ceil(bytes));
  const buf = Buffer.alloc(n, 0x41);
  PNG_HEAD.copy(buf, 0);
  return buf.toString('base64');
};
/** JPEG 变体：同一组用例顺带覆盖「两种白名单格式都能发」。 */
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const b64Jpeg = (bytes) => {
  const n = Math.max(JPEG_HEAD.length + 16, Math.ceil(bytes));
  const buf = Buffer.alloc(n, 0x41);
  JPEG_HEAD.copy(buf, 0);
  return buf.toString('base64');
};
const sizeOf = (b64) => Math.floor((b64.length * 3) / 4);

/** 一轮 = user + assistant(带 N 个 tool_calls) + N 条 tool 结果（合法序列，sanitize 不改）。 */
function makeTurn(tag, images, opts = {}) {
  const calls = images.map((_, i) => ({ id: tag + '-c' + i, name: 'view_image', arguments: '{}' }));
  const out = [{ role: 'user', content: '看这些图 ' + tag }];
  out.push({ role: 'assistant', content: '', toolCalls: calls });
  images.forEach((img, i) => {
    const msg = { role: 'tool', toolCallId: tag + '-c' + i, content: '已载入图片: ' + tag + i + '.png', images: [img] };
    if (opts.consumed) msg.imageConsumed = true;
    out.push(msg);
  });
  return out;
}

const withImage = (out) => out.filter((m) => Array.isArray(m.content) && m.content.some((p) => p && p.image_url));
const textOf = (o) => {
  const c = o.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
  }
  return '';
};
const texts = (out) => out.map(textOf);

// ── 1. 本轮多图全部携带（旧实现会丢第 3 张） ───────────────────────────────
console.log('1) 本轮多图');
{
  const img = b64Of(200 * KB);
  const msgs = makeTurn('u1', [img, img, img]);
  const out = buildMessages(msgs, true, false, false, 2);
  ok('U1 合法序列条数不变', out.length === msgs.length, out.length + ' vs ' + msgs.length);
  const kept = withImage(out);
  ok('U1 本轮 3 张全部携带', kept.length === 3, 'kept=' + kept.length);
  ok('U1 带图正文告知「已随本条消息发送」',
    kept.every((o) => textOf(o).includes('[图片已随本条消息发送：1 张]')));
  ok('U1 不再出现「旧截图已省略」', !texts(out).some((t) => t.includes('旧截图已省略')));
  const arr = kept[0].content;
  ok('U1 结构=文本 + image_url', Array.isArray(arr) && arr.length === 2 && typeof arr[0].text === 'string'
    && typeof arr[1].image_url.url === 'string');
  ok('U1 图片是合法 data URL', /^data:image\/(jpeg|png);base64,/.test(arr[1].image_url.url));
  ok('U1 文本在前（模型先读到说明）', arr[0].text.includes('已载入图片'));
}

// ── 2. 历史轮仍受 imageKeepLast + 250KB 限制 ────────────────────────────────
console.log('2) 历史限量');
{
  const img = b64Of(100 * KB);
  const msgs = [...makeTurn('h1', [img]), ...makeTurn('h2', [img]), ...makeTurn('h3', [img]), ...makeTurn('cur', [img])];
  const out = buildMessages(msgs, true, false, false, 2);
  const kept = withImage(out);
  ok('U2 历史 2 张 + 本轮 1 张 = 3 张', kept.length === 3, 'kept=' + kept.length);
  ok('U2 最旧历史图未被携带', !Array.isArray(out[2].content));
  ok('U2 未携带时说明保留张数',
    texts(out).some((t) => t.includes('历史只保留最近 2 张')));
  ok('U2 提示可调大设置', texts(out).some((t) => t.includes('历史截图保留张数')));
}
{
  // 历史单张就超过了历史总预算：即使条数没超也不带
  const big = b64Of(MAX_HIST_BYTES + 100 * KB);
  const msgs = [...makeTurn('hbig', [big]), ...makeTurn('cur2', [b64Of(50 * KB)])];
  const out = buildMessages(msgs, true, false, false, 2);
  const histKb = Math.round(MAX_HIST_BYTES / 1000);
  ok('U2b 历史单张超历史总预算时不携带', withImage(out).length === 1, 'kept=' + withImage(out).length);
  ok('U2b 说明字节上限', texts(out).some((t) => t.includes(histKb + 'KB 上限')), 'want=' + histKb + 'KB');
}
{
  const img = b64Of(80 * KB);
  const msgs = [...makeTurn('k1', [img]), ...makeTurn('k2', [img])];
  const out = buildMessages(msgs, true, false, false, 0);
  ok('U2c imageKeepLast=0 只带本轮', withImage(out).length === 1, 'kept=' + withImage(out).length);
  ok('U2c 说明「已设为不携带历史截图」', texts(out).some((t) => t.includes('已设为不携带历史截图')));
}

// ── 3. 本轮总预算与「最新一张必带」 ────────────────────────────────────────
console.log('3) 本轮预算');
{
  // 每张约 0.6 倍本轮预算：第 1 张（最新）必带，第 2 张起就顶预算
  const img = b64Of(Math.ceil(MAX_TURN_BYTES * 0.6));
  const msgs = makeTurn('big', [img, img, img]);
  const out = buildMessages(msgs, true, false, false, 2);
  const kept = withImage(out);
  ok('U3 超预算时最新一张仍携带', kept.length === 1, 'kept=' + kept.length);
  ok('U3 最新那张是最后一条 tool', kept.length === 1 && kept[0] === out[out.length - 1]);
  const budgetNotes = texts(out).filter((t) => t.includes('本轮图片总量超出'));
  ok('U3 其余两张各给一条预算说明', budgetNotes.length === 2, 'notes=' + budgetNotes.length);
  ok('U3 预算说明带可操作建议', budgetNotes.every((t) => t.includes('max_width')));
}
{
  // 单张就超本轮预算：turnTotal===0 分支必须无条件带上
  const huge = b64Of(MAX_TURN_BYTES + 1 * 1024 * KB);
  const out = buildMessages(makeTurn('huge', [huge]), true, false, false, 2);
  ok('U3b 单张超预算的最新建图仍携带', withImage(out).length === 1, 'kept=' + withImage(out).length);
}

// ── 4. 阅后即焚 ────────────────────────────────────────────────────────────
console.log('4) 阅后即焚');
{
  const out = buildMessages(makeTurn('burn', [b64Of(60 * KB)], { consumed: true }), true, true, false, 2);
  ok('U4 已消费的图不再携带', withImage(out).length === 0);
  ok('U4 说明读后不重复携带', texts(out).some((t) => t.includes('读后不再重复携带')));
}

// ── 5. 请求体降级的两级 ────────────────────────────────────────────────────
console.log('5) 降级模式');
{
  const img = b64Of(70 * KB);
  const msgs = [...makeTurn('old', [img]), ...makeTurn('new', [img])];
  const out = buildMessages(msgs, true, false, false, 0, 'payload-trim');
  ok('U5 trim 模式保住本轮图', withImage(out).length === 1, 'kept=' + withImage(out).length);
  ok('U5 trim 模式有专门说明', texts(out).some((t) => t.includes('请求体接近上限，已优先保证本轮新截图')));
  ok('U5 trim 模式不说「历史只保留最近」', !texts(out).some((t) => t.includes('历史只保留最近')));
}
{
  const img = b64Of(70 * KB);
  const msgs = [...makeTurn('old2', [img]), ...makeTurn('new2', [img])];
  const out = buildMessages(msgs, false, false, false, 2, 'payload-off');
  ok('U6 off 模式不带任何图', withImage(out).length === 0);
  const offNotes = texts(out).filter((t) => t.includes('全部截图未随请求发送'));
  ok('U6 off 模式每条带图消息都有说明', offNotes.length === 2, 'notes=' + offNotes.length);
}
{
  const img = b64Of(70 * KB);
  const out = buildMessages(makeTurn('x', [img], { consumed: true }), true, true, false, 2, 'payload-off');
  ok('U6b 已消费+off 仍给「全部截图未随请求发送」', texts(out).some((t) => t.includes('全部截图未随请求发送')));
}

// ── 6. 无图消息不受影响 ───────────────────────────────────────────────────
console.log('6) 无图消息');
{
  const msgs = [
    { role: 'user', content: '普通问题' },
    { role: 'assistant', content: '普通回答' },
  ];
  const out = buildMessages(msgs, true, true, false, 2);
  ok('U7 无图消息文本逐字保留', textOf(out[0]) === '普通问题' && textOf(out[1]) === '普通回答');
  ok('U7 无图消息不带图片注记', !texts(out).some((t) => t.includes('图片已随') || t.includes('未随请求')));
}

// ── 8. 图片格式白名单（绝不给服务商发「标签错误的图」） ────────────────────
console.log('8) 图片格式');
{
  const out = buildMessages(makeTurn('fmt', [b64Of(50 * KB), b64Jpeg(50 * KB)]), true, false, false, 2);
  const urls = withImage(out).flatMap((o) =>
    o.content.filter((p) => p && p.image_url).map((p) => p.image_url.url));
  ok('F1 PNG 魔数 → 发 image/png', urls.some((u) => u.startsWith('data:image/png;base64,')),
    JSON.stringify(urls.map((u) => u.slice(0, 22))));
  ok('F2 JPEG 魔数 → 发 image/jpeg', urls.some((u) => u.startsWith('data:image/jpeg;base64,')),
    JSON.stringify(urls.map((u) => u.slice(0, 22))));
  ok('F3 两种白名单格式都带上（2 张）', urls.length === 2, 'urls=' + urls.length);
  ok('F4 MIME 标签与真实魔数逐一相符', urls.every((u) => {
    const m = /^data:(image\/[a-z]+);base64,(.*)$/.exec(u);
    if (!m) return false;
    const head = Buffer.from(m[2].slice(0, 24), 'base64');
    if (m[1] === 'image/png') return head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e;
    if (m[1] === 'image/jpeg') return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    return false;
  }));
}
{
  // 三种服务商不接受的格式：一律不进请求体，且给可操作说明
  const mk = (magic, off = 0) => {
    const buf = Buffer.alloc(2048, 0x41);
    buf.write(magic, off, 'ascii');
    return buf.toString('base64');
  };
  const unsupported = [
    ['WebP', mk('RIFF') && (() => { const b = Buffer.alloc(2048, 0x41); b.write('RIFF', 0, 'ascii'); b.write('WEBP', 8, 'ascii'); return b.toString('base64'); })()],
    ['GIF', mk('GIF89a')],
    ['BMP', mk('BM')],
  ];
  for (const [label, img] of unsupported) {
    const out = buildMessages(makeTurn('uns' + label, [img]), true, false, false, 2);
    ok('F5 ' + label + ' 不进请求体', withImage(out).length === 0, 'kept=' + withImage(out).length);
    ok('F5 ' + label + ' 说明格式不被支持', texts(out).some((t) => t.includes('图片格式不被服务商支持')));
    ok('F5 ' + label + ' 说明怎么补救', texts(out).some((t) => t.includes('转成 PNG 或 JPEG')));
    ok('F5 ' + label + ' 不谎称已发送', !texts(out).some((t) => t.includes('图片已随本条消息发送')));
  }
}
{
  // 未知/损坏数据（不是任何白名单格式）也不能发
  const junk = Buffer.from('A'.repeat(4096), 'ascii').toString('base64');
  const out = buildMessages(makeTurn('junk', [junk]), true, false, false, 2);
  ok('F6 无法识别的数据不进请求体', withImage(out).length === 0);
  ok('F6 无法识别时也给说明', texts(out).some((t) => t.includes('图片格式不被服务商支持')));
}
{
  // 空串 / 太短的串
  const out = buildMessages(makeTurn('empty', [''], ), true, false, false, 2);
  ok('F7 空图片串不进请求体', withImage(out).length === 0);
  const short = buildMessages(makeTurn('short', ['AAAAAAAA']), true, false, false, 2);
  ok('F7 过短串不进请求体', withImage(short).length === 0);
}
{
  // 带换行/空白的 base64：清洗后仍要能发（部分网关视非法字符为 400）
  const png = b64Of(60 * KB);
  const wrapped = png.replace(/(.{76})/g, '$1\n');
  ok('F8 前置：确实带上了换行', wrapped.includes('\n'));
  const out = buildMessages(makeTurn('nl', [wrapped]), true, false, false, 2);
  const url = withImage(out).flatMap((o) => o.content.filter((p) => p && p.image_url).map((p) => p.image_url.url))[0] || '';
  ok('F8 带换行的 base64 仍能发送', url.startsWith('data:image/png;base64,'));
  ok('F8 data URL 里没有换行/空白', !/[\s]/.test(url.slice('data:image/png;base64,'.length)));
  ok('F8 清洗后内容与原图一致', url.slice('data:image/png;base64,'.length) === png);
}
{
  // 老格式谎报的「历史重演」：非 JPEG 的图不许被贴成 image/jpeg
  const gif = (() => { const b = Buffer.alloc(2048, 0x41); b.write('GIF89a', 0, 'ascii'); return b.toString('base64'); })();
  const out = buildMessages(makeTurn('lie', [gif]), true, false, false, 2);
  const allUrls = withImage(out).flatMap((o) => o.content.filter((p) => p && p.image_url).map((p) => p.image_url.url));
  ok('F9 GIF 不会冒充 JPEG', !allUrls.some((u) => u.startsWith('data:image/jpeg;base64,')));
  ok('F9 GIF 不会冒充 PNG', !allUrls.some((u) => u.startsWith('data:image/png;base64,')));
}

// ── 7. 产物接线 ───────────────────────────────────────────────────────────
console.log('7) 产物接线');
{
  const llmJs = fs.readFileSync(path.join(root, 'dist/server/llm.js'), 'utf8');
  ok('S1 产物含单轮预算常量', llmJs.includes('MAX_TURN_IMAGE_BYTES'));
  ok('S2 产物含图片 token 估算', llmJs.includes('IMAGE_TOKEN_ESTIMATE'));
  ok('S3 产物含 imageStats', llmJs.includes('function imageStats'));
  ok('S4 产物含两级降级模式', llmJs.includes('payload-trim') && llmJs.includes('payload-off'));
  ok('S5 产物已无旧文案', !llmJs.includes('旧截图已省略'));
  ok('S6 产物含新注记', llmJs.includes('图片已随本条消息发送'));
  ok('S7 请求体上限高于本轮图预算（层级自洽）',
    MAX_PAYLOAD_LIMIT > MAX_TURN_BYTES && MAX_TURN_BYTES > MAX_HIST_BYTES,
    'payload=' + MAX_PAYLOAD_LIMIT + ' turn=' + MAX_TURN_BYTES + ' hist=' + MAX_HIST_BYTES);
  const toolsJs = fs.readFileSync(path.join(root, 'dist/server/tools.js'), 'utf8');
  ok('S8 截图未发送分支指向设置项', toolsJs.includes('把窗口截图发送给模型'));
  ok('S9 view_image 明说随结果发送', toolsJs.includes('图像已随本条工具结果一起发送'));
  ok('S10 旧「当前会话不发送截图图像」已移除', !toolsJs.includes('当前会话不发送截图图像'));
  const src = fs.readFileSync(path.join(root, 'src/server/llm.ts'), 'utf8');
  ok('S11 源码无「旧截图已省略」', !src.includes('旧截图已省略'));
  ok('S12 源码 selectImagesToKeep 返回 ImagePlan', /function selectImagesToKeep\([\s\S]{0,400}?\): ImagePlan/.test(src));
  ok('S13 产物含魔数探针 sniffImageMime', /function sniffImageMime/.test(llmJs));
  ok('S14 产物含白名单判定 isDeliverableImage', /function isDeliverableImage/.test(llmJs));
  ok('S15 白名单只含 PNG/JPEG', llmJs.includes("new Set(['image/png', 'image/jpeg'])"));
  ok('S16 产物 dataUrl 会返回 null（不再只判 JPEG）', !llmJs.includes('b64.startsWith'));
  ok('S17 产物 buildContent 跳过 null', /if \(url\)\s*parts\.push/.test(llmJs));
  ok('S18 产物含 format 原因与文案', llmJs.includes("'format'") && llmJs.includes('图片格式不被服务商支持'));
  ok('S19 view_image 对不支持格式明说不会发送', toolsJs.includes('图片**不会**随请求发送'));
  ok('S20 源码 ImagePlan 含 sendable', /sendable: string\[\]\[\]/.test(src));
}

console.log('\n' + (fail === 0 ? '全部通过' : '有失败项') + '：' + pass + ' 项通过 / ' + fail + ' 项失败');
process.exit(fail === 0 ? 0 : 1);
