/**
 * 办公协同场景回归：office.ts 纯函数 + OfficeStore 落盘 + ToolExecutor 两个新工具 + 产物接线。
 * 用法：node scripts/office-test.mjs（先 npm run build）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-test-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });

let total = 0;
let passed = 0;
const failures = [];

function section(name) {
  console.log('-- ' + name);
}
function check(name, cond, detail = '') {
  total += 1;
  if (cond) {
    passed += 1;
    console.log('  PASS ' + name);
  } else {
    failures.push(name + (detail ? ' :: ' + String(detail).slice(0, 300) : ''));
    console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail).slice(0, 300) : ''));
  }
}
function throws(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const office = await load('dist/server/office.js');
const scenes = await load('dist/shared/scenes.js');
const { ToolExecutor } = await load('dist/server/tools.js');
const { defaultSettings } = await load('dist/server/settings.js');
const { NativeBridge } = await load('dist/server/native.js');
const { GlobalTipsStore } = await load('dist/server/tips.js');

// ---------------------------------------------------------------- 1) 纯函数
section('1) helpers');
check('slug keeps chinese and folds spaces', office.slugifyDocName('2026-11-21 周会纪要') === '2026-11-21-周会纪要', office.slugifyDocName('2026-11-21 周会纪要'));
check('slug strips path separators', office.slugifyDocName('../etc/passwd') === 'etc-passwd', office.slugifyDocName('../etc/passwd'));
check('slug strips windows illegal chars', office.slugifyDocName('周报: 第<1>期/终*版?') === '周报-第-1-期-终-版', office.slugifyDocName('周报: 第<1>期/终*版?'));
check('slug rejects empty', office.slugifyDocName('   ') === '');
check('slug rejects non string', office.slugifyDocName(null) === '');
check('slug caps length', Array.from(office.slugifyDocName('文'.repeat(100))).length === office.DOC_NAME_MAX, String(Array.from(office.slugifyDocName('文'.repeat(100))).length));

check('date ok', office.isDateText('2026-11-21') === true);
check('date rejects month 13', office.isDateText('2026-13-01') === false);
check('date rejects feb 29 non leap', office.isDateText('2026-02-29') === false);

const tplMeeting = office.docTemplate('meeting', '周会纪要', '2026-11-21');
check('meeting template has 参与人 and 待办', tplMeeting.includes('参与人') && tplMeeting.includes('## 待办'), '');
check('meeting template has date', tplMeeting.includes('2026-11-21'), '');
check('weekly template has 本周完成', office.docTemplate('weekly', '周报', '2026-11-21').includes('## 本周完成'));
check('mail template has 收件人', office.docTemplate('mail', '通知', '2026-11-21').includes('收件人'));
check('todo template has table head', office.docTemplate('todo', '清单', '2026-11-21').includes('| 事项 | 负责人 | 截止 | 状态 |'));
check('general template only title', office.docTemplate('general', '随便写', '2026-11-21') === '# 随便写\n\n', JSON.stringify(office.docTemplate('general', '随便写', '')));

check('overdue needs due before today', office.isOverdue({ id: 't1', title: 'a', owner: '', due: '2026-11-20', status: 'todo', note: '', createdAt: '', updatedAt: '' }, '2026-11-21') === true);
check('done item never overdue', office.isOverdue({ id: 't1', title: 'a', owner: '', due: '2026-11-20', status: 'done', note: '', createdAt: '', updatedAt: '' }, '2026-11-21') === false);
check('empty todo list hint', office.formatTodoList([], '2026-11-21').includes('待办清单为空'));
const sampleItems = [
  { id: 't1', title: '写周报', owner: '张三', due: '2026-11-20', status: 'todo', note: '', createdAt: '', updatedAt: '' },
  { id: 't2', title: '订会议室', owner: '', due: '', status: 'doing', note: '三楼', createdAt: '', updatedAt: '' },
];
const formatted = office.formatTodoList(sampleItems, '2026-11-21');
check('todo list counts overdue', formatted.includes('共 2 条；逾期 1 条') && formatted.includes('t1 写周报'), formatted.split('\n')[0]);
check('todo list marks overdue inline', formatted.includes('⚠逾期'), '');
check('todo list groups by status order', formatted.indexOf('## 进行中') < formatted.indexOf('## 待开始'), formatted);
check('todo list shows owner fallback', formatted.includes('负责人未定'), '');
check('status label maps done', office.todoStatusLabel('done') === '已完成', office.todoStatusLabel('done'));

// ---------------------------------------------------------------- 2) OfficeStore
section('2) store');
const store = new office.OfficeStore(ws);
const created = store.writeDoc('2026-11-21 周会纪要', 'meeting', undefined, false);
check('write creates doc from template', created.created === true && fs.existsSync(created.file), created.file);
check('doc lands under office/docs', created.file.toLowerCase().startsWith(path.join(ws, 'office', 'docs').toLowerCase() + path.sep), created.file);
const docText = fs.readFileSync(created.file, 'utf8');
check('doc contains title heading', docText.startsWith('# 2026-11-21-周会纪要'), docText.split('\n')[0]);
const dupMsg = throws(() => store.writeDoc('2026-11-21 周会纪要', 'meeting', 'x', false));
check('write refuses silent overwrite', !!dupMsg && dupMsg.includes('文档已存在'), dupMsg || '(no throw)');
const over = store.writeDoc('2026-11-21 周会纪要', undefined, '# 覆盖后的正文\n', true);
check('overwrite keeps created=false', over.created === false, String(over.created));
const histDir = path.join(ws, 'office', 'docs', '.history');
check('overwrite keeps a copy in .history', fs.existsSync(histDir) && fs.readdirSync(histDir).length >= 1, histDir);
const appended = store.appendDoc('2026-11-21 周会纪要', '## 追加段\n内容', undefined);
check('append keeps old content', appended.created === false && fs.readFileSync(appended.file, 'utf8').includes('覆盖后的正文') && fs.readFileSync(appended.file, 'utf8').includes('## 追加段'), '');
const noAppend = throws(() => store.appendDoc('2026-11-21 周会纪要', '   ', undefined));
check('append rejects empty content', !!noAppend && noAppend.includes('content'), noAppend || '(no throw)');
const longDoc = store.writeDoc('长文档', undefined, '# 长文\n' + 'A'.repeat(1200), false);
const readPart = store.readDoc('长文档', 200);
check('read truncates to limit', readPart.truncated === true && readPart.text.length === 200, String(readPart.text.length));
check('read reports whole byte size', readPart.bytes > 1200 && readPart.bytes === fs.statSync(longDoc.file).size, String(readPart.bytes));
const readAll = store.readDoc('长文档');
check('read without truncation returns all', readAll.truncated === false && readAll.text.length > 1200, String(readAll.text.length));
const missMsg = throws(() => store.readDoc('不存在的文档'));
check('read missing doc gives hint', !!missMsg && missMsg.includes('文档不存在'), missMsg || '(no throw)');
const listed = store.listDocs();
check('list finds docs with title and size', listed.length === 2 && listed.every((d) => d.bytes > 0 && !!d.title), JSON.stringify(listed.map((d) => d.name + '/' + d.title)));
check('list sorts by updatedAt desc', listed[0].updatedAt >= listed[1].updatedAt, listed.map((d) => d.updatedAt).join(' , '));
const escape = store.docPath('../../../outside');
check('docPath cannot escape docs dir', escape.file.toLowerCase().startsWith(path.join(ws, 'office', 'docs').toLowerCase() + path.sep), escape.file);
check('docPath rejects unusable name', !!throws(() => store.docPath('   ')));

const t1 = store.addTodo({ title: '写周报', owner: '张三', due: '2026-11-20' });
check('add todo assigns t1', t1.id === 't1' && t1.status === 'todo', JSON.stringify(t1));
const t2 = store.addTodo({ title: '订会议室', due: '' });
check('add todo increments id', t2.id === 't2', t2.id);
check('todos persisted to json', fs.existsSync(store.todosFile) && JSON.parse(fs.readFileSync(store.todosFile, 'utf8')).items.length === 2, store.todosFile);
const badDue = throws(() => store.addTodo({ title: 'x', due: '2026/11/21' }));
check('add rejects bad due', !!badDue && badDue.includes('YYYY-MM-DD'), badDue || '(no throw)');
const upd = store.updateTodo('t1', { status: 'done', owner: '李四' });
check('update todo patches status', upd.status === 'done' && upd.owner === '李四', JSON.stringify(upd));
const badStatus = throws(() => store.updateTodo('t1', { status: 'finish' }));
check('update rejects unknown status', !!badStatus && badStatus.includes('todo / doing / done / blocked'), badStatus || '(no throw)');
const missId = throws(() => store.updateTodo('t99', { status: 'done' }));
check('update missing id gives hint', !!missId && missId.includes('没有 id 为 t99'), missId || '(no throw)');
const removed = store.removeTodo('t2');
check('remove todo returns item', removed.id === 't2' && store.listTodos().length === 1, JSON.stringify(removed));
const many = Array.from({ length: office.TODO_MAX_ITEMS }, (_, i) => ({ id: 'u' + i, title: 'x' + i, owner: '', due: '', status: 'todo', note: '', createdAt: '', updatedAt: '' }));
store.saveTodos(many);
const capMsg = throws(() => store.addTodo({ title: 'overflow' }));
check('todo cap enforced', !!capMsg && capMsg.includes(String(office.TODO_MAX_ITEMS)), capMsg || '(no throw)');
fs.writeFileSync(store.todosFile, '{broken', 'utf8');
check('broken todo json degrades to empty', store.listTodos().length === 0, '');
fs.rmSync(store.todosFile, { force: true });

// ---------------------------------------------------------------- 3) 工具层
section('3) tools');
const tipsStore = new GlobalTipsStore(path.join(tmp, 'tips.json'), () => []);
const wsTool = path.join(tmp, 'ws-tool');
fs.mkdirSync(wsTool, { recursive: true });
const exec = new ToolExecutor({ ...defaultSettings(), workspacePath: wsTool, allowShell: false, toolScene: 'office' }, new NativeBridge(), tipsStore);
const signal = new AbortController().signal;
const names = exec.catalog().map((t) => t.function.name);
check('catalog has office_doc', names.includes('office_doc'), String(names.length));
check('catalog has office_todo', names.includes('office_todo'), '');
const specs = new Map(exec.catalog().map((t) => [t.function.name, t.function]));
const docSpec = specs.get('office_doc');
check('office_doc schema lists 4 actions',
  JSON.stringify(docSpec.parameters.properties.action.enum) === JSON.stringify(['list', 'read', 'write', 'append']),
  JSON.stringify(docSpec.parameters.properties.action.enum));
check('office_doc schema lists kinds',
  JSON.stringify(docSpec.parameters.properties.kind.enum) === JSON.stringify(['meeting', 'weekly', 'mail', 'todo', 'general']),
  JSON.stringify(docSpec.parameters.properties.kind.enum));
check('office_doc requires action', JSON.stringify(docSpec.parameters.required) === JSON.stringify(['action']), JSON.stringify(docSpec.parameters.required));
const todoSpec = specs.get('office_todo');
check('office_todo schema lists 4 actions',
  JSON.stringify(todoSpec.parameters.properties.action.enum) === JSON.stringify(['list', 'add', 'update', 'remove']),
  JSON.stringify(todoSpec.parameters.properties.action.enum));
const sceneHint = scenes.getScene('office').toolHints.office_doc;
check('office scene enhances office_doc description',
  docSpec.description.includes('【办公协同') && docSpec.description.includes(sceneHint.slice(0, 12)),
  docSpec.description.slice(-60));
check('office scene enhances documented file tools',
  specs.get('read_file').description.includes('【办公协同'), specs.get('read_file').description.slice(-40));
check('office scene skips hinted-none tools', !specs.get('changed_backup').description.includes('【办公协同'), specs.get('changed_backup').description.slice(-40));

const rEmpty = await exec.execute('office_doc', '{"action":"list"}', signal);
check('tool list on empty dir explains next step', rEmpty.isError !== true && rEmpty.text.includes('还没有文档'), rEmpty.text.slice(0, 120));
const rWrite = await exec.execute('office_doc', JSON.stringify({ action: 'write', name: '通知草稿', kind: 'mail' }), signal);
check('tool write creates doc', rWrite.isError !== true && rWrite.text.includes('已创建文档'), rWrite.text.slice(0, 120));
check('tool write uses template', fs.readFileSync(path.join(wsTool, 'office', 'docs', '通知草稿.md'), 'utf8').includes('收件人'), '');
const rNoOver = await exec.execute('office_doc', JSON.stringify({ action: 'write', name: '通知草稿', content: '# x' }), signal);
check('tool write refuses overwrite without flag', rNoOver.isError === true && rNoOver.text.includes('overwrite=true'), rNoOver.text.slice(0, 160));
const rOver = await exec.execute('office_doc', JSON.stringify({ action: 'write', name: '通知草稿', content: '# 新正文\n', overwrite: true }), signal);
check('tool write accepts overwrite flag', rOver.isError !== true && rOver.text.includes('已覆盖文档') && rOver.text.includes('.history'), rOver.text.slice(0, 160));
const rAppend = await exec.execute('office_doc', JSON.stringify({ action: 'append', name: '通知草稿', content: '补充一句' }), signal);
check('tool append works', rAppend.isError !== true && rAppend.text.includes('已追加到'), rAppend.text.slice(0, 120));
const rRead = await exec.execute('office_doc', JSON.stringify({ action: 'read', name: '通知草稿' }), signal);
check('tool read returns body', rRead.isError !== true && rRead.text.includes('新正文') && rRead.text.includes('补充一句'), rRead.text.slice(0, 120));
const rBadKind = await exec.execute('office_doc', JSON.stringify({ action: 'write', name: 'x', kind: 'docx' }), signal);
check('tool rejects unknown kind', rBadKind.isError === true && rBadKind.text.includes('kind'), rBadKind.text.slice(0, 120));
const rBadAction = await exec.execute('office_doc', JSON.stringify({ action: 'delete', name: 'x' }), signal);
check('tool rejects unknown doc action', rBadAction.isError === true && rBadAction.text.includes('list / read / write / append'), rBadAction.text.slice(0, 120));
const rList = await exec.execute('office_doc', '{"action":"list"}', signal);
check('tool list shows doc entries', rList.isError !== true && rList.text.includes('通知草稿'), rList.text.slice(0, 160));

const rTodoAdd = await exec.execute('office_todo', JSON.stringify({ action: 'add', title: '整理周报', owner: '王五', due: '2026-11-30' }), signal);
check('tool add todo reports id', rTodoAdd.isError !== true && rTodoAdd.text.includes('[t1]') && rTodoAdd.text.includes('王五'), rTodoAdd.text.slice(0, 160));
const rTodoList = await exec.execute('office_todo', '{"action":"list"}', signal);
check('tool list todos shows item', rTodoList.isError !== true && rTodoList.text.includes('待办清单') && rTodoList.text.includes('整理周报'), rTodoList.text.slice(0, 160));
const rTodoUpd = await exec.execute('office_todo', JSON.stringify({ action: 'update', id: 't1', status: 'doing' }), signal);
check('tool update todo works', rTodoUpd.isError !== true && rTodoUpd.text.includes('已更新待办') && rTodoUpd.text.includes('进行中'), rTodoUpd.text.slice(0, 160));
const rTodoNoTitle = await exec.execute('office_todo', '{"action":"add"}', signal);
check('tool add todo needs title', rTodoNoTitle.isError === true && rTodoNoTitle.text.includes('title'), rTodoNoTitle.text.slice(0, 120));
const rTodoBadAction = await exec.execute('office_todo', '{"action":"cancel"}', signal);
check('tool rejects unknown todo action', rTodoBadAction.isError === true && rTodoBadAction.text.includes('list / add / update / remove'), rTodoBadAction.text.slice(0, 120));
const rTodoDel = await exec.execute('office_todo', JSON.stringify({ action: 'remove', id: 't1' }), signal);
check('tool remove todo works', rTodoDel.isError !== true && rTodoDel.text.includes('已删除待办'), rTodoDel.text.slice(0, 120));

// ---------------------------------------------------------------- 4) 场景与产物接线
section('4) scene + artifacts');
const officeScene = scenes.getScene('office');
check('office scene exists', officeScene.id === 'office' && officeScene.label === '办公协同', officeScene.label);
check('office scene is 8th id', scenes.SCENE_IDS[6] === 'office', scenes.SCENE_IDS.join(','));
check('office scene allows sub sessions', officeScene.subSessions === true, '');
const guide = scenes.sceneGuideBlock('office');
check('guide names the scene', guide.includes('## 当前工具场景：办公协同'), guide.split('\n')[0]);
check('guide lists both office tools', guide.includes('office_doc') && guide.includes('office_todo'), '');
check('guide carries rules and pitfalls', guide.includes('操作要点') && guide.includes('常见失效') && guide.includes('不擅自发送'), '');
check('enhanceToolDescription appends hint', scenes.enhanceToolDescription('office', 'office_todo', '基础描述').startsWith('基础描述') && scenes.enhanceToolDescription('office', 'office_todo', '基础描述').includes('【办公协同'), scenes.enhanceToolDescription('office', 'office_todo', '基础描述'));

const officeJs = path.join(root, 'dist', 'server', 'office.js');
check('office.js built', fs.existsSync(officeJs), officeJs);
const toolsJs = fs.readFileSync(path.join(root, 'dist', 'server', 'tools.js'), 'utf8');
check('tools.js registers office_doc', (toolsJs.match(/office_doc/g) || []).length >= 3, String((toolsJs.match(/office_doc/g) || []).length));
check('tools.js registers office_todo', (toolsJs.match(/office_todo/g) || []).length >= 2, String((toolsJs.match(/office_todo/g) || []).length));
check('tools.js imports OfficeStore', toolsJs.includes('office_js_1') || toolsJs.includes('OfficeStore'), '');
const scenesJs = fs.readFileSync(path.join(root, 'dist', 'shared', 'scenes.js'), 'utf8');
check('scenes.js contains office scene', scenesJs.includes("'office'") && scenesJs.includes('办公协同'), '');

// ---------------------------------------------------------------- 汇总
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\nSELFCHECK ' + JSON.stringify({ total, passed, failed: failures.length }));
if (failures.length) {
  console.log('FAILURES:');
  for (const f of failures) console.log('  - ' + f);
  process.exitCode = 1;
} else {
  console.log('OK ' + passed + ' / ' + total);
}
