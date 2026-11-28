// 登录因子回归：Passkey / 安全密钥（WebAuthn）/ TOTP / 双重认证
//
// 三段：
//   1) 单元层：直接 import 编译产物（authext.js / webauthn.js），用虚拟认证器手搓
//      clientDataJSON / authenticatorData / attestationObject，覆盖正负例；
//   2) 接线层：源码与编译产物里的路由/界面符号必须齐全；
//   3) 端到端：隔离实例（临时数据目录 + 临时工作空间 + 空闲端口）+ 真实 HTTP，
//      走完 TOTP 启用、Passkey 注册与登录、两种第二因子、密码通道。
//
// 全部不依赖网络、不依赖真实认证器、不碰线上数据目录。
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = (p) => path.join(ROOT, 'dist', p);
const S = (p) => path.join(ROOT, 'src', p);

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('PASS ' + name);
  } else {
    const msg = name + (extra ? ' :: ' + extra : '');
    fails.push(msg);
    console.log('FAIL ' + msg);
  }
}
function section(t) {
  console.log('\n== ' + t + ' ==');
}
const read = (p) => fs.readFileSync(p, 'utf8');
function count(hay, needle) {
  return hay.split(needle).length - 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 虚拟认证器
function cborHead(major, len) {
  if (len < 24) return Buffer.from([(major << 5) | len]);
  if (len < 256) return Buffer.from([(major << 5) | 24, len]);
  if (len < 65536) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(len, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(len, 1);
  return b;
}
function cborInt(n) {
  return n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n);
}
function cborBytes(buf) {
  return Buffer.concat([cborHead(2, buf.length), buf]);
}
function cborText(s) {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([cborHead(3, b.length), b]);
}
function cborMap(pairs) {
  const parts = [cborHead(5, pairs.length)];
  for (const [k, v] of pairs) parts.push(typeof k === 'number' ? cborInt(k) : cborText(k), v);
  return Buffer.concat(parts);
}
function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/** 一把虚拟认证器：P-256 密钥 + 凭据 id + 签名计数器。 */
function newAuthenticator() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, jwk: publicKey.export({ format: 'jwk' }), credId: crypto.randomBytes(16), counter: 0 };
}
function coseKey(jwk) {
  return cborMap([
    [1, cborInt(2)], // kty = EC2
    [3, cborInt(-7)], // alg = ES256
    [-1, cborInt(1)], // crv = P-256
    [-2, cborBytes(Buffer.from(jwk.x, 'base64url'))],
    [-3, cborBytes(Buffer.from(jwk.y, 'base64url'))],
  ]);
}
function authDataOf(auth, rpId, { attested }) {
  const flags = 0x01 | 0x04 | (attested ? 0x40 : 0); // UP | UV (+AT)
  const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
  const parts = [rpIdHash, Buffer.from([flags]), u32(++auth.counter)];
  if (attested) {
    parts.push(
      Buffer.alloc(16),
      Buffer.from([(auth.credId.length >> 8) & 0xff, auth.credId.length & 0xff]),
      auth.credId,
      coseKey(auth.jwk),
    );
  }
  return Buffer.concat(parts);
}
function makeRegistration(auth, challenge, { rpId, origin }) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }),
    'utf8',
  ).toString('base64url');
  const attestationObject = cborMap([
    ['fmt', cborText('none')],
    ['attStmt', cborMap([])],
    ['authData', cborBytes(authDataOf(auth, rpId, { attested: true }))],
  ]).toString('base64url');
  return { clientDataJSON, attestationObject };
}
function makeAssertion(auth, challenge, { rpId, origin, credId }) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
    'utf8',
  ).toString('base64url');
  const authData = authDataOf(auth, rpId, { attested: false });
  const clientDataHash = crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest();
  const signature = crypto
    .sign('sha256', Buffer.concat([authData, clientDataHash]), { key: auth.privateKey, dsaEncoding: 'der' })
    .toString('base64url');
  return {
    credentialId: (credId || auth.credId).toString('base64url'),
    clientDataJSON,
    authenticatorData: authData.toString('base64url'),
    signature,
  };
}

// ---------------------------------------------------------------- 主流程
const ax = await import(pathToFileURL(D('server/authext.js')).href);
const wa = await import(pathToFileURL(D('server/webauthn.js')).href);

