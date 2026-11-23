// read_file 大文件读取回归测试
//   npm run build && node scripts/read-file-large-test.mjs
//
// 覆盖：小文件零回归 / 超窗口改为截断成功 / 续读闭环（拼回原文）/ UTF-8 字符边界 /
//       行边界 / 无换行长行 / offset 越界 / base64 与二进制 / max_bytes 上下限钳制 /
//       目录与缺失文件 / 严格读取模式拦截 / 工具描述与产物接线。
// 断言名一律用 ASCII，避免 PowerShell 管道输出中文乱码影响判读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolExecutor, buildToolCatalog } from '../dist/server/tools.js';
import { NativeBridge } from '../dist/server/native.js';
import { defaultSettings } from '../dist/server/settings.js';
import { GlobalTipsStore } from '../dist/server/tips.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-readbig-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });

const baseSettings = { ...defaultSettings(), workspacePath: ws };
const tipsStore = new GlobalTipsStore(path.join(tmp, 'tips.json'), () => []);
const native = new NativeBridge();
const tools = new ToolExecutor(baseSettings, native, tipsStore);
const signal = new AbortController().signal;

const results = [];
let failed = 0;
function check(name, cond, extra) {
  results.push(!!cond);
  if (cond) return;
  failed++;
  console.log('FAIL ' + name + (extra !== undefined ? '\n     ' + String(extra).slice(0, 700) : ''));
}
function section(title) {
  console.log('-- ' + title);
}

const read = (args) => tools.execute('read_file', JSON.stringify(args), signal);

/** 去掉首行标题与尾部「[已截断]/[已到末尾]」提示，只留本次真正返回的正文。 */
function payload(text) {
  const nl = text.indexOf('\n');
  const rest = nl >= 0 ? text.slice(nl + 1) : '';
  const i = rest.indexOf('\n\n[已');
  return i >= 0 ? rest.slice(0, i) : rest;
}
/** 解析尾部提示里的 next offset / 剩余字节。没有截断提示时 next 为 null。 */
function pageMeta(text) {
  const off = text.match(/offset=(\d+)/);
  const remain = text.match(/还剩 (\d+) 字节/);
  return { next: off ? Number(off[1]) : null, remain: remain ? Number(remain[1]) : null, hasTail: text.includes('[已截断]') };
}

/** 按返回的 offset 反复续读，直到读完；返回拼接后的全文与页数。 */
async function readAllText(file, maxBytes) {
  let offset = 0;
  let acc = '';
  let pages = 0;
  for (;;) {
    const r = await read({ path: file, max_bytes: maxBytes, offset });
    if (r.isError) throw new Error('page failed at offset ' + offset + ': ' + r.text);
    acc += payload(r.text);
    pages += 1;
    const meta = pageMeta(r.text);
    if (meta.next === null) return { acc, pages };
    if (meta.next <= offset) throw new Error('offset did not advance: ' + offset + ' -> ' + meta.next);
    offset = meta.next;
    if (pages > 200) throw new Error('too many pages');
  }
}
async function readAllBase64(file, maxBytes) {
  let offset = 0;
  const chunks = [];
  let pages = 0;
  for (;;) {
    const r = await read({ path: file, max_bytes: maxBytes, offset, as_base64: true });
    if (r.isError) throw new Error('page failed at offset ' + offset + ': ' + r.text);
    chunks.push(Buffer.from(payload(r.text).replace(/\s+/g, ''), 'base64'));
    pages += 1;
    const meta = pageMeta(r.text);
    if (meta.next === null) return { buf: Buffer.concat(chunks), pages };
    if (meta.next <= offset) throw new Error('offset did not advance: ' + offset + ' -> ' + meta.next);
    offset = meta.next;
    if (pages > 200) throw new Error('too many pages');
  }
}

// ---------------------------------------------------------------- 1) 小文件零回归
section('1) small file unchanged');
const smallText = 'hello\nworld\n';
const smallPath = path.join(ws, 'small.txt');
fs.writeFileSync(smallPath, smallText, 'utf8');
const rSmall = await read({ path: smallPath });
check('small file returns whole content', rSmall.isError !== true && payload(rSmall.text) === smallText, rSmall.text);
check('small file header keeps old shape', rSmall.text.startsWith('文件 ' + smallPath + '（12 字节）:\n'), rSmall.text.split('\n')[0]);
check('small file has no truncation tail', !rSmall.text.includes('[已截断]') && !rSmall.text.includes('[已到末尾]'), rSmall.text);
const rSmallZero = await read({ path: smallPath, offset: 0 });
check('offset=0 byte-identical to no offset', rSmallZero.text === rSmall.text, rSmallZero.text);
const rSmallSlack = await read({ path: smallPath, max_bytes: 1024 * 1024 });
check('large max_bytes byte-identical for small file', rSmallSlack.text === rSmall.text, rSmallSlack.text);

