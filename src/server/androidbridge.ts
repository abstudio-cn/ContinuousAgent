import http from 'node:http';

/**
 * 安卓端「看屏幕 / 点界面」的本地桥客户端。
 *
 * 手机上这个能力由 App 内的 Java 侧提供：`NativeApi` 在 127.0.0.1:7801 起一个只监听回环的
 * 小 HTTP 服务，后端是 `ScreenCap`（MediaProjection 截图）与 `CAAccessibilityService`
 * （无障碍：控件树 / 手势 / 输入 / 系统键）。
 *
 * 为什么走 HTTP 而不是 JNI 反向调用：Node 跑在独立线程，要回调 Java 得 AttachCurrentThread 并
 * 处理 classloader，还要在 C++ 里维护一堆全局引用；HTTP 让两侧只依赖一份极简协议，且能用普通
 * 工具（curl、日志）单独排查 Java 侧是否正常。
 *
 * 注意：Android 上没有「窗口」概念（同一时刻只有一块屏幕），坐标基准就是屏幕像素，
 * 所以 `client-origin` 恒为 (0,0)、窗口列表只有一个虚拟的 `screen`。
 */

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = Number(process.env.CONTINUOUS_AGENT_BRIDGE_PORT || 7801);

/** `/status` 的返回形状（Java 侧拼的 JSON）。 */
export interface AndroidStatus {
  ok: boolean;
  accessibility: boolean;
  projection: boolean;
  screenWidth: number;
  screenHeight: number;
  imageWidth: number;
  imageHeight: number;
  pid: number;
  package: string;
  projectionError?: string;
  /** adb 通道：adbd 是否在 127.0.0.1:5555 监听 */
  adbListening?: boolean;
  /** adb 通道：握手是否已通过（密钥已授权） */
  adbAuthorized?: boolean;
}

/** `/adb/status` 的返回形状（Java 侧真握手探测，带 4 秒缓存）。 */
export interface AdbChannelStatus {
  ok: boolean;
  listening: boolean;
  authorized: boolean;
  port: number;
  error?: string;
}

export interface AndroidShot {
  buffer: Buffer;
  /** 图像像素（可能被 maxWidth 缩过） */
  width: number;
  height: number;
  /** 真实屏幕像素 = 点击坐标基准 */
  clientWidth: number;
  clientHeight: number;
}

export interface AndroidUiNode {
  depth: number;
  cls: string;
  text: string;
  desc: string;
  id: string;
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  checked: boolean;
  enabled: boolean;
  bounds: number[];
}