// ============================================================ 1) TOTP
section('1) TOTP 动态口令与恢复码');
{
  const b32 = ax.base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  ok('1.1 base32 往返一致', ax.base32Decode(b32).toString('ascii') === '12345678901234567890');
  ok('1.2 base32 大小写不敏感', ax.base32Decode(b32.toLowerCase()).toString('ascii') === '12345678901234567890');

  // RFC 6238 附录 B（SHA1）官方测试向量
  const vectors = [
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ];
  const bad = vectors.filter(([sec, want]) => ax.totpAt(b32, sec * 1000).code !== want);
  ok('1.3 RFC 6238 六组测试向量', bad.length === 0, JSON.stringify(bad));

  const now = Date.now();
  const cur = ax.totpAt(b32, now);
  ok('1.4 当前动态码校验通过', ax.verifyTotp(b32, cur.code, { atMs: now }).ok === true);
  ok('1.5 动态码可带空格输入', ax.verifyTotp(b32, cur.code.slice(0, 3) + ' ' + cur.code.slice(3), { atMs: now }).ok === true);
  ok('1.6 上一周期动态码在允许窗口内', ax.verifyTotp(b32, ax.totpAt(b32, now - 30000).code, { atMs: now }).ok === true);
  ok('1.7 三周期前的动态码被拒', ax.verifyTotp(b32, ax.totpAt(b32, now - 90000).code, { atMs: now }).ok === false);
  ok('1.8 位数不足被拒', ax.verifyTotp(b32, '1234', { atMs: now }).ok === false);
  const replay = ax.verifyTotp(b32, cur.code, { atMs: now, lastStep: cur.step });
  ok('1.9 已用过的步号被拒（防重放）', replay.ok === false && /已使用/.test(replay.error || ''), replay.error);

  const uri = ax.totpUri({ secret: b32, account: 'tester' });
  ok(
    '1.10 otpauth URI 形状',
    uri.startsWith('otpauth://totp/ContinuousAgent:tester?') && /secret=/.test(uri) && /digits=6/.test(uri),
    uri,
  );

  const codes = ax.generateRecoveryCodes(8);
  ok('1.11 恢复码 8 个且形如 xxxx-xxxx', codes.length === 8 && codes.every((c) => /^[a-z0-9]{4}-[a-z0-9]{4}$/.test(c)), codes[0]);
  ok(
    '1.12 恢复码哈希忽略大小写与连字符',
    ax.hashRecoveryCode(codes[0]) === ax.hashRecoveryCode(codes[0].replace('-', '').toUpperCase()),
  );

  const file = path.join(os.tmpdir(), 'ca-auth-unit-' + crypto.randomBytes(6).toString('hex') + '.json');
  const store = new ax.AuthFactorsStore(file);
  const empty = store.summary(false);
  ok('1.13 空库摘要：无任何因子', empty.password === false && empty.firstFactors.length === 0 && empty.totp.enabled === false);
  ok('1.14 空库无第二因子可选', empty.secondFactors.length === 0);

  const auth = newAuthenticator();
  const reg = wa.verifyRegistration({
    ...makeRegistration(auth, 'R'.repeat(43), { rpId: 'example.test', origin: 'http://example.test' }),
    challenge: 'R'.repeat(43),
    origin: 'http://example.test',
    rpId: 'example.test',
  });
  const cred = reg.credential;
  store.addCredential({ ...cred, kind: 'passkey', label: 'Windows Hello' });
  ok('1.15 加 Passkey 后可用作第一因子', store.summary(true).firstFactors.join(',') === 'password,passkey');
  ok('1.16 无 TOTP 时不能把 TOTP 设为第二因子', store.setTwoFactor(true, 'totp') === null);
  const two = store.setTwoFactor(true, 'passkey');
  ok('1.17 已配置的方式可设为第二因子', !!two && two.enabled === true && two.second === 'passkey');
  store.removeCredential(cred.id);
  ok('1.18 删净第二因子后双重认证自动关闭', store.twoFactor().enabled === false);

  const secret = ax.generateTotpSecret();
  store.setTotp(secret, 'tester', ax.generateRecoveryCodes(3));
  ok('1.19 TOTP 落库后进摘要', store.summary(false).totp.enabled === true && store.summary(false).totp.account === 'tester');
  ok('1.20 恢复码剩余计数', store.remainingRecoveryCodes() === 3);
  const rc = ax.generateRecoveryCodes(1)[0];
  store.setTotp(secret, 'tester', [rc]);
  ok('1.21 恢复码可用一次', store.consumeRecoveryCode(rc) === true);
  ok('1.22 恢复码不能用第二次', store.consumeRecoveryCode(rc) === false);

  const reloaded = new ax.AuthFactorsStore(file);
  ok('1.23 重新加载后 TOTP 仍在', reloaded.totp() !== null && reloaded.totp().secret === secret);
  fs.writeFileSync(file, '{ broken json', 'utf8');
  const broken = new ax.AuthFactorsStore(file);
  ok('1.24 坏 JSON 当作空库', broken.credentials().length === 0 && broken.totp() === null);
  fs.rmSync(file, { force: true });
}