// ---------------------------------------------------------------- 2) 超窗口不再失败
section('2) oversize no longer errors');
const lines = [];
for (let i = 1; i <= 200; i += 1) lines.push('L' + String(i).padStart(3, '0') + '-' + 'x'.repeat(20));
const bigText = lines.join('\n') + '\n';
const bigPath = path.join(ws, 'big.txt');
fs.writeFileSync(bigPath, bigText, 'utf8');
const bigSize = fs.statSync(bigPath).size;

const rBig = await read({ path: bigPath, max_bytes: 1024 });
check('oversize is not an error', rBig.isError !== true, rBig.text);
const bigBody = payload(rBig.text);
check('oversize returns content (not empty)', bigBody.length > 0 && bigBody.includes('L001'), bigBody.slice(0, 120));
check('oversize body within window', Buffer.byteLength(bigBody, 'utf8') <= 1024, String(Buffer.byteLength(bigBody, 'utf8')));
check('oversize body ends at line boundary', bigBody.endsWith('\n'), JSON.stringify(bigBody.slice(-12)));
check('oversize body drops far content', !bigBody.includes('L200-'), '');
const bigMeta = pageMeta(rBig.text);
check('truncation tail reports remaining bytes', bigMeta.hasTail && bigMeta.remain === bigSize - Buffer.byteLength(bigBody, 'utf8'), rBig.text.slice(-220));
check('truncation tail offsets add up', bigMeta.next === Buffer.byteLength(bigBody, 'utf8') && bigMeta.remain + bigMeta.next === bigSize,
  bigMeta.next + ' + ' + bigMeta.remain + ' vs ' + bigSize);
check('header reports total size', rBig.text.includes('（' + bigSize + ' 字节'), rBig.text.split('\n')[0]);

// ---------------------------------------------------------------- 3) 续读闭环
section('3) resume loop reaches EOF');
const whole = await readAllText(bigPath, 1024);
check('resume loop reproduces the whole file', whole.acc === bigText, whole.acc.length + ' vs ' + bigText.length);
check('resume loop uses a bounded page count', whole.pages <= 10, String(whole.pages));
const bigWhole = await read({ path: bigPath, max_bytes: 1024 * 1024 });
check('one big window reads the whole file with no tail',
  bigWhole.isError !== true && payload(bigWhole.text) === bigText && !bigWhole.text.includes('[已截断]'),
  bigWhole.text.slice(0, 120));

// 用一个小窗口把「页数」放大，验证多页也能拼回原文
const manyPages = await readAllText(bigPath, 1024);
check('small window still converges', manyPages.acc === bigText && manyPages.pages >= 3, manyPages.pages + ' pages');

// 续读提示里的 offset 确实接上：用 next 再读一页，内容紧接上一次结尾
const page1 = await read({ path: bigPath, max_bytes: 1024 });
const n1 = pageMeta(page1.text).next;
const page2 = await read({ path: bigPath, max_bytes: 1024, offset: n1 });
const p1Body = payload(page1.text);
const p2Body = payload(page2.text);
check('next offset continues exactly where page 1 stopped',
  p2Body.length > 0 && bigText.startsWith(p2Body, n1), 'n1=' + n1 + ' head=' + JSON.stringify(p2Body.slice(0, 20)));
check('pages are contiguous by byte count',
  bigText.startsWith(p1Body + p2Body, 0) && Buffer.byteLength(p1Body, 'utf8') === n1,
  'p1=' + Buffer.byteLength(p1Body, 'utf8') + ' n1=' + n1);

// ---------------------------------------------------------------- 4) UTF-8 字符边界
section('4) utf8 safe cut');
const cjkLines = [];
for (let i = 1; i <= 100; i += 1) cjkLines.push('行' + String(i).padStart(3, '0') + '：' + '中'.repeat(16));
const cjkText = cjkLines.join('\n') + '\n';
const cjkPath = path.join(ws, 'cjk.txt');
fs.writeFileSync(cjkPath, cjkText, 'utf8');
const cjkSize = fs.statSync(cjkPath).size;
// max_bytes 低于 1024 会被抬到 1024（下限钳制），所以窗口实际是 1024；这里验证「落在字符中间时的回退」
const rCjk = await read({ path: cjkPath, max_bytes: 1024 });
const cjkBody = payload(rCjk.text);
check('multibyte truncation is not an error', rCjk.isError !== true, rCjk.text.slice(0, 160));
check('multibyte cut has no replacement char', !cjkBody.includes('\uFFFD'), cjkBody.slice(-40));
check('multibyte cut ends at line boundary', cjkBody.endsWith('\n'), JSON.stringify(cjkBody.slice(-12)));
check('multibyte body within window', Buffer.byteLength(cjkBody, 'utf8') <= 1024, String(Buffer.byteLength(cjkBody, 'utf8')));
const cjkAll = await readAllText(cjkPath, 1024);
check('multibyte resume reproduces the file', cjkAll.acc === cjkText, cjkAll.acc.length + ' vs ' + cjkText.length);
check('multibyte size sanity', cjkSize > 3000, String(cjkSize));