export interface AndroidUiSnapshot {
  ok: boolean;
  package: string;
  nodes: AndroidUiNode[];
  nodeCount: number;
  truncated: boolean;
  error?: string;
}

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export class AndroidBridge {
  private ready = false;
  private lastError = '';
  private starting: Promise<boolean> | null = null;
  private status: AndroidStatus | null = null;
  private statusAt = 0;

  get available(): boolean {
    return this.ready;
  }

  get detail(): string {
    if (this.ready) {
      const s = this.status;
      const parts: string[] = [];
      if (s && s.screenWidth > 0) parts.push('屏幕 ' + s.screenWidth + 'x' + s.screenHeight);
      parts.push(s?.accessibility ? '可看控件/点界面' : '无障碍未开（不能点界面）');
      parts.push(s?.projection ? '可看屏幕' : '屏幕读取未授权（不能截图）');
      parts.push(s?.adbAuthorized ? 'adb 通道已通' : 'adb 通道未通（不影响无障碍功能）');
      return '手机控制已连接（' + parts.join('，') + '）。';
    }
    return this.lastError || '手机控制桥未就绪。';
  }

  /** 当前缓存的 status（可能为 null）。 */
  get status_(): AndroidStatus | null {
    return this.status;
  }

  async start(): Promise<boolean> {
    if (this.ready) return true;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      try {
        const res = await this.raw('/status', { timeoutMs: 5000 });
        const parsed = JSON.parse(res.body.toString('utf8')) as AndroidStatus;
        this.status = parsed;
        this.statusAt = Date.now();
        this.ready = !!parsed.ok;
        if (this.ready) {
          this.lastError = '';
        } else {
          this.lastError = '手机控制桥回报未就绪。';
        }
        return this.ready;
      } catch (e) {
        this.ready = false;
        this.lastError = '手机控制桥不可用：' + errText(e) +
          '（需要 App 处于前台并已更新到含本地桥的版本；重装后请重新打开 App）';
        return false;
      }
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** 主动刷新 status（无障碍开关是用户随时改的，别长期缓存）。 */
  async refreshStatus(maxAgeMs = 1500): Promise<AndroidStatus | null> {
    if (this.status && Date.now() - this.statusAt < maxAgeMs) return this.status;
    try {
      const j = await this.json<AndroidStatus>('/status', { timeoutMs: 5000 });
      this.status = j;
      this.statusAt = Date.now();
      if (!this.ready) this.ready = !!j.ok;
      return j;
    } catch {
      return this.status;
    }
  }

  // ---------------- 底层 HTTP ----------------

  private raw(path: string, opts: { method?: string; body?: string | Buffer; timeoutMs?: number } = {}): Promise<RawResponse> {
    const method = opts.method || 'GET';
    const timeoutMs = opts.timeoutMs ?? 20000;
    return new Promise<RawResponse>((resolve, reject) => {
      const bodyBuf = opts.body === undefined ? null : (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8'));
      const headers: Record<string, string> = {};
      if (bodyBuf) {
        headers['Content-Type'] = 'text/plain; charset=utf-8';
        headers['Content-Length'] = String(bodyBuf.length);
      }
      const req = http.request({ host: BRIDGE_HOST, port: BRIDGE_PORT, path, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const hdrs: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            hdrs[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : String(v === undefined ? '' : v);
          }
          resolve({ status: res.statusCode || 0, headers: hdrs, body: Buffer.concat(chunks) });
        });
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('手机控制桥超时（' + path + '）'));
      });
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  private async json<T>(path: string, opts: { method?: string; body?: string | Buffer; timeoutMs?: number } = {}): Promise<T> {
    const res = await this.raw(path, opts);
    const text = res.body.toString('utf8');
    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new Error('手机控制桥返回了非 JSON 内容（HTTP ' + res.status + '）');
    }
    if (res.status !== 200 || parsed?.ok === false) {
      throw new Error(String(parsed?.error || ('手机控制桥 HTTP ' + res.status)));
    }
    return parsed as T;
  }

  // ---------------- 能力 ----------------

  async shot(maxWidth: number, format: 'jpeg' | 'png' = 'jpeg', quality = 82): Promise<AndroidShot> {
    const path = '/shot?max=' + Math.max(1, Math.round(maxWidth)) +
      '&format=' + (format === 'png' ? 'png' : 'jpeg') + '&quality=' + Math.round(quality);
    const res = await this.raw(path, { timeoutMs: 30000 });
    if (res.status !== 200 || res.body.length === 0) {
      let msg = '手机截图失败（HTTP ' + res.status + '）';
      try {
        const j = JSON.parse(res.body.toString('utf8'));
        if (j?.error) msg = String(j.error);
      } catch {
        /* 二进制或空体，用默认文案 */
      }
      throw new Error(msg);
    }
    const h = res.headers;
    return {
      buffer: res.body,
      width: num(h['x-image-width']),
      height: num(h['x-image-height']),
      clientWidth: num(h['x-screen-width']),
      clientHeight: num(h['x-screen-height']),
    };
  }

  async ui(max = 200): Promise<AndroidUiSnapshot> {
    return this.json<AndroidUiSnapshot>('/ui?max=' + Math.round(max), { timeoutMs: 20000 });
  }

  async tap(x: number, y: number, durationMs = 60): Promise<boolean> {
    const j = await this.json<{ ok: boolean }>(
      '/tap?x=' + Math.round(x) + '&y=' + Math.round(y) + '&duration=' + Math.round(durationMs), { timeoutMs: 20000 });
    return !!j.ok;
  }

  /** 长按：桥侧优先 ACTION_LONG_CLICK，回退真实手势（按住 durationMs）。返回 ok + 实际生效方式。 */
  async longPress(x: number, y: number, durationMs = 800): Promise<{ ok: boolean; mode: string }> {
    const j = await this.json<{ ok?: boolean; mode?: string }>(
      '/longpress?x=' + Math.round(x) + '&y=' + Math.round(y) + '&duration=' + Math.round(durationMs),
      { timeoutMs: 20000 });
    return { ok: !!(j && j.ok), mode: String((j && j.mode) || '') };
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, durationMs = 300): Promise<boolean> {
    const j = await this.json<{ ok: boolean }>(
      '/swipe?x1=' + Math.round(x1) + '&y1=' + Math.round(y1) +
      '&x2=' + Math.round(x2) + '&y2=' + Math.round(y2) + '&duration=' + Math.round(durationMs),
      { timeoutMs: 20000 });
    return !!j.ok;
  }

  async text(value: string): Promise<boolean> {
    const j = await this.json<{ ok: boolean }>('/text', { method: 'POST', body: value, timeoutMs: 30000 });
    return !!j.ok;
  }

  /**
   * 写入文字，并把桥的真实判定（mode / hint）一并带回。
   *
   * <p>不能用 json()：写失败时桥回的是 ok:false + 可执行的 hint，而 json() 会把 ok:false 抛成
   * 异常、丢掉 hint，上层就只能说「失败了」，模型拿不到下一步该做什么。
   */
  async typeText(value: string): Promise<{ ok: boolean; mode: string; hint?: string }> {
    const res = await this.raw('/text', { method: 'POST', body: value, timeoutMs: 30000 });
    let j: any = {};
    try {
      j = JSON.parse(res.body.toString('utf8') || '{}');
    } catch {
      /* 非 JSON（例如桥内部异常）：当作失败，mode 留空 */
    }
    return { ok: !!j.ok, mode: String(j.mode || ''), hint: j.hint ? String(j.hint) : undefined };
  }

  /** 无界面输入法的状态：ready=已在系统启用；current=已被选为当前输入法。 */
  async imeStatus(): Promise<{ ready: boolean; current: boolean }> {
    const j = await this.json<{ ready?: boolean; current?: boolean }>('/ime', { timeoutMs: 10000 });
    return { ready: !!j.ready, current: !!j.current };
  }

  /**
   * 直接走输入法提交（不依赖无障碍是否开启）：WebView 富文本（Notesnook 正文）只认这条路。
   */
  async imeCommit(value: string): Promise<{ ok: boolean; mode: string; hint?: string }> {
    const res = await this.raw('/ime', { method: 'POST', body: value, timeoutMs: 30000 });
    let j: any = {};
    try {
      j = JSON.parse(res.body.toString('utf8') || '{}');
    } catch {
      /* 同上 */
    }
    return { ok: !!j.ok, mode: String(j.mode || ''), hint: j.hint ? String(j.hint) : undefined };
  }

  async key(name: string): Promise<boolean> {
    const j = await this.json<{ ok: boolean }>('/key?name=' + encodeURIComponent(name), { timeoutMs: 15000 });
    return !!j.ok;
  }

  /** 列出可启动应用（label + 包名），q 为大小写不敏感关键字；matched 是过滤后的总数（可能被 max 截断）。 */
  async listApps(q = '', max = 40): Promise<{ apps: Array<{ label: string; package: string }>; count: number; matched: number }> {
    const j = await this.json<{ apps?: Array<{ label: string; package: string }>; count?: number; matched?: number }>(
      '/apps?q=' + encodeURIComponent(q) + '&max=' + Math.round(max), { timeoutMs: 25000 });
    const apps = Array.isArray(j.apps) ? j.apps : [];
    return { apps, count: Number(j.count) || apps.length, matched: Number(j.matched) || apps.length };
  }

  /** 按包名启动应用；activity 可指定具体启动页（拿不准就留空，交给 PackageManager 解析）。 */
  async launchApp(pkg: string, activity = ''): Promise<{ package: string; activity: string }> {
    const j = await this.json<{ package?: string; activity?: string }>(
      '/launch?pkg=' + encodeURIComponent(pkg) + (activity ? '&activity=' + encodeURIComponent(activity) : ''),
      { timeoutMs: 25000 });
    return { package: String(j.package || pkg), activity: String(j.activity || '') };
  }

  async scrollBy(x: number, y: number, delta: number): Promise<boolean> {
    const j = await this.json<{ ok: boolean }>(
      '/scroll?x=' + Math.round(x) + '&y=' + Math.round(y) + '&delta=' + Math.round(delta), { timeoutMs: 20000 });
    return !!j.ok;
  }

  /** adb 通道状态：Java 侧会真握手一次（内部带 4 秒缓存，别高频调）。 */
  async adbStatus(): Promise<AdbChannelStatus> {
    return this.json<AdbChannelStatus>('/adb/status', { timeoutMs: 20000 });
  }

  /**
   * 走 adb 协议在手机上执行一条 shell：`input` / `screencap` / `uiautomator` 都从这里走。
   * 前提是 adbd 已在 127.0.0.1:5555 监听且本 App 的密钥已授权。
   */
  async adbShell(command: string, timeoutMs = 15000): Promise<string> {
    const j = await this.json<{ ok: boolean; output?: string; error?: string }>(
      '/adb/shell?cmd=' + encodeURIComponent(command) + '&timeout=' + Math.round(timeoutMs),
      { timeoutMs: timeoutMs + 12000 },
    );
    if (!j.ok) throw new Error(j.error || 'adb shell 执行失败');
    return j.output || '';
  }

  /**
   * 把 Windows 那套原生命令翻译成 Android 动作，让 `tools.ts` 一行都不用改。
   * 语义差别（无鼠标悬停、无窗口）在这里吸收。
   */
  async invoke(cmd: string, args: Record<string, unknown>): Promise<any> {
    switch (cmd) {
      case 'client-origin':
        return { x: 0, y: 0 };
      case 'mouse-move':
        // 手机上不存在「悬停」：静默成功，避免模型因为报错反复重试
        return { ok: true, noop: true };
      case 'mouse-click':
        return await this.click(args);
      case 'long-press':
        return await this.longPress(num(args.x), num(args.y), Math.max(400, num(args.durationMs, 800)));
      case 'mouse-drag':
        return await this.drag(args);
      case 'scroll':
        return await this.scroll(args);
      case 'keys':
        return await this.keys(args);
      case 'type':
        return await this.type(args);
      default:
        throw new Error('Android 上不支持的原生命令：' + cmd);
    }
  }

  private async click(args: Record<string, unknown>): Promise<{ ok: boolean; count: number }> {
    const hasXY = args.x !== undefined && args.y !== undefined;
    if (!hasXY) {
      throw new Error('手机上没有「当前鼠标位置」：请给 x / y（可用 ui_snapshot 拿到控件坐标，或 screenshot 后按屏幕像素估）。');
    }
    const x = num(args.x);
    const y = num(args.y);
    const count = Math.min(3, Math.max(1, Math.round(num(args.count, 1))));
    const hold = Math.max(10, num(args.holdMs, 45));
    const button = String(args.button || 'left').toLowerCase();
    const longPress = hold >= 400;
    let done = 0;
    for (let i = 0; i < count; i++) {
      if (button === 'right' && count === 1) {
        // 右键 ≈ 长按：必须走 ACTION_LONG_CLICK（tap 的 ACTION_CLICK 不触发长按菜单）
        if ((await this.longPress(x, y, Math.max(650, hold))).ok) done++;
      } else if (longPress) {
        if ((await this.longPress(x, y, hold)).ok) done++;
      } else if (await this.tap(x, y, 60)) {
        done++;
      }
      if (i < count - 1) await new Promise((r) => setTimeout(r, 140));
    }
    return { ok: done > 0, count: done };
  }

  private async drag(args: Record<string, unknown>): Promise<{ ok: boolean }> {
    const x1 = num(args.x1);
    const y1 = num(args.y1);
    const x2 = num(args.x2);
    const y2 = num(args.y2);
    // steps 越多越像人手；Android 只给起点/终点 + 时长
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const duration = Math.max(120, Math.min(3000, Math.round(dist * 1.2)));
    return { ok: await this.swipe(x1, y1, x2, y2, duration) };
  }

  private async scroll(args: Record<string, unknown>): Promise<{ ok: boolean }> {
    if (args.horizontal) {
      throw new Error('Android 上暂不支持水平滚动：请在界面上直接用 mouse_drag 横向拖动。');
    }
    const delta = num(args.delta, 3);
    if (!delta) return { ok: true };
    const st = await this.refreshStatus(4000);
    const w = st && st.screenWidth > 0 ? st.screenWidth : 1080;
    const h = st && st.screenHeight > 0 ? st.screenHeight : 2160;
    const cx = args.x !== undefined ? num(args.x) : Math.round(w / 2);
    const cy = args.y !== undefined ? num(args.y) : Math.round(h / 2);
    return { ok: await this.scrollBy(cx, cy, delta) };
  }

  private async keys(args: Record<string, unknown>): Promise<{ ok: boolean; key: string }> {
    const raw = String(args.keys || '').trim();
    const parts = raw.split('+').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const last = parts.length ? parts[parts.length - 1]! : '';
    const map: Record<string, string> = {
      back: 'back', esc: 'back', escape: 'back',
      home: 'home', recents: 'recents', recent: 'recents',
      notifications: 'notifications', quicksettings: 'quicksettings',
    };
    const mapped = map[last] || '';
    if (!mapped) {
      throw new Error('Android 上只支持系统键 back / home / recents（收到「' + raw +
        '」）。要输入文字请用 type_text；要触发其它按键请直接点击界面上的控件。');
    }
    if (args.action === 'down') {
      // 手机上无法「按住系统键不放」，按一次并说明
      await this.key(mapped);
      return { ok: true, key: mapped };
    }
    return { ok: await this.key(mapped), key: mapped };
  }

  private async type(args: Record<string, unknown>): Promise<{ ok: boolean; length: number }> {
    const value = String(args.text || '');
    if (!value.length) throw new Error('text 为空。');
    return { ok: await this.text(value), length: value.length };
  }
}
