// 插件「独立开关 / 删除」回归测试（2026-11-15）
//   A. PluginSwitchStore：默认空、持久化、坏文件容错、非法 id、原子写
//   B. PluginRegistry.setEnabled：关闭撤工具、开启恢复、覆盖清单声明、error 插件拒绝、清单字段
//   C. PluginRegistry.remove：移入回收站、工具消失、开关记录清理、越界与不存在防护
//   D. ToolExecutor 集成：catalog 随单插件开关变化，核心工具不受影响
//   E. 产物接线：服务端路由 / 客户端按钮 / 样式
// 跑法：npm run build && node scripts/plugin-manage-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PluginRegistry, PluginSwitchStore } from '../dist/server/plugins.js';
import { ToolExecutor, buildToolCatalog } from '../dist/server/tools.js';
import { NativeBridge } from '../dist/server/native.js';
import { defaultSettings } from '../dist/server/settings.js';
import { GlobalTipsStore } from '../dist/server/tips.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
let failed = 0;
function check(name, cond, extra) {
  results.push(!!cond);
  if (cond) return;
  failed++;
  console.log('FAIL ' + name + (extra !== undefined ? '\n     ' + String(extra).slice(0, 400) : ''));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-plugmgr-'));
const NODE = process.execPath;

const echoTool = (name) => ({
  name,
  description: '回显一段文本',
  purpose: '测试用：只回显，不写任何文件',
  parameters: { text: '要回显的文本' },
  required: ['text'],
  argv: [NODE, '-e', 'console.log("ECHO:" + process.argv[1])', '{{text}}'],
  timeoutMs: 20000,
});

function makePlugin(root, dirName, manifest) {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2),
    'utf8',
  );
  return dir;
}

// ================================================================ A) PluginSwitchStore
{
  const file = path.join(tmp, 'state-a.json');
  const st = new PluginSwitchStore(file);
  check('A1 未读盘时默认无覆盖', st.get('alpha') === undefined, String(st.get('alpha')));
  check('A2 默认计数为 0', st.count === 0, String(st.count));
  check('A3 set 返回成功', st.set('alpha', false) === true);
  check('A4 文件已生成', fs.existsSync(file));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('A5 落盘结构含 overrides', !!raw && typeof raw.overrides === 'object' && raw.overrides.alpha === false, JSON.stringify(raw));
  check('A6 同实例读回', st.get('alpha') === false);
  check('A7 未设置过的仍是 undefined', st.get('beta') === undefined);

  const st2 = new PluginSwitchStore(file);
  check('A8 新实例能从盘上读回（持久化）', st2.get('alpha') === false, String(st2.get('alpha')));
  check('A9 新实例计数正确', st2.count === 1, String(st2.count));

  check('A10 set 可改回 true', st2.set('alpha', true) === true && st2.get('alpha') === true);
  check('A11 非法 id 被拒绝', st2.set('带中文的id', true) === false);
  check('A12 超长 id 被拒绝', st2.set('x'.repeat(40), true) === false);

  st2.set('beta', true);
  check('A13 forget 前有 2 条', st2.count === 2, String(st2.count));
  st2.forget('alpha');
  check('A14 forget 后只剩 1 条', st2.count === 1, String(st2.count));
  check('A15 forget 后读不到 alpha', st2.get('alpha') === undefined);
  const rawAfter = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('A16 forget 也落了盘', !('alpha' in rawAfter.overrides) && rawAfter.overrides.beta === true, JSON.stringify(rawAfter));

  // 坏文件容错
  const badFile = path.join(tmp, 'state-bad.json');
  fs.writeFileSync(badFile, '{ not json', 'utf8');
  const stBad = new PluginSwitchStore(badFile);
  check('A17 坏 JSON 不抛异常且视为空', stBad.count === 0, String(stBad.count));
  check('A18 坏 JSON 记下 loadError', stBad.loadError.length > 0, stBad.loadError);

  const arrFile = path.join(tmp, 'state-arr.json');
  fs.writeFileSync(arrFile, JSON.stringify([1, 2, 3]), 'utf8');
  check('A19 顶层是数组时视为空', new PluginSwitchStore(arrFile).count === 0);

  const dirtyFile = path.join(tmp, 'state-dirty.json');
  fs.writeFileSync(dirtyFile, JSON.stringify({ version: 1, overrides: { ok: true, bad: 'yes', '带中文': true, num: 1 } }), 'utf8');
  const stDirty = new PluginSwitchStore(dirtyFile);
  check('A20 只接受布尔值且 id 合法', stDirty.count === 1 && stDirty.get('ok') === true, String(stDirty.count));
  check('A21 非布尔值被丢弃', stDirty.get('bad') === undefined);

  const noDir = path.join(tmp, 'deep', 'nested', 'state.json');
  const stDeep = new PluginSwitchStore(noDir);
  check('A22 目录不存在时也能写盘', stDeep.set('x1', true) === true && fs.existsSync(noDir));
  const leftovers = fs.readdirSync(path.dirname(noDir)).filter((f) => f.endsWith('.tmp'));
  check('A23 不残留 .tmp 临时文件', leftovers.length === 0, leftovers.join(','));
}

