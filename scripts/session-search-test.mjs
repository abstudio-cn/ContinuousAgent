// 回归测试：历史对话快速搜索（SessionStore.search + /api/sessions/search + search_sessions 工具 + 界面接线）
//   npm run build && node scripts/session-search-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../dist/server/sessions.js';
import { ToolExecutor, buildToolCatalog } from '../dist/server/tools.js';
import { NativeBridge } from '../dist/server/native.js';
import { GlobalTipsStore } from '../dist/server/tips.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-search-'));

const results = [];
let failed = 0;
function check(name, cond, extra) {
  results.push(!!cond);
  if (cond) return;
  failed++;
  console.log('FAIL ' + name + (extra !== undefined ? '\n     ' + String(extra).replace(/\n/g, '\n     ') : ''));
}

const settings = {
  apiBaseUrl: '', apiKey: '', model: '', reasoningEffort: 'auto', temperature: 0, maxOutputTokens: 1024,
  workspacePath: workspace,
  gameRecordFileName: 'work_state.md', gameNotesFileName: 'work_notes.md', gameSavePath: '',
  allowShell: false, shellTimeoutMs: 20000, allowLaunch: false,
  allowPathRequests: true, extraWritePaths: '',
  continuousMode: false, continueDelayMs: 500, continuePrompt: '', maxTurns: 1, historyMaxMessages: 24, clickDelayMs: 0,
  sendScreenshots: false, screenshotBurnAfterRead: true, maxScreenshotWidth: 800, ocrLanguage: 'zh-Hans',
  ttsEnabled: false, ttsEngine: 'Browser', ttsVoice: '', ttsRate: 0, ttsVolume: 0.5,
  cloudTtsBaseUrl: '', cloudTtsApiKey: '', cloudTtsModel: 'tts-1', cloudTtsVoice: 'alloy',
  ttsQueueMode: 'latest', ttsQueueLimit: 2,
  changedBackupEnabled: false, strictReadMode: false, pluginsEnabled: false,
};

