// 工作笔记容量阈值提示（达到设定值 → 提示模型精简压缩）回归
//   npm run build && node scripts/notes-capacity-notice-test.mjs
//
// 覆盖：纯函数 notesCapacityNotice（0=不限 / <80% 无提示 / ≥80% warn / ≥100% full）/ NOTES_WARN_RATIO /
//       WorkNotesService.buildPromptBlock 头部提示 / ToolExecutor 五个展示面（read/update/append/
//       runtimeContext/get_environment）/ 源码与产物接线。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkNotesService, NOTES_WARN_RATIO, notesCapacityNotice } from '../dist/server/record.js';
import { defaultSettings } from '../dist/server/settings.js';
import { ToolExecutor } from '../dist/server/tools.js';
import { NativeBridge } from '../dist/server/native.js';
import { GlobalTipsStore } from '../dist/server/tips.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-notes-notice-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });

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
const count = (s, sub) => s.split(sub).length - 1;
const signal = new AbortController().signal;

// ---------- 1) 纯函数 notesCapacityNotice ----------
section('1) notesCapacityNotice');
check('1.1 NOTES_WARN_RATIO = 0.8', NOTES_WARN_RATIO === 0.8, NOTES_WARN_RATIO);
check('1.2 max=0 (unlimited) -> null', notesCapacityNotice(500, 0) === null);
check('1.3 negative used -> null', notesCapacityNotice(-1, 100) === null);
check('1.4 below 80% -> null', notesCapacityNotice(79, 100) === null);
const w80 = notesCapacityNotice(80, 100);
check('1.5 at 80% -> warn', !!w80 && w80.level === 'warn' && w80.pct === 80, JSON.stringify(w80));
check('1.6 warn text: 接近上限 + 精简压缩 + update_work_notes + 80/100',
  !!w80 && w80.text.includes('接近上限') && w80.text.includes('精简压缩') &&
  w80.text.includes('update_work_notes') && w80.text.includes('80/100'), w80 && w80.text);
const w99 = notesCapacityNotice(99, 100);
check('1.7 99% still warn', !!w99 && w99.level === 'warn' && w99.pct === 99, JSON.stringify(w99));
const f100 = notesCapacityNotice(100, 100);
check('1.8 at 100% -> full', !!f100 && f100.level === 'full' && f100.pct === 100, JSON.stringify(f100));
check('1.9 full text: 已达上限 + 精简压缩 + update_work_notes',
  !!f100 && f100.text.includes('已达上限') && f100.text.includes('精简压缩') &&
  f100.text.includes('update_work_notes'), f100 && f100.text);
const f120 = notesCapacityNotice(120, 100);
check('1.10 over 100% -> full', !!f120 && f120.level === 'full' && f120.used === 120, JSON.stringify(f120));
const real = notesCapacityNotice(99910, 100000);
check('1.11 real session usage 99910/100000 -> warn 99%',
  !!real && real.level === 'warn' && real.pct === 99, JSON.stringify(real));

// ---------- 2) WorkNotesService.buildPromptBlock ----------
section('2) buildPromptBlock');
const p1 = path.join(ws, 'n1.md');
fs.writeFileSync(p1, '# 笔记\n\n小内容\n', 'utf8');
const svcSmall = new WorkNotesService(p1, ws, 100);
check('2.1 small notes -> no notice', !svcSmall.buildPromptBlock().includes('⚠'),
  svcSmall.buildPromptBlock().slice(0, 400));
fs.writeFileSync(p1, 'x'.repeat(80), 'utf8');
const svcWarn = new WorkNotesService(p1, ws, 100);
const blkW = svcWarn.buildPromptBlock();
check('2.2 80/100 -> block has ⚠ warn line',
  blkW.includes('⚠ 工作笔记已用 80/100 字符（80%，接近上限）') && blkW.includes('精简压缩'),
  blkW.split('\n').slice(0, 8).join('\n'));
fs.writeFileSync(p1, 'x'.repeat(100), 'utf8');
const svcFull = new WorkNotesService(p1, ws, 100);
const blkF = svcFull.buildPromptBlock();
check('2.3 100/100 -> block has full notice',
  blkF.includes('已达上限') && blkF.includes('精简压缩'), blkF.split('\n').slice(0, 8).join('\n'));
const svcUnl = new WorkNotesService(p1, ws, 0);
check('2.4 max=0 -> no notice even when large', !svcUnl.buildPromptBlock().includes('⚠'),
  svcUnl.buildPromptBlock().slice(0, 300));
fs.writeFileSync(p1, 'x'.repeat(50), 'utf8');
check('2.5 50/100 -> no notice', !new WorkNotesService(p1, ws, 100).buildPromptBlock().includes('⚠'));

// ---------- 3) ToolExecutor 五个展示面 ----------
section('3) ToolExecutor surfaces');
const tips = new GlobalTipsStore(path.join(tmp, 'tips.json'), () => []);
const settings = { ...defaultSettings(), workspacePath: ws, notesMaxChars: 100, recordMaxChars: 30000 };
const ex = new ToolExecutor(settings, new NativeBridge(), tips);
const sNotes = path.join(ws, 's1', 'notes.md');
fs.mkdirSync(path.dirname(sNotes), { recursive: true });
fs.writeFileSync(sNotes, 'x'.repeat(80), 'utf8');
ex.bindSession({ id: 's1', title: 't', recordPath: path.join(ws, 's1', 'rec.md'), notesPath: sNotes });