// ================================================================ B) setEnabled
const pluginRoot = path.join(tmp, 'plugins');
makePlugin(pluginRoot, 'alpha', {
  id: 'alpha', name: '甲插件', version: '1.0.0',
  purpose: '测试用：两个回显工具',
  tools: [echoTool('echo'), echoTool('echo2')],
});
makePlugin(pluginRoot, 'beta', {
  id: 'beta', name: '乙插件',
  purpose: '测试用：一个回显工具',
  tools: [echoTool('becho')],
});
makePlugin(pluginRoot, 'offbydefault', {
  id: 'offbydefault', name: '清单默认关闭的插件',
  purpose: '测试用：清单声明 enabled=false，可被用户显式开启',
  enabled: false,
  tools: [echoTool('oecho')],
});
makePlugin(pluginRoot, 'broken', {
  id: 'broken', name: '坏插件',
  purpose: '测试用：故意缺少 tools 触发加载失败',
  tools: [],
});

const stateFile = path.join(tmp, 'plugins_state.json');
const switches = new PluginSwitchStore(stateFile);
const reg = new PluginRegistry(pluginRoot, () => 30000, [], switches);
reg.reload();

const namesOf = () => reg.toolSpecs().map((s) => s.function.name);
check('B1 初始清单含 alpha 两个工具', namesOf().includes('plugin__alpha__echo') && namesOf().includes('plugin__alpha__echo2'), namesOf().join(','));
check('B2 初始清单含 beta 工具', namesOf().includes('plugin__beta__becho'), namesOf().join(','));
check('B3 清单默认关闭的插件不出工具', !namesOf().includes('plugin__offbydefault__oecho'), namesOf().join(','));
check('B4 坏插件对外可见且带 error', reg.list().some((p) => p.id === 'broken' && p.error.length > 0));

const before = reg.availableToolCount;
const offA = reg.setEnabled('alpha', false);
check('B5 关闭 alpha 返回成功', offA.ok === true, offA.error);
check('B6 关闭后两个工具都撤出', !namesOf().includes('plugin__alpha__echo') && !namesOf().includes('plugin__alpha__echo2'), namesOf().join(','));
check('B7 可用工具数减少 2', reg.availableToolCount === before - 2, before + ' → ' + reg.availableToolCount);
check('B8 其它插件不受影响', namesOf().includes('plugin__beta__becho'), namesOf().join(','));
const alphaInfo = reg.list().find((p) => p.id === 'alpha');
check('B9 清单里 enabled=false', !!alphaInfo && alphaInfo.enabled === false, JSON.stringify(alphaInfo));
check('B10 清单里 manifestEnabled 仍为 true', !!alphaInfo && alphaInfo.manifestEnabled === true, JSON.stringify(alphaInfo));
check('B11 清单里 overridden=true', !!alphaInfo && alphaInfo.overridden === true, JSON.stringify(alphaInfo));
check('B12 状态已落盘', (() => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8')).overrides.alpha === false;
  } catch {
    return false;
  }
})());

const onA = reg.setEnabled('alpha', true);
check('B13 重新开启返回成功', onA.ok === true, onA.error);
check('B14 开启后工具恢复', namesOf().includes('plugin__alpha__echo') && namesOf().includes('plugin__alpha__echo2'), namesOf().join(','));
check('B15 开启后可用工具数回到原值', reg.availableToolCount === before, String(reg.availableToolCount));