// ============================================================ 2) WebAuthn
section('2) WebAuthn 注册与断言校验');
{
  const rpId = 'example.test';
  const origin = 'http://example.test';
  const challenges = new wa.ChallengeStore();
  const auth = newAuthenticator();

  const challenge = challenges.issue('register');
  const registration = makeRegistration(auth, challenge, { rpId, origin });
  const reg = wa.verifyRegistration({ ...registration, challenge, origin, rpId });
  ok('2.1 注册校验通过', reg.ok === true, reg.error);
  ok('2.2 取到凭据 id', reg.ok && reg.credential.id === auth.credId.toString('base64url'));
  ok('2.3 识别 ES256 算法', reg.ok && reg.credential.alg === -7);
  ok('2.4 取到 P-256 公钥 JWK', reg.ok && reg.credential.publicKeyJwk.kty === 'EC' && reg.credential.publicKeyJwk.crv === 'P-256');
  ok('2.5 识别 UV 标志', reg.ok && reg.userVerified === true);

  const badChallenge = wa.verifyRegistration({ ...registration, challenge: challenges.issue('register'), origin, rpId });
  ok('2.6 challenge 不符被拒', badChallenge.ok === false && /challenge/.test(badChallenge.error || ''), badChallenge.error);
  const badOrigin = wa.verifyRegistration({ ...registration, challenge, origin: 'http://evil.test', rpId });
  ok('2.7 origin 不符被拒', badOrigin.ok === false && /origin/.test(badOrigin.error || ''), badOrigin.error);
  const badRp = wa.verifyRegistration({ ...registration, challenge, origin, rpId: 'other.test' });
  ok('2.8 rpId 不符被拒', badRp.ok === false && /rpIdHash/.test(badRp.error || ''), badRp.error);
  const forged = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }), 'utf8').toString('base64url');
  const badType = wa.verifyRegistration({ ...registration, clientDataJSON: forged, challenge, origin, rpId });
  ok('2.9 clientData.type 不符被拒', badType.ok === false && /type/.test(badType.error || ''), badType.error);

  ok('2.10 challenge 首次消费成功', challenges.consume(challenge, 'register') === true);
  ok('2.11 challenge 二次消费失败（一次性）', challenges.consume(challenge, 'register') === false);
  const scoped = challenges.issue('login');
  ok('2.12 用途不符时不消费', challenges.consume(scoped, 'register') === false);

  const stored = reg.credential;
  const c1 = 'C'.repeat(43);
  const v1 = wa.verifyAssertion({ ...makeAssertion(auth, c1, { rpId, origin }), credential: stored, challenge: c1, origin, rpId });
  ok('2.13 断言验签通过', v1.ok === true, v1.error);
  ok('2.14 返回递增后的计数器', v1.ok && v1.counter >= 1, String(v1.counter));

  const as2 = makeAssertion(auth, c1, { rpId, origin });
  const stored2 = { ...stored, counter: v1.counter };
  const v2 = wa.verifyAssertion({ ...as2, credential: stored2, challenge: c1, origin, rpId });
  ok('2.15 计数器递增后仍通过', v2.ok === true, v2.error);
  const replay = wa.verifyAssertion({ ...as2, credential: { ...stored, counter: v2.counter }, challenge: c1, origin, rpId });
  ok('2.16 同一断言重放被拒（计数器未增）', replay.ok === false && /计数器/.test(replay.error || ''), replay.error);

  const good = makeAssertion(auth, c1, { rpId, origin });
  const sig = Buffer.from(good.signature, 'base64url');
  sig[5] ^= 0xff;
  const tampered = wa.verifyAssertion({
    ...good,
    signature: sig.toString('base64url'),
    credential: { ...stored, counter: 0 },
    challenge: c1,
    origin,
    rpId,
  });
  ok('2.17 签名被篡改时拒绝', tampered.ok === false && /签名/.test(tampered.error || ''), tampered.error);

  const other = newAuthenticator();
  const otherCred = wa.verifyRegistration({
    ...makeRegistration(other, 'R'.repeat(43), { rpId, origin }),
    challenge: 'R'.repeat(43),
    origin,
    rpId,
  }).credential;
  const mismatch = wa.verifyAssertion({ ...good, credential: otherCred, challenge: c1, origin, rpId });
  ok('2.18 公钥不匹配时拒绝', mismatch.ok === false && /签名/.test(mismatch.error || ''), mismatch.error);

  const wrongChal = wa.verifyAssertion({ ...good, credential: { ...stored, counter: 0 }, challenge: 'D'.repeat(43), origin, rpId });
  ok('2.19 断言 challenge 不符被拒', wrongChal.ok === false && /challenge/.test(wrongChal.error || ''), wrongChal.error);
}