// ---------------------------------------------------------------- 1) 源码 / 界面接线
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const sessionsSrc = read('src/server/sessions.ts');
  const indexSrc = read('src/server/index.ts');
  const toolsSrc = read('src/server/tools.ts');
  const clientSrc = read('src/client/main.ts');
  const html = read('public/index.html');
  const css = read('public/styles.css');
  const typesSrc = read('src/shared/types.ts');

  check('1.1 sessions.ts 有 search 方法', sessionsSrc.includes('  search(query: string, opts: SearchOptions = {}): SessionSearchReport {'));
  check('1.2 检索用只读读盘函数', sessionsSrc.includes('private readTextIfExists(') && !/search\([\s\S]{0,4000}?ensureFiles\(/.test(sessionsSrc));
  check('1.3 类型定义齐全', ['SessionSearchReport', 'SessionSearchGroup', 'SessionSearchHit', 'SessionSearchScope'].every((t) => typesSrc.includes(t)));
  check('1.4 检索路由存在', indexSrc.includes("pathname === '/api/sessions/search'"));
  check('1.5 路由对空 q 回 400', /search'\) \{[\s\S]{0,400}json\(res, 400/.test(indexSrc));
  check('1.6 工具已注册到 switch', toolsSrc.includes("case 'search_sessions': return this.searchSessionsTool(args);"));
  check('1.7 工具已进清单', toolsSrc.includes("tool('search_sessions'"));
  check('1.8 有注入接缝', toolsSrc.includes('setSessionSearcher('));
  check('1.9 index 注入 searcher', indexSrc.includes('tools.setSessionSearcher('));
  check('1.10 界面有搜索框与结果容器', html.includes('id="sessionSearch"') && html.includes('id="searchResults"'));
  check('1.11 有范围选择', html.includes('id="searchScope"'));
  check('1.12 客户端有检索逻辑', ['function renderSearchResults', 'async function runSearch', 'function highlightSnippet', 'function jumpToHit'].every((f) => clientSrc.includes(f)));
  check('1.13 客户端按序号丢弃过期响应', clientSrc.includes('if (seq !== searchSeq) return;'));
  check('1.14 高亮用文本节点拼接（不拼 HTML）', clientSrc.includes("box.appendChild(el('mark', '', snippet.slice(start, end)));"));
  check('1.15 点击跳转后闪烁定位', clientSrc.includes("node.classList.add('hit-flash')"));
  // 过渡态：改了代码但服务端没重启时该路由是 404，必须给出可理解的提示而不是裸 404
  check('1.15b 404 兜底有明确提示', clientSrc.includes('历史搜索要重启服务后才可用'));
  check('1.15c 404 兜底按状态码识别', /HTTP 404/.test(clientSrc));
  check('1.16 CSS 有高亮与闪烁', css.includes('.search-snippet mark') && css.includes('.item.hit-flash'));
}

// ---------------------------------------------------------------- 2) 纯函数 / 存储层：种数据
const store = new SessionStore(path.join(workspace, '_sessions'), () => settings);
const now = Date.now();
const A = store.create('构建排查记录');
const B = store.create('部署脚本整理');
const C = store.create('闲聊会话');
store.rename(A.id, '构建排查记录');
store.rename(B.id, '部署脚本整理');
store.rename(C.id, '闲聊会话');

function seed(id, items) {
  const dir = path.join(workspace, '_sessions', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify(items), 'utf8');
}
seed(A.id, [
  { id: 'a1', kind: 'user', text: '帮我看看 npm run build 为什么失败', time: '10:00:00' },
  { id: 'a2', kind: 'assistant', text: '构建失败的原因是 tsconfig 的 strict 与工具链冲突。', time: '10:00:05' },
  { id: 'a3', kind: 'tool', title: 'exec_command', text: 'npm run build', detail: 'error TS2345: Argument of type number', time: '10:00:09' },
  { id: 'a4', kind: 'thinking', text: '先确认构建失败的位置', time: '10:00:06' },
]);
seed(B.id, [
  { id: 'b1', kind: 'user', text: '部署脚本怎么写比较好', time: '09:00:00' },
  { id: 'b2', kind: 'assistant', text: '部署建议先构建再启动，注意端口占用。', time: '09:00:03' },
]);
seed(C.id, [
  { id: 'c1', kind: 'user', text: '今天天气不错，随便聊聊', time: '08:00:00' },
]);
fs.writeFileSync(store.recordPath(A.id), '## 任务目标\n修复构建失败\n\n## 任务计划\n- [x] P1 定位\n', 'utf8');
fs.writeFileSync(store.notesPath(B.id), '# 笔记\n部署前必须先构建。\n', 'utf8');

// ---------------------------------------------------------------- 3) search() 核心语义
{
  const r = store.search('构建 失败');
  check('3.1 中文多词 AND 命中', r.groups.length >= 1 && r.totalHits >= 1, JSON.stringify(r));
  const aGroup = r.groups.find((g) => g.sessionId === A.id);
  check('3.2 命中会话 A', !!aGroup, JSON.stringify(r.groups.map((g) => g.title)));
  check('3.3 只返回同时含两词的条目', !!aGroup && aGroup.hits.every((h) => /构建/.test(h.snippet) && /失败/.test(h.snippet)), JSON.stringify(aGroup?.hits));
  check('3.4 片段带省略号/已裁剪', !!aGroup && aGroup.hits[0].snippet.length <= 130, aGroup?.hits[0]?.snippet);
  check('3.5 关键词已小写化记录', JSON.stringify(r.terms) === '["构建","失败"]', JSON.stringify(r.terms));

  const none = store.search('构建 绝不存在的词zzz');
  check('3.6 AND：缺一个词即不命中', none.totalHits === 0 && none.groups.length === 0, JSON.stringify(none));

  const empty = store.search('   ');
  check('3.7 空查询直接返回空', empty.terms.length === 0 && empty.groups.length === 0 && empty.scanned === 0);

  const caseR = store.search('TS2345', { scope: 'all' });
  check('3.8 英文大小写不敏感（all）', caseR.totalHits >= 1, JSON.stringify(caseR));
  const caseChat = store.search('TS2345');
  check('3.9 chat 范围不含工具产物', caseChat.totalHits === 0, JSON.stringify(caseChat));
  const toolAll = store.search('ts2345', { scope: 'all' });
  check('3.10 all 范围命中工具卡片', toolAll.groups.some((g) => g.hits.some((h) => h.kind === 'tool')), JSON.stringify(toolAll.groups.map((g) => g.hits.map((h) => h.kind))));
  const thinkAll = store.search('确认构建失败的位置', { scope: 'all' });
  check('3.11 all 范围也能搜到 thinking', thinkAll.groups.some((g) => g.hits.some((h) => h.kind === 'thinking')), JSON.stringify(thinkAll.groups.map((g) => g.hits.map((h) => h.kind))));

  const recR = store.search('任务目标 修复', { scope: 'all' });
  check('3.12 all 范围命中工作记录', recR.groups.some((g) => g.hits.some((h) => h.kind === 'record')), JSON.stringify(recR.groups.map((g) => g.hits.map((h) => h.kind))));
  const notesR = store.search('部署前必须先构建', { scope: 'all' });
  check('3.13 all 范围命中工作笔记', notesR.groups.some((g) => g.hits.some((h) => h.kind === 'notes')), JSON.stringify(notesR.groups.map((g) => g.hits.map((h) => h.kind))));

  const titleR = store.search('闲聊会话');
  check('3.14 命中会话标题', titleR.groups.some((g) => g.hits.some((h) => h.kind === 'session-title')), JSON.stringify(titleR.groups.map((g) => g.hits.map((h) => h.kind))));

  const many = store.search('构建');
  check('3.15 相关度排序：命中词多者优先', many.groups.length >= 2 && many.groups[0].score >= many.groups[1].score, JSON.stringify(many.groups.map((g) => ({ s: g.score, n: g.hitCount }))));

  const capped = store.search('构建', { maxGroups: 1, maxPerSession: 1 });
  check('3.16 maxPerSession 生效', capped.groups.every((g) => g.hits.length <= 1), JSON.stringify(capped.groups.map((g) => g.hits.length)));
  check('3.17 maxGroups 生效且标记截断', capped.groups.length <= 1 && capped.truncated === true, JSON.stringify({ n: capped.groups.length, t: capped.truncated }));
  check('3.18 hitCount 统计真实命中数（可大于片段数）', capped.groups.length === 0 || capped.groups[0].hitCount >= capped.groups[0].hits.length, JSON.stringify(capped.groups[0]));

  // 只读校验：检索前后会话目录与文件完全不变
  const snap = (dir) => {
    const out = [];
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) { out.push('D:' + full); walk(full); }
        else { const st = fs.statSync(full); out.push('F:' + full + ':' + st.size + ':' + st.mtimeMs); }
      }
    };
    walk(dir);
    return out.sort().join('|');
  };
  const before = snap(path.join(workspace, '_sessions'));
  store.search('构建', { scope: 'all' });
  store.search('部署', { scope: 'all' });
  const after = snap(path.join(workspace, '_sessions'));
  check('3.19 检索纯只读（目录与文件零变化）', before === after, before.slice(0, 200));

  // 坏 timeline.json 不拖垮其它会话
  const badDir = path.join(workspace, '_sessions', C.id);
  const goodC = fs.readFileSync(path.join(badDir, 'timeline.json'), 'utf8');
  fs.writeFileSync(path.join(badDir, 'timeline.json'), '{ 不是合法 JSON', 'utf8');
  const broken = store.search('构建');
  check('3.20 坏时间线不影响其它会话', broken.groups.some((g) => g.sessionId === A.id), JSON.stringify(broken.groups.map((g) => g.title)));
  fs.writeFileSync(path.join(badDir, 'timeline.json'), goodC, 'utf8');
}