const noteLines = (ctx) => ctx.split('\n').filter((l) => l.includes('工作笔记')).join('\n');
const ctxWarn = ex.runtimeContext(80, 's1');
check('3.1 runtimeContext 80/100 -> warn notice',
  ctxWarn.includes('⚠ 工作笔记已用 80/100') && ctxWarn.includes('精简压缩'), noteLines(ctxWarn));
const ctxLow = ex.runtimeContext(10, 's1');
check('3.2 runtimeContext 10/100 -> no notice', !ctxLow.includes('⚠'), noteLines(ctxLow));
const ctxFull = ex.runtimeContext(100, 's1');
check('3.3 runtimeContext 100/100 -> full notice', ctxFull.includes('已达上限'), noteLines(ctxFull));

const readRes = await ex.execute('read_work_notes', '{}', signal);
check('3.4 read_work_notes carries notice',
  readRes.isError === false && readRes.text.includes('⚠ 工作笔记已用 80/100') && readRes.text.includes('精简压缩'),
  readRes.text.slice(0, 300));

const updFull = await ex.execute('update_work_notes', JSON.stringify({ content: 'y'.repeat(100) }), signal);
check('3.5 update_work_notes at 100/100 -> full notice',
  !updFull.isError && updFull.text.includes('工作笔记已整份更新') && updFull.text.includes('已达上限') &&
  updFull.text.includes('精简压缩'), updFull.text.slice(0, 300));

const updShort = await ex.execute('update_work_notes', JSON.stringify({ content: 'z'.repeat(20) }), signal);
check('3.6 update_work_notes after compression -> notice clears',
  !updShort.isError && !updShort.text.includes('⚠'), updShort.text.slice(0, 300));

const upd80 = await ex.execute('update_work_notes', JSON.stringify({ content: 'a'.repeat(80) }), signal);
check('3.7 update_work_notes at 80/100 -> warn notice',
  !upd80.isError && upd80.text.includes('接近上限') && upd80.text.includes('精简压缩'), upd80.text.slice(0, 300));

const app90 = await ex.execute('append_work_notes', JSON.stringify({ content: 'b'.repeat(8) }), signal);
check('3.8 append_work_notes 80->90 -> warn notice',
  !app90.isError && app90.text.includes('接近上限') && app90.text.includes('精简压缩'), app90.text.slice(0, 300));

const appOver = await ex.execute('append_work_notes', JSON.stringify({ content: 'c'.repeat(50) }), signal);
check('3.9 append beyond limit rejected with update_work_notes hint',
  appOver.isError === true && appOver.text.includes('update_work_notes'), appOver.text.slice(0, 300));

const envWarn = await ex.execute('get_environment', '{}', signal);
check('3.10 get_environment carries notice',
  !envWarn.isError && envWarn.text.includes('⚠ 工作笔记已用') && envWarn.text.includes('精简压缩'),
  envWarn.text.split('\n').filter((l) => l.includes('工作笔记')).join('\n'));

ex.updateSettings({ ...settings, notesMaxChars: 0 });
const ctxUnl = ex.runtimeContext(999, 's1');
check('3.11 max=0 -> runtimeContext no notice', !ctxUnl.includes('⚠'), noteLines(ctxUnl));

// ---------- 4) 源码与产物接线 ----------
section('4) source / artifact wiring');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const recSrc = readSrc('src/server/record.ts');
const toolsSrc = readSrc('src/server/tools.ts');
check('4.1 record.ts exports notesCapacityNotice', recSrc.includes('export function notesCapacityNotice('));
check('4.2 record.ts exports NOTES_WARN_RATIO', recSrc.includes('export const NOTES_WARN_RATIO = 0.8'));
// 1 处函数定义 + 1 处 buildPromptBlock 调用 = 2
check('4.3 record.ts defines notice once and calls it in buildPromptBlock',
  count(recSrc, 'notesCapacityNotice(') === 2, count(recSrc, 'notesCapacityNotice('));
check('4.4 tools.ts imports notesCapacityNotice', toolsSrc.includes("notesCapacityNotice, WorkNotesService"));
check('4.5 tools.ts has 5 notice call sites', count(toolsSrc, 'notesCapacityNotice(') === 5, count(toolsSrc, 'notesCapacityNotice('));

const recJs = fs.readFileSync(path.join(ROOT, 'dist/server/record.js'), 'utf8');
const toolsJs = fs.readFileSync(path.join(ROOT, 'dist/server/tools.js'), 'utf8');
check('4.6 dist record.js carries notice fn + texts',
  recJs.includes('notesCapacityNotice') && recJs.includes('已达上限') && recJs.includes('精简压缩'));
check('4.7 dist tools.js has 5 notice call sites', count(toolsJs, 'notesCapacityNotice(') === 5, count(toolsJs, 'notesCapacityNotice('));

// ---------- 汇总 ----------
console.log('');
const total = results.length;
console.log(JSON.stringify({ total, passed: total - failed, failed }));
if (failed === 0) {
  console.log('NOTES CAPACITY NOTICE OK: ' + total + ' 项全部通过');
  process.exit(0);
}
console.log('NOTES CAPACITY NOTICE FAILED: ' + failed + '/' + total);
process.exit(1);
