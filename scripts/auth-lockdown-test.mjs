// auth-lockdown-test.mjs —— 「已设密码但未登录时，除登录类接口外任何 agent 服务都不可用」的审计。
//
// 三层证据：
//   1) 静态接线：统一闸门语句存在、位于所有 /api 路由之前、开放路径集合恰为登录相关 6 条；
//      因子摘要/设置视图都不下发密钥类字段。
//   2) 未登录遍历：起隔离实例（已设密码 + 已开双重认证 + 库里种了 canary 记录/笔记/时间线/标题/apiKey），
//      对源码里出现的每一条 /api/... 路由在未登录状态发 GET 与 POST，断言：
//        - 不在开放集合里 → 401 且 body.needLogin === true
//        - 在开放集合里   → 不得出现「闸门式 401」（needLogin === true）
//        - 无论哪种：响应体不得包含任何 canary，也不得出现 scrypt$ 哈希
//   3) 边界与对照：静态资源可匿名取但无数据；/api 前缀边界不可绕过；OPTIONS 预检无 body；
//      伪造令牌 401；密码 + TOTP 两阶段登录成功后同一批路由恢复正常（证明 401 来自登录闸门而非路由不存在）。
//
// 用法：node scripts/auth-lockdown-test.mjs   （需先 npm run build）

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = (rel) => path.join(ROOT, 'dist', rel);

let pass = 0;
let fail = 0;
const failures = [];
const sectionName = { current: '' };

function section(name) {
  sectionName.current = name;
  console.log('\n=== ' + name + ' ===');
}

function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS ' + name);
    return true;
  }
  fail++;
  const line = sectionName.current + ' / ' + name + (extra === undefined ? '' : ' :: ' + String(extra).slice(0, 400));
  failures.push(line);
  console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + String(extra).slice(0, 400)));
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CANARY = {
  record: 'CANARY-RECORD-9f2b7c1d',
  notes: 'CANARY-NOTES-4d1e8a55',
  title: 'CANARY-TITLE-6a3fc0e2',
  timeline: 'CANARY-TIMELINE-c72d4b19',
  apiKey: 'CANARY-APIKEY-11e9f3aa',
};
const PASSWORD = 'lockdown-audit-pass-7412';
const canaryList = Object.values(CANARY);

// ============================================================ 1) 静态接线
section('1) 静态接线：闸门与开放路径');
const indexSrc = fs.readFileSync(path.join(ROOT, 'src/server/index.ts'), 'utf8');
const indexJs = fs.readFileSync(D('server/index.js'), 'utf8');
const authExtSrc = fs.readFileSync(path.join(ROOT, 'src/server/authext.ts'), 'utf8');

