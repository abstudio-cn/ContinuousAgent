// 工作记录 / 工作笔记字数上限（设置项）回归
//   npm run build && node scripts/limits-test.mjs
//
// 覆盖：默认值 / 夹取 / 0=不限 / 记录与笔记服务按注入上限拦截 / formatCharLimit /
//       ToolExecutor 跟随设置 / runtimeContext 文案 / 源码与产物接线 / 隔离实例 HTTP。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WorkRecordService, WorkNotesService, formatCharLimit } from '../dist/server/record.js';
import { defaultSettings, mergeSettings } from '../dist/server/settings.js';
import { ToolExecutor } from '../dist/server/tools.js';
import { NativeBridge } from '../dist/server/native.js';
import { GlobalTipsStore } from '../dist/server/tips.js';
import * as prompt from '../dist/shared/prompt.js';
import * as typesless from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-limits-'));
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

// ---------- 1) 默认值与夹取 ----------
section('1) settings default / clamp');
const def = defaultSettings();
check('1.1 recordMaxChars default 30000', def.recordMaxChars === 30000, def.recordMaxChars);
check('1.2 notesMaxChars default 100000', def.notesMaxChars === 100000, def.notesMaxChars);
check('1.3 prompt RECORD_MAX_CHARS 30000', prompt.RECORD_MAX_CHARS === 30000, prompt.RECORD_MAX_CHARS);
check('1.4 prompt NOTES_MAX_CHARS 100000', prompt.NOTES_MAX_CHARS === 100000, prompt.NOTES_MAX_CHARS);

const m0 = mergeSettings(def, { recordMaxChars: 0, notesMaxChars: 0 });
check('1.5 zero means unlimited (kept as 0)', m0.recordMaxChars === 0 && m0.notesMaxChars === 0, [m0.recordMaxChars, m0.notesMaxChars]);
const mNeg = mergeSettings(def, { recordMaxChars: -5 });
check('1.6 negative clamps to 0', mNeg.recordMaxChars === 0, mNeg.recordMaxChars);
const mBig = mergeSettings(def, { notesMaxChars: 5_000_000 });
check('1.7 upper clamp 1000000', mBig.notesMaxChars === 1000000, mBig.notesMaxChars);
const mBad = mergeSettings(def, { recordMaxChars: 'abc' });
check('1.8 non-number keeps previous', mBad.recordMaxChars === 30000, mBad.recordMaxChars);
const mSet = mergeSettings(def, { recordMaxChars: 12_000, notesMaxChars: 80_000 });
check('1.9 custom values round-trip', mSet.recordMaxChars === 12000 && mSet.notesMaxChars === 80000, [mSet.recordMaxChars, mSet.notesMaxChars]);

// ---------- 2) formatCharLimit ----------
section('2) formatCharLimit');
check('2.1 zero -> unlimited', formatCharLimit(0) === '不限', formatCharLimit(0));
check('2.2 positive -> number', formatCharLimit(30000) === '30000', formatCharLimit(30000));

// ---------- 3) 工作记录上限 ----------
section('3) record limit');
const recPath = path.join(ws, 'rec.md');
const big = 'a'.repeat(400);
const recTight = new WorkRecordService(recPath, ws, 100);
let recErr = null;
try { recTight.replace(big); } catch (e) { recErr = e.message; }
check('3.1 over limit rejected', !!recErr, recErr);
check('3.2 message names the setting', /工作记录.*上限|超过上限/.test(recErr || '') && /工作记录字数上限/.test(recErr || ''), recErr);
check('3.3 message mentions 0 = unlimited', /设为 0/.test(recErr || ''), recErr);
check('3.4 limit getter', recTight.limit === 100, recTight.limit);

const recFree = new WorkRecordService(recPath, ws, 0);
let freeErr = null;
try { recFree.replace(big); } catch (e) { freeErr = e.message; }
check('3.5 0 = unlimited writes long text', !freeErr && fs.readFileSync(recPath, 'utf8').length > 300, freeErr);
check('3.6 default (no arg) follows RECORD_MAX_CHARS', new WorkRecordService(recPath, ws).limit === 30000);

const recOk = new WorkRecordService(recPath, ws, 100);
let okErr = null;
try { recOk.replace('## b'.padEnd(60, 'x')); } catch (e) { okErr = e.message; }
check('3.7 under limit still writes', !okErr, okErr);

