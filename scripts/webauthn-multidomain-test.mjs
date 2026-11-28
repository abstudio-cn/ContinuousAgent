#!/usr/bin/env node
/**
 * P7 回归：可配置 RP ID + 允许来源（多域名 / 跨设备 Passkey）。
 *
 * 三节：
 *  1) 源码 / 产物接线：parseRpId / parseAllowedOrigins / webAuthnContext / /api/auth/state / 客户端字段
 *  2) 服务端行为（隔离实例 + 伪造 Host）：默认零变化、配置生效、越界拦截、非法配置回退
 *  3) 清理：实例退出、端口释放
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
const settingsTs = read('src/server/settings.ts');
const clientTs = read('src/client/main.ts');
const serverJs = read('dist/server/index.js');
const clientJs = read('dist/public/client/main.js');

ok('1.1 源码定义 parseRpId / parseAllowedOrigins 各一处',
  count(serverTs, 'function parseRpId(') === 1 && count(serverTs, 'function parseAllowedOrigins(') === 1,
  { rpId: count(serverTs, 'function parseRpId('), origins: count(serverTs, 'function parseAllowedOrigins(') });

ok('1.2 webAuthnContext 返回体带 configuredRpId 与 currentOrigin',
  count(serverTs, 'configuredRpId') >= 4 && count(serverTs, 'currentOrigin') >= 3,
  { configuredRpId: count(serverTs, 'configuredRpId'), currentOrigin: count(serverTs, 'currentOrigin') });

ok('1.3 配置的 rpId 优先于主机名',
  serverTs.includes('const rpId = configuredRpId || hostname;'));

ok('1.4 允许来源留空时才接受当前地址的两种写法',
  serverTs.includes("configuredOrigins.length > 0 ? configuredOrigins : ['http://' + host, 'https://' + host]"));

ok('1.5 配了 rpId 的 IP 访问会引导到 https://<rpId>',
  serverTs.includes("tail = '请改用 https://' + configuredRpId + portSuffix + ' 访问"));

ok('1.6 /api/auth/state 下发 webauthn 环境',
  count(serverTs, 'webauthn: {') === 1 && count(serverTs, 'origins: ctx.origin') === 1);

ok('1.7 设置项默认空串 + mergeSettings 清洗',
  count(settingsTs, 'webauthnRpId') >= 2 && count(settingsTs, 'webauthnOrigins') >= 2,
  { rpId: count(settingsTs, 'webauthnRpId'), origins: count(settingsTs, 'webauthnOrigins') });

ok('1.8 服务端产物含新逻辑',
  count(serverJs, 'parseRpId(') >= 2 && count(serverJs, 'parseAllowedOrigins(') >= 2
  && count(serverJs, 'configuredRpId') >= 4,
  { rpId: count(serverJs, 'parseRpId('), configured: count(serverJs, 'configuredRpId') });

ok('1.9 客户端「账户」分区有 RP ID / 允许来源两个字段',
  count(clientTs, "key: 'webauthnRpId'") === 1 && count(clientTs, "key: 'webauthnOrigins'") === 1,
  { rpId: count(clientTs, "key: 'webauthnRpId'"), origins: count(clientTs, "key: 'webauthnOrigins'") });

ok('1.10 客户端预检优先采用服务端环境',
  clientJs.includes('authWebauthnEnv') && count(clientJs, 'authWebauthnEnv') >= 3,
  count(clientJs, 'authWebauthnEnv'));

ok('1.11 保存设置后刷新 WebAuthn 环境',
  /authSnapshot = await fetchAuthSnapshot\(\);/.test(clientTs));

// --------------------------------------------------- 2) 服务端行为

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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-webauthn-md-'));
  const wsDir = path.join(dataDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'),
    JSON.stringify({ workspacePath: wsDir, continuousMode: false }, null, 2), 'utf8');

  const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      HOST: '127.0.0.1',
      CONTINUOUS_AGENT_DATA_DIR: dataDir,
    }),
    stdio: 'ignore',
  });

  const regOpts = (host) => request(port, 'POST', '/api/auth/factors/register/options', { kind: 'passkey' }, { Host: host });
  const authState = (host) => request(port, 'GET', '/api/auth/state', undefined, { Host: host });
  const setSettings = (patch) => request(port, 'POST', '/api/settings', patch, { Host: '127.0.0.1:' + port });

  try {
    let up = false;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await request(port, 'GET', '/api/state');
        if (r.status === 200) { up = true; break; }
      } catch { /* 未就绪 */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    ok('2.0 隔离实例已就绪', up);
    if (!up) return;

    // ---- 默认态：未配置时行为与 P3 完全一致 ----
    const d1 = await regOpts('sub.example.test:' + port);
    ok('2.1 未配置：http 域名 rpId 取主机名', d1.data && d1.data.rpId === 'sub.example.test', d1.data && d1.data.rpId);
    ok('2.2 未配置：http 域名判不可用（非安全上下文）', d1.data && d1.data.supported === false, d1.data && d1.data.supported);
    ok('2.3 未配置：configuredRpId 为空串', d1.data && d1.data.configuredRpId === '', d1.data && d1.data.configuredRpId);

    const s0 = await authState('127.0.0.1:' + port);
    ok('2.4 /api/auth/state: 未配置时 origins 为当前地址的 http/https 两种写法',
      s0.data && s0.data.webauthn && Array.isArray(s0.data.webauthn.origins)
      && s0.data.webauthn.origins.length === 2
      && s0.data.webauthn.origins.includes('http://127.0.0.1:' + port),
      s0.data && s0.data.webauthn);

    // ---- 配置态：rpId=example.test，允许来源含 sub 子域 ----
    const cfg = await setSettings({
      webauthnRpId: 'example.test',
      webauthnOrigins: 'http://sub.example.test:' + port + '\nexample.test',
    });
    ok('2.5 设置接口写入 rpId / 允许来源', cfg.status === 200, cfg.status);

    const c1 = await regOpts('sub.example.test:' + port);
    ok('2.6 配置后：子域 + 已列入来源 → 可用', c1.data && c1.data.supported === true, c1.data && c1.data.supported);
    ok('2.7 配置后：rpId 用配置值而非主机名', c1.data && c1.data.rpId === 'example.test', c1.data && c1.data.rpId);
    ok('2.8 配置后：challenge 仍正常下发', !!(c1.data && typeof c1.data.challenge === 'string' && c1.data.challenge.length > 10));

    const s1 = await authState('sub.example.test:' + port);
    const w1 = s1.data && s1.data.webauthn;
    ok('2.9 /api/auth/state 回配置后的 rpId 与归一化来源（省略协议默认 https）',
      !!w1 && w1.rpId === 'example.test' && w1.configuredRpId === 'example.test'
      && w1.origins.includes('http://sub.example.test:' + port)
      && w1.origins.includes('https://example.test'),
      w1);

    const c2 = await regOpts('other.example.test:' + port);
    ok('2.10 同一 rpId 名下但不在允许来源 → 拦住并提示允许来源',
      c2.data && c2.data.supported === false && /允许来源/.test(String(c2.data.hint)),
      { supported: c2.data && c2.data.supported, hint: c2.data && c2.data.hint });

    const c3 = await regOpts('example.test:' + port);
    ok('2.11 配了来源就只认列表：rpId 本身未带端口的那条不算（端口不同）',
      c3.data && c3.data.supported === false && /允许来源/.test(String(c3.data.hint)),
      { supported: c3.data && c3.data.supported, hint: c3.data && c3.data.hint });

    const c4 = await regOpts('ca.test:' + port);
    ok('2.12 不在 rpId 名下的域名 → 提示 RP ID 不匹配',
      c4.data && c4.data.supported === false && /RP ID/.test(String(c4.data.hint)),
      { supported: c4.data && c4.data.supported, hint: c4.data && c4.data.hint });

    const c5 = await regOpts('127.0.0.1:' + port);
    ok('2.13 配了 rpId 的 IP 访问 → 引导到 https://<rpId>，不给 localhost 兜底',
      c5.data && c5.data.supported === false
      && String(c5.data.hint).includes('https://example.test')
      && c5.data.suggestedUrl === '',
      { hint: c5.data && c5.data.hint, url: c5.data && c5.data.suggestedUrl });

    // ---- 非法配置：静默回退，不阻断服务 ----
    const bad1 = await setSettings({ webauthnRpId: '127.0.0.1' });
    ok('2.14 非法 rpId（IP）设置不报错', bad1.status === 200, bad1.status);
    const e1 = await regOpts('127.0.0.1:' + port);
    ok('2.15 非法 rpId 被丢弃 → configuredRpId 空、rpId 回落主机名',
      e1.data && e1.data.configuredRpId === '' && e1.data.rpId === '127.0.0.1',
      { configured: e1.data && e1.data.configuredRpId, rpId: e1.data && e1.data.rpId });

    const bad2 = await setSettings({ webauthnOrigins: 'not a url\nhttp://sub.example.test:' + port });
    ok('2.16 非法来源设置不报错', bad2.status === 200, bad2.status);
    const s2 = await authState('127.0.0.1:' + port);
    ok('2.17 非法来源项被丢弃，只留合法项',
      s2.data && s2.data.webauthn && s2.data.webauthn.origins.length === 1
      && s2.data.webauthn.origins[0] === 'http://sub.example.test:' + port,
      s2.data && s2.data.webauthn && s2.data.webauthn.origins);

    // ---- 清空后回到默认 ----
    await setSettings({ webauthnRpId: '', webauthnOrigins: '' });
    const s3 = await authState('127.0.0.1:' + port);
    ok('2.18 清空配置后回到默认（configuredRpId 空 + origins 当前地址两种写法）',
      s3.data && s3.data.webauthn && s3.data.webauthn.configuredRpId === ''
      && s3.data.webauthn.origins.length === 2,
      s3.data && s3.data.webauthn);
  } finally {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
    await new Promise((r) => setTimeout(r, 600));
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 占用中，留给系统清理 */ }
    ok('2.19 实例退出后端口已释放', await (async () => {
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
    console.log('WEBAUTHN-MULTIDOMAIN FAILED: ' + fails.length + ' 项失败');
    fails.forEach((f) => console.log(' - ' + f));
    process.exit(1);
  }
  console.log('WEBAUTHN-MULTIDOMAIN OK: ' + pass + '/' + pass + ' 项通过');
});
