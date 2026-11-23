import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 本地访问密码与会话令牌。
 *
 * 设计约束：
 * - 密码只以 scrypt 加盐哈希存盘（`scrypt$N$r$p$salt$hash`），永不落明文、永不回传浏览器；
 * - 未设置密码时服务端直接放行（= 自动登录）；
 * - 设置密码后，浏览器用「登录拿到的会话令牌」访问 `/api/*`，令牌只在服务端存 sha256；
 * - 令牌持久化到数据目录，服务重启后仍然有效（避免每次重启都要重新输密码）。
 */

/** 密码最短长度（空串 = 取消密码 = 自动登录）。 */
export const PASSWORD_MIN_LENGTH = 4;
/** 密码最长长度：只作为输入上限，避免有人拿超长串打 scrypt。 */
export const PASSWORD_MAX_LENGTH = 200;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SALT_BYTES = 16;
const KEY_BYTES = 64;

/** 会话令牌默认有效期：30 天。 */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 令牌在磁盘上只保存 sha256，文件被读走也无法直接当令牌用。 */
function digest(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 生成密码哈希：scrypt$N$r$p$saltHex$hashHex */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = crypto.scryptSync(password.normalize('NFKC'), salt, KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('hex'), hash.toString('hex')].join('$');
}

/** 校验密码；格式不对/字段缺失一律判失败（不抛异常）。 */
export function verifyPassword(password: string, stored: string): boolean {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
  if (n < 1024 || n > 1 << 20 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4], 'hex');
    expected = Buffer.from(parts[5], 'hex');
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length === 0) return false;
  let actual: Buffer;
  try {
    actual = crypto.scryptSync(password.normalize('NFKC'), salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: 128 * 1024 * 1024,
    });
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/** 密码强度提示（只用于界面文案，不强制）。 */
export function passwordStrengthHint(password: string): string {
  if (!password) return '';
  if (password.length < PASSWORD_MIN_LENGTH) return '至少 ' + PASSWORD_MIN_LENGTH + ' 位';
  if (password.length < 8) return '偏短';
  if (/[a-z]/.test(password) && /[A-Z]/.test(password) && /\d/.test(password)) return '较强';
  return '中等';
}

interface AuthFile {
  version: number;
  sessions: Record<string, number>;
}

/**
 * 会话令牌仓库：issue() 发新令牌，check() 验令牌，revoke / revokeAll 作废。
 * 落盘失败只记在内存里（不因为磁盘问题把用户挡在门外）。
 */
export class AuthSessions {
  readonly file: string;
  private readonly ttlMs: number;
  private map = new Map<string, number>();
  private loaded = false;

  constructor(file: string, ttlMs = SESSION_TTL_MS) {
    this.file = file;
    this.ttlMs = ttlMs;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<AuthFile>;
      const now = Date.now();
      const entries = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
      for (const [key, exp] of Object.entries(entries)) {
        if (/^[0-9a-f]{64}$/.test(key) && typeof exp === 'number' && exp > now) this.map.set(key, exp);
      }
    } catch {
      /* 坏文件当作空库 */
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const sessions: Record<string, number> = {};
      for (const [key, exp] of this.map) sessions[key] = exp;
      const body: AuthFile = { version: 1, sessions };
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(body, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      /* 写盘失败不影响本次登录 */
    }
  }

  /** 清理过期令牌。 */
  prune(): void {
    this.load();
    const now = Date.now();
    let changed = false;
    for (const [key, exp] of [...this.map]) {
      if (exp <= now) {
        this.map.delete(key);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  issue(): string {
    this.load();
    this.prune();
    const token = crypto.randomBytes(32).toString('hex');
    this.map.set(digest(token), Date.now() + this.ttlMs);
    this.save();
    return token;
  }

  check(token: string | null | undefined): boolean {
    if (!token || typeof token !== 'string' || token.length < 16) return false;
    this.load();
    const key = digest(token.trim());
    const exp = this.map.get(key);
    if (!exp) return false;
    if (exp <= Date.now()) {
      this.map.delete(key);
      this.save();
      return false;
    }
    return true;
  }

  revoke(token: string | null | undefined): void {
    if (!token) return;
    this.load();
    if (this.map.delete(digest(token.trim()))) this.save();
  }

  revokeAll(): void {
    this.load();
    if (this.map.size === 0) return;
    this.map.clear();
    this.save();
  }

  count(): number {
    this.load();
    this.prune();
    return this.map.size;
  }
}

/**
 * 登录失败节流：同一来源 60 秒内失败 N 次后暂时锁住，防本机其他程序暴力猜密码。
 * 纯内存、不落盘（重启即清空，不影响正常使用）。
 */
export class LoginThrottle {
  private readonly windowMs: number;
  private readonly maxFails: number;
  private fails = new Map<string, number[]>();

  constructor(maxFails = 8, windowMs = 60_000) {
    this.maxFails = maxFails;
    this.windowMs = windowMs;
  }

  private recent(key: string): number[] {
    const now = Date.now();
    const list = (this.fails.get(key) || []).filter((t) => now - t < this.windowMs);
    if (list.length > 0) this.fails.set(key, list);
    else this.fails.delete(key);
    return list;
  }

  /** 允许继续尝试返回 true。 */
  allow(key: string): boolean {
    return this.recent(key).length < this.maxFails;
  }

  fail(key: string): void {
    const list = this.recent(key);
    list.push(Date.now());
    this.fails.set(key, list);
  }

  reset(key: string): void {
    this.fails.delete(key);
  }

  /** 还要等多少秒才能再试（0 = 可以试）。 */
  retryAfterSeconds(key: string): number {
    const list = this.recent(key);
    if (list.length < this.maxFails) return 0;
    const oldest = list[0] ?? Date.now();
    return Math.max(1, Math.ceil((this.windowMs - (Date.now() - oldest)) / 1000));
  }
}
