/**
 * 多模型设置与对话框切换 回归测试。
 *
 * 用法：npm run build && node scripts/multi-model-test.mjs
 *
 * 覆盖：
 *  1) 单元：默认值、mergeSettings 校验（丢空条目 / 补 id / 去重 / 密钥沿用 / 上限 / activeModelId 回落）
 *  2) 单元：resolveModelSettings 覆盖解析、activeModelInfo
 *  3) 接线：服务端与客户端产物里确实接上了（路由、逐轮解析、下拉、设置分区）
 *  4) 端到端（隔离数据目录 + 隔离端口 + 本地 SSE mock）：
 *     a. 配两套模型 → /api/state 下发的条目里没有 apiKey，只有 hasApiKey
 *     b. 选中 m1 跑一轮 → mock 收到的请求体 model=model-one、Authorization=Bearer key-one
 *     c. mock 在第一轮响应前把当前模型切成 m2 → **同一轮循环的下一轮**请求体变 model-two，
 *        且 m2 没配密钥 → 回落全局密钥（证明「切换后下一轮生效、不打断当前轮」）
 *     d. 选一个不存在的 id → activeModelId 回落空 → 回到全局模型与全局密钥
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const fails = [];
function ok(cond, name, detail = '') {
  if (cond) {
    pass++;
    return true;
  }
  fails.push(name + (detail ? ' → ' + detail : ''));
  return false;
}
function eq(actual, expected, name) {
  return ok(actual === expected, name, '实际=' + JSON.stringify(actual) + ' 期待=' + JSON.stringify(expected));
}

// ---------------------------------------------------------------- 1) 设置层单元
console.log('== 1) 单元：默认值与 mergeSettings 校验 ==');
const settingsMod = await import(pathToFileURL(path.join(ROOT, 'dist/server/settings.js')).href);
const { defaultSettings, mergeSettings, resolveModelSettings, activeModelInfo, MAX_MODEL_PROFILES } = settingsMod;

const def = defaultSettings();
eq(Array.isArray(def.modelProfiles) && def.modelProfiles.length, 0, '1.1 默认没有多模型');
eq(def.activeModelId, '', '1.2 默认不启用多模型');
eq(MAX_MODEL_PROFILES, 12, '1.3 上限 12 套');

{
  const m = mergeSettings(def, { modelProfiles: [{ model: 'a-model' }] });
  eq(m.modelProfiles.length, 1, '1.4 单条配置被接受');
  eq(m.modelProfiles[0].id, 'm1', '1.5 缺 id 时自动补 m1');
  eq(m.modelProfiles[0].name, 'a-model', '1.6 缺名称时回退模型名');
  eq(m.modelProfiles[0].apiBaseUrl, '', '1.7 缺地址时留空（表示沿用全局）');
  eq(m.modelProfiles[0].apiKey, '', '1.8 缺密钥时为空');
}
{
  const m = mergeSettings(def, { modelProfiles: [{ model: '' }, { model: '  ' }, { name: '只有名字' }] });
  eq(m.modelProfiles.length, 0, '1.9 没有模型名的条目全部丢弃');
}
{
  const m = mergeSettings(def, { modelProfiles: [{ id: 'x', model: 'a' }, { id: 'x', model: 'b' }] });
  eq(m.modelProfiles.length, 2, '1.10 重复 id 的条目仍保留');
  eq(m.modelProfiles[0].id, 'x', '1.11 第一条保留原 id');
  ok(m.modelProfiles[1].id !== 'x', '1.12 第二条被换成新 id', m.modelProfiles[1].id);
}
{
  const m = mergeSettings(def, {
    modelProfiles: [{ id: 'm1', model: 'a' }, { id: 'bad id!', model: 'b' }],
  });
  eq(m.modelProfiles[1].id.indexOf(' '), -1, '1.13 非法 id 被替换成安全 id');
}
{
  const base = mergeSettings(def, { modelProfiles: [{ id: 'm1', name: '快', model: 'a', apiKey: 'sk-secret' }] });
  eq(base.modelProfiles[0].apiKey, 'sk-secret', '1.14 首次可写入密钥');
  const patched = mergeSettings(base, { modelProfiles: [{ id: 'm1', name: '改名后', model: 'a' }] });
  eq(patched.modelProfiles[0].name, '改名后', '1.15 改名生效');
  eq(patched.modelProfiles[0].apiKey, 'sk-secret', '1.16 补丁没带密钥时沿用旧密钥');
  const cleared = mergeSettings(patched, { modelProfiles: [{ id: 'm1', model: 'a', apiKey: '' }] });
  eq(cleared.modelProfiles[0].apiKey, '', '1.17 显式给空串才清空密钥');
}
{
  const many = Array.from({ length: 15 }, (_, i) => ({ model: 'model-' + i }));
  const m = mergeSettings(def, { modelProfiles: many });
  eq(m.modelProfiles.length, MAX_MODEL_PROFILES, '1.18 超出上限按 12 条截断');
}
{
  const base = mergeSettings(def, { modelProfiles: [{ id: 'm1', model: 'a' }, { id: 'm2', model: 'b' }] });
  eq(mergeSettings(base, { activeModelId: 'm2' }).activeModelId, 'm2', '1.19 命中列表的 id 被采纳');
  eq(mergeSettings(base, { activeModelId: '不存在' }).activeModelId, '', '1.20 不存在的 id 回落为空');
  const onlyOne = mergeSettings(base, { modelProfiles: [{ id: 'm1', model: 'a' }], activeModelId: 'm2' });
  eq(onlyOne.activeModelId, '', '1.21 删掉被选中的配置后回落为空');
}

// ---------------------------------------------------------------- 2) 生效解析
{
  // 行内价格字段：这是「在多模型设置里填价格、保存后信息丢失」的回归锚点
  const base = mergeSettings(def, {
    apiBaseUrl: 'https://global.example/v1',
    priceCacheHit: 0.04,
    priceInput: 2,
    priceOutput: 8,
    priceCurrency: '¥',
    modelProfiles: [
      { id: 'm1', name: '一', model: 'one', priceCacheHit: 0.11, priceInput: 1.5, priceOutput: 6.5, priceCurrency: 'US$' },
    ],
  });
  const p = base.modelProfiles[0];
  eq(p.priceCacheHit, 0.11, '1.22 行内缓存命中单价被保留');
  eq(p.priceInput, 1.5, '1.23 行内未命中单价被保留');
  eq(p.priceOutput, 6.5, '1.24 行内输出单价被保留');
  eq(p.priceCurrency, 'US$', '1.25 行内货币符号被保留');

  const r = resolveModelSettings({ ...base, activeModelId: 'm1' });
  eq(r.priceCacheHit, 0.11, '1.26 生效设置用行内缓存命中单价');
  eq(r.priceInput, 1.5, '1.27 生效设置用行内未命中单价');
  eq(r.priceOutput, 6.5, '1.28 生效设置用行内输出单价');
  eq(r.priceCurrency, 'US$', '1.29 生效设置用行内货币符号');

  const cleared = mergeSettings(base, { modelProfiles: [{ id: 'm1', name: '一', model: 'one' }] });
  const r2 = resolveModelSettings({ ...cleared, activeModelId: 'm1' });
  eq(r2.priceInput, 2, '1.30 行内留空回落到全局未命中单价');
  eq(r2.priceCurrency, '¥', '1.31 行内留空回落到全局货币符号');
  ok(cleared.modelProfiles[0].priceInput === undefined, '1.32 行内清空后不再残留价格键', String(cleared.modelProfiles[0].priceInput));

  const bad = mergeSettings(def, {
    modelProfiles: [{ id: 'm1', model: 'one', priceInput: -5, priceOutput: 999999, priceCurrency: '   ' }],
  });
  eq(bad.modelProfiles[0].priceInput, 0, '1.33 负单价被夹到 0');
  eq(bad.modelProfiles[0].priceOutput, 10000, '1.34 超上限单价被夹到 10000');
  ok(bad.modelProfiles[0].priceCurrency === undefined, '1.35 空货币符号不写入');
}

console.log('== 2) 单元：resolveModelSettings / activeModelInfo ==');
eq(resolveModelSettings(def), def, '2.1 未启用多模型时原样返回（同一引用）');
{
  const s = mergeSettings(def, {
    apiBaseUrl: 'https://global.example/v1',
    apiKey: 'sk-global',
    model: 'global-model',
    modelProfiles: [
      { id: 'm1', name: '快', model: 'model-one', apiBaseUrl: 'https://one.example/v1', apiKey: 'key-one' },
      { id: 'm2', name: '深', model: 'model-two', apiBaseUrl: '', apiKey: '' },
    ],
    activeModelId: 'm1',
  });
  const r1 = resolveModelSettings(s);
  eq(r1.model, 'model-one', '2.2 选中 m1 用它的模型名');
  eq(r1.apiBaseUrl, 'https://one.example/v1', '2.3 选中 m1 用它的地址');
  eq(r1.apiKey, 'key-one', '2.4 选中 m1 用它的密钥');
  eq(s.model, 'global-model', '2.5 解析不修改原设置对象');

  const r2 = resolveModelSettings({ ...s, activeModelId: 'm2' });
  eq(r2.model, 'model-two', '2.6 选中 m2 用它的模型名');
  eq(r2.apiBaseUrl, 'https://global.example/v1', '2.7 配置没写地址时回落全局地址');
  eq(r2.apiKey, 'sk-global', '2.8 配置没写密钥时回落全局密钥');

  eq(resolveModelSettings({ ...s, activeModelId: 'ghost' }).model, 'global-model', '2.9 id 不命中时用全局模型');

  const info = activeModelInfo(s);
  eq(info.id, 'm1', '2.10 activeModelInfo 给出 id');
  eq(info.name, '快', '2.11 activeModelInfo 给出显示名');
  eq(info.model, 'model-one', '2.12 activeModelInfo 给出模型名');
  eq(info.hasApiKey, true, '2.13 activeModelInfo 标记有密钥');
  eq(activeModelInfo({ ...s, activeModelId: 'm2' }).hasApiKey, true, '2.14 配置无密钥但全局有也算可用');
  eq(activeModelInfo({ ...def, apiKey: '' }).hasApiKey, false, '2.15 全局与配置都没密钥时标记为无');
}

// ---------------------------------------------------------------- 3) 产物接线
console.log('== 3) 接线：服务端 / 客户端产物 ==');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const serverJs = read('dist/server/index.js');
const agentJs = read('dist/server/agent.js');
const settingsJs = read('dist/server/settings.js');
const clientJs = read('dist/public/client/main.js');
const typesSrc = read('src/shared/types.ts');
const htmlSrc = read('public/index.html');
const count = (s, sub) => s.split(sub).length - 1;

// 行内价格字段接线（「填了价格保存后丢失」的回归锚点）：控件在「读行」「建行」两处各出现一次
eq(count(clientJs, 'model-price-hit'), 2, '3.0a 客户端行内价格控件（缓存命中）接线两处');
eq(count(clientJs, 'model-price-input'), 2, '3.0b 客户端行内价格控件（未命中）接线两处');
eq(count(clientJs, 'model-price-output'), 2, '3.0c 客户端行内价格控件（输出）接线两处');
eq(count(clientJs, 'model-currency'), 2, '3.0d 客户端行内货币符号接线两处');
ok(count(clientJs, 'priceInput:') >= 1 && count(clientJs, 'priceOutput:') >= 1, '3.0e 客户端提交体带价格字段', String(count(clientJs, 'priceInput:')));
ok(settingsJs.includes('priceCacheHit') && settingsJs.includes('priceCurrency'), '3.0f 服务端校验层认得价格字段');


ok(typesSrc.includes('modelProfiles: ModelProfile[]'), '3.1 types 声明 modelProfiles');
ok(typesSrc.includes('activeModelId: string'), '3.2 types 声明 activeModelId');
ok(typesSrc.includes('hasApiKey: boolean'), '3.3 types 声明 hasApiKey');
ok(settingsJs.includes('resolveModelSettings'), '3.4 设置层导出 resolveModelSettings');
ok(settingsJs.includes('sanitizeModelProfiles'), '3.5 设置层含多模型校验');
ok(serverJs.includes("'/api/model/select'"), '3.6 服务端有切换路由');
// 3.7：语义断言——publicSettings 对每条模型配置都「取 apiKey.trim() 的布尔」下发。
// 不绑定局部变量名（多模型支持逐项覆盖后这里改成了解构写法 `({ apiKey, ...rest })`）。
ok(
  /hasApiKey:\s*!![\w.]*apiKey\.trim\(\)/.test(serverJs),
  '3.7 下发时逐条剥离模型密钥',
  '命中 ' + (serverJs.match(/hasApiKey:\s*!![\w.]*apiKey\.trim\(\)/g) || []).length + ' 处',
);
ok(
  /modelProfiles\.map\(\(\{\s*apiKey,\s*\.\.\.rest\s*\}\)/.test(serverJs),
  '3.7b 下发时逐条剔除 apiKey 字段（解构丢弃）',
);
ok(count(serverJs, 'modelProfiles') >= 2, '3.8 服务端读写 modelProfiles', String(count(serverJs, 'modelProfiles')));
ok(agentJs.includes('resolveModelSettings'), '3.9 agent 接入了生效解析');
ok(
  agentJs.replace(/\s+/g, ' ').includes('const turnSettings = resolveModelSettings(') &&
    agentJs.replace(/\s+/g, ' ').includes('this.deps.getModelId'),
  '3.10 生效解析在每轮循环内（下一轮生效；含会话级模型覆写）',
);
ok(clientJs.includes('renderModelSelect'), '3.11 客户端有下拉渲染');
ok(clientJs.includes('renderModelSection'), '3.12 客户端有设置面板分区');
ok(clientJs.includes("'/api/model/select'"), '3.13 客户端切换走新路由');
ok(clientJs.includes('collectModelProfiles'), '3.14 客户端会收集多模型编辑');
ok(htmlSrc.includes('id="modelSelect"'), '3.15 页面有模型下拉');
ok(htmlSrc.includes('class="ctl hidden" id="modelCtl"'), '3.16 下拉默认隐藏（无配置时不显示）');
ok(clientJs.includes('已切换本对话的模型'), '3.17 切换后有反馈文案（会话级）');
ok(clientJs.includes('下一轮生效'), '3.18 提示切换在下一轮生效');

// 折叠态（简要行）接线：保存后行变成「名称 / 模型名 / 思考强度 + 修改·删除」
const cssSrc = read('public/styles.css');
ok(count(clientJs, 'renderModelSummary') >= 2, '3.19 客户端有折叠行渲染函数（定义 + 调用）', String(count(clientJs, 'renderModelSummary')));
ok(clientJs.includes('model-row-collapsed') && clientJs.includes('model-row-editing'), '3.20 折叠/编辑两态类名接线');
ok(count(clientJs, 'saveModelRow') >= 2, '3.21 「保存」按钮绑定的保存函数接线', String(count(clientJs, 'saveModelRow')));
ok(
  clientJs.includes("if (!row.querySelector('.model-row-fields'))"),
  '3.22 折叠行不参与草稿收集（否则保存会清空未编辑的行）',
);
ok(clientJs.includes('思考强度') && clientJs.includes('已保存：'), '3.23 折叠行展示思考强度 + 保存后有反馈文案');
ok(count(clientJs, "'修改'") >= 1 && count(clientJs, "'删除'") >= 1, '3.24 折叠行提供「修改」「删除」按钮');
ok(
  cssSrc.includes('.model-row-collapsed') && cssSrc.includes('.model-summary-name') && cssSrc.includes('.model-row-btn.primary'),
  '3.25 折叠行与主操作按钮的样式已定义',
);

// ---------------------------------------------------------------- 4) 端到端
console.log('== 4) 端到端：真实循环 + 本地 SSE mock ==');

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-multi-model-'));
const dataDir = path.join(tmp, 'data');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(ws, { recursive: true });
fs.writeFileSync(path.join(ws, 'note.txt'), '多模型回归测试\n', 'utf8');

const postJson = (port, p, body) =>
  new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: p,
        method: 'POST',
        timeout: 15000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
      },
      (res) => {
        let t = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (t += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(t || '{}'));
          } catch {
            resolve({ raw: t });
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('POST 超时 ' + p)));
    req.end(data);
  });

const getJson = (port, p) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p, timeout: 15000 }, (res) => {
        let t = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (t += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(t || '{}'));
          } catch {
            reject(new Error('非 JSON: ' + t.slice(0, 200)));
          }
        });
      })
      .on('error', reject);
  });

const waitPort = (port, ms = 25000) =>
  new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/state', timeout: 1500 }, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve(true);
        else retry();
      });
      req.on('error', retry);
      req.on('timeout', () => req.destroy());
      function retry() {
        if (Date.now() > deadline) reject(new Error('等待端口 ' + port + ' 超时'));
        else setTimeout(tick, 250);
      }
    };
    tick();
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 服务端端口（mock 回调里要用，启动后才有值） */
let serverPort = 0;
/** 第一轮响应前是否还要执行一次「切换模型」 */
let switchArmed = true;
let switchErr = '';