// ---------- 4) 工作笔记上限 ----------
section('4) notes limit');
const notesPath = path.join(ws, 'notes.md');
fs.writeFileSync(notesPath, '# 笔记\n\n初始内容\n', 'utf8');
const notesTight = new WorkNotesService(notesPath, ws, 60);
let appErr = null;
try { notesTight.append('b'.repeat(200)); } catch (e) { appErr = e.message; }
check('4.1 append over limit rejected', !!appErr, appErr);
check('4.2 append message names setting', /工作笔记字数上限/.test(appErr || ''), appErr);
check('4.3 append message mentions update_work_notes', /update_work_notes/.test(appErr || ''), appErr);
let repErr = null;
try { notesTight.replace('c'.repeat(200)); } catch (e) { repErr = e.message; }
check('4.4 replace over limit rejected', !!repErr && /工作笔记字数上限/.test(repErr), repErr);
check('4.5 notes limit getter', notesTight.limit === 60, notesTight.limit);

const notesFree = new WorkNotesService(notesPath, ws, 0);
let freeNotesErr = null;
try { notesFree.append('b'.repeat(500)); } catch (e) { freeNotesErr = e.message; }
check('4.6 0 = unlimited append works', !freeNotesErr && fs.readFileSync(notesPath, 'utf8').length > 500, freeNotesErr);
check('4.7 default (no arg) follows NOTES_MAX_CHARS', new WorkNotesService(notesPath, ws).limit === 100000);

// ---------- 5) ToolExecutor 跟随设置 ----------
section('5) tool executor wiring');
const tips = new GlobalTipsStore(path.join(tmp, 'tips.json'), () => []);
const settings = { ...defaultSettings(), workspacePath: ws, recordMaxChars: 4444, notesMaxChars: 8888 };
const executor = new ToolExecutor(settings, new NativeBridge(), tips);
executor.bindSession({ id: 's1', title: 't', recordPath: path.join(ws, 's1', 'rec.md'), notesPath: path.join(ws, 's1', 'notes.md') });
check('5.1 executor.record.limit follows settings', executor.record.limit === 4444, executor.record.limit);
check('5.2 executor.notes.limit follows settings', executor.notes.limit === 8888, executor.notes.limit);
const ctx = executor.runtimeContext(0);
check('5.3 runtimeContext shows record limit', ctx.includes('上限 4444'), ctx.slice(0, 600));
check('5.4 runtimeContext shows notes limit', ctx.includes('上限 8888'), ctx.slice(0, 600));

executor.updateSettings({ ...settings, recordMaxChars: 0, notesMaxChars: 0 });
const ctx0 = executor.runtimeContext(0);
check('5.5 runtimeContext shows 不限 when 0', (ctx0.match(/不限/g) || []).length >= 2, ctx0.slice(0, 700));

// ---------- 6) 源码与产物接线 ----------
section('6) source / artifact wiring');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const count = (s, sub) => s.split(sub).length - 1;
const typesSrc = readSrc('src/shared/types.ts');
check('6.1 types declares recordMaxChars', count(typesSrc, 'recordMaxChars: number') === 1, count(typesSrc, 'recordMaxChars: number'));
check('6.2 types declares notesMaxChars', count(typesSrc, 'notesMaxChars: number') === 1, count(typesSrc, 'notesMaxChars: number'));
check('6.3 AppState carries recordMax', count(typesSrc, 'recordMax: number') === 1, count(typesSrc, 'recordMax: number'));

const settingsSrc = readSrc('src/server/settings.ts');
check('6.4 settings default 30_000', settingsSrc.includes('recordMaxChars: 30_000'), 'missing');
check('6.5 settings default 100_000', settingsSrc.includes('notesMaxChars: 100_000'), 'missing');
check('6.6 settings clamps both', count(settingsSrc, 'clampInt(p.recordMaxChars') === 1 && count(settingsSrc, 'clampInt(p.notesMaxChars') === 1);

const toolsSrc = readSrc('src/server/tools.ts');
check('6.7 executor passes recordMaxChars', toolsSrc.includes('this.settings.recordMaxChars'), 'missing');
check('6.8 executor passes notesMaxChars', toolsSrc.includes('this.settings.notesMaxChars'), 'missing');
check('6.9 no hardcoded 100000 in tools.ts', count(toolsSrc, '100000') === 0, count(toolsSrc, '100000'));
check('6.10 formatCharLimit used widely', count(toolsSrc, 'formatCharLimit') >= 8, count(toolsSrc, 'formatCharLimit'));