// ---------------------------------------------------------------- 5) 无换行超长行
section('5) single long line');
const longLine = '汉'.repeat(3000); // 9000 字节，无换行 → 只能按 UTF-8 边界切
const longPath = path.join(ws, 'long.txt');
fs.writeFileSync(longPath, longLine, 'utf8');
const rLong = await read({ path: longPath, max_bytes: 1024 });
const longBody = payload(rLong.text);
check('long line truncation is not an error', rLong.isError !== true, rLong.text.slice(0, 160));
check('long line cut has no replacement char', !longBody.includes('\uFFFD'), longBody.slice(-20));
check('long line cut is exactly 3-byte aligned',
  Buffer.byteLength(longBody, 'utf8') % 3 === 0 && Buffer.byteLength(longBody, 'utf8') === 1023,
  String(Buffer.byteLength(longBody, 'utf8')));
const longAll = await readAllText(longPath, 1024);
check('long line resume reproduces the file', longAll.acc === longLine, longAll.acc.length + ' vs ' + longLine.length);

// ---------------------------------------------------------------- 6) offset 越界 / 钳制
section('6) offset edges');
const rPast = await read({ path: bigPath, max_bytes: 1024, offset: bigSize + 5000 });
check('offset past end is not an error', rPast.isError !== true, rPast.text);
check('offset past end explains how to restart', rPast.text.includes('[已到末尾]') && rPast.text.includes('offset=0'), rPast.text.slice(-200));
const rExact = await read({ path: bigPath, max_bytes: 1024, offset: bigSize });
check('offset at EOF is not an error', rExact.isError !== true && rExact.text.includes('[已到末尾]'), rExact.text.slice(-160));
const rNegative = await read({ path: bigPath, max_bytes: 1024, offset: -100 });
check('negative offset is clamped to 0', rNegative.isError !== true && payload(rNegative.text).startsWith('L001'), rNegative.text.slice(0, 120));

// ---------------------------------------------------------------- 7) base64 与二进制
section('7) base64 and binary');
const rB64 = await read({ path: bigPath, max_bytes: 1024, as_base64: true });
check('base64 truncation is not an error', rB64.isError !== true, rB64.text.slice(0, 160));
check('base64 header marks Base64', rB64.text.includes('已返回 Base64'), rB64.text.split('\n')[0]);
check('base64 truncation carries resume hint', rB64.text.includes('[已截断]') && pageMeta(rB64.text).next > 0, rB64.text.slice(-200));
const b64All = await readAllBase64(bigPath, 1024);
check('base64 resume reproduces the bytes', b64All.buf.equals(Buffer.from(bigText, 'utf8')), b64All.buf.length + ' vs ' + bigSize);
check('base64 resume bounded pages', b64All.pages <= 10, String(b64All.pages));

const binBuf = Buffer.alloc(4096);
for (let i = 0; i < binBuf.length; i += 1) binBuf[i] = i % 251 === 0 ? 0 : (i % 250) + 1;
const binPath = path.join(ws, 'blob.bin');
fs.writeFileSync(binPath, binBuf);
const rBin = await read({ path: binPath, max_bytes: 2048 });
check('binary file auto-detected and base64 encoded', rBin.isError !== true && rBin.text.includes('已返回 Base64'), rBin.text.split('\n')[0]);
check('binary truncation carries resume hint', rBin.text.includes('[已截断]'), rBin.text.slice(-160));
const binAll = await readAllBase64(binPath, 2048);
check('binary resume reproduces the bytes', binAll.buf.equals(binBuf), binAll.buf.length + ' vs 4096');

// ---------------------------------------------------------------- 8) max_bytes 钳制
section('8) max_bytes clamp');
const hugePath = path.join(ws, 'huge.txt');
const hugeLine = 'y'.repeat(63) + '\n';
const hugeCount = Math.ceil((1024 * 1024 * 1.6) / hugeLine.length);
fs.writeFileSync(hugePath, hugeLine.repeat(hugeCount), 'utf8');
const hugeSize = fs.statSync(hugePath).size;
const rHuge = await read({ path: hugePath, max_bytes: 5_000_000 });
const hugeBody = payload(rHuge.text);
check('max_bytes above cap is clamped to 1MiB',
  rHuge.isError !== true && Buffer.byteLength(hugeBody, 'utf8') <= 1024 * 1024 && hugeBody.length > 1024 * 1024 - 4096,
  Buffer.byteLength(hugeBody, 'utf8') + ' of ' + hugeSize);
