/**
 * P7-5：跨域名共用同一套 Passkey 凭据（方案 B 的端到端证明）
 *
 * 隔离实例（临时 PORT + 临时 DATA_DIR），配置：
 *   webauthnRpId    = ca.test
 *   webauthnOrigins = http://ca.test:PORT + http://sub.ca.test:PORT
 *
 * Chrome 用 --host-resolver-rules 把 *.ca.test 全指到 127.0.0.1，
 * 用 --unsafely-treat-insecure-origin-as-secure 让 http 域名成为安全上下文
 * （真实部署是 https，本机没有证书；这条 flag 只影响「是否算 secure context」）。
 *
 * 断言链：
 *   A  ca.test      ：options.rpId=ca.test、supported=true、注册成功并落盘
 *   B  sub.ca.test  ：同 rpId 登录成功 → 跨域名共用凭据（核心）
 *   D  ca.test      ：回到原域仍能登录（没被 B 破坏）
 *   C  other.ca.test：不在允许来源 → supported=false 且 hint 说明；服务端不认
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const APP_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const PORT = 7851;
const CDP_PORT = 9367;
const RPID = 'ca.test';
const HOST_OK = 'ca.test';
const HOST_SUB = 'sub.ca.test';
const HOST_BAD = 'other.ca.test';

const TMP = path.join(os.tmpdir(), 'ca-multiorigin-' + Date.now());
const DATA_DIR = path.join(TMP, 'data');
const WS_DIR = path.join(TMP, 'ws');
const PROFILE = path.join(TMP, 'chrome-profile');

let pass = 0;
const failures = [];
function check(name, ok, extra) {
  if (ok) { pass++; console.log('PASS ' + name + (extra !== undefined ? ' | ' + JSON.stringify(extra) : '')); }
  else { failures.push(name); console.log('FAIL ' + name + (extra !== undefined ? ' | ' + JSON.stringify(extra) : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connectCDP(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 15000);
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const slot = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(slot.timer);
        if (msg.error) slot.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else slot.resolve(msg.result);
      }
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket 错误')); });
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        send(method, params = {}) {
          return new Promise((rs, rj) => {
            const id = ++seq;
            const t = setTimeout(() => { pending.delete(id); rj(new Error('CDP 超时: ' + method)); }, 30000);
            pending.set(id, { resolve: rs, reject: rj, timer: t });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() { try { ws.close(); } catch { /* ignore */ } },
      });
    });
  });
}

const B64_HELPERS = `(() => {
  const b64uToBuf = (s) => {
    const p = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = p.length % 4 ? '='.repeat(4 - (p.length % 4)) : '';
    const bin = atob(p + pad);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8.buffer;
  };
  const bufToB64u = (b) => {
    const u8 = new Uint8Array(b);
    let s = '';
    for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  };
  window.__b = { b64uToBuf, bufToB64u };
  return true;
})()`;

const ORIGIN_A = 'http://' + HOST_OK + ':' + PORT;
const ORIGIN_B = 'http://' + HOST_SUB + ':' + PORT;
const ORIGIN_C = 'http://' + HOST_BAD + ':' + PORT;