// ---------------------------------------------------------------- 4) 工具层 search_sessions
const tools = new ToolExecutor(settings, new NativeBridge(), new GlobalTipsStore(path.join(workspace, 'tips.json')));
const ac = new AbortController();
const call = async (name, args) => tools.execute(name, JSON.stringify(args), ac.signal);
{
  const catalog = buildToolCatalog();
  const spec = catalog.find((s) => s.function.name === 'search_sessions');
  check('4.1 清单含 search_sessions', !!spec);
  check('4.2 必填只有 query', JSON.stringify(spec?.function.parameters?.required) === '["query"]', JSON.stringify(spec?.function.parameters?.required));
  check('4.3 scope 枚举 chat|all', JSON.stringify(spec?.function.parameters?.properties?.scope?.enum) === '["chat","all"]', JSON.stringify(spec?.function.parameters?.properties?.scope));
  check('4.4 描述强调只读', /只读/.test(spec?.function?.description || ''), spec?.function?.description);

  const noHook = await call('search_sessions', { query: '构建' });
  check('4.5 未注入时明确报错', noHook.isError === true && /不支持历史检索/.test(noHook.text), noHook.text);

  tools.setSessionSearcher((q, opts) => store.search(q, opts));
  const hit = await call('search_sessions', { query: '构建 失败' });
  check('4.6 注入后命中并给出分组文案', !hit.isError && /构建排查记录/.test(hit.text), hit.text.slice(0, 200));
  check('4.7 输出含命中片段', /tsconfig|构建失败/.test(hit.text), hit.text.slice(0, 300));
  check('4.8 display 是分组数概述', /历史检索 \d+ 个会话/.test(hit.display || ''), hit.display);

  const miss = await call('search_sessions', { query: '绝对不存在zzz' });
  check('4.9 无命中给下一步建议', !miss.isError && /没有历史会话命中/.test(miss.text), miss.text.slice(0, 160));

  const emptyQ = await call('search_sessions', { query: '  ' });
  check('4.10 空 query 报错', emptyQ.isError === true && /不能为空/.test(emptyQ.text), emptyQ.text);

  const all = await call('search_sessions', { query: 'ts2345', scope: 'all' });
  check('4.11 scope=all 走透传', !all.isError && /构建排查记录/.test(all.text), all.text.slice(0, 200));

  const limited = await call('search_sessions', { query: '构建', limit: 1 });
  check('4.12 limit 生效', !limited.isError && /命中 1 个会话/.test(limited.text), limited.text.slice(0, 120));
  check('4.13 结尾声明只读', !limited.isError && /只读检索，未改动任何会话/.test(limited.text), limited.text.slice(-160));
}

