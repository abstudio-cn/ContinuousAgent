// 回归测试：exec_command 超时后必须真正结算，不能因输出管道被占用而挂死。
//   npm run build && node scripts/exec-timeout-force-test.mjs
// 背景：Proc 的超时只做 killTree()，结果仍等 child 的 'close' 事件；
//       孙进程逃出进程树还占着 stdout 管道时，close 永不到来 → 工具调用无限挂起
//       （实测曾出现 timeout_ms=180000 却等了 571027ms）。
// 全部通过退出码 0；任一失败打印明细并退出 1。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolExecutor } from '../dist/server/tools.js';
import { NativeBridge } from '../dist/server/native.js';
import { GlobalTipsStore } from '../dist/server/tips.js';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-timeout-'));
const settings = {
  apiBaseUrl: '', apiKey: '', model: '', reasoningEffort: 'auto', temperature: 0, maxOutputTokens: 1024,
  workspacePath: workspace,
  gameRecordFileName: 'work_state.md', gameNotesFileName: 'work_notes.md', gameSavePath: '',
  allowShell: true, shellTimeoutMs: 20000, allowLaunch: false,
  allowPathRequests: true, extraWritePaths: '',
  continuousMode: false, continueDelayMs: 500, continuePrompt: '', maxTurns: 1, historyMaxMessages: 24, clickDelayMs: 0,
  sendScreenshots: false, screenshotBurnAfterRead: true, maxScreenshotWidth: 800, ocrLanguage: 'zh-Hans',
  ttsEnabled: false, ttsEngine: 'Browser', ttsVoice: '', ttsRate: 0, ttsVolume: 0.5,
  cloudTtsBaseUrl: '', cloudTtsApiKey: '', cloudTtsModel: 'tts-1', cloudTtsVoice: 'alloy',
  ttsQueueMode: 'latest', ttsQueueLimit: 2,
};

const tools = new ToolExecutor(
  settings,
  new NativeBridge(),
  new GlobalTipsStore(path.join(workspace, 'global_tips.json')),
);
tools.bindSession({
  id: 'timeout-force',
  title: 'timeout-force',
  recordPath: path.join(workspace, 'work_state.md'),
  notesPath: path.join(workspace, 'work_notes.md'),
});
const ac = new AbortController();
const call = (name, args = {}) => tools.execute(name, JSON.stringify(args), ac.signal);

let pass = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    pass++;
    return true;
  }
  failed++;
  console.log('FAIL ' + name + (extra ? '\n     ' + String(extra).replace(/\n/g, '\n     ') : ''));
  return false;
}
const has = (text, needle) => String(text).includes(needle);

console.log('=== 1) 静态接线：兜底逻辑已进入产物 ===');
const dist = fs.readFileSync(new URL('../dist/server/tools.js', import.meta.url), 'utf8');
check('产物含强制结算文案', has(dist, '强制结算'));
check('产物含 KILL_GRACE_MS 常量', has(dist, 'KILL_GRACE_MS'));
check('killTree 末尾布防 forceKillHook', has(dist, 'this.forceKillHook?.()'));
check('结果带 forced 字段', has(dist, 'forced: this.forced'));
const src = fs.readFileSync(new URL('../src/server/tools.ts', import.meta.url), 'utf8');
check('源码 killTree 里布防', has(src, 'this.forceKillHook?.()'));
check('源码里超时分支仍是 timedOut + killTree', /this\.timedOut = true;\s*\n\s*this\.killTree\(\);/.test(src));

console.log('=== 2) 场景 A：孙进程逃出进程树并占住输出管道（原缺陷复现）===');
// helper 派生 detached 孙进程（继承 stdout）后立刻退出：
// 祖进程 PowerShell 结束时进程树已断，taskkill 无从枚举 → 孙进程独占管道 20s。
const helper = path.join(workspace, 'hold-pipe.mjs');
fs.writeFileSync(
  helper,
  [
    "import { spawn } from 'node:child_process';",
    "const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true });",
    'c.unref();',
    '// 立刻退出，让孙进程逃出进程树、继续持有 stdout 管道',
    '',
  ].join('\n'),
  'utf8',
);
let t0 = Date.now();
const a = await call('exec_command', { command: `node "${helper}"`, timeout_ms: 2000 });
const aMs = Date.now() - t0;
console.log('     实际耗时 = ' + aMs + 'ms');
console.log('     返回 = ' + String(a.text).split('\n').slice(0, 3).join(' | '));
check('A1 超时后不再挂到孙进程自然退出（< 9000ms）', aMs < 9000, '实际 ' + aMs + 'ms');
check('A2 明确标注已超时', has(a.text, '已超时并终止'), a.text);
check('A3 走了击杀后强制结算兜底', has(a.text, '强制结算'), a.text);
check('A4 结果判为失败（强制结算时 code=-1）', a.isError !== false, JSON.stringify(a).slice(0, 300));

console.log('=== 3) 场景 B：普通短命令不受影响 ===');
t0 = Date.now();
const b = await call('exec_command', { command: 'echo timeout-force-ok' });
const bMs = Date.now() - t0;
check('B1 正常返回输出', has(b.text, 'timeout-force-ok'), b.text);
check('B2 不误报超时', !has(b.text, '已超时'), b.text);
check('B3 不误报强制结算', !has(b.text, '强制结算'), b.text);
check('B4 快速返回（< 8000ms）', bMs < 8000, '实际 ' + bMs + 'ms');

console.log('=== 4) 场景 C：纯长睡眠（进程树可被清干净，不应触发兜底）===');
t0 = Date.now();
const c = await call('exec_command', { command: 'Start-Sleep -Seconds 30', timeout_ms: 1500 });
const cMs = Date.now() - t0;
check('C1 按时超时返回（< 7000ms）', cMs < 7000, '实际 ' + cMs + 'ms');
check('C2 标注已超时', has(c.text, '已超时并终止'), c.text);

console.log('=== 5) 场景 D：超时后同一 ToolExecutor 仍可正常工作 ===');
const d = await call('exec_command', { command: 'echo after-timeout' });
check('D1 兜底结算后工具仍可用', has(d.text, 'after-timeout'), d.text);

console.log('');
console.log(failed === 0 ? 'OK: ' + pass + '/' + pass + ' 项通过' : 'FAILED: ' + failed + ' 项失败，' + pass + ' 项通过');
try {
  fs.rmSync(workspace, { recursive: true, force: true });
} catch {
  /* 临时目录可能被占，忽略 */
}
process.exit(failed === 0 ? 0 : 1);
