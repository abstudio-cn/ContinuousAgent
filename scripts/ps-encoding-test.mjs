/**
 * powershell 工具「乱码自适应解码」回归测试。
 * 用法：npm run build && node scripts/ps-encoding-test.mjs
 *
 * 覆盖：
 *  1) psdecode 纯函数：garbleScore / looksUtf16le / decodeAdaptive（utf8 / gbk / utf16le / mixed / 空 / BOM）
 *  2) 静态接线：src + dist 含 captureRaw / PS_OEM_PRELUDE / decodeAdaptive，工具描述含「乱码」
 *  3) 端到端（真实 powershell，仅 win32）：
 *     - 通道 1 干净 UTF-8 → 不加注脚
 *     - 通道 2 原始 GBK 字节 → 重解码为 GBK（cp936）并加注脚
 *     - 通道 2 原始 UTF-16LE 字节 → 重解码为 UTF-16LE 并加注脚
 *     - 通道 3 PowerShell 自己把原生输出解成 U+FFFD → 用 OEM 控制台编码重跑一次并恢复原文
 *     - 回归：原生命令退出码仍透传（cmd /c exit 7 → 退出码: 7）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const fails = [];
function ok(cond, name, detail = '') {
  if (cond) {
    pass++;
    return true;
  }
  fails.push(name + (detail ? '  → ' + detail : ''));
  return false;
}
const read = (p) => fs.readFileSync(p, 'utf8');
const countOf = (s, sub) => s.split(sub).length - 1;

const psdecode = await import(pathToFileURL(path.join(ROOT, 'dist/server/psdecode.js')).href);
const { garbleScore, looksUtf16le, decodeAdaptive } = psdecode;

console.log('== 1) psdecode 纯函数 ==');
ok(typeof garbleScore === 'function' && typeof looksUtf16le === 'function' && typeof decodeAdaptive === 'function', '1.1 导出三函数');
ok(garbleScore('中文测试ABC') === 0, '1.2 干净 UTF-8 得分 0', 'score=' + garbleScore('中文测试ABC'));
ok(garbleScore('a\uFFFDb') === 12, '1.3 U+FFFD 记 12 分', 'score=' + garbleScore('a\uFFFDb'));
ok(garbleScore('锟斤拷') === 12, '1.4 锟斤拷 记 12 分', 'score=' + garbleScore('锟斤拷'));
ok(garbleScore('\u0085') === 3, '1.5 C1 控制区记 3 分', 'score=' + garbleScore('\u0085'));
ok(garbleScore('') === 0, '1.6 空串得分 0');

const gbkBytes = Buffer.from('d6d0cec4b2e2cad4', 'hex'); // 中文测试
const utf16Bytes = Buffer.from('中文测试ABC', 'utf16le');
ok(looksUtf16le(utf16Bytes) === true, '1.7 识别 UTF-16LE 字节');
ok(looksUtf16le(Buffer.from('中文测试ABC', 'utf8')) === false, '1.8 普通 UTF-8 不误判成 UTF-16LE');

const r0 = decodeAdaptive(Buffer.from('中文测试ABC', 'utf8'));
ok(r0.text === '中文测试ABC' && r0.channel === 'utf8' && r0.switched === false && r0.score === 0, '1.9 干净 UTF-8 原样返回（不切换）', JSON.stringify(r0));

const r1 = decodeAdaptive(gbkBytes);
ok(r1.text === '中文测试' && r1.channel === 'gbk' && r1.switched === true && r1.score === 0, '1.10 GBK 字节 → 重解码为 gbk', JSON.stringify(r1));

const r2 = decodeAdaptive(utf16Bytes);
ok(r2.text.replace(/\u0000/g, '') === '中文测试ABC' && r2.channel === 'utf16le' && r2.switched === true, '1.11 UTF-16LE 字节 → 重解码为 utf16le', JSON.stringify(r2));

const mixedBuf = Buffer.concat([Buffer.from('配置完成\n', 'utf8'), gbkBytes, Buffer.from('\n', 'utf8')]);
const r3 = decodeAdaptive(mixedBuf);
ok(r3.text === '配置完成\n中文测试\n' && r3.channel === 'mixed' && r3.score === 0, '1.12 UTF-8 行 + GBK 行混排 → mixed 且两行都干净（平局复核）', JSON.stringify(r3));

const mixedBuf2 = Buffer.concat([Buffer.from('日志已写入\n', 'utf8'), gbkBytes, Buffer.from('\n', 'utf8')]);
const r4 = decodeAdaptive(mixedBuf2);
ok(r4.text === '日志已写入\n中文测试\n' && r4.channel === 'mixed', '1.13 混排（两种整段解码都残留乱码时）→ mixed', JSON.stringify(r4));

const r5 = decodeAdaptive(Buffer.alloc(0));
ok(r5.text === '' && r5.score === 0 && r5.switched === false, '1.14 空 buf 不崩');
const r6 = decodeAdaptive(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文测试', 'utf8')]));
ok(r6.text === '中文测试' && r6.score === 0, '1.15 UTF-8 BOM 被剥掉', JSON.stringify(r6));

const pureGbkLines = decodeAdaptive(Buffer.concat([gbkBytes, Buffer.from('\nhello\n', 'utf8'), gbkBytes]));
ok(pureGbkLines.score === 0 && pureGbkLines.text.startsWith('中文测试') && pureGbkLines.text.includes('hello'), '1.16 纯 GBK 多行（含 ASCII 行）→ 仍是干净解码', JSON.stringify(pureGbkLines));

console.log('== 2) 静态接线 ==');
const srcTools = read(path.join(ROOT, 'src/server/tools.ts'));
const distTools = read(path.join(ROOT, 'dist/server/tools.js'));
const distDecode = read(path.join(ROOT, 'dist/server/psdecode.js'));
ok(/from\s+['"]\.\/psdecode(\.js)?['"]/.test(srcTools), '2.1 tools.ts 引用 ./psdecode');
ok(countOf(srcTools, 'captureRaw') >= 3, '2.2 tools.ts 含 captureRaw 通道', 'count=' + countOf(srcTools, 'captureRaw'));
ok(srcTools.includes('PS_OEM_PRELUDE'), '2.3 tools.ts 含 PS_OEM_PRELUDE（OEM 重跑通道）');
ok(srcTools.includes('decodeAdaptive') && distTools.includes('decodeAdaptive'), '2.4 src+dist 接线 decodeAdaptive');
ok(distTools.includes('psdecode') || distDecode.includes('decodeAdaptive'), '2.5 dist 产物含 psdecode');
const { buildToolCatalog } = await import(pathToFileURL(path.join(ROOT, 'dist/server/tools.js')).href);
const winCat = buildToolCatalog('win32');
const psDef = winCat.find((t) => t.function && t.function.name === 'powershell');
ok(!!psDef, '2.6 win32 清单含 powershell');
ok(!!psDef && psDef.function.description.includes('乱码'), '2.7 powershell 工具描述提到乱码自适应', psDef ? psDef.function.description.slice(-120) : '');
ok(srcTools.includes('编码自适应'), '2.8 tools.ts 含注脚文案「编码自适应」');

console.log('== 3) 端到端（真实 powershell）==');
if (process.platform !== 'win32') {
  console.log('  [skip] 非 Windows，跳过真实 powershell 端到端');
} else {
  const { ToolExecutor } = await import(pathToFileURL(path.join(ROOT, 'dist/server/tools.js')).href);
  const { NativeBridge } = await import(pathToFileURL(path.join(ROOT, 'dist/server/native.js')).href);
  const { GlobalTipsStore } = await import(pathToFileURL(path.join(ROOT, 'dist/server/tips.js')).href);
  const { defaultSettings } = await import(pathToFileURL(path.join(ROOT, 'dist/server/settings.js')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-psenc-'));
  const st = defaultSettings();
  st.workspacePath = tmpRoot;
  st.allowShell = true;
  const tipsFile = path.join(tmpRoot, 'tips.json');
  fs.writeFileSync(tipsFile, '{"tips":[]}');
  const ex = new ToolExecutor(st, new NativeBridge(), new GlobalTipsStore(tipsFile));
  const sig = new AbortController().signal;
  const runPs = async (script) => ex.execute('powershell', JSON.stringify({ script, timeout_ms: 90000 }), sig);

  // 3.1 干净 UTF-8：不触发任何自适应
  const a = await runPs("Write-Output '中文测试ABC'");
  ok(!a.isError && a.text.includes('中文测试ABC') && !a.text.includes('编码自适应'), '3.1 干净输出不加注脚、不切换', a.text.slice(0, 200));

  // 3.2 原始 GBK 字节直写 stdout → 通道 2 gbk
  const b = await runPs(
    "$b=[Text.Encoding]::GetEncoding(936).GetBytes('中文测试ABC'+[char]10); $o=[Console]::OpenStandardOutput(); $o.Write($b,0,$b.Length); $o.Flush()"
  );
  ok(!b.isError && b.text.includes('中文测试ABC') && !b.text.includes('\uFFFD'), '3.2 GBK 原始字节 → 文本恢复无替换符', b.text.slice(0, 200));
  ok(b.text.includes('编码自适应') && b.text.includes('GBK（cp936）') && !b.text.includes('OEM'), '3.3 GBK 通道注脚正确且未走 OEM 重跑', b.text.slice(0, 300));

  // 3.4 原始 UTF-16LE 字节 → 通道 2 utf16le
  const c = await runPs(
    "$b=[Text.Encoding]::Unicode.GetBytes('中文测试ABC'+[char]10); $o=[Console]::OpenStandardOutput(); $o.Write($b,0,$b.Length); $o.Flush()"
  );
  ok(!c.isError && c.text.includes('中文测试ABC'), '3.4 UTF-16LE 原始字节 → 文本恢复', c.text.slice(0, 200));
  ok(c.text.includes('编码自适应') && c.text.includes('UTF-16LE'), '3.5 UTF-16LE 通道注脚正确', c.text.slice(0, 300));

  // 3.6 通道 3：PS 把原生输出读进变量时用 UTF-8 解码 GBK 字节 → U+FFFD（不可逆）→ OEM 936 重跑恢复
  const gbkFile = path.join(tmpRoot, 'ca-gbk-native.txt');
  const ch3 = [
    "$p='" + gbkFile + "'",
    "$gbk=[Text.Encoding]::GetEncoding(936)",
    "[IO.File]::WriteAllBytes($p, $gbk.GetBytes('中文测试ABC' + [char]13 + [char]10))",
    '$t = cmd /c type $p',
    "Write-Output ('GOT:' + $t)",
  ].join('\n');
  const d = await runPs(ch3);
  ok(!d.isError && d.text.includes('GOT:中文测试ABC') && !d.text.includes('\uFFFD'), '3.6 通道 3（PS 自解码成 U+FFFD）→ OEM 重跑后原文恢复', d.text.slice(0, 260));
  ok(d.text.includes('编码自适应') && d.text.includes('OEM 控制台编码重跑'), '3.7 通道 3 注脚写明 OEM 重跑', d.text.slice(0, 300));

  // 3.8 回归：原生命令失败退出码仍透传
  const e = await runPs('cmd /c "exit 7"');
  ok(e.text.includes('退出码: 7') && e.isError === true, '3.8 原生命令退出码 7 透传且 isError=true', e.text.slice(0, 120));

  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {}
}

console.log('\nPASS ' + pass + ' / FAIL ' + fails.length);
if (fails.length) {
  for (const f of fails) console.log('  FAIL ' + f);
  process.exit(1);
}
