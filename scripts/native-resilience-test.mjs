// 原生桥接自愈回归：模拟「宿主进程被外部强杀（退出码 1、零 stderr）」，
// 断言 NativeBridge 能自动重启、恢复可用，并告知上层（前端横幅据此消失）。
//   npm run build && node scripts/native-resilience-test.mjs
// 复用线上故障签名：taskkill /F 终结 powershell → 退出码 1 且 stderr 为空。

import { execFileSync } from 'node:child_process';
import { NativeBridge } from '../dist/server/native.js';

let pass = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    pass++;
    return true;
  }
  failed++;
  console.log('FAIL ' + name + (extra !== undefined ? '\n     ' + String(extra).replace(/\n/g, '\n     ') : ''));
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';

async function waitFor(fn, timeoutMs, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

function killHost(pid) {
  // /F 强杀：与线上故障同样的签名（exit code = 1，无 stderr 输出）
  execFileSync('taskkill', ['/F', '/PID', String(pid)], { stdio: 'ignore' });
}

/**
 * 强杀后必须**先等掉线被观测到**再等恢复：
 * kill 只是发信号，child 的 exit 事件是稍后才派发的，
 * 立刻判 `available===true` 会在「还没派发退出」的窗口里误判成「已恢复」（旧 pid 未变）。
 */
async function killAndWaitDown(pid, label) {
  killHost(pid);
  const down = await waitFor(() => native.available === false, 6000);
  check(label + ' 掉线被观测到', down, 'detail=' + native.detail);
  return down;
}

process.on('unhandledRejection', (e) => {
  console.log('UNHANDLED-REJECTION: ' + (e && e.message ? e.message : String(e)));
});

const native = new NativeBridge();
const events = [];
native.setChangeListener((available, detail) => events.push({ available, detail, at: stamp() }));

console.log('=== 1) 正常启动 ===');
const okStart = await native.start();
check('1.1 start() 成功', okStart === true, native.detail);
check('1.2 available = true', native.available === true, native.detail);
check('1.3 拿到宿主 pid', typeof native.pid === 'number' && native.pid > 0, native.pid);
check('1.4 启动即通知上层 true', events.some((e) => e.available === true), JSON.stringify(events));
const ping1 = await native.request('ping', {}, 15000);
check('1.5 ping 通', !!ping1 && typeof ping1.pid === 'number', JSON.stringify(ping1));

console.log('=== 2) 模拟线上故障：外部强杀宿主进程 ===');
const pid1 = native.pid;
killHost(pid1);
const sawDown = await waitFor(() => events.some((e) => e.available === false), 5000);
check('2.1 掉线被立即感知并通知上层', sawDown, JSON.stringify(events));
const downEvent = events.find((e) => e.available === false);
check('2.2 掉线文案就是线上那句「退出，代码 1」', !!downEvent && /原生桥接进程退出，代码 1/.test(downEvent.detail), downEvent && downEvent.detail);
check('2.3 available 已置 false', native.available === false, native.detail);

console.log('=== 3) 自动重启（1s 退避）===');
const tHeal = Date.now();
const healed = await waitFor(() => native.available === true, 20000);
const healMs = Date.now() - tHeal;
check('3.1 无需外部干预即恢复可用', healed, '等待 ' + healMs + 'ms；detail=' + native.detail);
check('3.2 恢复耗时在退避窗口内（< 20s）', healed && healMs < 20000, healMs + 'ms');
check('3.3 换成了新宿主进程', healed && native.pid !== pid1, '旧 ' + pid1 + ' 新 ' + native.pid);
check('3.4 恢复后通知上层 true', events.filter((e) => e.available === true).length >= 2, JSON.stringify(events.map((e) => e.available)));
const ping2 = await native.request('ping', {}, 15000);
check('3.5 恢复后 ping 通', !!ping2 && ping2.pid !== ping1.pid, JSON.stringify(ping2));

console.log('=== 4) 连续崩溃仍能自愈（退避递增不失效）===');
const pid2 = native.pid;
await killAndWaitDown(pid2, '4.0');
const healed2 = await waitFor(() => native.available === true, 25000);
check('4.1 第二次崩溃后同样恢复', healed2, native.detail);
check('4.2 又是新进程', healed2 && native.pid !== pid2, '旧 ' + pid2 + ' 新 ' + native.pid);
const ping3 = await native.request('ping', {}, 15000);
check('4.3 二次恢复后 ping 通', !!ping3, JSON.stringify(ping3));

console.log('=== 5) 懒重连：请求入口能把桥接拉起来 ===');
const pid3 = native.pid;
await killAndWaitDown(pid3, '5.0');
// 此时桥接已死（available=false）：request() 必须先重连再发，而不是直接报不可用
const ping4 = await native.request('ping', {}, 20000).catch((e) => ({ error: e.message }));
check('5.1 掉线后直接 request 也能成功（先重连）', !!ping4 && typeof ping4.pid === 'number', JSON.stringify(ping4));

console.log('=== 6) stop() 后不再重启 ===');
native.stop();
const stopped = await waitFor(() => native.available === false, 8000);
check('6.1 stop() 后置为不可用', stopped, native.detail);
const upCount = events.filter((e) => e.available === true).length;
await sleep(3000);
check('6.2 3 秒内没有再自动拉起', native.available === false && events.filter((e) => e.available === true).length === upCount, JSON.stringify(events.map((e) => e.available)));
const afterStop = await native.request('ping', {}, 5000).catch((e) => ({ error: e.message }));
check('6.3 stop() 后请求被拒绝且文案明确', !!afterStop && afterStop.error === '原生桥接已关闭', JSON.stringify(afterStop));

console.log('');
console.log('事件序列（available / 时刻）：' + events.map((e) => (e.available ? 'T' : 'F') + '@' + e.at).join(' → '));
console.log(failed === 0 ? 'OK: ' + pass + '/' + pass + ' 项通过' : 'FAILED: ' + failed + ' 项失败，' + pass + ' 项通过');
process.exit(failed === 0 ? 0 : 1);