const onOff = reg.setEnabled('offbydefault', true);
check('B16 用户可覆盖清单的 disabled 声明', onOff.ok === true && namesOf().includes('plugin__offbydefault__oecho'), onOff.error + ' | ' + namesOf().join(','));
const offInfo = reg.list().find((p) => p.id === 'offbydefault');
check('B17 此处 manifestEnabled=false 而 enabled=true', !!offInfo && offInfo.manifestEnabled === false && offInfo.enabled === true, JSON.stringify(offInfo));

const onBroken = reg.setEnabled('broken', true);
check('B18 加载失败的插件不允许开启', onBroken.ok === false && onBroken.error.includes('加载失败'), onBroken.error);
check('B19 拒绝后仍无该插件工具', !namesOf().some((n) => n.startsWith('plugin__broken__')), namesOf().join(','));

const noSuch = reg.setEnabled('no-such-plugin', true);
check('B20 不存在的插件返回失败', noSuch.ok === false && noSuch.error.includes('没有这个插件'), noSuch.error);

// 持久化跨实例：先显式关掉 alpha，再看新注册表能否读到这个「关闭」状态
// （B13/B14 已把 alpha 重新开启，此处必须再关一次，否则断言目标不成立）
reg.setEnabled('alpha', false);
const switches2 = new PluginSwitchStore(stateFile);
const reg2 = new PluginRegistry(pluginRoot, () => 30000, [], switches2);
reg2.reload();
check('B21 新注册表沿用上次的关闭状态', !reg2.toolSpecs().some((s) => s.function.name === 'plugin__alpha__echo'), reg2.toolSpecs().map((s) => s.function.name).join(','));
check('B22 新注册表沿用上次的开启状态', reg2.toolSpecs().some((s) => s.function.name === 'plugin__offbydefault__oecho'));

// 兼容性：三参构造（不注入开关存储）
const regLegacy = new PluginRegistry(pluginRoot, () => 30000, []);
regLegacy.reload();
check('B23 三参构造仍可用（不开覆盖）', regLegacy.list().length === 4, String(regLegacy.list().length));
check('B24 三参构造时 setEnabled 明确报错', regLegacy.setEnabled('alpha', false).ok === false, regLegacy.setEnabled('alpha', false).error);

// ================================================================ C) remove
const trashDir = reg.trashDirectory;
check('C1 回收站与插件目录同级', path.dirname(path.resolve(trashDir)) === path.dirname(path.resolve(pluginRoot)), trashDir);

reg.setEnabled('beta', false);
const rm = reg.remove('beta');
check('C2 删除返回成功', rm.ok === true, rm.error);
check('C3 原目录已不存在', !fs.existsSync(path.join(pluginRoot, 'beta')));
check('C4 回收站里能找到', fs.existsSync(rm.movedTo), rm.movedTo);
check('C5 移入后仍保留 plugin.json', fs.existsSync(path.join(rm.movedTo, 'plugin.json')));
check('C6 移入目录名带时间戳后缀', /__\d{8}_\d{6}$/.test(path.basename(rm.movedTo)), path.basename(rm.movedTo));
check('C7 清单里不再有 beta', !reg.list().some((p) => p.id === 'beta'), reg.list().map((p) => p.id).join(','));
check('C8 工具已消失', !namesOf().some((n) => n.startsWith('plugin__beta__')), namesOf().join(','));
check('C9 开关记录被清理', (() => {
  try {
    return !('beta' in JSON.parse(fs.readFileSync(stateFile, 'utf8')).overrides);
  } catch {
    return false;
  }
})());

const rmAgain = reg.remove('beta');
check('C10 重复删除返回失败', rmAgain.ok === false && rmAgain.error.includes('没有这个插件'), rmAgain.error);