const mockHits = [];
const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      /* ignore */
    }
    // 第二轮（已带 tool 结果）说明工具跑完了
    const hasToolResult = /"role"\s*:\s*"tool"/.test(body);
    mockHits.push({
      model: parsed.model,
      auth: req.headers.authorization || '',
      toolCount: Array.isArray(parsed.tools) ? parsed.tools.length : 0,
      phase: hasToolResult ? 2 : 1,
    });

    if (!hasToolResult) {
      // 关键时序：先在服务端把当前模型切成 m2，再返回工具调用；
      // 这样紧接着的「下一轮」请求就该带上 m2 的模型名
      if (switchArmed) {
        switchArmed = false;
        try {
          const r = await postJson(serverPort, '/api/model/select', { id: 'm2' });
          if (r?.activeModelId !== 'm2') switchErr = JSON.stringify(r);
        } catch (e) {
          switchErr = e instanceof Error ? e.message : String(e);
        }
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_list',
                  type: 'function',
                  function: { name: 'list_directory', arguments: JSON.stringify({ path: ws }) },
                },
              ],
            },
          },
        ],
      });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      send({ usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send2 = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    send2({ choices: [{ delta: { content: '已完成 [[DONE]]' } }] });
    send2({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    send2({ usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } });
    res.end();
  });
});

