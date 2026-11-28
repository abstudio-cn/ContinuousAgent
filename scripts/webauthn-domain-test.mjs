#!/usr/bin/env node
/**
 * WebAuthn「invalid domain」（IP 地址不能当 rp.id）修复的回归。
 *
 * 三节：
 *  1) 源码 / 编译产物接线：服务端判定函数 + 两处 options 响应字段 + 客户端预检/提示组件
 *  2) 客户端函数行为：从 dist/public/client/main.js 提取 webauthnEnvIssue / webauthnErrorText 求值
 *  3) 服务端行为：隔离实例 + 伪造 Host 头，断言 supported / suggestedUrl / hint / rpId
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const fails = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('PASS ' + name);
  } else {
    fails.push(name + (detail === undefined ? '' : ' → ' + JSON.stringify(detail)));
    console.log('FAIL ' + name + (detail === undefined ? '' : ' → ' + JSON.stringify(detail)));
  }
}

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

// ---------------------------------------------------------------- 1) 接线

const serverTs = read('src/server/index.ts');
const clientTs = read('src/client/main.ts');
const serverJs = read('dist/server/index.js');
const clientJs = read('dist/public/client/main.js');

ok('1.1 源码定义 isIpLiteralHost / isLoopbackHost / bareHost',
  count(serverTs, 'function isIpLiteralHost(') === 1
  && count(serverTs, 'function isLoopbackHost(') === 1
  && count(serverTs, 'function bareHost(') === 1);

ok('1.2 两处 options + /api/auth/state 都带 supported/hint/suggestedUrl',
  count(serverTs, 'supported: ctx.supported') === 3
  && count(serverTs, 'hint: ctx.hint') === 3
  && count(serverTs, 'suggestedUrl: ctx.suggestedUrl') === 3);

ok('1.3 服务端产物含判定逻辑', count(serverJs, 'isIpLiteralHost(') >= 2
  && count(serverJs, 'isLoopbackHost(') >= 2
  && count(serverJs, 'supported: ctx.supported') === 3);

ok('1.4 webAuthnContext 自身有「IP 字面量 → supported:false」分支',
  /isIpLiteralHost\(plain\)\)\s*\{/.test(serverTs)
  && serverTs.includes('WebAuthn 要求 rp.id 是有效域名'));

ok('1.5 源码含「非 https 且非 localhost」分支',
  serverTs.includes("if (!https && plain !== 'localhost'")
  && serverTs.includes('!trustedByConfig'));

ok('1.6 客户端定义预检/错误映射/提示组件',
  count(clientTs, 'function webauthnEnvIssue(') === 1
  && count(clientTs, 'function webauthnErrorText(') === 1
  && count(clientTs, 'function webAuthnBlockedNotice(') === 1);

ok('1.7 客户端三处 UI 都挂了提示（定义 1 + 调用 3）',
  count(clientTs, 'webAuthnBlockedNotice(') === 4, count(clientTs, 'webAuthnBlockedNotice('));

// 两个调用入口的预检返回完全同形；webauthnErrorText 里只有 const env 没有这个返回语句，天然不会被算进来
const precheckLine = 'if (!env.ok) return { ok: false, error: env.hint, suggestedUrl: env.suggestedUrl };';
ok('1.8 webauthnAssert / webauthnRegister 都先过预检',
  count(clientTs, precheckLine) === 2,
  count(clientTs, precheckLine));

ok('1.9 客户端产物含新符号',
  count(clientJs, 'webauthnEnvIssue') >= 3
  && count(clientJs, 'webAuthnBlockedNotice(') === 4
  && clientJs.includes('invalid domain'));

// ------------------------------------------------- 2) 客户端函数行为

function extractFnSource(src, name) {
  const anchor = 'function ' + name + '(';
  const at = src.indexOf(anchor);
  if (at < 0) return null;
  let i = src.indexOf('(', at);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  let j = src.indexOf('{', i);
  let inner = 0;
  for (; j < src.length; j++) {
    if (src[j] === '{') inner += 1;
    else if (src[j] === '}') {
      inner -= 1;
      if (inner === 0) break;
    }
  }
  return src.slice(at, j + 1);
}

const envSrc = extractFnSource(clientJs, 'webauthnEnvIssue');
const errSrc = extractFnSource(clientJs, 'webauthnErrorText');
ok('2.0 能从产物提取两个函数体', !!envSrc && !!errSrc);

// 第二个形参与模块级变量同名，用于注入服务端下发的 WebAuthn 环境（传 null = 走本地兜底判定）
const build = (loc, remote) => new Function('location', 'authWebauthnEnv', envSrc + '\n' + errSrc
  + '\nreturn { webauthnEnvIssue, webauthnErrorText };')(loc, remote === undefined ? null : remote);

const locOf = (hostname, protocol = 'http:', port = '7800', pathname = '/') => ({ hostname, protocol, port, pathname });

const atLoopbackIp = build(locOf('127.0.0.1'));
ok('2.1 http://127.0.0.1:7800 判为不可用', atLoopbackIp.webauthnEnvIssue().ok === false);
ok('2.2 回环 IP 给出 http://localhost:7800/ 替代地址',
  atLoopbackIp.webauthnEnvIssue().suggestedUrl === 'http://localhost:7800/', atLoopbackIp.webauthnEnvIssue().suggestedUrl);
ok('2.3 提示里写明 IP + invalid domain 字样',
  atLoopbackIp.webauthnEnvIssue().hint.includes('127.0.0.1')
  && atLoopbackIp.webauthnEnvIssue().hint.includes('This is an invalid domain'));
ok('2.4 https 回环 IP 的替代地址沿用 https',
  build(locOf('127.0.0.1', 'https:', '')).webauthnEnvIssue().suggestedUrl === 'https://localhost/',
  build(locOf('127.0.0.1', 'https:', '')).webauthnEnvIssue().suggestedUrl);
ok('2.5 IPv6 回环（::1）也能给 localhost 替代地址',
  build(locOf('[::1]')).webauthnEnvIssue().suggestedUrl === 'http://localhost:7800/',
  build(locOf('[::1]')).webauthnEnvIssue().suggestedUrl);
ok('2.6 局域网 IP 没有 localhost 兜底',
  build(locOf('192.168.1.9')).webauthnEnvIssue().ok === false
  && build(locOf('192.168.1.9')).webauthnEnvIssue().suggestedUrl === '');
ok('2.7 http://localhost:7800 判为可用',
  build(locOf('localhost')).webauthnEnvIssue().ok === true);
ok('2.8 https 域名判为可用',
  build(locOf('ca.example.com', 'https:', '443')).webauthnEnvIssue().ok === true);
ok('2.9 http 域名判为不可用（非安全上下文）',
  build(locOf('ca.example.com', 'http:', '')).webauthnEnvIssue().ok === false
  && build(locOf('ca.example.com', 'http:', '')).webauthnEnvIssue().hint.includes('https://'));
ok('2.10 errorText 把 invalid domain 翻成中文（IP 场景）',
  atLoopbackIp.webauthnErrorText(new Error('This is an invalid domain.')).includes('IP'));
ok('2.11 errorText 在可用域名下也给中文兜底（不吐英文原文）',
  !build(locOf('localhost')).webauthnErrorText(new Error('This is an invalid domain.')).includes('invalid domain'));
ok('2.12 errorText 其它错误原样透传',
  build(locOf('localhost')).webauthnErrorText(new Error('NotAllowedError: user cancelled')) === 'NotAllowedError: user cancelled');

// ---- 2.13+ 服务端下发的环境优先（P7：可配置 RP ID / 允许来源）----
const remoteEnv = (over) => Object.assign({
  rpId: 'ca.example.com', origins: ['https://ca.example.com'], configuredRpId: 'ca.example.com',
  currentOrigin: 'https://ca.example.com', supported: true, hint: '', suggestedUrl: '',
}, over || {});

ok('2.13 服务端判可用 → 客户端直接放行（即使地址是 IP）',
  build(locOf('127.0.0.1'), remoteEnv({ currentOrigin: 'http://127.0.0.1:7800' })).webauthnEnvIssue().ok === true);

ok('2.14 服务端判不可用 → 客户端采用服务端 hint 与替代地址',
  (() => {
    const r = build(locOf('localhost'), remoteEnv({
      supported: false,
      hint: '当前访问地址不在允许来源内：请改用 https://ca.example.com',
      suggestedUrl: 'https://ca.example.com',
    })).webauthnEnvIssue();
    return r.ok === false && r.hint.includes('允许来源') && r.suggestedUrl === 'https://ca.example.com';
  })());

ok('2.15 服务端没给 hint 时用 rpId 拼兜底文案',
  (() => {
    const r = build(locOf('localhost'), remoteEnv({ supported: false, hint: '', suggestedUrl: '' })).webauthnEnvIssue();
    return r.ok === false && r.hint.includes('https://ca.example.com');
  })());

ok('2.16 拉不到环境快照时回落本地判定（IP 仍判不可用）',
  build(locOf('127.0.0.1'), null).webauthnEnvIssue().ok === false);

// --------------------------------------------------- 3) 服务端行为

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port;
    srv.close(() => resolve(p));
  });
});

const request = (port, method, pathname, body, headers) => new Promise((resolve, reject) => {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = http.request({
    host: '127.0.0.1',
    port,
    method,
    path: pathname,
    headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, headers || {}),
  }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => {
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      resolve({ status: res.statusCode, data: parsed, text });
    });
  });
  req.on('error', reject);
  req.setTimeout(15000, () => req.destroy(new Error('timeout')));
  req.end(payload);
});

async function main() {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-webauthn-'));
  const wsDir = path.join(dataDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ workspacePath: wsDir, continuousMode: false }, null, 2), 'utf8');

  const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      HOST: '127.0.0.1',
      CONTINUOUS_AGENT_DATA_DIR: dataDir,
    }),
    stdio: 'ignore',
  });

  try {
    let up = false;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await request(port, 'GET', '/api/state');
        if (r.status === 200) { up = true; break; }
      } catch { /* 未就绪 */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    ok('3.0 隔离实例已就绪', up);
    if (!up) return;

    const regOpts = (host) => request(port, 'POST', '/api/auth/factors/register/options', { kind: 'passkey' }, { Host: host });

    const ipRes = await regOpts('127.0.0.1:' + port);
    ok('3.1 注册 options 在 IP Host 下返回 200', ipRes.status === 200, ipRes.status);
    ok('3.2 IP Host → supported=false', ipRes.data && ipRes.data.supported === false, ipRes.data && ipRes.data.supported);
    ok('3.3 IP Host → rpId 仍是主机名（不带端口）', ipRes.data && ipRes.data.rpId === '127.0.0.1', ipRes.data && ipRes.data.rpId);
    ok('3.4 IP Host → suggestedUrl 指到 localhost 同端口',
      ipRes.data && ipRes.data.suggestedUrl === 'http://localhost:' + port, ipRes.data && ipRes.data.suggestedUrl);
    ok('3.5 IP Host → hint 说明原因', !!(ipRes.data && /IP|域名|invalid domain/.test(String(ipRes.data.hint))), ipRes.data && ipRes.data.hint);

    const localRes = await regOpts('localhost:' + port);
    ok('3.6 localhost Host → supported=true', localRes.data && localRes.data.supported === true, localRes.data && localRes.data.supported);
    ok('3.7 localhost Host → hint 为空', localRes.data && localRes.data.hint === '', localRes.data && localRes.data.hint);
    ok('3.8 localhost Host → suggestedUrl 为空', localRes.data && localRes.data.suggestedUrl === '', localRes.data && localRes.data.suggestedUrl);

    const lanRes = await regOpts('192.168.1.9:' + port);
    ok('3.9 局域网 IP → supported=false 且无 localhost 兜底',
      lanRes.data && lanRes.data.supported === false && lanRes.data.suggestedUrl === '',
      { supported: lanRes.data && lanRes.data.supported, url: lanRes.data && lanRes.data.suggestedUrl });

    const httpDomain = await regOpts('ca.example.com');
    ok('3.10 http 域名 → supported=false（非安全上下文）', httpDomain.data && httpDomain.data.supported === false, httpDomain.data && httpDomain.data.supported);

    const noHost = await request(port, 'POST', '/api/auth/factors/register/options', { kind: 'passkey' }, { Host: 'localhost' });
    ok('3.11 无端口 Host 也能正确判定', noHost.data && noHost.data.supported === true, noHost.data && noHost.data.supported);
  } finally {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
    await new Promise((r) => setTimeout(r, 600));
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 占用中，留给系统清理 */ }
    ok('3.12 实例退出后端口已释放', await (async () => {
      for (let i = 0; i < 40; i++) {
        const free = await new Promise((resolve) => {
          const srv = net.createServer();
          srv.once('error', () => resolve(false));
          srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
        });
        if (free) return true;
        await new Promise((r) => setTimeout(r, 150));
      }
      return false;
    })());
  }
}

main().catch((e) => {
  fails.push('未捕获异常：' + (e && e.stack ? e.stack : e));
}).then(() => {
  console.log('');
  if (fails.length) {
    console.log('WEBAUTHN-DOMAIN FAILED: ' + fails.length + ' 项失败');
    fails.forEach((f) => console.log(' - ' + f));
    process.exit(1);
  }
  console.log('WEBAUTHN-DOMAIN OK: ' + pass + '/' + pass + ' 项通过');
});