// 越界防护：构造一个 dir 不在插件根目录直接子级的条目
{
  const outside = path.join(pluginRoot, 'nest', 'inner');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep', 'utf8');
  // 运行时直接注入条目（plugins 在 JS 里是普通属性）
  reg.plugins.push({
    id: 'evil', name: 'evil', version: '', purpose: '越界测试', dir: outside,
    manifestEnabled: true, enabled: false, tools: [], error: '',
  });
  const evil = reg.remove('evil');
  check('C11 非直接子目录拒绝删除', evil.ok === false && evil.error.includes('不在插件根目录下'), evil.error);
  check('C12 拒绝后被指向的目录仍在', fs.existsSync(path.join(outside, 'keep.txt')));
  reg.plugins = reg.plugins.filter((p) => p.id !== 'evil');
}

// 删除后重新扫描不会把回收站当插件
check('C13 回收站不被当成插件扫描', !reg.list().some((p) => p.dir.includes('plugins_trash')), reg.list().map((p) => p.dir).join(','));

// ================================================================ D) ToolExecutor 集成
const coreCatalog = buildToolCatalog();
const coreNames = coreCatalog.map((t) => t.function.name);
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const tips = new GlobalTipsStore(path.join(tmp, 'global_tips.json'), () => []);
const settings = { ...defaultSettings(), workspacePath: ws, pluginsEnabled: true };
const tools = new ToolExecutor(settings, new NativeBridge(), tips);
tools.setPluginRegistry(reg);

// 前置：B 段末尾为验证持久化把 alpha 关掉了，这里先显式开回来，保证起点确定
check('D0 前置：alpha 已开启', reg.setEnabled('alpha', true).ok === true);

const catOn = tools.catalog().map((t) => t.function.name);
check('D1 开启状态下 catalog 含插件工具', catOn.includes('plugin__alpha__echo'), catOn.join(','));
check('D2 核心工具一个不少', coreNames.every((n) => catOn.includes(n)), String(catOn.length));

reg.setEnabled('alpha', false);
const catOff = tools.catalog().map((t) => t.function.name);
check('D3 单插件关闭后 catalog 立即撤下其工具', !catOff.includes('plugin__alpha__echo') && !catOff.includes('plugin__alpha__echo2'), catOff.join(','));
check('D4 关闭单个插件不影响其它插件', catOff.includes('plugin__offbydefault__oecho'), catOff.join(','));
check('D5 核心工具仍齐全', coreNames.every((n) => catOff.includes(n)));

reg.setEnabled('alpha', true);
check('D6 重新开启后 catalog 恢复', tools.catalog().map((t) => t.function.name).includes('plugin__alpha__echo'));

// ================================================================ E) 产物接线
function read(rel) {
  return fs.readFileSync(path.join(projectRoot, rel), 'utf8');
}
const serverPlugins = read('dist/server/plugins.js');
check('E1 产物含 PluginSwitchStore', serverPlugins.includes('PluginSwitchStore'));
check('E2 产物含 setEnabled', serverPlugins.includes('setEnabled'));
check('E3 产物含回收站目录名', serverPlugins.includes('plugins_trash'));
const serverIndex = read('dist/server/index.js');
check('E4 路由 /api/plugins/toggle 存在', serverIndex.includes('/api/plugins/toggle'));
check('E5 路由 /api/plugins/remove 存在', serverIndex.includes('/api/plugins/remove'));
check('E6 状态文件名 plugins_state.json', serverIndex.includes('plugins_state.json'));
check('E7 pluginState 暴露 trashDir', serverIndex.includes('trashDir'));
const clientJs = read('dist/public/client/main.js');
check('E8 客户端调用 toggle 路由', clientJs.includes('/api/plugins/toggle'));
check('E9 客户端调用 remove 路由', clientJs.includes('/api/plugins/remove'));
check('E10 客户端有开关/删除按钮类', clientJs.includes('plugin-row-btn'));
check('E11 客户端删除前二次确认', clientJs.includes('移入回收站'));
check('E12 客户端展示开关来源', clientJs.includes('开关来源'));
const css = read('public/styles.css');
check('E13 样式含 .plugin-row-btn', css.includes('.plugin-row-btn'));
check('E14 样式含危险按钮态', css.includes('.plugin-row-btn.danger'));

// ================================================================ 汇总
const passed = results.filter(Boolean).length;
console.log('');
if (failed > 0) {
  console.log('FAIL: ' + failed + ' / ' + results.length + ' 项未通过');
  process.exit(1);
}
console.log('OK: ' + passed + '/' + results.length + ' 项通过');
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* ignore */
}