async function waitPort(url, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch { /* retry */ }
    await sleep(200);
  }
  return false;
}

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(WS_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'settings.json'), JSON.stringify({
    workspacePath: WS_DIR,
    onboarded: true,
    webauthnRpId: RPID,
    webauthnOrigins: [ORIGIN_A, ORIGIN_B].join('\n'),
    continuousMode: false,
  }, null, 2), 'utf8');

  let server = null;
  let chrome = null;
  let cdp = null;
  let authenticatorId = '';
  let credIdA = '';
  // 注册首个凭据后 loginRequired 变 true：C/E 阶段的接口都要带 Phase B 拿到的令牌
  let tokenB = '';

  try {
    server = spawn(process.execPath, [path.join(APP_DIR, 'dist', 'server', 'index.js')], {
      env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CONTINUOUS_AGENT_DATA_DIR: DATA_DIR },
      stdio: 'ignore',
      windowsHide: true,
    });
    const up = await waitPort('http://127.0.0.1:' + PORT + '/api/auth/state');
    check('S1 隔离实例已就绪（临时 PORT/DATA_DIR）', up, { port: PORT });

    const st = await (await fetch('http://127.0.0.1:' + PORT + '/api/auth/state')).json();
    check('S2 /api/auth/state 的 webauthn 段带配置的 rpId 与来源数', !!st?.webauthn && st.webauthn.rpId === RPID && Array.isArray(st.webauthn.origins) && st.webauthn.origins.length === 2,
      st?.webauthn && { rpId: st.webauthn.rpId, origins: st.webauthn.origins, configuredRpId: st.webauthn.configuredRpId });

    chrome = spawn(CHROME, [
      '--headless=new',
      '--remote-debugging-port=' + CDP_PORT,
      '--user-data-dir=' + PROFILE,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--host-resolver-rules=MAP ' + HOST_OK + ' 127.0.0.1, MAP ' + HOST_SUB + ' 127.0.0.1, MAP ' + HOST_BAD + ' 127.0.0.1',
      '--unsafely-treat-insecure-origin-as-secure=' + [ORIGIN_A, ORIGIN_B, ORIGIN_C].join(','),
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true });

    let targets = null;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list');
        targets = await r.json();
        if (Array.isArray(targets) && targets.length) break;
      } catch { /* retry */ }
      await sleep(250);
    }
    if (!targets || !targets.length) throw new Error('CDP 未就绪');
    const page = targets.find((t) => t.type === 'page') || targets[0];
    cdp = await connectCDP(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('WebAuthn.enable');
    const auth = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal',
        hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
      },
    });
    authenticatorId = auth.authenticatorId;
    check('B0 虚拟认证器已挂载', !!authenticatorId, authenticatorId);

    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (r.exceptionDetails) throw new Error('eval 异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      return r.result.value;
    };
    const navigate = async (url) => {
      await cdp.send('Page.navigate', { url });
      const t0 = Date.now();
      while (Date.now() - t0 < 25000) {
        try { if (await evalJs("document.readyState === 'complete'")) break; } catch { /* 切换中 */ }
        await sleep(150);
      }
      await sleep(300);
      await evalJs(B64_HELPERS);
    };

    /* ---------------- Phase A：ca.test 注册 ---------------- */
    console.log('\n=== Phase A: ' + ORIGIN_A + ' 注册（rpId=' + RPID + '） ===');
    await navigate(ORIGIN_A);
    const envA = await evalJs('({ origin: location.origin, secure: window.isSecureContext, hasCreds: !!(navigator.credentials && navigator.credentials.create) })');
    check('A1 页面 origin 为配置域名且是安全上下文', envA.origin === ORIGIN_A && envA.secure === true, envA);
    check('A2 浏览器暴露 navigator.credentials.create', envA.hasCreds === true);

    const regA = await evalJs(`(async () => {
      const opt = await (await fetch('/api/auth/factors/register/options', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'passkey' }),
      })).json();
      const meta = { rpId: opt.rpId, configuredRpId: opt.configuredRpId, currentOrigin: opt.currentOrigin,
        supported: opt.supported, hint: opt.hint || '', suggestedUrl: opt.suggestedUrl || '' };
      if (!opt.challenge) return { stage: 'options', meta };
      let cred = null;
      try {
        cred = await navigator.credentials.create({ publicKey: {
          challenge: window.__b.b64uToBuf(opt.challenge),
          rp: { id: String(opt.rpId || ''), name: String(opt.rpName || 'ContinuousAgent') },
          user: { id: window.__b.b64uToBuf(opt.userId), name: String(opt.userName || 'u'), displayName: String(opt.userDisplayName || 'u') },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }, { type: 'public-key', alg: -8 }],
          authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'preferred' },
          excludeCredentials: (opt.excludeCredentials || []).map((c) => ({ type: 'public-key', id: window.__b.b64uToBuf(c.id) })),
          timeout: 60000,
        } });
      } catch (e) {
        return { stage: 'create-throw', meta, error: String(e && (e.name + ': ' + e.message)) };
      }
      if (!cred) return { stage: 'create-null', meta };
      const att = cred.response;
      const body = {
        kind: 'passkey', label: 'e2e-' + location.hostname, challenge: String(opt.challenge || ''),
        clientDataJSON: window.__b.bufToB64u(att.clientDataJSON),
        attestationObject: window.__b.bufToB64u(att.attestationObject),
      };
      const v = await fetch('/api/auth/factors/register/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const vb = await v.json().catch(() => null);
      return { stage: 'done', meta, status: v.status, body: vb, credId: window.__b.bufToB64u(cred.rawId) };
    })()`);
    console.log('REG-A | ' + JSON.stringify(regA));
    check('A3 options 返回配置的 rpId=ca.test（而非主机名 sub/其它）', regA.meta && regA.meta.rpId === RPID && regA.meta.configuredRpId === RPID, regA.meta);
    check('A4 options 的 currentOrigin 是本次访问来源', !!regA.meta && regA.meta.currentOrigin === ORIGIN_A);
    check('A5 该来源在允许列表中 → supported=true 且无 hint', regA.meta && regA.meta.supported === true && regA.meta.hint === '', regA.meta);
    check('A6 浏览器接受 rpId=ca.test（create 未抛错、返回凭据）', regA.stage === 'done', { stage: regA.stage, error: regA.error });
    check('A7 register/verify 回 200 且保存了凭据 id', regA.stage === 'done' && regA.status === 200 && !!(regA.body && regA.body.ok) && !!(regA.body && regA.body.credential && regA.body.credential.id),
      { status: regA.status, err: regA.body && regA.body.error });
    if (regA.credId) { credIdA = regA.credId; check('A8 认证器返回的 rawId 与落盘 id 一致', !!(regA.body && regA.body.credential && regA.body.credential.id === regA.credId), { rawId: regA.credId, saved: regA.body?.credential?.id }); }
    else check('A8 认证器返回的 rawId 与落盘 id 一致', false, 'no credId');

    const credsOnAuth = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    check('A9 虚拟认证器内 1 枚常驻凭据', Array.isArray(credsOnAuth.credentials) && credsOnAuth.credentials.length === 1 && credsOnAuth.credentials[0].isResidentCredential === true,
      { n: credsOnAuth.credentials?.length, resident: credsOnAuth.credentials?.[0]?.isResidentCredential });

    const factorsFile = path.join(DATA_DIR, 'auth_factors.json');
    const factorsJson = JSON.parse(fs.readFileSync(factorsFile, 'utf8'));
    check('A10 auth_factors.json 落盘 1 条 passkey 凭据', Array.isArray(factorsJson.credentials) && factorsJson.credentials.length === 1 && factorsJson.credentials[0].kind === 'passkey',
      { n: factorsJson.credentials?.length, kind: factorsJson.credentials?.[0]?.kind });

    /* ---------------- Phase B：sub.ca.test 用同一凭据登录 ---------------- */
    console.log('\n=== Phase B: ' + ORIGIN_B + ' 用同一凭据登录（跨域名） ===');
    await navigate(ORIGIN_B);
    const envB = await evalJs('({ origin: location.origin, secure: window.isSecureContext })');
    check('B1 第二个 origin 已加载且安全上下文成立', envB.origin === ORIGIN_B && envB.secure === true, envB);

    const loginB = await evalJs(`(async () => {
      const o = await fetch('/api/auth/login/webauthn/options', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'passkey', scope: 'login' }),
      });
      const opt = await o.json().catch(() => null);
      const meta = { status: o.status, rpId: opt && opt.rpId, configuredRpId: opt && opt.configuredRpId,
        currentOrigin: opt && opt.currentOrigin, supported: opt && opt.supported, hint: (opt && opt.hint) || '',
        allow: (opt && opt.allowCredentials || []).map((c) => c.id) };
      if (o.status !== 200 || !opt || !opt.challenge) return { stage: 'options', meta, error: opt && opt.error };
      let cred = null;
      try {
        cred = await navigator.credentials.get({ publicKey: {
          challenge: window.__b.b64uToBuf(opt.challenge),
          rpId: String(opt.rpId || ''),
          allowCredentials: (opt.allowCredentials || []).map((c) => ({ type: 'public-key', id: window.__b.b64uToBuf(c.id) })),
          userVerification: 'preferred',
          timeout: 60000,
        } });
      } catch (e) {
        return { stage: 'get-throw', meta, error: String(e && (e.name + ': ' + e.message)) };
      }
      if (!cred) return { stage: 'get-null', meta };
      const resp = cred.response;
      const v = await fetch('/api/auth/login/webauthn/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          credentialId: window.__b.bufToB64u(cred.rawId),
          challenge: String(opt.challenge || ''),
          clientDataJSON: window.__b.bufToB64u(resp.clientDataJSON),
          authenticatorData: window.__b.bufToB64u(resp.authenticatorData),
          signature: window.__b.bufToB64u(resp.signature),
        }),
      });
      const vb = await v.json().catch(() => null);
      return { stage: 'done', meta, status: v.status, body: vb, usedId: window.__b.bufToB64u(cred.rawId) };
    })()`);
    console.log('LOGIN-B | ' + JSON.stringify({ ...loginB, body: loginB.body && { ok: loginB.body.ok, need2fa: loginB.body.need2fa, hasToken: typeof loginB.body.token === 'string', error: loginB.body.error } }));
    check('B2 sub 域上 options 返回同一 rpId=ca.test', !!loginB.meta && loginB.meta.rpId === RPID, loginB.meta);
    check('B3 该来源也在允许列表 → supported=true', !!loginB.meta && loginB.meta.supported === true && loginB.meta.hint === '', loginB.meta);

    check('B4 allowCredentials 就是 ca.test 上注册的那枚凭据', !!loginB.meta && loginB.meta.allow.length === 1 && loginB.meta.allow[0] === credIdA,
      { allow: loginB.meta && loginB.meta.allow, registered: credIdA });
    check('B5 浏览器允许在 sub.ca.test 使用 rpId=ca.test 的凭据（get 未抛错）', loginB.stage === 'done', { stage: loginB.stage, error: loginB.error });
    check('B6 Passkey 登录成功（verify 200 + 下发令牌）', loginB.stage === 'done' && loginB.status === 200 && typeof (loginB.body && loginB.body.token) === 'string' && loginB.body.token.length >= 32,
      { status: loginB.status, err: loginB.body && loginB.body.error });
    check('B7 用的是同一枚凭据（rawId 相同）', !!loginB.usedId && loginB.usedId === credIdA, { used: loginB.usedId, registered: credIdA });

    if (loginB.body && typeof loginB.body.token === 'string') {
      const token = loginB.body.token;
      tokenB = token;
      const stateRes = await fetch('http://127.0.0.1:' + PORT + '/api/state', { headers: { Authorization: 'Bearer ' + token } });
      check('B8 用 B 域拿到的令牌可访问 /api/state（200）', stateRes.status === 200, { status: stateRes.status });
      const noTok = await fetch('http://127.0.0.1:' + PORT + '/api/state');
      check('B9 设了凭据后未登录访问 /api/state 被 401 拦下（对照组）', noTok.status === 401, { status: noTok.status });
    } else {
      check('B8 用 B 域拿到的令牌可访问 /api/state（200）', false, 'no token');
      check('B9 设了凭据后未登录访问 /api/state 被 401 拦下（对照组）', false, 'no token');
    }

    /* ---------------- Phase D：回 ca.test 仍可登录 ---------------- */
    console.log('\n=== Phase D: 回到 ' + ORIGIN_A + ' 仍可登录 ===');
    await navigate(ORIGIN_A);
    const loginD = await evalJs(`(async () => {
      const o = await fetch('/api/auth/login/webauthn/options', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'passkey', scope: 'login' }),
      });
      const opt = await o.json().catch(() => null);
      if (o.status !== 200 || !opt || !opt.challenge) return { stage: 'options', status: o.status, meta: opt };
      let cred = null;
      try {
        cred = await navigator.credentials.get({ publicKey: {
          challenge: window.__b.b64uToBuf(opt.challenge),
          rpId: String(opt.rpId || ''),
          allowCredentials: (opt.allowCredentials || []).map((c) => ({ type: 'public-key', id: window.__b.b64uToBuf(c.id) })),
          userVerification: 'preferred', timeout: 60000,
        } });
      } catch (e) { return { stage: 'get-throw', error: String(e && e.message) }; }
      if (!cred) return { stage: 'get-null' };
      const r = cred.response;
      const v = await fetch('/api/auth/login/webauthn/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          credentialId: window.__b.bufToB64u(cred.rawId), challenge: String(opt.challenge || ''),
          clientDataJSON: window.__b.bufToB64u(r.clientDataJSON),
          authenticatorData: window.__b.bufToB64u(r.authenticatorData),
          signature: window.__b.bufToB64u(r.signature),
        }),
      });
      const vb = await v.json().catch(() => null);
      return { stage: 'done', status: v.status, hasToken: typeof (vb && vb.token) === 'string', error: vb && vb.error };
    })()`);
    check('D1 回到原域后仍能 Passkey 登录（200 + 令牌）', loginD.stage === 'done' && loginD.status === 200 && loginD.hasToken === true, loginD);

    /* ---------------- Phase C：不在允许来源的域名 ---------------- */
    console.log('\n=== Phase C: ' + ORIGIN_C + ' 不在允许来源 ===');
    await navigate(ORIGIN_C);
    const envC = await evalJs('({ origin: location.origin, secure: window.isSecureContext })');
    check('C1 第三个 origin 已加载且安全上下文成立（排除 secure context 干扰）', envC.origin === ORIGIN_C && envC.secure === true, envC);
    // 对照：设了首个凭据后，注册新凭据必须已登录（不带令牌应 401）
    const noTokReg = await evalJs(`(async () => {
      const o = await fetch('/api/auth/factors/register/options', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'passkey' }) });
      return { status: o.status };
    })()`);
    check('C0 不带令牌请求注册接口被 401 拦下（注册必须已登录）', noTokReg.status === 401, noTokReg);
    await evalJs('window.__tok = ' + JSON.stringify(tokenB) + '; true');
    const regC = await evalJs(`(async () => {
      const o = await fetch('/api/auth/factors/register/options', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + window.__tok }, body: JSON.stringify({ kind: 'passkey' }),
      });
      const opt = await o.json().catch(() => null);
      return { status: o.status, rpId: opt && opt.rpId, supported: opt && opt.supported, hint: (opt && opt.hint) || '', currentOrigin: opt && opt.currentOrigin };
    })()`);
    check('C2 不在允许来源的域名 → supported=false', regC.status === 200 && regC.supported === false, regC);
    check('C3 hint 说明「不在允许来源」并给出该来源', /允许来源/.test(regC.hint) && regC.hint.includes(ORIGIN_C), regC.hint);
    check('C4 rpId 仍返回配置值（是来源被拒，不是 rpId 失效）', regC.rpId === RPID, regC);

    /* ---------------- Phase E：清空允许来源 → 回到「只认当前地址」 ---------------- */
    console.log('\n=== Phase E: 清空允许来源后回到默认语义 ===');
    const setRes = await fetch('http://127.0.0.1:' + PORT + '/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokenB },
      body: JSON.stringify({ webauthnRpId: RPID, webauthnOrigins: '' }),
    });
    check('E1 清空 webauthnOrigins 成功（200）', setRes.status === 200, { status: setRes.status });
    await navigate(ORIGIN_C);
    // navigate 会重建 JS 上下文，令牌得重新注入（上一轮 E2/E3 假失败的根因）
    await evalJs('window.__tok = ' + JSON.stringify(tokenB) + '; true');
    const regE = await evalJs(`(async () => {
      const o = await fetch('/api/auth/factors/register/options', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + window.__tok }, body: JSON.stringify({ kind: 'passkey' }) });
      const opt = await o.json().catch(() => null);
      return { status: o.status, supported: opt && opt.supported, hint: (opt && opt.hint) || '' };
    })()`);
    check('E2 未配来源时非 https 域名又变回 supported=false（默认零放宽）', regE.status === 200 && regE.supported === false && /安全上下文|https/i.test(regE.hint), regE);

    await navigate(ORIGIN_A);
    await evalJs('window.__tok = ' + JSON.stringify(tokenB) + '; true');
    const regE2 = await evalJs(`(async () => {
      const o = await fetch('/api/auth/factors/register/options', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + window.__tok }, body: JSON.stringify({ kind: 'passkey' }) });
      const opt = await o.json().catch(() => null);
      return { status: o.status, supported: opt && opt.supported, rpId: opt && opt.rpId, hint: (opt && opt.hint) || '' };
    })()`);
    check('E3 未配来源时 ca.test(http) 也判不可用（不允许隐式放宽）', regE2.status === 200 && regE2.supported === false && regE2.rpId === RPID, regE2);
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    if (chrome && chrome.pid) await new Promise((r) => { spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' }).on('exit', r); setTimeout(r, 4000); });
    if (server && server.pid) await new Promise((r) => { spawn('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' }).on('exit', r); setTimeout(r, 4000); });
    await sleep(600);
    const stillUp = await fetch('http://127.0.0.1:' + PORT + '/api/auth/state').then(() => true).catch(() => false);
    check('Z1 实例已退出、端口已释放', stillUp === false, { stillUp });
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('\n---------------------------------------------');
  if (failures.length) {
    console.log('WEBAUTHN-MULTIORIGIN FAILED: ' + pass + ' passed, ' + failures.length + ' failed');
    console.log('失败项: ' + failures.join(' / '));
    process.exitCode = 1;
  } else {
    console.log('WEBAUTHN-MULTIORIGIN OK: ' + pass + '/' + pass + ' 项通过');
  }
}

main().catch((e) => {
  console.error('SCRIPT ERROR: ' + (e && e.stack || e));
  process.exitCode = 1;
});