check('clamped read still carries resume hint', rHuge.text.includes('[已截断]') && pageMeta(rHuge.text).remain > 0, rHuge.text.slice(-200));
const rTiny = await read({ path: bigPath, max_bytes: 1 });
const tinyBytes = Buffer.byteLength(payload(rTiny.text), 'utf8');
check('max_bytes below floor is raised to about 1024',
  rTiny.isError !== true && tinyBytes > 900 && tinyBytes <= 1024, String(tinyBytes));
const rDefault = await read({ path: hugePath });
const defBody = payload(rDefault.text);
check('default window is 262144', rDefault.isError !== true && Buffer.byteLength(defBody, 'utf8') === 262144
  && rDefault.text.includes('[已截断]'), String(Buffer.byteLength(defBody, 'utf8')));
const hugeAll = await readAllText(hugePath, 1024 * 1024);
check('huge file converges with 1MiB pages', hugeAll.acc === hugeLine.repeat(hugeCount), hugeAll.pages + ' pages');

// ---------------------------------------------------------------- 9) 错误路径
section('9) error paths');
const rDir = await read({ path: ws });
check('directory still errors with list_directory hint', rDir.isError === true && rDir.text.includes('list_directory'), rDir.text);
const rMissing = await read({ path: path.join(ws, 'nope-does-not-exist.txt') });
check('missing file still errors', rMissing.isError === true && rMissing.text.includes('文件不存在'), rMissing.text);
const rNoPath = await read({});
check('missing path still errors', rNoPath.isError === true && rNoPath.text.includes('缺少 path'), rNoPath.text);

// 严格读取模式：工作空间外的文件必须被拦下并引导申请
const strict = new ToolExecutor({ ...baseSettings, strictReadMode: true, extraReadPaths: '' }, native, tipsStore);
const outsidePath = path.join(tmp, 'outside.txt');
fs.writeFileSync(outsidePath, 'secret-ish\n', 'utf8');
const rStrictOut = await strict.execute('read_file', JSON.stringify({ path: outsidePath }), signal);
check('strict mode still blocks outside files', rStrictOut.isError === true && rStrictOut.text.includes('read_access'), rStrictOut.text);
const rStrictIn = await strict.execute('read_file', JSON.stringify({ path: bigPath, max_bytes: 512 }), signal);
check('strict mode still allows workspace files (truncating)', rStrictIn.isError !== true && rStrictIn.text.includes('[已截断]'), rStrictIn.text.slice(0, 160));

// ---------------------------------------------------------------- 10) 工具描述与产物
section('10) schema and artifacts');
const catalog = buildToolCatalog();
const spec = catalog.find((t) => t.function.name === 'read_file');
check('read_file schema present', !!spec, '');
check('description mentions truncation + resume offset',
  !!spec && spec.function.description.includes('续读用的 offset') && spec.function.description.includes('1048576'),
  spec ? spec.function.description : '');
check('offset param keeps legacy wording',
  !!spec && String(spec.function.parameters.properties.offset.description).includes('起始字节偏移'),
  spec ? String(spec.function.parameters.properties.offset.description) : '');

const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const count = (s, sub) => s.split(sub).length - 1;
const toolsJs = readSrc('dist/server/tools.js');
check('artifact has truncation marker', count(toolsJs, '[已截断]') >= 2, String(count(toolsJs, '[已截断]')));
check('artifact has eof marker', count(toolsJs, '[已到末尾]') >= 1, String(count(toolsJs, '[已到末尾]')));
check('artifact defines and uses the cap', count(toolsJs, 'READ_FILE_MAX_BYTES') === 3, String(count(toolsJs, 'READ_FILE_MAX_BYTES')));
check('artifact has safeTextEnd helper', count(toolsJs, 'safeTextEnd') === 2, String(count(toolsJs, 'safeTextEnd')));
check('artifact dropped the old hard-fail message', count(toolsJs, '超过 max_bytes=') === 0 && count(toolsJs, '仍到不了末尾') === 0, '');
check('artifact keeps io failure hint', toolsJs.includes('文件可能被其它进程占用或权限不足'), '');

// ---------------------------------------------------------------- 汇总
fs.rmSync(tmp, { recursive: true, force: true });
const passed = results.length - failed;
console.log('\n' + passed + '/' + results.length + (failed ? ' FAILED' : ' passed'));
process.exit(failed ? 1 : 0);
