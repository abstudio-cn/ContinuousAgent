#!/usr/bin/env node
/**
 * 初始化欢迎向导 + 访问密码 回归测试。
 *
 * 覆盖：
 *  1) 源码/产物接线（服务端 auth 路由、目录浏览、昵称注入、客户端向导与登录遮罩）
 *  2) 单元：scrypt 哈希/校验、AuthSessions 持久化与撤销、LoginThrottle 节流
 *  3) HTTP e2e（隔离 PORT + 临时数据目录）：
 *     匿名放行 → 设置密码 → 401 → 登录/退出/改密码/取消密码 → 目录浏览 → 设置落盘 → 快速加模型 → 节流
 *
 * 用法：node scripts/onboarding-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    console.log('PASS ' + name);
  } else {
    fails.push(name + (extra ? ' | ' + extra : ''));
    console.log('FAIL ' + name + (extra ? ' | ' + extra : ''));
  }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(name, a === b, 'actual=' + a + ' expected=' + b);
}
function count(hay, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0) {
    n += 1;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ===================== 1) 接线断言 ===================== */
console.log('--- 1) 源码/产物接线 ---');
const serverSrc = read('src/server/index.ts');
const authSrc = read('src/server/auth.ts');
const settingsSrc = read('src/server/settings.ts');
const toolsSrc = read('src/server/tools.ts');
const clientSrc = read('src/client/main.ts');
const htmlSrc = read('public/index.html');
const cssSrc = read('public/styles.css');

ok('1.1 服务端有 AUTH_OPEN_PATHS', count(serverSrc, 'AUTH_OPEN_PATHS') >= 2);
ok('1.2 /api/auth/state 路由', count(serverSrc, "'/api/auth/state'") === 2);
ok('1.3 /api/auth/login 路由', count(serverSrc, "'/api/auth/login'") === 2);
ok('1.4 /api/auth/password 路由', count(serverSrc, "'/api/auth/password'") === 1);
ok('1.5 /api/auth/logout 路由', count(serverSrc, "'/api/auth/logout'") === 1);
ok('1.6 /api/fs/list 路由', count(serverSrc, "'/api/fs/list'") === 1);
ok('1.7 /api/models/quick 路由', count(serverSrc, "'/api/models/quick'") === 1);
ok('1.8 未授权 401 + needLogin', serverSrc.includes('needLogin: true'));
ok('1.9 token 取用支持 Bearer 与 ?token=', serverSrc.includes('bearer') && serverSrc.includes("searchParams.get('token')"));
ok('1.10 auth.ts scrypt 两次（哈希 + 校验）', count(authSrc, 'scryptSync(') === 2);
ok('1.11 auth.ts 常数时间比较', authSrc.includes('timingSafeEqual'));
ok('1.12 auth.ts 磁盘只存 sha256', authSrc.includes("createHash('sha256')"));
ok('1.13 密码长度常量 4/200', authSrc.includes('PASSWORD_MIN_LENGTH = 4') && authSrc.includes('PASSWORD_MAX_LENGTH = 200'));
ok('1.14 令牌 30 天 TTL', authSrc.includes('30 * 24 * 60 * 60 * 1000'));
ok('1.15 settings 有 passwordHash 写入通道', settingsSrc.includes('setPasswordHash') && settingsSrc.includes('clearPasswordHash'));
ok('1.16 settings 有 userName/onboarded', settingsSrc.includes('userName') && settingsSrc.includes('onboarded'));
ok('1.17 昵称进入运行时上下文', toolsSrc.includes('用户昵称'));
ok('1.18 客户端登录令牌键', clientSrc.includes('AUTH_TOKEN_KEY'));
ok('1.19 客户端向导步骤表', clientSrc.includes('ONBOARD_STEPS') && clientSrc.includes('PROVIDER_PRESETS'));
ok('1.20 客户端调用 /api/fs/list 与 /api/models/quick', count(clientSrc, '/api/fs/list') >= 1 && count(clientSrc, '/api/models/quick') >= 1);
ok('1.21 页面有登录遮罩与向导容器', htmlSrc.includes('id="loginGate"') && htmlSrc.includes('id="onboardOverlay"'));
ok('1.22 样式含登录/向导/账户与浅色覆盖', cssSrc.includes('.onboard-') && cssSrc.includes('.login-') && cssSrc.includes('.account-') && cssSrc.includes('html[data-theme="light"]'));

