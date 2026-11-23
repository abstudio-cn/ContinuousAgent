// 工具场景（scene profile）回归测试
//   npm run build && node scripts/scene-profile-test.mjs
//
// 覆盖：场景数据完整性 / 工具名一致性 / general 零差异 / 设置默认与 merge /
//       catalog 按场景增强 / set_scene 四个分支 / read_file offset 分页 /
//       产物接线 / 静态提示词零污染。
// 断言名一律用 ASCII，避免 PowerShell 管道输出中文乱码影响判读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCENES, SCENE_IDS, DEFAULT_SCENE, isSceneId, getScene,
  sceneGuideBlock, sceneToolHint, enhanceToolDescription, sceneSelectOptions,
} from '../dist/shared/scenes.js';
import { STATIC_SYSTEM_PROMPT } from '../dist/shared/prompt.js';
import { ToolExecutor, buildToolCatalog } from '../dist/server/tools.js';
import { NativeBridge } from '../dist/server/native.js';
import { defaultSettings, mergeSettings } from '../dist/server/settings.js';
import { GlobalTipsStore } from '../dist/server/tips.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-scene-'));

const results = [];
let failed = 0;
function check(name, cond, extra) {
  results.push(!!cond);
  if (cond) return;
  failed++;
  console.log('FAIL ' + name + (extra !== undefined ? '\n     ' + String(extra).slice(0, 600) : ''));
}
function section(title) {
  console.log('-- ' + title);
}

const EXPECT_IDS = ['general', 'coding', 'research', 'chat', 'game', 'slides', 'office', 'security'];
const TOOLS = buildToolCatalog();
const toolNames = new Set(TOOLS.map((t) => t.function.name));

// ---------------------------------------------------------------- 1) 场景数据
section('1) scene data');
check('scene ids in required order', SCENE_IDS.join(',') === EXPECT_IDS.join(','), SCENE_IDS.join(','));
check('SCENES length matches ids', SCENES.length === EXPECT_IDS.length, String(SCENES.length));
check('default scene is general', DEFAULT_SCENE === 'general', DEFAULT_SCENE);
check('scene ids unique', new Set(SCENE_IDS).size === SCENE_IDS.length, SCENE_IDS.join(','));

for (const s of SCENES) {
  check('[' + s.id + '] label/tagline non-empty',
    typeof s.label === 'string' && s.label.length > 0 && typeof s.tagline === 'string' && s.tagline.length > 3,
    s.label + ' / ' + s.tagline);
  check('[' + s.id + '] arrays are arrays',
    Array.isArray(s.tools) && Array.isArray(s.rules) && Array.isArray(s.pitfalls) && !!s.toolHints,
    typeof s.tools + '/' + typeof s.rules + '/' + typeof s.pitfalls);
  if (s.id === DEFAULT_SCENE) continue;
  check('[' + s.id + '] has tool chain (>=3)', s.tools.length >= 3, s.tools.join(','));
  check('[' + s.id + '] has rules (>=3)', s.rules.length >= 3, String(s.rules.length));
  check('[' + s.id + '] has pitfalls (>=2)', s.pitfalls.length >= 2, String(s.pitfalls.length));
  check('[' + s.id + '] has tool hints (>=3)', Object.keys(s.toolHints).length >= 3, Object.keys(s.toolHints).join(','));
}
// 场景里出现的工具名必须真实存在（写错工具名的唯一防线）
const unknown = [];
for (const s of SCENES) {
  for (const n of s.tools) if (!toolNames.has(n)) unknown.push(s.id + ':tools:' + n);
  for (const n of Object.keys(s.toolHints)) if (!toolNames.has(n)) unknown.push(s.id + ':hint:' + n);
}
check('all scene tool names exist in catalog', unknown.length === 0, unknown.join(', '));
const hintCount = SCENES.filter((s) => s.id !== DEFAULT_SCENE)
  .reduce((n, s) => n + Object.keys(s.toolHints).length, 0);
