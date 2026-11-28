/**
 * 重复工具调用熔断。
 *
 * 模型「原地打转」时的典型表现：同一个工具、用完全相同的参数反复调用（例如一直
 * 用同样的参数截图、反复读同一个文件），既不产生新信息也不推进任务。
 * 这里用滑动窗口统计：同一「工具名 + 规范化参数」在最近 REPEAT_WINDOW 次调用里
 * 出现次数达到 REPEAT_LIMIT，下一次（第 REPEAT_LIMIT+1 次）就判为死循环并熔断。
 *
 * 之所以用滑窗而不是「整轮累计」：持续托管模式下一次 start() 可能跑几百轮，
 * list_windows、get_window_info 这类无参工具被反复正常使用会误伤；
 * 只看最近 30 次调用既不会误伤长会话，又能抓住真正的死循环。
 */

/** 滑动窗口长度：只看最近这么多次工具调用。 */
export const REPEAT_WINDOW = 30;

/** 同一调用在窗口内允许出现的最大次数；再出现一次（第 11 次）即熔断。 */
export const REPEAT_LIMIT = 10;

/**
 * 按平台排除在熔断之外的工具。
 *
 * 安卓的 screenshot 是「看屏幕」：屏幕内容会随时间变化，同一参数（手机上通常就是 `{}`）
 * 连续截图是「点一下 → 看一眼 → 再点」的正常打法，不是原地打转；把它计入滑窗只会
 * 让正常操作在第 11 次被误杀。桌面上的 screenshot 不受影响（win32 没有排除项）。
 */
const EXEMPT_BY_PLATFORM: Readonly<Record<string, readonly string[]>> = {
  android: ['screenshot'],
};

/** 该平台下不参与重复调用熔断的工具名（桌面返回空数组，行为零变化）。 */
export function exemptToolNames(platform: NodeJS.Platform = process.platform): string[] {
  return [...(EXEMPT_BY_PLATFORM[platform] ?? [])];
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * 参数规范化：JSON 解析后按键名递归排序再序列化，抹平空白/键序差异，
 * 让 `{"a":1,"b":2}` 与 `'{ "b": 2, "a": 1 }'` 落到同一个指纹上。
 * 参数不是合法 JSON（模型偶尔给出残片或纯文本）时，退回「压缩空白后的原文」。
 */
export function normalizeToolArgs(raw: string | null | undefined): string {
  const text = (raw ?? '').trim();
  if (text === '' || text === '{}') return '{}';
  try {
    return JSON.stringify(sortValue(JSON.parse(text)));
  } catch {
    return text.replace(/\s+/g, ' ');
  }
}

/** 调用指纹：工具名 + 规范化参数，用作滑窗里的比较键。 */
export function toolCallKey(name: string, rawArgs: string | null | undefined): string {
  return (name || '').trim() + ' ' + normalizeToolArgs(rawArgs);
}

export interface RepeatCheck {
  /** 本次调用的指纹 */
  key: string;
  /** 本次调用之前，窗口内同指纹已出现的次数 */
  count: number;
  /** 是否超限：true 表示这次调用不应执行，应直接熔断 */
  blocked: boolean;
  /** 是否属于按平台排除的工具：true 表示本次未参与统计（永远不熔断） */
  exempt: boolean;
}

/** 滑动窗口计数器：每次执行工具前调一次 observe()。 */
export class RepeatGuard {
  private recent: string[] = [];
  private readonly exempt: Set<string>;

  constructor(
    private readonly limit: number = REPEAT_LIMIT,
    private readonly window: number = REPEAT_WINDOW,
    /** 按平台排除的工具名：命中即既不计数也不入窗（不挤掉其它工具的滑窗） */
    exempt: Iterable<string> = [],
  ) {
    this.exempt = new Set(exempt);
  }

  /** 清空历史（新一轮 start() 开始时调用）。 */
  reset(): void {
    this.recent.length = 0;
  }

  /** 当前窗口内的调用指纹（从旧到新），便于排查与测试。 */
  get history(): string[] {
    return [...this.recent];
  }

  /**
   * 记录一次即将执行的调用。
   * 未超限时把指纹压入窗口并返回 blocked=false；超限时不入窗（该调用会被中断）。
   */
  observe(name: string, rawArgs: string | null | undefined): RepeatCheck {
    const key = toolCallKey(name, rawArgs);
    if (this.exempt.has((name || '').trim())) {
      // 排除项：完全不参与统计——不入窗，因此也不会把别的工具的调用挤出窗口
      return { key, count: 0, blocked: false, exempt: true };
    }
    const count = this.recent.reduce((n, item) => (item === key ? n + 1 : n), 0);
    if (count >= this.limit) return { key, count, blocked: true, exempt: false };
    this.recent.push(key);
    if (this.recent.length > this.window) this.recent.splice(0, this.recent.length - this.window);
    return { key, count, blocked: false, exempt: false };
  }
}