const authMod = await import(pathToFileURL(path.join(ROOT, 'dist/server/auth.js')).href);
const {
  hashPassword,
  verifyPassword,
  passwordStrengthHint,
  AuthSessions,
  LoginThrottle,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  SESSION_TTL_MS,
} = authMod;

/* ===================== 2) 单元测试 ===================== */
console.log('--- 2) 单元（哈希 / 令牌 / 节流） ---');
eq('2.1 密码长度常量', [PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH], [4, 200]);
ok('2.2 令牌 TTL = 30 天', SESSION_TTL_MS === 30 * 24 * 3600 * 1000);
const h1 = hashPassword('secret123');
const h2 = hashPassword('secret123');
ok('2.3 哈希格式 scrypt$N$r$p$salt$hash', /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(h1), h1.slice(0, 40));
ok('2.4 同一密码两次哈希不同（盐随机）', h1 !== h2);
ok('2.5 正确密码校验通过', verifyPassword('secret123', h1) === true);
ok('2.6 错误密码校验失败', verifyPassword('secret124', h1) === false);
ok('2.7 空哈希校验失败', verifyPassword('secret123', '') === false);
ok('2.8 垃圾串校验失败', verifyPassword('x', 'scrypt$abc$def') === false);
ok('2.9 篡改摘要校验失败', verifyPassword('secret123', h1.slice(0, -1) + (h1.endsWith('0') ? '1' : '0')) === false);
ok('2.10 NFKC 归一（全角与半角等价）', verifyPassword('ａｂｃ123', hashPassword('abc123')) === true);
eq('2.11 强度提示', [passwordStrengthHint(''), passwordStrengthHint('123'), passwordStrengthHint('abcdefgh'), passwordStrengthHint('Abc12345')], ['', '至少 4 位', '中等', '较强']);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-onboard-unit-'));
const tokenFile = path.join(tmpRoot, 'auth_sessions.json');
const store = new AuthSessions(tokenFile);
const tA = store.issue();
ok('2.12 issue 出 64 位十六进制令牌', /^[0-9a-f]{64}$/.test(tA), tA);
ok('2.13 check 通过', store.check(tA) === true);
ok('2.14 短令牌一律拒绝', store.check('short') === false);
const disk = fs.readFileSync(tokenFile, 'utf8');
ok('2.15 磁盘不含令牌明文', !disk.includes(tA));
ok('2.16 磁盘存 sha256', /[0-9a-f]{64}/.test(disk));
eq('2.17 count 为 1', store.count(), 1);
const tB = store.issue();
const store2 = new AuthSessions(tokenFile);
ok('2.18 重启后令牌仍有效（持久化）', store2.check(tB) === true);
store.revoke(tB);
ok('2.19 revoke 单个令牌', store.check(tB) === false && store.check(tA) === true);
const shortTtl = new AuthSessions(path.join(tmpRoot, 'ttl.json'), 1);
const tC = shortTtl.issue();
await new Promise((r) => setTimeout(r, 10));
ok('2.20 过期令牌失效', shortTtl.check(tC) === false);
fs.writeFileSync(path.join(tmpRoot, 'bad.json'), '{not json', 'utf8');
const badStore = new AuthSessions(path.join(tmpRoot, 'bad.json'));
eq('2.21 坏文件当空库（不抛）', badStore.count(), 0);
const throttle = new LoginThrottle(3, 60_000);
ok('2.22 节流初始放行', throttle.allow('k') === true);
throttle.fail('k');
throttle.fail('k');
ok('2.23 未达阈值仍放行', throttle.allow('k') === true);
throttle.fail('k');
ok('2.24 达阈值后拒绝', throttle.allow('k') === false);
ok('2.25 等待秒数为正', throttle.retryAfterSeconds('k') >= 1);
throttle.reset('k');
ok('2.26 reset 后恢复', throttle.allow('k') === true && throttle.retryAfterSeconds('k') === 0);

/* ===================== 3) HTTP e2e ===================== */
console.log('--- 3) HTTP e2e（隔离实例） ---');
async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-onboard-data-'));
const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-onboard-ws-'));
// 造两个子目录给目录浏览用
fs.mkdirSync(path.join(wsDir, 'alpha'), { recursive: true });
fs.mkdirSync(path.join(wsDir, 'beta'), { recursive: true });