check('total tool hints >= 20', hintCount >= 20, String(hintCount));

// ---------------------------------------------------------------- 2) 纯函数行为
section('2) scene helpers');
check('isSceneId accepts known', isSceneId('coding') === true);
check('isSceneId is case/space insensitive', isSceneId('  CODING ') === true);
check('isSceneId rejects unknown', isSceneId('nope') === false && isSceneId('') === false);
check('isSceneId rejects non-string', isSceneId(null) === false && isSceneId(7) === false);
check('getScene falls back to default', getScene('nope').id === DEFAULT_SCENE && getScene(undefined).id === DEFAULT_SCENE);
check('getScene keeps known id', getScene('security').id === 'security');

const blocks = new Map();
for (const s of SCENES) blocks.set(s.id, sceneGuideBlock(s.id));
check('general guide block is empty', blocks.get('general') === '', JSON.stringify(blocks.get('general')));
check('disabled switch yields empty block', sceneGuideBlock('coding', false) === '');
for (const s of SCENES) {
  if (s.id === DEFAULT_SCENE) continue;
  const b = blocks.get(s.id);
  check('[' + s.id + '] block starts with heading', b.startsWith('## 当前工具场景：' + s.label), b.slice(0, 60));
  check('[' + s.id + '] block carries tagline', b.includes(s.tagline), s.tagline);
  check('[' + s.id + '] block lists every tool', s.tools.every((n) => b.includes(n)), s.tools.join(','));
  check('[' + s.id + '] block has sections', b.includes('推荐工具链') && b.includes('操作要点') && b.includes('常见失效'), b.slice(0, 120));
  check('[' + s.id + '] block mentions set_scene', b.includes('set_scene'), '');
  check('[' + s.id + '] block length sane (<=1600)', b.length <= 1600, String(b.length));
}
const nonGeneral = SCENE_IDS.filter((id) => id !== DEFAULT_SCENE).map((id) => blocks.get(id));
check('all six blocks distinct', new Set(nonGeneral).size === nonGeneral.length, String(new Set(nonGeneral).size));
check('blocks do not leak other scene headings', nonGeneral.every((b) => (b.match(/## 当前工具场景：/g) || []).length === 1));

check('sceneToolHint hit', sceneToolHint('coding', 'read_file').length > 5, sceneToolHint('coding', 'read_file'));
check('sceneToolHint miss is empty', sceneToolHint('coding', 'no_such_tool') === '');
check('sceneToolHint on general is empty', sceneToolHint('general', 'read_file') === '');
const baseDesc = 'BASE-DESCRIPTION';
const enhanced = enhanceToolDescription('coding', 'read_file', baseDesc);
check('enhance appends hint', enhanced.startsWith(baseDesc) && enhanced.length > baseDesc.length && enhanced.includes('【'), enhanced);
check('enhance keeps unknown tool intact', enhanceToolDescription('coding', 'no_such_tool', baseDesc) === baseDesc);
check('enhance is a no-op on general', enhanceToolDescription('general', 'read_file', baseDesc) === baseDesc);

const options = sceneSelectOptions();
check('select options cover all scenes', options.length === SCENES.length, String(options.length));
check('select options are well formed',
  options.every((o) => typeof o.value === 'string' && o.value && typeof o.label === 'string' && o.label && typeof o.hint === 'string' && o.hint),
  JSON.stringify(options.slice(0, 2)));
check('select options keep scene order', options.map((o) => o.value).join(',') === EXPECT_IDS.join(','));

// ---------------------------------------------------------------- 3) 设置
section('3) settings');
check('default toolScene', defaultSettings().toolScene === 'general', defaultSettings().toolScene);
check('default sceneGuideEnabled', defaultSettings().sceneGuideEnabled === true, String(defaultSettings().sceneGuideEnabled));
// mergeSettings 签名是 (base: ServerSettings, patch)，第一个参数必须是完整设置对象
const dflt = defaultSettings();
check('merge accepts known scene', mergeSettings(dflt, { toolScene: 'security' }).toolScene === 'security');
check('merge lowercases', mergeSettings(dflt, { toolScene: 'CODING' }).toolScene === 'coding');
check('merge rejects unknown scene', mergeSettings(dflt, { toolScene: 'nope' }).toolScene === 'general', mergeSettings(dflt, { toolScene: 'nope' }).toolScene);
check('merge keeps previous scene on garbage', mergeSettings({ ...dflt, toolScene: 'research' }, { toolScene: 123 }).toolScene === 'research',
  mergeSettings({ ...dflt, toolScene: 'research' }, { toolScene: 123 }).toolScene);
check('merge toggles guide off', mergeSettings(dflt, { sceneGuideEnabled: false }).sceneGuideEnabled === false);
check('merge toggles guide on', mergeSettings({ ...dflt, sceneGuideEnabled: false }, { sceneGuideEnabled: true }).sceneGuideEnabled === true);

// ---------------------------------------------------------------- 4) ToolExecutor
section('4) tool executor');
const baseSettings = { ...defaultSettings(), workspacePath: path.join(tmp, 'ws'), allowShell: true };
fs.mkdirSync(baseSettings.workspacePath, { recursive: true });
const tipsStore = new GlobalTipsStore(path.join(tmp, 'tips.json'), () => []);
const native = new NativeBridge();
const signal = new AbortController().signal;

const generalTools = new ToolExecutor({ ...baseSettings, toolScene: 'general' }, native, tipsStore).catalog();
check('general catalog identical to buildToolCatalog',
  JSON.stringify(generalTools) === JSON.stringify(buildToolCatalog()), 'length ' + generalTools.length);
const offTools = new ToolExecutor({ ...baseSettings, toolScene: 'coding', sceneGuideEnabled: false }, native, tipsStore).catalog();
check('disabled switch yields identical catalog', JSON.stringify(offTools) === JSON.stringify(buildToolCatalog()), 'length ' + offTools.length);

const codingExec = new ToolExecutor({ ...baseSettings, toolScene: 'coding' }, native, tipsStore);
const codingTools = codingExec.catalog();
const gDesc = new Map(generalTools.map((t) => [t.function.name, t.function.description]));
const changed = codingTools.filter((t) => gDesc.get(t.function.name) !== t.function.description).map((t) => t.function.name);
const wanted = Object.keys(getScene('coding').toolHints).filter((n) => gDesc.has(n));
check('catalog keeps same tool count', codingTools.length === generalTools.length, codingTools.length + ' vs ' + generalTools.length);
check('catalog enhanced exactly the hinted tools',
  changed.length === wanted.length && wanted.every((n) => changed.includes(n)), 'changed=' + changed.join(',') + ' wanted=' + wanted.join(','));
check('enhanced description keeps base text',
  codingTools.filter((t) => changed.includes(t.function.name))
    .every((t) => t.function.description.startsWith(gDesc.get(t.function.name) || '') && t.function.description.includes('【')),
  '');
check('enhanced descriptions stay compact',
  codingTools.every((t) => t.function.description.length <= 4000), String(Math.max(...codingTools.map((t) => t.function.description.length))));

check('scenePromptBlock empty on general',
  new ToolExecutor({ ...baseSettings, toolScene: 'general' }, native, tipsStore).scenePromptBlock() === '');
check('scenePromptBlock matches guide', codingExec.scenePromptBlock() === sceneGuideBlock('coding'), '');
check('scenePromptBlock respects switch',
  new ToolExecutor({ ...baseSettings, toolScene: 'coding', sceneGuideEnabled: false }, native, tipsStore).scenePromptBlock() === '');

const catalog = buildToolCatalog();
const setSceneSpec = catalog.find((t) => t.function.name === 'set_scene');
check('set_scene tool registered', !!setSceneSpec, '');
check('set_scene enum lists all scenes',
  !!setSceneSpec && JSON.stringify(setSceneSpec.function.parameters.properties.scene.enum) === JSON.stringify(EXPECT_IDS),
  setSceneSpec ? JSON.stringify(setSceneSpec.function.parameters.properties.scene.enum) : '');

const t1 = new ToolExecutor({ ...baseSettings, toolScene: 'coding' }, native, tipsStore);
const rNoArg = await t1.execute('set_scene', '{}', signal);
check('set_scene without args reports current', rNoArg.isError !== true && rNoArg.text.includes('当前工具场景') && rNoArg.text.includes('可选场景'), rNoArg.text);
const rBad = await t1.execute('set_scene', '{"scene":"nope"}', signal);
check('set_scene rejects unknown scene', rBad.isError === true && rBad.text.includes('未知场景'), rBad.text);
const rNoBroker = await t1.execute('set_scene', '{"scene":"game"}', signal);
check('set_scene without applier errors', rNoBroker.isError === true && rNoBroker.text.includes('不支持'), rNoBroker.text);

const seen = [];
const t2 = new ToolExecutor({ ...baseSettings, toolScene: 'coding' }, native, tipsStore);
t2.bindSession({ id: 'sess-perm', title: '权限用例', recordPath: '', notesPath: '' });
// 场景是会话级的：applier 现在收到 (sessionId, scene)，必须把收到的会话 id 也记下来
t2.setSceneApplier((sid, s) => { seen.push(sid + '|' + s); return s; });
const rOk = await t2.execute('set_scene', '{"scene":"security"}', signal);
check('set_scene switches scene',
  rOk.isError !== true && rOk.text.includes('已切换') && seen.length === 1 && seen[0] === 'sess-perm|security',
  rOk.text + ' / seen=' + seen.join(','));
check('set_scene refreshes live settings', t2.scenePromptBlock() === sceneGuideBlock('security'), t2.scenePromptBlock().slice(0, 60));

// 会话级解析：同一 ToolExecutor 按传入的 sessionId 各算各的，互不覆盖
const perScene = new Map([
  ['sess-a', { toolScene: 'game', sceneGuideEnabled: true }],
  ['sess-b', { toolScene: 'security', sceneGuideEnabled: true }],
]);
const tPer = new ToolExecutor({ ...baseSettings, toolScene: 'coding' }, native, tipsStore);
tPer.setSceneResolver((id) => perScene.get(id) || { toolScene: 'general', sceneGuideEnabled: true });
check('scenePromptBlock resolves per session id',
  tPer.scenePromptBlock('sess-a') === sceneGuideBlock('game') &&
  tPer.scenePromptBlock('sess-b') === sceneGuideBlock('security'), '');
check('catalog enhances per session id', (() => {
  // 两个会话分别取 coding / security：共有 hint 工具（exec_command、read_file）的描述必须不同
  const tCmp = new ToolExecutor({ ...baseSettings, toolScene: 'general' }, native, tipsStore);
  tCmp.setSceneResolver((id) => (id === 'sess-c'
    ? { toolScene: 'coding', sceneGuideEnabled: true }
    : { toolScene: 'security', sceneGuideEnabled: true }));
  const desc = (id) => new Map(tCmp.catalog(id).map((t) => [t.function.name, t.function.description]));
  const codingD = desc('sess-c');
  const secD = desc('sess-other');
  const shared = Object.keys(getScene('coding').toolHints).filter((n) => n in getScene('security').toolHints);
  return shared.length > 0 && shared.every((n) => codingD.has(n) && codingD.get(n) !== secD.get(n));
})(), '');
check('unknown session falls back to global scene',
  tPer.scenePromptBlock('nope') === sceneGuideBlock('general'), '');

const tResolved = new ToolExecutor({ ...baseSettings, toolScene: 'coding' }, native, tipsStore);
tResolved.setSceneResolver((id) => perScene.get(id) || { toolScene: 'general', sceneGuideEnabled: true });
tResolved.setSceneApplier((sid, s) => { perScene.set(sid, { toolScene: s, sceneGuideEnabled: true }); return s; });
tResolved.bindSession({ id: 'sess-a', title: 'A', recordPath: '', notesPath: '' });
await tResolved.execute('set_scene', '{"scene":"slides"}', signal);
check('set_scene writes through the resolver for that session only',
  tResolved.scenePromptBlock('sess-a') === sceneGuideBlock('slides') &&
  tResolved.scenePromptBlock('sess-b') === sceneGuideBlock('security'), '');
// 未绑定会话（session.id 为空）时 sceneFor 回落全局设置，用它证明「有 resolver 时 set_scene 不再改全局」
const tEmpty = new ToolExecutor({ ...baseSettings, toolScene: 'coding' }, native, tipsStore);
let appliedEmpty = null;
tEmpty.setSceneResolver((id) => perScene.get(id) || { toolScene: 'general', sceneGuideEnabled: true });
tEmpty.setSceneApplier((sid, s) => { appliedEmpty = sid + '|' + s; return s; });
tEmpty.bindSession({ id: '', title: '', recordPath: '', notesPath: '' });
await tEmpty.execute('set_scene', '{"scene":"slides"}', signal);
check('set_scene with resolver keeps global default untouched',
  appliedEmpty === '|slides' && tEmpty.scenePromptBlock() === sceneGuideBlock('coding'),
  String(appliedEmpty) + ' / ' + tEmpty.scenePromptBlock().slice(0, 40));
// 外部设置（applier）返回「规范化后的 id」时，本地 settings 必须跟着改：
// 传大写带空格的输入，applier 统一回 'game'，再看 scenePromptBlock 是否真的换了档
const tCanon = new ToolExecutor({ ...baseSettings, toolScene: 'coding' }, native, tipsStore);
tCanon.setSceneApplier(() => 'game');
const rCanon = await tCanon.execute('set_scene', '{"scene":"  GAME "}', signal);
check('set_scene persists through applier returning canonical id',
  rCanon.isError !== true && tCanon.scenePromptBlock() === sceneGuideBlock('game'), rCanon.text);
const rBrokerBad = await (async () => {
  const t = new ToolExecutor({ ...baseSettings, toolScene: 'coding' }, native, tipsStore);
  t.setSceneApplier(() => 'bogus');
  return t.execute('set_scene', '{"scene":"game"}', signal);
})();
check('set_scene rejects applier garbage', rBrokerBad.isError === true && rBrokerBad.text.includes('失败'), rBrokerBad.text);

// ---------------------------------------------------------------- 5) read_file offset
section('5) read_file offset');
const lines = [];
for (let i = 1; i <= 200; i += 1) lines.push('L' + String(i).padStart(3, '0') + '-' + 'x'.repeat(20));
const bigPath = path.join(baseSettings.workspacePath, 'big.txt');
fs.writeFileSync(bigPath, lines.join('\n') + '\n', 'utf8');
const size = fs.statSync(bigPath).size;

const noOffset = await t1.execute('read_file', JSON.stringify({ path: bigPath, max_bytes: 1024 * 1024 }), signal);
check('read_file without offset returns whole file',
  noOffset.isError !== true && noOffset.text.includes('L001') && noOffset.text.includes('L200'), noOffset.text.slice(0, 120));
const zeroOffset = await t1.execute('read_file', JSON.stringify({ path: bigPath, max_bytes: 1024 * 1024, offset: 0 }), signal);
check('offset=0 identical to no offset', zeroOffset.text === noOffset.text, zeroOffset.text.slice(0, 120));
const half = Buffer.byteLength(lines.slice(0, 100).join('\n') + '\n', 'utf8');
const tail = await t1.execute('read_file', JSON.stringify({ path: bigPath, max_bytes: 1024 * 1024, offset: half }), signal);
check('offset skips earlier content',
  tail.isError !== true && tail.text.includes('L101') && !tail.text.includes('L100-') && tail.text.includes('L200'), tail.text.slice(0, 140));
check('offset result reports byte range', tail.text.includes('从第 ' + half + ' 字节起'), tail.text.split('\n')[0]);
const tooBig = await t1.execute('read_file', JSON.stringify({ path: bigPath, max_bytes: 1024 }), signal);
check('oversize without offset truncates with a resume hint',
  tooBig.isError !== true && tooBig.text.includes('[已截断]') && tooBig.text.includes('offset=')
  && tooBig.text.includes('L001') && !tooBig.text.includes('L200-'), tooBig.text.slice(0, 200));
const midPage = await t1.execute('read_file', JSON.stringify({ path: bigPath, max_bytes: 1024, offset: 1024 }), signal);
check('offset with tight window also truncates with guidance',
  midPage.isError !== true && midPage.text.includes('[已截断]') && midPage.text.includes('还剩')
  && midPage.text.includes('offset='), midPage.text.slice(0, 200));
const pageStart = size - 600;
const lastPage = await t1.execute('read_file', JSON.stringify({ path: bigPath, max_bytes: 1024, offset: pageStart }), signal);
check('paged read reaches the tail',
  lastPage.isError !== true && lastPage.text.includes('L200') && !lastPage.text.includes('L001-'), lastPage.text.slice(0, 140));
const pastEnd = await t1.execute('read_file', JSON.stringify({ path: bigPath, max_bytes: 1024, offset: size + 5000 }), signal);
check('offset past end is clamped and succeeds', pastEnd.isError !== true && !pastEnd.text.includes('L200-'), pastEnd.text.slice(0, 140));

// ---------------------------------------------------------------- 6) 产物接线
section('6) built artifacts');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const count = (s, sub) => s.split(sub).length - 1;
const agentJs = read('dist/server/agent.js');
const toolsJs = read('dist/server/tools.js');
const indexJs = read('dist/server/index.js');
const clientJs = read('dist/public/client/main.js');
const scenesJs = read('dist/shared/scenes.js');

check('agent wires scene block', count(agentJs, 'scenePromptBlock') >= 1, String(count(agentJs, 'scenePromptBlock')));
check('tools exposes applier counter', count(toolsJs, 'setSceneApplier') >= 2, String(count(toolsJs, 'setSceneApplier')));
check('tools enriches catalog', count(toolsJs, 'enrichForScene') >= 2, String(count(toolsJs, 'enrichForScene')));
check('index registers applier', count(indexJs, 'setSceneApplier') >= 1, String(count(indexJs, 'setSceneApplier')));
check('client renders scene section', clientJs.includes('工具场景') && clientJs.includes('sceneSelectOptions') && clientJs.includes('sceneGuideEnabled'),
  '');
check('client previews selected scene', clientJs.includes('推荐工具链') && clientJs.includes('常见失效'), '');
check('scenes compiled with all ids', EXPECT_IDS.every((id) => scenesJs.includes("'" + id + "'")), '');
check('static prompt untouched by scene text',
  !STATIC_SYSTEM_PROMPT.includes('工具场景') && !STATIC_SYSTEM_PROMPT.includes('set_scene') && !STATIC_SYSTEM_PROMPT.includes('当前工具场景'),
  '');
check('static prompt still has core loop heading', STATIC_SYSTEM_PROMPT.includes('# 核心循环'), '');
check('read_file schema documents offset', toolsJs.includes('起始字节偏移'), '');

// ---------------------------------------------------------------- 结果
const passed = results.filter(Boolean).length;
console.log('SELFCHECK ' + JSON.stringify({ total: results.length, passed, failed, hints: hintCount }));
if (failed > 0) {
  console.log('FAILED ' + failed + ' / ' + results.length);
  process.exitCode = 1;
} else {
  console.log('OK ' + passed + ' / ' + results.length);
}