await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const mockBase = 'http://127.0.0.1:' + mock.address().port + '/v1';

const port = await freePort();
serverPort = port;
const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    CONTINUOUS_AGENT_DATA_DIR: dataDir,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let childErr = '';
child.stderr.on('data', (b) => (childErr += b.toString('utf8')));
child.stdout.on('data', () => {});

const cleanup = () => {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    /* ignore */
  }
  try {
    mock.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};

const waitIdle = async (sid, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await sleep(300);
    const cur = await getJson(serverPort, '/api/state?session=' + encodeURIComponent(sid));
    if (cur && cur.status && cur.status.running === false) return cur;
  }
  return null;
};

try {
  await waitPort(port);
  ok(true, '4.1 隔离实例已启动');

  const saved = await postJson(port, '/api/settings', {
    workspacePath: ws,
    apiBaseUrl: mockBase,
    apiKey: 'sk-global',
    model: 'global-model',
    continuousMode: false,
    maxTurns: 8,
    modelProfiles: [
      { id: 'm1', name: '快', model: 'model-one', apiBaseUrl: mockBase, apiKey: 'key-one' },
      { id: 'm2', name: '深', model: 'model-two', apiBaseUrl: '', apiKey: '' },
    ],
    activeModelId: 'm1',
  });
  ok(saved?.ok === true, '4.2 设置保存成功', JSON.stringify(saved?.error || saved?.raw || ''));

  const st = await getJson(port, '/api/state');
  const sent = st.settings.modelProfiles || [];
  eq(sent.length, 2, '4.3 下发两套模型');
  ok(sent[0] && !('apiKey' in sent[0]), '4.4 下发的配置里没有 apiKey 字段');
  eq(sent[0]?.hasApiKey, true, '4.5 m1 标记为已保存密钥');
  eq(sent[1]?.hasApiKey, false, '4.6 m2 标记为无密钥');
  eq(st.settings.activeModelId, 'm1', '4.7 当前模型为 m1');
  ok(JSON.stringify(st).indexOf('key-one') === -1, '4.8 整个 /api/state 不含 m1 的密钥明文');

  const diskSettings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  eq(diskSettings.modelProfiles[0].apiKey, 'key-one', '4.9 密钥确实落盘在服务端');
  eq(diskSettings.activeModelId, 'm1', '4.10 当前模型已持久化');

  const created = await postJson(port, '/api/sessions', {});
  const sessionId = created?.session?.id || '';
  ok(!!sessionId, '4.11 会话就绪', String(sessionId));

  await postJson(port, '/api/agent/start', { sessionId, prompt: '列一下工作空间的目录内容' });
  const final = await waitIdle(sessionId, 45000);
  ok(!!final, '4.12 这一轮在超时前结束');
  if (final) {
    ok(String(final.status.status || '').length > 0, '4.13 有结束状态文案', String(final.status.status));
    ok((final.timeline || []).some((it) => it.kind === 'tool'), '4.14 时间线里出现了工具调用结果');
  }
  eq(switchErr, '', '4.15 mock 内部切换模型成功');

  ok(mockHits.length >= 2, '4.16 mock 至少收到两轮请求（实际 ' + mockHits.length + '）');
  if (mockHits.length >= 2) {
    eq(mockHits[0].model, 'model-one', '4.17 第一轮用的是 m1 的模型名');
    eq(mockHits[0].auth, 'Bearer key-one', '4.18 第一轮用的是 m1 自己的密钥');
    ok(mockHits[0].toolCount > 0, '4.19 请求带了工具清单', String(mockHits[0].toolCount));
    eq(mockHits[1].model, 'model-two', '4.20 切换后同一循环的下一轮已换成 m2 的模型名');
    eq(mockHits[1].auth, 'Bearer sk-global', '4.21 m2 没配密钥 → 回落全局密钥');
  }

  const bad = await postJson(port, '/api/model/select', { id: '不存在的模型' });
  eq(bad.activeModelId, '', '4.22 选一个不存在的 id 时回落为空');
  eq(bad.model, 'global-model', '4.23 回落后实际模型是全局模型');

  const hitsBefore = mockHits.length;
  await postJson(port, '/api/agent/start', { sessionId, prompt: '再确认一次' });
  await waitIdle(sessionId, 45000);
  ok(mockHits.length > hitsBefore, '4.24 第二次运行确实发出了新请求');
  if (mockHits.length > hitsBefore) {
    eq(mockHits[hitsBefore].model, 'global-model', '4.25 回到全局模型');
    eq(mockHits[hitsBefore].auth, 'Bearer sk-global', '4.26 回到全局密钥');
  }
} catch (err) {
  fails.push('端到端异常: ' + (err instanceof Error ? err.stack || err.message : String(err)));
} finally {
  cleanup();
}

// ---------------------------------------------------------------- 汇总
const total = pass + fails.length;
if (fails.length > 0) {
  console.log('');
  for (const f of fails) console.log('FAIL ' + f);
  if (childErr.trim()) console.log('--- 实例 stderr ---\n' + childErr.slice(0, 2000));
  console.log('FAILED: ' + fails.length + '/' + total + ' 项未通过');
  process.exit(1);
}
console.log('OK: ' + pass + '/' + total + ' 项通过');