const PORT = await freePort();
const BASE = 'http://127.0.0.1:' + PORT;
const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: dataDir };
delete env.CONTINUOUS_AGENT_TOKEN;
const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
  cwd: ROOT,
  env,
  stdio: 'ignore',
  detached: true,
});

async function request(pathname, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {} };
  if (opts.token) init.headers.Authorization = 'Bearer ' + opts.token;
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(BASE + pathname, init);
  let body = null;
  const text = await res.text();
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, text };
}

async function waitUp(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(BASE + '/api/auth/state');
      if (r.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

let up = false;
try {
  up = await waitUp();
  ok('3.1 隔离实例就绪', up === true);

  const s0 = await request('/api/auth/state');
  ok('3.2 未设密码：passwordSet=false / authenticated=true / minLength=4',
    s0.status === 200 && s0.body.passwordSet === false && s0.body.authenticated === true && s0.body.minLength === 4,
    JSON.stringify(s0.body));

  const anon1 = await request('/api/state');
  ok('3.3 未设密码时匿名访问 /api/state 放行', anon1.status === 200, 'status=' + anon1.status);

  const tooShort = await request('/api/auth/password', { method: 'POST', body: { current: '', password: '123' } });
  ok('3.4 密码过短被拒（400）', tooShort.status === 400, 'status=' + tooShort.status + ' body=' + tooShort.text);
  const tooLong = await request('/api/auth/password', { method: 'POST', body: { current: '', password: 'x'.repeat(201) } });
  ok('3.5 密码过长被拒（400）', tooLong.status === 400, 'status=' + tooLong.status);

  const setPw = await request('/api/auth/password', { method: 'POST', body: { current: '', password: 'secret123' } });
  const token1 = setPw.body && setPw.body.token;
  ok('3.6 设置密码成功并回令牌', setPw.status === 200 && setPw.body.passwordSet === true && /^[0-9a-f]{64}$/.test(String(token1)), setPw.text.slice(0, 160));
  const settingsOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  ok('3.7 密码以 scrypt 哈希落盘（无明文）',
    typeof settingsOnDisk.passwordHash === 'string' &&
      settingsOnDisk.passwordHash.startsWith('scrypt$') &&
      !settingsOnDisk.passwordHash.includes('secret123') &&
      !JSON.stringify(settingsOnDisk).includes('secret123'),
    String(settingsOnDisk.passwordHash).slice(0, 30));

  const anon2 = await request('/api/state');
  ok('3.8 设密码后匿名 /api/state → 401 + needLogin', anon2.status === 401 && anon2.body.needLogin === true, 'status=' + anon2.status);
  const anon3 = await request('/api/sessions');
  ok('3.9 设密码后匿名 /api/sessions → 401', anon3.status === 401);
  const openPath = await request('/api/auth/state');
  ok('3.10 /api/auth/state 免登录可访问', openPath.status === 200 && openPath.body.passwordSet === true);

  const withBearer = await request('/api/state', { token: token1 });
  ok('3.11 带 Bearer 令牌放行', withBearer.status === 200, 'status=' + withBearer.status);
  const withQuery = await request('/api/state?token=' + token1);
  ok('3.12 ?token= 通道放行（EventSource 用）', withQuery.status === 200, 'status=' + withQuery.status);
  const badToken = await request('/api/state', { token: 'f'.repeat(64) });
  ok('3.13 伪造令牌被拒', badToken.status === 401);

  const wrongLogin = await request('/api/auth/login', { method: 'POST', body: { password: 'nope-nope' } });
  ok('3.14 密码错误登录 → 401', wrongLogin.status === 401 && String(wrongLogin.body.error).includes('密码'), 'body=' + wrongLogin.text);
  const goodLogin = await request('/api/auth/login', { method: 'POST', body: { password: 'secret123' } });
  const token2 = goodLogin.body && goodLogin.body.token;
  ok('3.15 正确密码登录成功且令牌不同', goodLogin.status === 200 && /^[0-9a-f]{64}$/.test(String(token2)) && token2 !== token1);

  const logout = await request('/api/auth/logout', { method: 'POST', token: token2 });
  ok('3.16 退出登录成功', logout.status === 200);
  const afterLogout = await request('/api/state', { token: token2 });
  ok('3.17 退出后该令牌失效（另一枚仍有效）',
    afterLogout.status === 401 && (await request('/api/state', { token: token1 })).status === 200);

  const wrongCurrent = await request('/api/auth/password', { method: 'POST', token: token1, body: { current: 'bad', password: 'newpass1' } });
  ok('3.18 改密码时当前密码错误 → 403', wrongCurrent.status === 403, 'status=' + wrongCurrent.status);
  const changePw = await request('/api/auth/password', { method: 'POST', token: token1, body: { current: 'secret123', password: 'newpass1' } });
  const token3 = changePw.body && changePw.body.token;
  ok('3.19 改密码成功并回新令牌', changePw.status === 200 && changePw.body.passwordSet === true && /^[0-9a-f]{64}$/.test(String(token3)));
  const oldToken = await request('/api/state', { token: token1 });
  ok('3.20 改密码后旧令牌全部失效', oldToken.status === 401, 'status=' + oldToken.status);
  ok('3.21 新令牌可用', (await request('/api/state', { token: token3 })).status === 200);
  const loginOld = await request('/api/auth/login', { method: 'POST', body: { password: 'secret123' } });
  ok('3.22 旧密码不能再登录', loginOld.status === 401, 'status=' + loginOld.status);
  const loginNew = await request('/api/auth/login', { method: 'POST', body: { password: 'newpass1' } });
  ok('3.23 新密码可以登录', loginNew.status === 200 && !!loginNew.body.token);
  const token4 = loginNew.body.token;

  ok('3.23b 登录得到可用令牌', typeof token4 === 'string' && token4.length === 64);
  const clearPw = await request('/api/auth/password', { method: 'POST', token: token4, body: { current: 'newpass1', password: '' } });
  ok('3.24 取消密码（空串）成功', clearPw.status === 200 && clearPw.body.passwordSet === false, 'body=' + clearPw.text);
  const anonAfterClear = await request('/api/state');
  ok('3.25 取消密码后回到自动登录', anonAfterClear.status === 200);
  const diskAfterClear = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  ok('3.26 取消密码后磁盘无哈希', !diskAfterClear.passwordHash);

  const lsDefault = await request('/api/fs/list');
  ok('3.27 目录浏览默认路径可用',
    lsDefault.status === 200 && typeof lsDefault.body.path === 'string' && Array.isArray(lsDefault.body.dirs) &&
      Array.isArray(lsDefault.body.shortcuts) && lsDefault.body.shortcuts.length === 3,
    JSON.stringify(lsDefault.body).slice(0, 160));
  const lsWs = await request('/api/fs/list?path=' + encodeURIComponent(wsDir));
  const names = (lsWs.body.dirs || []).map((d) => d.name);
  ok('3.28 目录浏览列出子目录', lsWs.status === 200 && names.includes('alpha') && names.includes('beta'), JSON.stringify(names));
  ok('3.29 目录浏览给出上级路径', lsWs.body.parent === path.dirname(wsDir), 'parent=' + lsWs.body.parent);
  const lsMissing = await request('/api/fs/list?path=' + encodeURIComponent(path.join(wsDir, 'no-such-dir')));
  ok('3.30 不存在的目录回 exists=false + 提示', lsMissing.status === 200 && lsMissing.body.exists === false && !!lsMissing.body.error);

  const saveSettings = await request('/api/settings', {
    method: 'POST',
    body: { userName: '小明', onboarded: true, theme: 'light', workspacePath: wsDir },
  });
  ok('3.31 保存昵称/主题/工作空间/已初始化', saveSettings.status === 200, 'body=' + saveSettings.text.slice(0, 200));
  const st = await request('/api/state');
  const stSettings = (st.body && st.body.settings) || {};
  ok('3.32 设置已生效（昵称/主题/onboarded/工作空间）',
    stSettings.userName === '小明' && stSettings.theme === 'light' && stSettings.onboarded === true && stSettings.workspacePath === wsDir,
    JSON.stringify({ u: stSettings.userName, t: stSettings.theme, o: stSettings.onboarded, w: stSettings.workspacePath }));
  ok('3.33 下发设置不含密钥/哈希', !('apiKey' in stSettings) && !('passwordHash' in stSettings) && stSettings.hasPassword === false);
  const settingsJson = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  ok('3.34 设置落盘一致', settingsJson.userName === '小明' && settingsJson.onboarded === true && settingsJson.workspacePath === wsDir);

  const quick = await request('/api/models/quick', {
    method: 'POST',
    body: { name: '快速', apiBaseUrl: 'http://127.0.0.1:9/v1', model: 'quick-model', apiKey: 'sk-quick-test' },
  });
  const qid = quick.body && quick.body.id;
  ok('3.35 快速添加模型成功', quick.status === 200 && typeof qid === 'string' && qid.length > 0 && String(quick.body.message).includes('已添加模型'), quick.text.slice(0, 200));
  const settingsQuick = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  const qRow = (settingsQuick.modelProfiles || []).find((m) => m.id === qid);
  ok('3.36 模型行落盘（含密钥）且设为当前',
    !!qRow && qRow.model === 'quick-model' && qRow.apiBaseUrl === 'http://127.0.0.1:9/v1' && qRow.apiKey === 'sk-quick-test' && settingsQuick.activeModelId === qid,
    JSON.stringify(qRow));
  const stateQuick = await request('/api/state');
  const pubRows = (stateQuick.body.settings && stateQuick.body.settings.modelProfiles) || [];
  ok('3.37 下发的模型行不含明文密钥', pubRows.length === 1 && !('apiKey' in pubRows[0]) && pubRows[0].hasApiKey === true, JSON.stringify(pubRows[0]));

  const quickAgain = await request('/api/models/quick', {
    method: 'POST',
    body: { name: '快速2', apiBaseUrl: 'http://127.0.0.1:9/v1', model: 'quick-model', apiKey: '' },
  });
  const settingsAgain = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  ok('3.38 同模型同地址复用不重复添加',
    quickAgain.status === 200 && quickAgain.body.reused === true && quickAgain.body.id === qid &&
      (settingsAgain.modelProfiles || []).length === 1 && settingsAgain.modelProfiles[0].name === '快速2' &&
      settingsAgain.modelProfiles[0].apiKey === 'sk-quick-test',
    JSON.stringify(settingsAgain.modelProfiles));
  const quickMissing = await request('/api/models/quick', { method: 'POST', body: { apiBaseUrl: 'http://x/v1' } });
  ok('3.39 缺模型名 → 400', quickMissing.status === 400, 'status=' + quickMissing.status);

  // 节流：连续错误登录（此前已有 2 次失败记录），直到出现 429
  const setPw2 = await request('/api/auth/password', { method: 'POST', body: { current: '', password: 'secret123' } });
  const token5 = setPw2.body && setPw2.body.token;
  ok('3.40 重新设置密码成功', setPw2.status === 200 && !!token5);
  let locked429 = null;
  let attempts = 0;
  for (let i = 0; i < 20 && !locked429; i += 1) {
    attempts += 1;
    const r = await request('/api/auth/login', { method: 'POST', body: { password: 'wrong-' + i } });
    if (r.status === 429) locked429 = r;
  }
  ok('3.41 连续失败触发节流 429', !!locked429 && attempts <= 15, 'attempts=' + attempts + ' status=' + (locked429 && locked429.status));
  ok('3.42 节流响应带 retryAfter', !!locked429 && Number(locked429.body.retryAfter) >= 1, locked429 && locked429.text);
  const lockedRight = await request('/api/auth/login', { method: 'POST', body: { password: 'secret123' } });
  ok('3.43 节流期间正确密码也被挡（锁生效）', lockedRight.status === 429, 'status=' + lockedRight.status);
  const unlockToken = await request('/api/state', { token: token5 });
  ok('3.44 节流只挡登录，已登录令牌仍可用', unlockToken.status === 200, 'status=' + unlockToken.status);
} finally {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    /* ignore */
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  await new Promise((r) => setTimeout(r, 400));
  for (const dir of [dataDir, wsDir, tmpRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

console.log('---');
console.log('PASS ' + pass + ' / FAIL ' + fails.length);
if (fails.length > 0) {
  console.log('失败项：');
  for (const f of fails) console.log('  - ' + f);
  process.exitCode = 1;
}