// ---------------------------------------------------------------- 5) HTTP 路由（隔离实例，用上面的临时数据）
let port = 7891 + Math.floor(Math.random() * 60);
async function startServer() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const proc = spawn(process.execPath, ['dist/server/index.js'], {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: path.join(workspace, 'data') },
    });
    let err = '';
    proc.stderr.on('data', (b) => { err += b.toString(); });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      if (proc.exitCode !== null) break;
      try {
        const r = await fetch(base + '/api/state', { signal: AbortSignal.timeout(1200) });
        if (r.ok) return { proc, base };
      } catch { /* 还没起来 */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    try { proc.kill(); } catch { /* noop */ }
    if (err) console.log('     [srv stderr] ' + err.slice(0, 300));
    port += 1;
  }
  throw new Error('隔离实例启动失败');
}

let srv = null;
try {
  srv = await startServer();
  const { base } = srv;
  // 用真实路由建会话 + 造时间线（走服务端自己的存储，确保目录结构一致）
  const mk = async (title) => {
    const r = await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) });
    return (await r.json()).session;
  };
  const s1 = await mk('路由会话甲');
  const dataDir = path.join(workspace, 'data', 'sessions', s1.id);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'timeline.json'), JSON.stringify([
    { id: 'x1', kind: 'user', text: '网络超时排查怎么做', time: '11:11:11' },
    { id: 'x2', kind: 'assistant', text: '网络超时先看 DNS 与代理配置。', time: '11:11:12' },
  ]), 'utf8');

  const ok = await fetch(base + '/api/sessions/search?q=' + encodeURIComponent('网络 超时'));
  const okJson = await ok.json();
  check('5.1 正常查询 200 且 ok', ok.status === 200 && okJson.ok === true, JSON.stringify(okJson).slice(0, 200));
  check('5.2 命中新建会话', okJson.groups.some((g) => g.title === '路由会话甲'), JSON.stringify(okJson.groups?.map((g) => g.title)));
  check('5.3 返回结构完整', ['query', 'terms', 'scope', 'scanned', 'totalHits', 'groups', 'truncated'].every((k) => k in okJson), Object.keys(okJson).join(','));

  const bad = await fetch(base + '/api/sessions/search?q=');
  const badJson = await bad.json();
  check('5.4 空 q 回 400 并给用法', bad.status === 400 && /q/.test(badJson.error || ''), bad.status + ' ' + JSON.stringify(badJson));

  const none = await fetch(base + '/api/sessions/search?q=' + encodeURIComponent('绝对不存在zzz'));
  check('5.5 无命中 200 空结果', none.status === 200 && (await none.json()).groups.length === 0);

  // 「网络」在种子里命中同一会话的 2 条消息 → per=1 必然截断，能真正验到 max/per 与截断标记
  const scoped = await fetch(base + '/api/sessions/search?q=' + encodeURIComponent('网络') + '&max=1&per=1');
  const scopedJson = await scoped.json();
  check('5.6 max/per 参数生效',
    scopedJson.groups.length === 1 && scopedJson.groups[0].hits.length === 1,
    JSON.stringify({ g: scopedJson.groups.length, h: scopedJson.groups[0]?.hits.length }));
  check('5.6b 命中数如实统计（大于片段数）',
    (scopedJson.groups[0]?.hitCount || 0) > (scopedJson.groups[0]?.hits.length || 0),
    JSON.stringify({ hitCount: scopedJson.groups[0]?.hitCount, hits: scopedJson.groups[0]?.hits.length }));
  check('5.7 per 截断透出 truncated', scopedJson.truncated === true, JSON.stringify({ t: scopedJson.truncated }));

  const allScope = await fetch(base + '/api/sessions/search?q=' + encodeURIComponent('网络') + '&scope=all');
  check('5.8 scope=all 合法', allScope.status === 200 && (await allScope.json()).scope === 'all');

  // 只读：检索前后数据目录快照一致
  const snapDir = (dir) => {
    const out = [];
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) { out.push('D:' + full); walk(full); }
        else { const st = fs.statSync(full); out.push('F:' + full + ':' + st.size + ':' + st.mtimeMs); }
      }
    };
    walk(dir);
    return out.sort().join('|');
  };
  const beforeHttp = snapDir(path.join(workspace, 'data', 'sessions'));
  await fetch(base + '/api/sessions/search?q=' + encodeURIComponent('网络') + '&scope=all');
  await fetch(base + '/api/sessions/search?q=' + encodeURIComponent('构建') + '&scope=all');
  const afterHttp = snapDir(path.join(workspace, 'data', 'sessions'));
  check('5.9 HTTP 检索不写盘', beforeHttp === afterHttp, beforeHttp.slice(0, 160));
} catch (e) {
  check('5.x 隔离实例用例执行', false, e instanceof Error ? e.message : String(e));
} finally {
  if (srv) {
    try { srv.proc.kill(); } catch { /* noop */ }
    await new Promise((r) => setTimeout(r, 500));
  }
}

console.log('\n' + (failed === 0 ? 'OK' : 'FAIL') + ': ' + (results.length - failed) + '/' + results.length + ' 项通过');
console.log('临时目录: ' + workspace);
process.exit(failed === 0 ? 0 : 1);