const indexSrc = readSrc('src/server/index.ts');
check('6.11 index no NOTES_MAX_CHARS', count(indexSrc, 'NOTES_MAX_CHARS') === 0, count(indexSrc, 'NOTES_MAX_CHARS'));
check('6.12 state exposes recordMax', indexSrc.includes('recordMax: s.recordMaxChars'), 'missing');
check('6.13 state exposes notesMax from settings', indexSrc.includes('notesMax: s.notesMaxChars'), 'missing');

const clientSrc = readSrc('src/client/main.ts');
check('6.14 client settings field recordMaxChars', clientSrc.includes("key: 'recordMaxChars'"), 'missing');
check('6.15 client settings field notesMaxChars', clientSrc.includes("key: 'notesMaxChars'"), 'missing');
check('6.16 client shows 不限 via fmtLimit', clientSrc.includes('fmtLimit(state.recordMax)') && clientSrc.includes('fmtLimit(state.notesMax)'), 'missing');

const recSrc = readSrc('src/server/record.ts');
check('6.17 record service honors maxChars>0', count(recSrc, 'this.maxChars > 0') >= 4, count(recSrc, 'this.maxChars > 0'));

const clientJs = fs.readFileSync(path.join(ROOT, 'dist/public/client/main.js'), 'utf8');
check('6.18 artifact has both field keys', count(clientJs, 'recordMaxChars') >= 1 && count(clientJs, 'notesMaxChars') >= 1);
const serverJs = fs.readFileSync(path.join(ROOT, 'dist/server/index.js'), 'utf8');
check('6.19 artifact state exposes both', serverJs.includes('recordMax: s.recordMaxChars') && serverJs.includes('notesMax: s.notesMaxChars'), 'missing');

// ---------- 7) 隔离实例 HTTP ----------
section('7) isolated instance http');
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(dataDir, { recursive: true });
// 端口若被上一次运行残留的实例占用，新实例会因 EADDRINUSE 静默退出，waitUp 则会连到旧实例
// （读的是旧临时数据目录）→ 出现「7.2/7.3/7.4 全 FAIL、7.6 却读到本次种子」的假失败。
// 所以启动前探测占用，被占则顺延到下一个空闲端口。
async function pickPort(start) {
  const net = await import('node:net');
  for (let p = start; p < start + 40; p++) {
    const free = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(p, '127.0.0.1');
    });
    if (free) return p;
  }
  return start;
}
const port = await pickPort(7816);
const seed = {
  ...defaultSettings(),
  workspacePath: ws,
  recordMaxChars: 1234,
  notesMaxChars: 5678,
  continuousMode: false,
  apiBaseUrl: 'http://127.0.0.1:1/v1',
};
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(seed, null, 2), 'utf8');

const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
  stdio: 'ignore',
  detached: true,
});
child.unref();
let childExitCode = null;
child.on('exit', (code) => { childExitCode = code; });

const base = 'http://127.0.0.1:' + port;
async function waitUp(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(base + '/api/state');
      if (r.ok) return await r.json();
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

let state = null;
try {
  state = await waitUp(20000);
  check('7.1 state reachable', !!state, 'timeout');
  check('7.1b isolated child alive', childExitCode === null, childExitCode);
  check('7.2 state.recordMax = 1234', state && state.recordMax === 1234, state && state.recordMax);
  check('7.3 state.notesMax = 5678', state && state.notesMax === 5678, state && state.notesMax);
  const nr = await fetch(base + '/api/notes');
  const nj = await nr.json();
  check('7.4 /api/notes max follows settings', nj.max === 5678, nj.max);

  const post = await fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recordMaxChars: 0, notesMaxChars: 0 }),
  });
  const pj = await post.json();
  check('7.5 POST settings accepts 0', post.status === 200, [post.status, JSON.stringify(pj).slice(0, 200)]);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  check('7.6 settings.json persisted 0', saved.recordMaxChars === 0 && saved.notesMaxChars === 0, [saved.recordMaxChars, saved.notesMaxChars]);
  const st2 = await (await fetch(base + '/api/state')).json();
  check('7.7 state reflects 0 after save', st2.recordMax === 0 && st2.notesMax === 0, [st2.recordMax, st2.notesMax]);
} finally {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
}

// ---------- 汇总 ----------
await new Promise((r) => setTimeout(r, 300));
console.log('');
const total = results.length;
console.log(JSON.stringify({ total, passed: total - failed, failed }));
if (failed === 0) {
  console.log('LIMITS OK: ' + total + ' 项全部通过');
  process.exit(0);
}
console.log('LIMITS FAILED: ' + failed + '/' + total);
process.exit(1);