const openBlock = indexSrc.match(/const AUTH_OPEN_PATHS = new Set\(\[([\s\S]*?)\]\);/);
ok('1.1 源码里能找到 AUTH_OPEN_PATHS 定义', !!openBlock);
const OPEN = new Set((openBlock ? [...openBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []));
ok(
  '1.2 开放路径恰为 6 条',
  OPEN.size === 6,
  [...OPEN].join(','),
);
ok(
  '1.3 开放路径只允许 /api/auth/state 与 /api/auth/login*',
  [...OPEN].every((p) => p === '/api/auth/state' || p.startsWith('/api/auth/login')),
  [...OPEN].join(','),
);
ok(
  '1.4 因子管理接口不在开放集合里（未登录不可增删因子）',
  ['/api/auth/factors', '/api/auth/factors/register/options', '/api/auth/factors/register/verify', '/api/auth/factors/remove', '/api/auth/totp/setup', '/api/auth/totp/enable', '/api/auth/totp/disable', '/api/auth/2fa', '/api/auth/password'].every(
    (p) => !OPEN.has(p),
  ),
);

const gate = "pathname.startsWith('/api/') && !AUTH_OPEN_PATHS.has(pathname) && !authorized(req, url)";
const gateIdx = indexSrc.indexOf(gate);
ok('1.5 存在统一登录闸门语句', gateIdx > 0);
const firstApiRouteIdx = indexSrc.indexOf("pathname === '/api/auth/state'");
ok('1.6 闸门位于首个 /api 路由分支之前', gateIdx > 0 && firstApiRouteIdx > gateIdx, 'gate=' + gateIdx + ' route=' + firstApiRouteIdx);
const staticIdx = indexSrc.indexOf("pathname === '/' || pathname === '/index.html'");
ok('1.7 闸门先于静态资源分支（静态不受影响也不会先返回数据）', gateIdx > 0 && gateIdx < staticIdx);
ok('1.8 闸门响应携带 needLogin 标记', /json\(res,\s*401,\s*\{\s*error:\s*'需要登录[^']*',\s*needLogin:\s*true\s*\}\)/.test(indexSrc));
ok('1.9 authorized() 保留「未设任何因子时自动登录」分支', /if \(!TOKEN && !loginRequired\(\)\) return true;/.test(indexSrc));
ok(
  '1.10 产物里同样有闸门（构建已生效）',
  indexJs.includes('AUTH_OPEN_PATHS') && /needLogin:\s*true/.test(indexJs),
);
ok(
  '1.11 设置视图剔除 apiKey / passwordHash',
  /const \{ apiKey, cloudTtsApiKey, modelProfiles, passwordHash, \.\.\.rest \} = s;/.test(indexSrc),
);
ok(
  '1.12 因子摘要不含 TOTP 密钥与公钥（只给 enabled/account/createdAt 与标签）',
  /totp: data\.totp\s*\n?\s*\? \{ enabled: true, account: data\.totp\.account, createdAt: data\.totp\.createdAt \}/.test(authExtSrc) &&
    !/publicKeyJwk: c\.publicKeyJwk/.test(authExtSrc.split('summary(passwordSet')[1] || ''),
);

// 路由清单（源码里出现的所有 /api/... 字面量）
const routes = new Set();
for (const m of indexSrc.matchAll(/'(\/api\/[^'#?\s]*)'/g)) routes.add(m[1]);
ok('2.0 抽取到足够多的 /api 路由', routes.size >= 40, routes.size + ' 条');
const protectedRoutes = [...routes].filter((p) => !OPEN.has(p));

// ============================================================ 3) 隔离实例
section('3) 隔离实例：已设密码 + 已开双重认证，未登录');

function pickFreePort() {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const attempt = () => {
      if (tries++ > 30) return reject(new Error('找不到空闲端口'));
      const candidate = 7910 + Math.floor(Math.random() * 80);
      const srv = net.createServer();
      srv.once('error', () => attempt());
      srv.once('listening', () => srv.close(() => resolve(candidate)));
      srv.listen(candidate, '127.0.0.1');
    };
    attempt();
  });
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-lockdown-'));
const dataDir = path.join(tmpRoot, 'data');
const wsDir = path.join(tmpRoot, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(wsDir, { recursive: true });

const settingsFile = path.join(dataDir, 'settings.json');
const factorsFile = path.join(dataDir, 'auth_factors.json');

const authSrv = await import(pathToFileURL(D('server/auth.js')).href);
const ax = await import(pathToFileURL(D('server/authext.js')).href);
const SECRET = ax.generateTotpSecret();

let port = 0;
let BASE = '';
let child = null;
let serverLog = '';

function startServer() {
  child = spawn(process.execPath, [D('server/index.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (b) => {
    serverLog = (serverLog + b.toString()).slice(-4000);
  });
  child.stderr.on('data', (b) => {
    serverLog = (serverLog + b.toString()).slice(-4000);
  });
}

function stopServer() {
  if (!child) return;
  try {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* ignore */
  }
  child = null;
}

async function api(method, p, body, token, extraHeaders) {
  const headers = { ...(extraHeaders || {}) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + p, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data, text };
}

async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await api('GET', '/api/auth/state');
      if (r.status === 200) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  return false;
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function allLeak(text) {
  const hits = canaryList.filter((c) => text.includes(c));
  if (/scrypt\$/.test(text)) hits.push('scrypt$');
  if (text.includes(SECRET)) hits.push('TOTP-SECRET');
  return hits;
}

try {
  port = await pickFreePort();
  BASE = 'http://127.0.0.1:' + port;

  // ---- 第一段：无密码启动，建一个带 canary 标题的会话，拿到会话 id
  writeJson(settingsFile, {
    workspacePath: wsDir,
    onboarded: true,
    continuousMode: false,
    apiBaseUrl: 'http://127.0.0.1:9/v1',
    apiKey: CANARY.apiKey,
    model: 'mock',
  });
  startServer();
  const up1 = await waitUp();
  ok('3.1 第一次启动（无密码，自动登录）就绪', up1, serverLog.slice(-300));

  const created = await api('POST', '/api/sessions', { title: CANARY.title });
  const bootState = await api('GET', '/api/state');
  const sessionId =
    (typeof created.data?.session === 'string' && created.data.session) ||
    created.data?.session?.id ||
    created.data?.id ||
    bootState.data?.session?.id ||
    '';
  ok('3.2 拿到会话 id', typeof sessionId === 'string' && sessionId.length >= 6, JSON.stringify(created.data).slice(0, 200));
  ok('3.3 免登录状态下 /api/state 可用（对照组）', bootState.status === 200);

  // ---- 写 canary：记录 / 笔记 / 时间线 / 密码 / 因子
  const sessionWsDir = path.join(wsDir, 'sessions', sessionId);
  fs.mkdirSync(sessionWsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionWsDir, 'work_state.md'), '# 记录\n\n' + CANARY.record + '\n', 'utf8');
  fs.writeFileSync(path.join(sessionWsDir, 'work_notes.md'), '# 笔记\n\n' + CANARY.notes + '\n', 'utf8');
  const sessionDataDir = path.join(dataDir, 'sessions', sessionId);
  fs.mkdirSync(sessionDataDir, { recursive: true });
  writeJson(path.join(sessionDataDir, 'timeline.json'), [
    { id: 'canary-item-1', kind: 'assistant', text: CANARY.timeline, time: Date.now() },
  ]);

  const settingsNow = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  settingsNow.passwordHash = authSrv.hashPassword(PASSWORD);
  settingsNow.userName = '审计用户';
  writeJson(settingsFile, settingsNow);

  writeJson(factorsFile, {
    version: 1,
    credentials: [],
    totp: { secret: SECRET, account: '审计用户', createdAt: Date.now(), lastStep: 0 },
    twoFactor: { enabled: true, second: 'totp' },
    recovery: [],
  });

  stopServer();
  await sleep(400);

  // ---- 第二段：已设密码 + 2FA，未登录审计
  startServer();
  const up2 = await waitUp();
  ok('3.4 第二次启动（已设密码 + 2FA）就绪', up2, serverLog.slice(-300));
  if (!up2) throw new Error('实例未就绪');

  const st = await api('GET', '/api/auth/state');
  ok('3.5 未登录时 /api/auth/state 匿名可达', st.status === 200);
  ok('3.6 未登录：authenticated=false', st.data?.authenticated === false, JSON.stringify(st.data).slice(0, 200));
  ok('3.7 未登录：loginRequired=true', st.data?.loginRequired === true);
  ok('3.8 未登录：passwordSet=true', st.data?.passwordSet === true);
  ok('3.9 状态接口不泄露任何 canary / 密钥', allLeak(st.text || '').length === 0, allLeak(st.text || '').join(','));
  ok('3.10 状态接口只报因子种类不报凭据 id', JSON.stringify(st.data?.factors || {}).indexOf('credential') < 0);

  // ---- 未登录遍历全部路由
  let gateHits = 0;
  const leaks = [];
  const notGated = [];
  for (const p of protectedRoutes) {
    for (const method of ['GET', 'POST']) {
      let r;
      try {
        r = await api(method, p, method === 'POST' ? {} : undefined);
      } catch (e) {
        notGated.push(method + ' ' + p + ' :: ' + (e instanceof Error ? e.message : String(e)));
        continue;
      }
      if (r.status === 401 && r.data?.needLogin === true) {
        gateHits++;
      } else {
        notGated.push(method + ' ' + p + ' -> ' + r.status);
      }
      const hit = allLeak(r.text || '');
      if (hit.length > 0) leaks.push(method + ' ' + p + ' -> ' + hit.join(','));
    }
  }
  ok('3.11 受保护路由全部被闸门拦住', notGated.length === 0, notGated.slice(0, 6).join(' | '));
  ok('3.12 受保护路由数量合理', gateHits === protectedRoutes.length * 2, gateHits + '/' + protectedRoutes.length * 2);
  ok('3.13 未登录响应体无任何数据泄露', leaks.length === 0, leaks.slice(0, 6).join(' | '));

  // ---- 开放路径：不得出现闸门式 401（否则无法登录）
  const openBad = [];
  for (const p of OPEN) {
    let r;
    try {
      r = await api('POST', p, {});
    } catch (e) {
      openBad.push(p + ' :: ' + (e instanceof Error ? e.message : String(e)));
      continue;
    }
    if (r.status === 401 && r.data?.needLogin === true) openBad.push(p + ' -> 闸门式 401');
    const hit = allLeak(r.text || '');
    if (hit.length > 0) openBad.push(p + ' -> 泄露 ' + hit.join(','));
  }
  ok('3.14 开放路径不会被闸门拦住且不泄露数据', openBad.length === 0, openBad.join(' | '));

  // ---- 关键接口逐个点名（防止靠正则漏抽）
  const named = [
    ['GET', '/api/state'],
    ['POST', '/api/agent/start'],
    ['POST', '/api/agent/stop'],
    ['GET', '/api/sessions'],
    ['POST', '/api/settings'],
    ['GET', '/api/record'],
    ['GET', '/api/notes'],
    ['GET', '/api/tips'],
    ['GET', '/api/plugins'],
    ['GET', '/api/fs/list'],
    ['GET', '/api/events'],
    ['GET', '/api/auth/factors'],
    ['POST', '/api/auth/factors/register/options'],
    ['POST', '/api/auth/password'],
    ['POST', '/api/auth/totp/setup'],
    ['POST', '/api/auth/2fa'],
  ];
  const namedBad = [];
  for (const [method, p] of named) {
    const r = await api(method, p, method === 'POST' ? {} : undefined);
    if (!(r.status === 401 && r.data?.needLogin === true)) namedBad.push(method + ' ' + p + ' -> ' + r.status);
    const hit = allLeak(r.text || '');
    if (hit.length > 0) namedBad.push(method + ' ' + p + ' 泄露 ' + hit.join(','));
  }
  ok('3.15 点名接口（含 agent 启动/设置/记录/因子管理）全部 401', namedBad.length === 0, namedBad.join(' | '));

  // ---- 伪造令牌
  const fake = await api('GET', '/api/state', undefined, crypto.randomBytes(32).toString('hex'));
  ok('3.16 伪造令牌仍然 401', fake.status === 401 && fake.data?.needLogin === true);
  const emptyBearer = await api('GET', '/api/state', undefined, '');
  ok('3.17 空令牌仍然 401', emptyBearer.status === 401);

  // ---- 前缀边界
  const bare = await api('GET', '/api');
  ok('3.18 /api（无尾斜杠）不返回业务数据', bare.status !== 200 || !/record|timeline|sessions/.test(bare.text || ''), bare.status + ' ' + (bare.text || '').slice(0, 80));
  const doubleSlash = await api('GET', '//api/state');
  ok('3.19 //api/state 不可绕过闸门', doubleSlash.status !== 200, doubleSlash.status);
  const upper = await api('GET', '/API/state');
  ok('3.20 大小写变体不可绕过', upper.status !== 200, upper.status);
  const trailing = await api('GET', '/api/state/');
  ok('3.21 /api/state/ 仍被闸门拦住', trailing.status === 401, trailing.status);
  const dotdot = await api('GET', '/api/../api/state');
  ok('3.22 路径穿越被规范化后仍受闸门约束', dotdot.status === 401, dotdot.status);
  const opts = await api('OPTIONS', '/api/state');
  ok('3.23 OPTIONS 预检 204 且无业务 body', opts.status === 204 && !opts.text, opts.status + ' ' + (opts.text || '').slice(0, 60));
  const head = await fetch(BASE + '/api/state', { method: 'HEAD' });
  ok('3.24 HEAD 请求同样被闸门拦住', head.status === 401, head.status);

  // ---- 静态资源：可匿名取，但不含任何数据
  const staticLeaks = [];
  for (const p of ['/', '/styles.css', '/app/client/main.js', '/assets/logo.svg']) {
    const res = await fetch(BASE + p);
    const text = await res.text();
    if (res.status !== 200) staticLeaks.push(p + ' -> ' + res.status);
    const hit = allLeak(text);
    if (hit.length > 0) staticLeaks.push(p + ' 泄露 ' + hit.join(','));
  }
  ok('3.25 静态资源匿名可取但无用户数据', staticLeaks.length === 0, staticLeaks.join(' | '));

  // ---- 登录：密码（第一因子）→ 2FA 票据 → TOTP（第二因子）→ 令牌
  const login1 = await api('POST', '/api/auth/login', { password: PASSWORD });
  ok('3.26 密码正确但 2FA 开启时不下发令牌', login1.status === 200 && login1.data?.need2fa === true && !login1.data?.token, JSON.stringify(login1.data).slice(0, 200));
  ok('3.27 返回第二因子方式与票据', login1.data?.second === 'totp' && typeof login1.data?.ticket === 'string');
  const ticket = login1.data?.ticket || '';
  const noTicket = await api('POST', '/api/auth/login/2fa', { code: ax.totpAt(SECRET, Date.now()).code });
  ok('3.28 缺票据不能拿令牌', noTicket.status === 400 && !noTicket.data?.token);
  const badTicket = await api('POST', '/api/auth/login/2fa', { ticket: 'deadbeef'.repeat(6), code: ax.totpAt(SECRET, Date.now()).code });
  ok('3.29 伪造票据不能拿令牌', badTicket.status === 400 && !badTicket.data?.token);
  const login2 = await api('POST', '/api/auth/login/2fa', { ticket, code: ax.totpAt(SECRET, Date.now()).code });
  ok('3.30 第二因子通过后下发令牌', login2.status === 200 && login2.data?.ok === true && typeof login2.data?.token === 'string', JSON.stringify(login2.data).slice(0, 200));
  const token = login2.data?.token || '';
  const replay = await api('POST', '/api/auth/login/2fa', { ticket, code: ax.totpAt(SECRET, Date.now()).code });
  ok('3.31 票据一次性（重放失败）', replay.status !== 200 || !replay.data?.token);

  // ---- 登录后对照：同一批路由恢复可用，且能读到 canary
  const authedState = await api('GET', '/api/state', undefined, token);
  ok('3.32 登录后 /api/state 可用', authedState.status === 200);
  ok('3.33 登录后能读到工作记录 canary', String(authedState.data?.record || '').includes(CANARY.record));
  ok('3.34 登录后能读到时间线 canary', JSON.stringify(authedState.data?.timeline || []).includes(CANARY.timeline));
  ok('3.35 登录后能读到会话标题 canary', JSON.stringify(authedState.data?.session || {}).includes(CANARY.title));
  ok('3.36 登录后的 /api/state 不下发 apiKey', !(authedState.text || '').includes(CANARY.apiKey));
  ok('3.37 登录后的 /api/state 不下发密码哈希', !/scrypt\$/.test(authedState.text || ''));
  const notes = await api('GET', '/api/notes', undefined, token);
  ok('3.38 登录后 /api/notes 可用且含笔记 canary', notes.status === 200 && (notes.text || '').includes(CANARY.notes));
  const factors = await api('GET', '/api/auth/factors', undefined, token);
  ok('3.39 登录后 /api/auth/factors 可用', factors.status === 200 && factors.data?.totp?.enabled === true);
  ok('3.40 因子接口不下发 TOTP 密钥与恢复码哈希', !(factors.text || '').includes(SECRET));
  const sessionsList = await api('GET', '/api/sessions', undefined, token);
  ok('3.41 登录后 /api/sessions 可用且含会话标题', sessionsList.status === 200 && (sessionsList.text || '').includes(CANARY.title));
  const afterLogin = await api('POST', '/api/agent/stop', {}, token);
  ok('3.42 登录后写接口不再 401（对照组）', afterLogin.status !== 401, afterLogin.status);

  // ---- 登出后再拦
  await api('POST', '/api/auth/logout', {}, token);
  const afterLogout = await api('GET', '/api/state', undefined, token);
  ok('3.43 登出后旧令牌立即失效', afterLogout.status === 401 && afterLogout.data?.needLogin === true);
} catch (e) {
  fail++;
  failures.push('异常：' + (e instanceof Error ? e.stack || e.message : String(e)));
  console.log('  FAIL 异常：' + (e instanceof Error ? e.message : String(e)));
  if (serverLog) console.log('  --- server log ---\n' + serverLog.slice(-1500));
} finally {
  stopServer();
  await sleep(300);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
}

console.log('\n---------------------------------------------');
if (fail === 0) {
  console.log('AUTH-LOCKDOWN OK: ' + pass + '/' + (pass + fail));
  process.exit(0);
} else {
  console.log('AUTH-LOCKDOWN FAIL: ' + pass + '/' + (pass + fail));
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