// ============================================================ 3) 接线
section('3) 源码与产物接线');
{
  const indexSrc = read(S('server/index.ts'));
  const mainSrc = read(S('client/main.ts'));
  const cssSrc = read(path.join(ROOT, 'public/styles.css'));
  const indexJs = read(D('server/index.js'));
  const mainJs = read(D('public/client/main.js'));
  const extSrc = read(S('server/authext.ts'));
  const waSrc = read(S('server/webauthn.ts'));

  const routes = [
    '/api/auth/factors',
    '/api/auth/factors/register/options',
    '/api/auth/factors/register/verify',
    '/api/auth/factors/remove',
    '/api/auth/totp/setup',
    '/api/auth/totp/enable',
    '/api/auth/totp/disable',
    '/api/auth/2fa',
    '/api/auth/login/totp',
    '/api/auth/login/webauthn/options',
    '/api/auth/login/webauthn/verify',
    '/api/auth/login/2fa',
  ];
  const missing = routes.filter((r) => count(indexSrc, "'" + r + "'") === 0);
  ok('3.1 服务端源码含 12 条因子路由', missing.length === 0, missing.join(','));
  const missingJs = routes.filter((r) => count(indexJs, "'" + r + "'") === 0);
  ok('3.2 编译产物含全部路由', missingJs.length === 0, missingJs.join(','));

  ok('3.3 登录所需判定包含「其它因子」', /function hasExtraFactors\(/.test(indexSrc) && /function loginRequired\(/.test(indexSrc));
  const openBlock = indexSrc.slice(indexSrc.indexOf('const AUTH_OPEN_PATHS'), indexSrc.indexOf('const AUTH_OPEN_PATHS') + 400);
  ok(
    '3.4 第二因子与 TOTP 登录接口对匿名开放',
    openBlock.includes("'/api/auth/login/2fa'") && openBlock.includes("'/api/auth/login/totp'") && openBlock.includes("'/api/auth/login/webauthn/verify'"),
  );
  ok('3.5 第一因子通过后统一走 afterFirstFactor', count(indexSrc, 'afterFirstFactor(req, res') === 3, String(count(indexSrc, 'afterFirstFactor(req, res')));
  ok('3.6 2FA 票据一次性且绑定来源', /function takeTwoFactorTicket\(/.test(indexSrc) && /hit\.ip !== ip/.test(indexSrc));
  ok('3.7 双重认证开启时必须指定第二种方式', /请指定第二种验证方式/.test(indexSrc));
  ok('3.8 注册/启用因子时补发令牌（首次配置不会把自己锁在外面）', count(indexSrc, 'needLoginBefore') >= 2);

  ok('3.9 服务端产物含 2FA 分支标记', count(indexJs, 'need2fa') >= 1, String(count(indexJs, 'need2fa')));
  ok('3.10 authext 导出 TOTP 与因子仓库', /export function verifyTotp\(/.test(extSrc) && /export class AuthFactorsStore/.test(extSrc));
  ok('3.11 webauthn 导出注册/断言校验与 challenge 仓库', /export function verifyRegistration\(/.test(waSrc) && /export function verifyAssertion\(/.test(waSrc) && /export class ChallengeStore/.test(waSrc));
  ok('3.12 webauthn 未引入第三方依赖', waSrc.includes("from 'node:crypto'") && count(waSrc, "from 'node:") <= 3);

  ok('3.13 向导含 5 个登录方式（含跳过）', count(mainSrc, '跳过，不设密码') >= 1 && /ONBOARD_AUTH_OPTIONS/.test(mainSrc));
  ok('3.14 向导的因子种类含三种', /ONBOARD_FACTOR_KINDS/.test(mainSrc) && count(mainSrc, "'passkey'") >= 1 && count(mainSrc, "'webauthn'") >= 1 && count(mainSrc, "'totp'") >= 1);
  ok('3.15 向导含「双重认证」步骤', count(mainSrc, '双重认证') >= 3, String(count(mainSrc, '双重认证')));
  ok('3.16 客户端调用 WebAuthn API', count(mainSrc, 'navigator.credentials') >= 2, String(count(mainSrc, 'navigator.credentials')));
  ok('3.17 客户端处理二次验证票据', /need2fa/.test(mainSrc) && count(mainSrc, '/api/auth/login/2fa') >= 1);
  ok('3.18 设置面板有因子卡片', /function buildFactorsCard\(/.test(mainSrc) && /factor-2fa-check/.test(mainSrc));
  ok(
    '3.19 客户端产物接线齐全',
    count(mainJs, '跳过，不设密码') >= 1 && count(mainJs, 'navigator.credentials') >= 2 && count(mainJs, 'need2fa') >= 1,
  );
  ok(
    '3.20 样式含登录页签/因子卡片/TOTP 区块',
    count(cssSrc, '.login-tabs {') >= 1 && count(cssSrc, '.factor-row {') >= 1 && count(cssSrc, '.totp-setup {') >= 1 && count(cssSrc, '.factor-2fa {') >= 1,
  );
  ok(
    '3.21 密码登录也走第一因子统一出口（否则双重认证可被绕过）',
    /afterFirstFactor\(req, res, 'password'\)/.test(indexSrc) && count(indexSrc, 'afterFirstFactor(req, res,') === 3,
    String(count(indexSrc, 'afterFirstFactor(req, res,')),
  );
  ok('3.22 未设密码时不提供密码登录通道', /尚未设置访问密码，请改用其它登录方式/.test(indexSrc));
}

// ============================================================ 4) 端到端
section('4) 隔离实例端到端');

function pickFreePort() {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const attempt = () => {
      if (tries++ > 30) return reject(new Error('找不到空闲端口'));
      const candidate = 7900 + Math.floor(Math.random() * 90);
      const srv = net.createServer();
      srv.once('error', () => attempt());
      srv.once('listening', () => srv.close(() => resolve(candidate)));
      srv.listen(candidate, '127.0.0.1');
    };
    attempt();
  });
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-auth-e2e-'));
const dataDir = path.join(tmpRoot, 'data');
const wsDir = path.join(tmpRoot, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(wsDir, { recursive: true });
fs.writeFileSync(
  path.join(dataDir, 'settings.json'),
  JSON.stringify(
    {
      workspacePath: wsDir,
      onboarded: true,
      continuousMode: false,
      apiBaseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'test',
      model: 'mock',
    },
    null,
    2,
  ),
  'utf8',
);

const port = await pickFreePort();
const BASE = 'http://127.0.0.1:' + port;
let child = null;
let serverLog = '';

async function api(method, p, body, token) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

try {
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

  let up = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await api('GET', '/api/auth/state');
      if (r.status === 200) {
        up = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  ok('4.1 隔离实例启动并就绪', up, serverLog.slice(-400));
  if (!up) throw new Error('实例未就绪');

  const rpId = '127.0.0.1';
  const origin = BASE;

  // ---- A) 初始态：没有任何因子 → 自动登录
  const st0 = await api('GET', '/api/auth/state');
  ok('4.2 初始无密码', st0.data.passwordSet === false);
  ok('4.3 初始不需要登录', st0.data.loginRequired === false);
  ok('4.4 无需登录时匿名状态接口可用', (await api('GET', '/api/state')).status === 200);

  // ---- B) TOTP 启用 + 登录
  const setup = await api('POST', '/api/auth/totp/setup', {});
  ok('4.5 TOTP 生成密钥', setup.status === 200 && typeof setup.data.secret === 'string' && setup.data.secret.length >= 16, JSON.stringify(setup.data));
  ok('4.6 同时返回 otpauth 与 8 个恢复码', /^otpauth:\/\/totp\//.test(setup.data.uri || '') && setup.data.recoveryCodes.length === 8);
  const secret = setup.data.secret;
  const goodCode = ax.totpAt(secret, Date.now()).code;
  const wrongCode = (goodCode[0] === '0' ? '1' : '0') + goodCode.slice(1);
  const badEnable = await api('POST', '/api/auth/totp/enable', { code: wrongCode });
  ok('4.7 错误动态码不能启用 TOTP', badEnable.status === 400, JSON.stringify(badEnable.data));
  const enable = await api('POST', '/api/auth/totp/enable', { code: goodCode });
  ok('4.8 正确动态码启用 TOTP 并补发令牌', enable.status === 200 && enable.data.ok === true && typeof enable.data.token === 'string', JSON.stringify(enable.data));
  let token = enable.data.token;

  const st1 = await api('GET', '/api/auth/state');
  ok('4.9 启用后变为需要登录', st1.data.loginRequired === true && st1.data.factors.totpEnabled === true);
  ok('4.10 TOTP 列为第一因子', st1.data.factors.firstFactors.includes('totp'), JSON.stringify(st1.data.factors.firstFactors));
  ok('4.11 匿名访问业务接口被拒', (await api('GET', '/api/state')).status === 401);
  ok('4.12 带令牌访问业务接口通过', (await api('GET', '/api/state', undefined, token)).status === 200);

  const badLogin = await api('POST', '/api/auth/login/totp', { code: wrongCode });
  ok('4.13 错误动态码登录被拒', badLogin.status === 401);
  const nextCode = ax.totpAt(secret, Date.now() + 30000).code;
  const totpLogin = await api('POST', '/api/auth/login/totp', { code: nextCode });
  ok('4.14 动态码登录成功（未开双重认证直接发令牌）', totpLogin.status === 200 && typeof totpLogin.data.token === 'string', JSON.stringify(totpLogin.data));
  token = totpLogin.data.token || token;
  const replayLogin = await api('POST', '/api/auth/login/totp', { code: nextCode });
  ok('4.15 同一动态码不能重复登录', replayLogin.status === 401);

  // ---- C) Passkey 注册
  const regOpts = await api('POST', '/api/auth/factors/register/options', { kind: 'passkey' }, token);
  ok('4.16 注册下发 challenge 与 rpId', regOpts.status === 200 && typeof regOpts.data.challenge === 'string' && regOpts.data.rpId === rpId, JSON.stringify(regOpts.data));
  const passkey = newAuthenticator();
  const regPayload = {
    ...makeRegistration(passkey, regOpts.data.challenge, { rpId, origin }),
    kind: 'passkey',
    challenge: regOpts.data.challenge,
    label: '本机 Passkey（测试）',
  };
  const reg = await api('POST', '/api/auth/factors/register/verify', regPayload, token);
  ok('4.17 Passkey 注册成功', reg.status === 200 && reg.data.ok === true && reg.data.credential.kind === 'passkey', JSON.stringify(reg.data));
  ok('4.18 注册后凭据数 +1', Array.isArray(reg.data.factors.passkeys) && reg.data.factors.passkeys.length === 1);
  ok('4.19 已需要登录时注册不再补发令牌', reg.data.token === undefined);
  const regReplay = await api('POST', '/api/auth/factors/register/verify', regPayload, token);
  ok('4.20 同一 challenge 不能重复注册', regReplay.status === 400);

  // ---- D) Passkey 登录（此时未开双重认证）
  const loginOpts = await api('POST', '/api/auth/login/webauthn/options', { kind: 'passkey' });
  ok(
    '4.21 登录下发 challenge 与可选凭据',
    loginOpts.status === 200 && loginOpts.data.allowCredentials.length === 1 && loginOpts.data.allowCredentials[0].id === passkey.credId.toString('base64url'),
  );
  const assertion = makeAssertion(passkey, loginOpts.data.challenge, { rpId, origin });
  const pkLogin = await api('POST', '/api/auth/login/webauthn/verify', { ...assertion, challenge: loginOpts.data.challenge });
  ok('4.22 Passkey 登录成功', pkLogin.status === 200 && typeof pkLogin.data.token === 'string', JSON.stringify(pkLogin.data));
  token = pkLogin.data.token || token;

  const opts2 = await api('POST', '/api/auth/login/webauthn/options', { kind: 'passkey' });
  const wrongKey = newAuthenticator();
  const forgedAssertion = makeAssertion(wrongKey, opts2.data.challenge, { rpId, origin, credId: passkey.credId });
  const forgedLogin = await api('POST', '/api/auth/login/webauthn/verify', { ...forgedAssertion, challenge: opts2.data.challenge });
  ok('4.23 换一把钥匙的断言被拒', forgedLogin.status === 401, JSON.stringify(forgedLogin.data));
  const notRegistered = await api('POST', '/api/auth/login/webauthn/verify', {
    ...makeAssertion(passkey, opts2.data.challenge, { rpId, origin }),
    challenge: opts2.data.challenge,
    credentialId: crypto.randomBytes(16).toString('base64url'),
  });
  ok('4.24 未注册的凭据被拒', notRegistered.status === 401);

  // ---- E1) 双重认证：第二因子 = TOTP
  const badSecond = await api('POST', '/api/auth/2fa', { enabled: true, second: 'webauthn' }, token);
  ok('4.25 未配置的方式不能设为第二因子', badSecond.status === 400, JSON.stringify(badSecond.data));
  const on2fa = await api('POST', '/api/auth/2fa', { enabled: true, second: 'totp' }, token);
  ok('4.26 开启双重认证（第二因子 TOTP）', on2fa.status === 200 && on2fa.data.twoFactor.enabled === true && on2fa.data.twoFactor.second === 'totp', JSON.stringify(on2fa.data));

  const totpAsFirst = await api('POST', '/api/auth/login/totp', { code: ax.totpAt(secret, Date.now() + 60000).code });
  ok('4.27 第二因子不能同时当第一因子', totpAsFirst.status === 400 && /第二因子/.test(totpAsFirst.data.error || ''), JSON.stringify(totpAsFirst.data));

  const opts3 = await api('POST', '/api/auth/login/webauthn/options', { kind: 'passkey' });
  const a3 = makeAssertion(passkey, opts3.data.challenge, { rpId, origin });
  const step1 = await api('POST', '/api/auth/login/webauthn/verify', { ...a3, challenge: opts3.data.challenge });
  ok('4.28 第一因子通过后要求第二因子', step1.status === 200 && step1.data.need2fa === true && typeof step1.data.ticket === 'string', JSON.stringify(step1.data));
  ok('4.29 票据声明第二因子为 TOTP', step1.data.second === 'totp' && step1.data.firstMethod === 'passkey');
  const bad2fa = await api('POST', '/api/auth/login/2fa', { ticket: step1.data.ticket, code: '000000' === goodCode ? '111111' : '000000' });
  ok('4.30 错误动态码不能通过第二因子', bad2fa.status === 401);
  const ticketReuse = await api('POST', '/api/auth/login/2fa', { ticket: step1.data.ticket, code: goodCode });
  ok('4.31 票据一次性（失败后即作废）', ticketReuse.status === 400);

  const opts4 = await api('POST', '/api/auth/login/webauthn/options', { kind: 'passkey' });
  const a4 = makeAssertion(passkey, opts4.data.challenge, { rpId, origin });
  const step2 = await api('POST', '/api/auth/login/webauthn/verify', { ...a4, challenge: opts4.data.challenge });
  const recovery = setup.data.recoveryCodes[0];
  const twoFaOk = await api('POST', '/api/auth/login/2fa', { ticket: step2.data.ticket, code: recovery });
  ok('4.32 恢复码可通过第二因子', twoFaOk.status === 200 && typeof twoFaOk.data.token === 'string', JSON.stringify(twoFaOk.data));
  token = twoFaOk.data.token || token;

  const opts5 = await api('POST', '/api/auth/login/webauthn/options', { kind: 'passkey' });
  const a5 = makeAssertion(passkey, opts5.data.challenge, { rpId, origin });
  const step3 = await api('POST', '/api/auth/login/webauthn/verify', { ...a5, challenge: opts5.data.challenge });
  const recoveryReuse = await api('POST', '/api/auth/login/2fa', { ticket: step3.data.ticket, code: recovery });
  ok('4.33 恢复码不能重复使用', recoveryReuse.status === 401, JSON.stringify(recoveryReuse.data));

  const factorsNow = await api('GET', '/api/auth/factors', undefined, token);
  ok('4.34 因子状态接口返回剩余恢复码', factorsNow.status === 200 && factorsNow.data.remainingRecoveryCodes === 7, JSON.stringify(factorsNow.data && factorsNow.data.remainingRecoveryCodes));
  ok('4.35 匿名访问因子状态被拒', (await api('GET', '/api/auth/factors')).status === 401);

  // ---- E2) 双重认证：第二因子 = 安全密钥（WebAuthn）
  const regOpts2 = await api('POST', '/api/auth/factors/register/options', { kind: 'webauthn', label: '安全密钥（测试）' }, token);
  const securityKey = newAuthenticator();
  const reg2 = await api(
    'POST',
    '/api/auth/factors/register/verify',
    { ...makeRegistration(securityKey, regOpts2.data.challenge, { rpId, origin }), kind: 'webauthn', challenge: regOpts2.data.challenge, label: '安全密钥（测试）' },
    token,
  );
  ok('4.36 注册安全密钥凭据', reg2.status === 200 && reg2.data.credential.kind === 'webauthn', JSON.stringify(reg2.data));
  ok('4.37 两种凭据都被列出', reg2.data.factors.passkeys.length === 2);
  const on2faKey = await api('POST', '/api/auth/2fa', { enabled: true, second: 'webauthn' }, token);
  ok('4.38 切换到第二因子=安全密钥', on2faKey.status === 200 && on2faKey.data.twoFactor.second === 'webauthn', JSON.stringify(on2faKey.data));

  const opts6 = await api('POST', '/api/auth/login/webauthn/options', { kind: 'passkey' });
  const a6 = makeAssertion(passkey, opts6.data.challenge, { rpId, origin });
  const step4 = await api('POST', '/api/auth/login/webauthn/verify', { ...a6, challenge: opts6.data.challenge });
  ok('4.39 第一因子通过，要求安全密钥', step4.data.need2fa === true && step4.data.second === 'webauthn', JSON.stringify(step4.data));
  const tfOpts = await api('POST', '/api/auth/login/webauthn/options', { scope: 'twofactor' });
  ok('4.40 第二因子只下发可用的凭据', tfOpts.status === 200 && tfOpts.data.allowCredentials.every((c) => c.id === securityKey.credId.toString('base64url')), JSON.stringify(tfOpts.data));
  const tfAssert = makeAssertion(securityKey, tfOpts.data.challenge, { rpId, origin });
  const done2 = await api('POST', '/api/auth/login/2fa', { ticket: step4.data.ticket, ...tfAssert, challenge: tfOpts.data.challenge });
  ok('4.41 安全密钥断言完成第二因子', done2.status === 200 && typeof done2.data.token === 'string', JSON.stringify(done2.data));
  token = done2.data.token || token;

  // ---- E3) 关闭双重认证
  const off2fa = await api('POST', '/api/auth/2fa', { enabled: false }, token);
  ok('4.42 关闭双重认证', off2fa.status === 200 && off2fa.data.twoFactor.enabled === false);
  const opts7 = await api('POST', '/api/auth/login/webauthn/options', { kind: 'passkey' });
  const a7 = makeAssertion(passkey, opts7.data.challenge, { rpId, origin });
  const back = await api('POST', '/api/auth/login/webauthn/verify', { ...a7, challenge: opts7.data.challenge });
  ok('4.43 关闭后单因子即可登录', back.status === 200 && typeof back.data.token === 'string' && !back.data.need2fa, JSON.stringify(back.data));
  token = back.data.token || token;

  // ---- F) 密码通道共存
  const setPw = await api('POST', '/api/auth/password', { password: 'test1234' }, token);
  ok('4.44 设置密码成功并换发令牌', setPw.status === 200 && setPw.data.passwordSet === true && typeof setPw.data.token === 'string', JSON.stringify(setPw.data));
  ok('4.45 密码变更后旧令牌失效', (await api('GET', '/api/state', undefined, token)).status === 401);
  token = setPw.data.token;

  const pwBad = await api('POST', '/api/auth/login', { password: 'wrong-pw' });
  ok('4.46 错误密码登录被拒', pwBad.status === 401);
  const pwOk = await api('POST', '/api/auth/login', { password: 'test1234' });
  ok('4.47 正确密码登录成功', pwOk.status === 200 && typeof pwOk.data.token === 'string', JSON.stringify(pwOk.data));
  const stFinal = await api('GET', '/api/auth/state');
  ok(
    '4.48 最终四类凭据齐备',
    stFinal.data.passwordSet === true && stFinal.data.factors.totpEnabled === true && stFinal.data.factors.firstFactors.includes('passkey') && stFinal.data.factors.firstFactors.includes('webauthn'),
    JSON.stringify(stFinal.data.factors),
  );

  // ---- G) 删除因子
  const list = await api('GET', '/api/auth/factors', undefined, token);
  const keyId = list.data.passkeys.find((c) => c.kind === 'webauthn').id;
  const removed = await api('POST', '/api/auth/factors/remove', { id: keyId }, token);
  ok('4.49 删除安全密钥凭据', removed.status === 200 && removed.data.factors.passkeys.length === 1, JSON.stringify(removed.data));
  const removedAgain = await api('POST', '/api/auth/factors/remove', { id: keyId }, token);
  ok('4.50 删除不存在的凭据返回 404', removedAgain.status === 404);
} catch (e) {
  ok('4.0 端到端流程未抛异常', false, String(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
} finally {
  if (child) {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }
  await sleep(300);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 目录可能仍被占用，忽略 */
  }
  // 端口必须已释放，否则下次运行会撞端口
  const still = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
  ok('4.51 实例退出后端口已释放', still, '端口 ' + port);
}

const total = pass + fails.length;
console.log('\nAUTH-FACTORS ' + (fails.length === 0 ? 'OK' : 'FAIL') + ': ' + pass + '/' + total + ' 项通过');
if (fails.length) {
  console.log('失败项：');
  for (const f of fails) console.log('  - ' + f);
}
process.exitCode = fails.length === 0 ? 0 : 1;
