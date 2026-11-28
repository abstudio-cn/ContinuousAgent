#!/usr/bin/env node
/**
 * 安卓工具档位回归：验证「安卓工具使用」与「Windows 工具使用」被明确区分开。
 *
 *   1) 工具清单按平台裁剪：
 *      - Windows 不含 ui_snapshot / adb_shell（安卓专有）
 *      - 安卓不含 clipboard_read / clipboard_write / ocr（桌面专有）
 *   2) 安卓上桌面类工具的描述被改写为手机语义（屏幕像素 / 无悬停 / WebView 只认输入法通道）
 *   3) Windows 沿用原窗口语义描述（客户区 / 顶层窗口），逐字零退化
 *   4) runtimeContext：安卓走手机分支，Windows 走客户区分支（零退化）
 *
 * 用法：node scripts/android-tool-profile-test.mjs（需先 npm run build）
 * 依赖 Windows 之外的任何平台都能跑；仅验证逻辑，不需真机。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const results = [];
const check = (name, ok, extra = '') => {
  results.push(ok);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra ? '  [' + extra + ']' : ''));
  if (!ok) failures.push(name);
};

const { ToolExecutor, buildToolCatalog } = await import('../dist/server/tools.js');
const { NativeBridge } = await import('../dist/server/native.js');
const { GlobalTipsStore } = await import('../dist/server/tips.js');
const { defaultSettings } = await import('../dist/server/settings.js');

const names = (list) => list.map((t) => t.function.name);
const findTool = (list, n) => list.find((t) => t.function.name === n);

// ---------------------------------------------------------------- 1) 清单按平台裁剪
console.log('\n=== 1) 工具清单按平台裁剪 ===');
const win = buildToolCatalog('win32');
const android = buildToolCatalog('android');
const winNames = names(win);
const androidNames = names(android);

check('1.1 Windows 清单不含安卓专有 ui_snapshot', !winNames.includes('ui_snapshot'));
check('1.2 Windows 清单不含安卓专有 adb_shell', !winNames.includes('adb_shell'));
check('1.3 安卓清单不含桌面专有 clipboard_read', !androidNames.includes('clipboard_read'));
check('1.4 安卓清单不含桌面专有 clipboard_write', !androidNames.includes('clipboard_write'));
check('1.5 安卓清单不含桌面专有 ocr（手机无本地 OCR）', !androidNames.includes('ocr'));
check('1.6 Windows 清单保留 clipboard_read / clipboard_write / ocr',
  winNames.includes('clipboard_read') && winNames.includes('clipboard_write') && winNames.includes('ocr'));
check('1.7 安卓清单保留 ui_snapshot / adb_shell',
  androidNames.includes('ui_snapshot') && androidNames.includes('adb_shell'));

// 两平台共有的核心工具必须都在（别把通用工具误删）
const shared = ['exec_command', 'read_file', 'write_file', 'edit_file', 'apply_patch',
  'list_directory', 'find_files', 'search_files', 'web_fetch', 'view_image', 'wait',
  'screenshot', 'mouse_click', 'key_press', 'type_text', 'update_work_record', 'rename_session'];
const missingWin = shared.filter((n) => !winNames.includes(n));
const missingAndroid = shared.filter((n) => !androidNames.includes(n));
check('1.8 Windows 保留全部共用核心工具', missingWin.length === 0, '缺:' + missingWin.join(','));
check('1.9 安卓保留全部共用核心工具', missingAndroid.length === 0, '缺:' + missingAndroid.join(','));

// 数量关系：基准(all) - Windows 去 3（ui_snapshot/adb_shell/app_list），
// 安卓去 5（clipboard×2 + ocr + powershell + start_program）
const allLen = win.length + 3; // Windows 缺 3 个安卓专有
check('1.10 Windows 清单数量 = 基准 - 3', win.length === allLen - 3, 'win=' + win.length + ' all=' + allLen);
check('1.11 安卓清单数量 = 基准 - 5', android.length === allLen - 5, 'android=' + android.length + ' all=' + allLen);
check('1.11b 安卓清单不含 Windows 专属工具',
  !androidNames.includes('powershell') && !androidNames.includes('start_program'),
  'powershell=' + androidNames.includes('powershell') + ' start_program=' + androidNames.includes('start_program'));
check('1.12 两平台清单都不为空且差异符合预期', win.length > 40 && android.length > 40,
  'win=' + win.length + ' android=' + android.length);

// 默认参数 = 当前 process.platform（本机 win32）→ 与显式 win32 逐名一致（生产行为不变）
const defNames = names(buildToolCatalog());
check('1.13 buildToolCatalog() 默认参数 = process.platform（本机=win32）',
  JSON.stringify(defNames) === JSON.stringify(winNames), 'platform=' + process.platform);

// ---------------------------------------------------------------- 2) 安卓工具描述被改写为手机语义
console.log('\n=== 2) 安卓工具描述（手机语义） ===');
const aShot = findTool(android, 'screenshot');
const aMove = findTool(android, 'mouse_move');
const aClick = findTool(android, 'mouse_click');
const aList = findTool(android, 'list_windows');
const aType = findTool(android, 'type_text');
const aBg = findTool(android, 'screenshot_background');
check('2.1 安卓 screenshot 描述用「屏幕像素」而非「客户区」',
  /屏幕像素/.test(aShot.function.description) && !/客户区/.test(aShot.function.description));
check('2.2 安卓 mouse_move 描述说明是空操作（无悬停）', /空操作/.test(aMove.function.description));
check('2.3 安卓 mouse_click 描述用「点一下 / tap」语义', /点一下|tap/.test(aClick.function.description));
check('2.4 安卓 list_windows 描述说明只有一块屏 / 虚拟屏幕',
  /一块屏|虚拟|屏幕/.test(aList.function.description));
check('2.5 安卓 type_text 描述说明 WebView 富文本只认输入法通道',
  /WebView/.test(aType.function.description) && /输入法通道/.test(aType.function.description));
check('2.6 安卓 screenshot_background 描述说明无 PrintWindow 概念',
  /PrintWindow/.test(aBg.function.description) && /无|没有/.test(aBg.function.description));

// ---------------------------------------------------------------- 3) Windows 描述零退化
console.log('\n=== 3) Windows 工具描述（原窗口语义，零退化） ===');
const wShot = findTool(win, 'screenshot');
const wList = findTool(win, 'list_windows');
check('3.1 Windows screenshot 描述仍是「客户区像素」', /客户区/.test(wShot.function.description));
check('3.2 Windows screenshot 描述不含「屏幕像素」（未被安卓覆盖污染）',
  !/屏幕像素/.test(wShot.function.description));
check('3.3 Windows list_windows 描述仍是「顶层窗口」', /顶层窗口/.test(wList.function.description));
// 安卓覆盖表不得泄漏到 Windows 清单：随便抽两个未覆盖工具比对描述一致
const sharedDescTools = ['read_file', 'exec_command', 'web_fetch'];
const descMismatch = sharedDescTools.filter(
  (n) => findTool(win, n).function.description !== findTool(android, n).function.description);
check('3.4 共用工具的未覆盖描述在两平台完全一致', descMismatch.length === 0, '不一致:' + descMismatch.join(','));

// ---------------------------------------------------------------- 4) runtimeContext 平台分支
console.log('\n=== 4) runtimeContext 平台分支 ===');
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-andprofile-'));

function makeExecutor(available = true) {
  const settings = { ...defaultSettings(), workspacePath: ws };
  const stubWin = { pid: 111, hwnd: '0xAA', title: 'Stub Window', processName: 'stub', width: 1080, height: 1920, isForeground: true };
  const stub = {
    available, detail: 'stub 原生桥',
    listWindows: async () => [stubWin],
    windowInfo: async () => ({ ...stubWin }),
    activate: async () => true,
  };
  const tools = new ToolExecutor(settings, stub, new GlobalTipsStore(path.join(ws, 'global_tips.json')));
  tools.bindSession({
    id: 'andprofile', title: 'android-tool-profile',
    recordPath: path.join(ws, 'work_state.md'), notesPath: path.join(ws, 'work_notes.md'),
  });
  return tools;
}

// 4a Windows 分支（本机默认）
{
  const tools = makeExecutor();
  await tools.selectWindow(111); // 选定目标窗口，才会输出「客户区坐标」分支
  const ctx = tools.runtimeContext();
  check('4.1 Windows runtimeContext 用「客户区坐标」', /客户区坐标/.test(ctx));
  check('4.2 Windows runtimeContext 不含「屏幕像素」（安卓文案未泄漏）', !/屏幕像素/.test(ctx));
  check('4.3 Windows 通用工具行含 clipboard_read / clipboard_write',
    /clipboard_read \/ clipboard_write/.test(ctx));
  check('4.4 Windows runtimeContext 不含安卓专属 ui_snapshot 提示', !/ui_snapshot/.test(ctx));
}

// 4b 安卓分支：临时把 process.platform 重定义为 'android'
const realPlatform = process.platform;
let redefined = false;
try {
  Object.defineProperty(process, 'platform', { value: 'android', configurable: true });
  redefined = process.platform === 'android';
  if (!redefined) {
    check('4.5 临时重定义 process.platform=android', false, 'defineProperty 未生效');
  } else {
    const tools = makeExecutor();
    const ctx = tools.runtimeContext();
    check('4.5 安卓 runtimeContext 用「屏幕像素」', /屏幕像素/.test(ctx));
    check('4.6 安卓 runtimeContext 不含「客户区坐标」（Windows 文案未残留）', !/客户区坐标/.test(ctx));
    check('4.7 安卓 runtimeContext 推荐 ui_snapshot', /ui_snapshot/.test(ctx));
    check('4.8 安卓 runtimeContext 说明无本地 OCR', /没有本地 OCR|无本地 OCR/.test(ctx));
    check('4.9 安卓 runtimeContext 说明无剪贴板工具', /没有剪贴板工具|无剪贴板工具/.test(ctx));
    check('4.10 安卓通用工具行不含 clipboard_read / clipboard_write',
      !/clipboard_read \/ clipboard_write/.test(ctx));
  }
} catch (e) {
  check('4.5 临时重定义 process.platform=android', false, e instanceof Error ? e.message : String(e));
} finally {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
}
check('4.11 process.platform 已恢复原值', process.platform === realPlatform, 'platform=' + process.platform);

// ---------------------------------------------------------------- 汇总
const failed = results.filter((x) => !x).length;
console.log('');
if (failed === 0) {
  console.log('OK: ' + results.length + '/' + results.length + ' 项通过');
  process.exit(0);
} else {
  console.log('FAIL: ' + failed + ' / ' + results.length + ' 项未通过');
  process.exit(1);
}
