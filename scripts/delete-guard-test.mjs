/**
 * 删除授权回归：delete_path 三道闸门 / exec_command 绕过拦截 / 权限授权不倒计时。
 * 用法：node scripts/delete-guard-test.mjs
 * 组：A 接线断言 · B delete_path 直调 · C exec_command 拦截 · D 无超时 · E 隔离实例设置往返
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-delguard-'));
const DATA = path.join(TMP, 'data');
const WS = path.join(TMP, 'ws');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(WS, { recursive: true });
process.env.CONTINUOUS_AGENT_DATA_DIR = DATA;

let pass = 0;
const fails = [];
function chk(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log('  PASS ' + name);
  } else {
    fails.push(name + (extra ? ' :: ' + extra : ''));
    console.log('  FAIL ' + name + (extra ? ' :: ' + extra : ''));
  }
}
function section(t) {
  console.log('\n== ' + t + ' ==');
}
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const count = (s, sub) => (sub ? s.split(sub).length - 1 : 0);
function fnBody(src, anchor) {
  const i = src.indexOf(anchor);
  if (i < 0) return null;
  const o = src.indexOf('{', i + anchor.length);
  if (o < 0) return null;
  let depth = 0;
  for (let k = o; k < src.length; k++) {
    const c = src[k];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return src.slice(o, k + 1);
    }
  }
  return src.slice(o);
}

const { ToolExecutor } = await import(pathToFileURL(path.join(ROOT, 'dist/server/tools.js')).href);
const { defaultSettings } = await import(pathToFileURL(path.join(ROOT, 'dist/server/settings.js')).href);

function mkExec(over = {}) {
  const s = {
    ...defaultSettings(),
    workspacePath: WS,
    allowShell: true,
    shellTimeoutMs: 20000,
    allowDelete: false,
    ...over,
  };
  const ex = new ToolExecutor(s, null, null);
  ex.bindSession({
    id: 'test',
    title: 't',
    recordPath: path.join(TMP, 'r.md'),
    notesPath: path.join(TMP, 'n.md'),
  });
  return ex;
}
const freshSignal = () => new AbortController().signal;

// ---------------- A 接线 ----------------
section('A) 源码与产物接线');
const settingsSrc = readSrc('src/server/settings.ts');
const typesSrc = readSrc('src/shared/types.ts');
const toolsSrc = readSrc('src/server/tools.ts');
const indexSrc = readSrc('src/server/index.ts');
const clientSrc = readSrc('src/client/main.ts');
const promptSrc = readSrc('src/shared/prompt.ts');

chk('settings 默认 allowDelete=false', /allowDelete:\s*false/.test(settingsSrc));
chk('settings merge 读 allowDelete', /s\.allowDelete\s*=\s*bool\(p\.allowDelete/.test(settingsSrc));
chk('types AppSettings.allowDelete', /allowDelete:\s*boolean/.test(typesSrc));
chk('types ChatItem.accessKind 含 delete', /accessKind\?:\s*'read'\s*\|\s*'write'\s*\|\s*'delete'/.test(typesSrc));
chk('客户端严格档 allowDelete=true', count(clientSrc, 'allowDelete: true') === 1, 'count=' + count(clientSrc, 'allowDelete: true'));
chk('客户端标准/宽松档 allowDelete=false', count(clientSrc, 'allowDelete: false') === 2, 'count=' + count(clientSrc, 'allowDelete: false'));
chk('工具权限分区有 allowDelete 复选框', count(clientSrc, "key: 'allowDelete'") === 1);
chk('客户端删除卡片文案', clientSrc.includes('删除文件申请') && clientSrc.includes("item.accessKind === 'delete'"));
chk('tools 分发 delete_path 带 signal', /\{'delete_path'\}:\s*return await this\.deletePath\(args, signal\)|case 'delete_path':\s*return await this\.deletePath\(args, signal\)/.test(toolsSrc) || toolsSrc.includes("return await this.deletePath(args, signal)"));
chk('tools 闸门0：默认直接删（无「能力关闭」硬拒绝）', !toolsSrc.includes('删除能力已关闭'));
chk('tools 闸门1：仅勾选后才弹确认卡片', /if \(this\.settings\.allowDelete\) \{\s*if \(!this\.broker\)/.test(toolsSrc.replace(/\r\n/g, '\n')));
chk('tools 闸门2：可写范围校验', toolsSrc.includes('拒绝删除：目标不在工作空间或已授权目录内'));
chk('tools 闸门3：用户未批准文案', toolsSrc.includes('用户未批准删除'));
chk('tools 拒绝删除工作空间根目录', toolsSrc.includes('拒绝删除工作空间根目录'));
chk('tools 无确认通道文案', toolsSrc.includes('没有可用的确认通道'));
chk('tools broker.ask 传 delete 类别与 signal', /broker\.ask\(p,\s*reason,\s*'delete',\s*signal\)/.test(toolsSrc));
chk('tools 删除拦截函数存在', toolsSrc.includes('DELETE_COMMAND_PATTERNS') && toolsSrc.includes('function detectDeleteCommand'));
chk('tools exec_command 命中即拒', toolsSrc.includes('拒绝执行：命令包含删除类操作'));
chk('runtimeContext 勾选口径', toolsSrc.includes('删除前需用户确认（已勾选）：删除文件/目录只能用 delete_path'));
chk('runtimeContext 未勾选口径', toolsSrc.includes('删除前无需确认（未勾选，默认）'));
chk('runtimeContext 未勾选口径提到绕过命令', toolsSrc.includes('仍会被直接拒绝'));
chk('index accessVerb 支持 delete', /function accessVerb\(kind:\s*'read'\s*\|\s*'write'\s*\|\s*'delete'\)/.test(indexSrc));
chk('index respond 走 accessVerb', indexSrc.includes('const verb = accessVerb(pending.kind)') || indexSrc.includes('accessVerb(pending.kind)'));
{
  const b = fnBody(indexSrc, 'function makeAccessBroker');
  chk('makeAccessBroker 函数体找到', !!b);
  chk('makeAccessBroker 无 setTimeout', !!b && !b.includes('setTimeout'));
  const p = fnBody(indexSrc, 'function makePluginAuditor');
  chk('makePluginAuditor 函数体找到', !!p);
  chk('makePluginAuditor 无 setTimeout', !!p && !p.includes('setTimeout'));
}
chk('提示词含删除授权口径', promptSrc.includes('delete_path'));

const distTools = readSrc('dist/server/tools.js');
const distIndex = readSrc('dist/server/index.js');
const distClient = readSrc('dist/public/client/main.js');
const distSettings = readSrc('dist/server/settings.js');
chk('产物 tools 含删除拦截', distTools.includes('DELETE_COMMAND_PATTERNS') && distTools.includes('删除前需用户确认'));
chk('产物 settings 含 allowDelete', distSettings.includes('allowDelete'));
chk('产物 index 无 access 超时', !(fnBody(distIndex, 'function makeAccessBroker') || '').includes('setTimeout'));
chk('产物 client 含 allowDelete', distClient.includes('allowDelete'));

// ---------------- B delete_path 直调 ----------------
section('B) delete_path 三道闸门');
const fileA = path.join(WS, 'a.txt');
fs.writeFileSync(fileA, 'hello');
const dirB = path.join(WS, 'dirB');
fs.mkdirSync(dirB, { recursive: true });
fs.writeFileSync(path.join(dirB, 'inner.txt'), 'x');
const outsideFile = path.join(TMP, 'outside.txt');
fs.writeFileSync(outsideFile, 'y');

{
  // 未勾选（默认）：直接移入 .trash，绝不弹卡片
  const ex = mkExec({ allowDelete: false });
  const asked = [];
  ex.setAccessBroker({
    ask: async (target, reason, kind) => {
      asked.push(kind);
      return true;
    },
  });
  const fileC = path.join(WS, 'c.txt');
  fs.writeFileSync(fileC, 'c');
  const r = await ex.deletePath({ path: fileC }, freshSignal());
  chk('未勾选时直接删除成功', !r.isError && r.text.includes('已移入工作空间回收站'), r.text);
  chk('未勾选时不走确认通道', asked.length === 0, 'asked=' + asked.length);
  chk('未勾选时源文件已消失', !fs.existsSync(fileC));
}
{
  const ex = mkExec({ allowDelete: true });
  const r = await ex.deletePath({ path: fileA }, freshSignal());
  chk('勾选后无确认通道时拒绝', r.isError && r.text.includes('没有可用的确认通道'), r.text);
  chk('无通道时不删除文件', fs.existsSync(fileA));
}

const askCalls = [];
function withBroker(answer, over) {
  const ex = mkExec({ allowDelete: true, ...over });
  ex.setAccessBroker({
    ask: async (target, reason, kind, signal) => {
      askCalls.push({ target, reason, kind, hasSignal: !!signal });
      return typeof answer === 'function' ? answer() : answer;
    },
  });
  return ex;
}
{
  const ex = withBroker(false);
  const r = await ex.deletePath({ path: outsideFile }, freshSignal());
  chk('工作空间外拒绝', r.isError && r.text.includes('拒绝删除：目标不在工作空间'), r.text);
  chk('工作空间外未触发弹窗', askCalls.length === 0, 'calls=' + askCalls.length);
}
{
  const ex = withBroker(false);
  const r = await ex.deletePath({ path: WS }, freshSignal());
  chk('工作空间根目录拒绝', r.isError && r.text.includes('拒绝删除工作空间根目录'), r.text);
}
{
  const ex = withBroker(false);
  const r = await ex.deletePath({ path: path.join(WS, 'missing.txt') }, freshSignal());
  chk('目标不存在', r.isError && r.text.includes('目标不存在'), r.text);
}
{
  const ex = withBroker(false);
  const r = await ex.deletePath({ path: fileA }, freshSignal());
  chk('用户拒绝时不删除', r.isError && r.text.includes('用户未批准删除'), r.text);
  chk('用户拒绝后文件仍在', fs.existsSync(fileA));
  const last = askCalls[askCalls.length - 1] || {};
  chk('弹窗类别为 delete', last.kind === 'delete', String(last.kind));
  chk('弹窗 target 为目标路径', last.target === fileA, String(last.target));
  chk('弹窗 reason 提到回收站', String(last.reason || '').includes('回收站'), String(last.reason));
  chk('弹窗透传 signal', last.hasSignal === true);
  chk('拒绝文案提示不要绕过', r.text.includes('exec_command'), r.text);
}
{
  const ex = withBroker(true);
  const r = await ex.deletePath({ path: fileA }, freshSignal());
  chk('用户批准后删除成功', !r.isError && r.text.includes('已移入工作空间回收站'), r.text);
  chk('源文件已消失', !fs.existsSync(fileA));
  const trashDir = path.join(WS, '.trash');
  const hit = fs.existsSync(trashDir) && fs.readdirSync(trashDir, { recursive: true }).some((n) => String(n).includes('a.txt'));
  chk('回收站里有副本', hit);
}
{
  const ex = withBroker(true);
  const r = await ex.deletePath({ path: dirB }, freshSignal());
  chk('目录删除成功', !r.isError && r.text.includes('已移入工作空间回收站'), r.text);
  chk('目录已消失', !fs.existsSync(dirB));
}

// ---------------- C exec_command 拦截 ----------------
section('C) exec_command 绕过拦截');
const deleteCommands = [
  'Remove-Item .\\a.txt',
  'remove-item -Recurse build',
  'del a.txt',
  'del /f /s a.txt',
  'del /q a.txt',
  'rd somedir',
  'rmdir somedir',
  'erase a.txt',
  'rm -rf build',
  'rm -r build',
  'unlink a.txt',
  'Clear-Content a.txt',
  'git rm a.txt',
  'git clean -fdx',
  'node -e "require(\'fs\').rmSync(\'x\')"',
  'fs.rm(x)',
  'fs.promises.unlink(x)',
  'python -c "import shutil; shutil.rmtree(\'d\')"',
  'os.remove(x)',
  '[System.IO.File]::Delete(x)',
];
for (const cmd of deleteCommands) {
  const ex = mkExec({ allowDelete: true });
  const r = await ex.execCommand({ command: cmd }, freshSignal());
  chk('拦截: ' + cmd, r.isError && r.text.includes('拒绝执行：命令包含删除类操作'), r.text.slice(0, 60));
  chk('拦截文案指向 delete_path: ' + cmd, r.text.includes('delete_path'));
}
{
  const ex = mkExec();
  const r = await ex.execCommand({ command: '' }, freshSignal());
  chk('空命令仍报错', r.isError && r.text.includes('command 不能为空'), r.text);
}
{
  const ex = mkExec({ allowShell: false });
  const r = await ex.execCommand({ command: 'echo ok' }, freshSignal());
  chk('shell 关闭时先拒', r.isError && r.text.includes('shell 工具已被禁用'), r.text);
}
for (const cmd of ['echo ok', 'Get-ChildItem -Name']) {
  const ex = mkExec();
  const r = await ex.execCommand({ command: cmd }, freshSignal());
  chk('不误杀: ' + cmd, !r.text.includes('拒绝执行：命令包含删除类操作'), r.text.slice(0, 60));
}

// ---------------- D 无倒计时 ----------------
section('D) 授权不倒计时');
chk('源码 access 无 setTimeout（全文范围核对）', !/pendingAccess[\s\S]{0,400}?timer\s*=\s*setTimeout/.test(indexSrc));
chk('源码无 access 超时常量', !/ACCESS_TIMEOUT|accessTimeoutMs/.test(indexSrc));
chk('settleAccess 仍会清定时器（兼容字段）', indexSrc.includes('if (pending.timer) clearTimeout(pending.timer)'));
chk('ask_user 的 timeout 属提问，保留', indexSrc.includes('withChoiceExpiry') && indexSrc.includes('timeoutMs'));

// ---------------- E 隔离实例 ----------------
section('E) 隔离实例设置往返');
const PORT = 7800 + 100 + Math.floor(Math.random() * 60);
const instData = path.join(TMP, 'data2');
fs.mkdirSync(instData, { recursive: true });
const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: instData },
  stdio: 'ignore',
});
const base = 'http://127.0.0.1:' + PORT;
async function waitUp(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(base + '/api/state');
      if (r.ok) return true;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
const up = await waitUp(25000);
chk('隔离实例启动', up);
if (up) {
  const st0 = await (await fetch(base + '/api/state')).json();
  chk('/api/state 下发 allowDelete', typeof st0?.settings?.allowDelete === 'boolean', JSON.stringify(st0?.settings?.allowDelete));
  chk('默认未勾选（allowDelete=false）', st0?.settings?.allowDelete === false);

  const p1 = await fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowDelete: true }),
  });
  chk('POST settings allowDelete=true', p1.ok);
  const st1 = await (await fetch(base + '/api/state')).json();
  chk('开启后读回 true', st1?.settings?.allowDelete === true);
  const raw = fs.readFileSync(path.join(instData, 'settings.json'), 'utf8');
  chk('settings.json 已落盘 true', /"allowDelete":\s*true/.test(raw));

  await fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowDelete: false }),
  });
  const st2 = await (await fetch(base + '/api/state')).json();
  chk('关闭后读回 false', st2?.settings?.allowDelete === false);

  const del = await fetch(base + '/api/sessions/nonexistent/delete', { method: 'POST' });
  chk('隔离实例路由可达（删除会话 404/400）', del.status === 404 || del.status === 400 || del.ok, 'status=' + del.status);
}
try {
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
} catch {
  /* ignore */
}

// ---------------- 收尾 ----------------
console.log('\n----------------------------------------');
console.log('PASS ' + pass + ' / FAIL ' + fails.length);
if (fails.length) {
  for (const f of fails) console.log(' - ' + f);
  process.exitCode = 1;
} else {
  console.log('全部通过');
}
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}
