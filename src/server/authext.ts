import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { CredentialKind, RegisteredCredential } from './webauthn.js';

/**
 * 认证因子（第二层）：Passkey / 安全密钥（WebAuthn）凭据、TOTP 动态口令、双重认证配置。
 *
 * 为什么不塞进 settings.json：
 * - `settings.json` 有通用写入接口 `POST /api/settings`（只做字段白名单），认证配置放那里迟早被误写；
 * - 认证因子是「一组凭据」，结构上是列表而不是标量，放独立文件更好演进；
 * - 与 `passwordHash` 不同，这些数据**从不回传**给浏览器（只下发摘要：有没有、几个、什么标签）。
 */

/** TOTP 参数（RFC 6238 默认值：SHA1 / 6 位 / 30 秒）。 */
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD = 30;
/** 允许的时间偏移窗口（±1 个周期 = ±30 秒），容忍手机与服务器的时钟偏差。 */
export const TOTP_WINDOW = 1;

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 编码（无填充，大写）——Google Authenticator / 1Password 都吃这个格式。 */
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** base32 解码：忽略空格/连字符/填充与大小写（用户手输时常带这些）。 */
export function base32Decode(text: string): Buffer {
  const clean = String(text || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 生成 TOTP 密钥：20 字节（160 bit，RFC 4226 推荐长度）→ base32。 */
export function generateTotpSecret(bytes = 20): string {
  return base32Encode(crypto.randomBytes(bytes));
}

/** HOTP（RFC 4226）：HMAC-SHA1 + 动态截断。 */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(counter))));
  const mac = crypto.createHmac('sha1', secret).update(buf).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin =
    ((mac[offset] & 0x7f) << 24) | ((mac[offset + 1] & 0xff) << 16) | ((mac[offset + 2] & 0xff) << 8) | (mac[offset + 3] & 0xff);
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** 某一时刻的 TOTP 码与所属步号。 */
export function totpAt(secretB32: string, atMs = Date.now(), period = TOTP_PERIOD): { code: string; step: number } {
  const key = base32Decode(secretB32);
  const step = Math.floor(atMs / 1000 / period);
  return { code: hotp(key, step), step };
}

export interface TotpVerifyResult {
  ok: boolean;
  error?: string;
  /** 命中的步号（用于防重放） */
  step?: number;
}

/**
 * 校验 6 位动态码。
 *
 * - 允许 ±TOTP_WINDOW 个周期的时钟偏差；
 * - `lastStep` 用于防重放：同一个步号内的码只能用一次（否则一次成功验证后，窗口期内还能被复用）；
 * - 码必须正好 digits 位数字，其余一律判失败（不修剪空白以外的字符，避免"宽松到形同虚设"）。
 */
export function verifyTotp(
  secretB32: string,
  code: string,
  opts: { atMs?: number; window?: number; digits?: number; period?: number; lastStep?: number } = {},
): TotpVerifyResult {
  const digits = opts.digits ?? TOTP_DIGITS;
  const period = opts.period ?? TOTP_PERIOD;
  const window = opts.window ?? TOTP_WINDOW;
  const text = String(code ?? '').replace(/\s+/g, '');
  if (!new RegExp('^\\d{' + digits + '}$').test(text)) return { ok: false, error: '动态码应为 ' + digits + ' 位数字' };
  const key = base32Decode(secretB32);
  if (key.length === 0) return { ok: false, error: 'TOTP 密钥为空或格式错误' };
  const center = Math.floor((opts.atMs ?? Date.now()) / 1000 / period);
  for (let offset = -window; offset <= window; offset++) {
    const step = center + offset;
    if (step < 0) continue;
    if (opts.lastStep !== undefined && step <= opts.lastStep) continue;
    const expected = hotp(key, step, digits);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(text, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { ok: true, step };
  }
  if (opts.lastStep !== undefined) {
    for (let offset = -window; offset <= window; offset++) {
      const step = center + offset;
      if (step < 0 || step > opts.lastStep) continue;
      if (hotp(key, step, digits) === text) return { ok: false, error: '该动态码已使用过，请等下一个' };
    }
  }
  return { ok: false, error: '动态码不正确' };
}

/** otpauth:// URI：给用户扫二维码或手动录入验证器 App。 */
export function totpUri(opts: { secret: string; account: string; issuer?: string }): string {
  const issuer = opts.issuer || 'ContinuousAgent';
  const label = encodeURIComponent(issuer) + ':' + encodeURIComponent(opts.account || 'user');
  const params = new URLSearchParams({
    secret: opts.secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD),
  });
  return 'otpauth://totp/' + label + '?' + params.toString();
}

/** 恢复码：8 个「XXXX-XXXX」小写字母数字（去掉易混的 0/o/1/l）。 */
export function generateRecoveryCodes(count = 8): string[] {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let s = '';
    for (let j = 0; j < 8; j++) s += alphabet[crypto.randomInt(alphabet.length)];
    out.push(s.slice(0, 4) + '-' + s.slice(4));
  }
  return out;
}

/** 恢复码只存 sha256，比对时大小写/连字符不敏感。 */
export function hashRecoveryCode(code: string): string {
  return crypto.createHash('sha256').update(String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex');
}

// --------------------------------------------------------------------- 存储

export type SecondFactor = 'totp' | 'passkey' | 'webauthn';

/** 一条已注册的 WebAuthn 凭据（= 一把 Passkey 或一把安全密钥）。 */
export interface StoredCredential extends RegisteredCredential {
  kind: CredentialKind;
  label: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface TotpRecord {
  secret: string;
  account: string;
  createdAt: number;
  /** 最近一次成功验证的步号（防重放） */
  lastStep: number;
}

export interface TwoFactorConfig {
  enabled: boolean;
  /** 第二因子（开启时才有效） */
  second: SecondFactor;
}

interface FactorsFile {
  version: number;
  credentials: StoredCredential[];
  totp: TotpRecord | null;
  twoFactor: TwoFactorConfig;
  /** 恢复码哈希（TOTP 开启时生成，可用于一次性绕过） */
  recovery: string[];
}

function emptyFile(): FactorsFile {
  return { version: 1, credentials: [], totp: null, twoFactor: { enabled: false, second: 'totp' }, recovery: [] };
}

/** 下发给浏览器的因子摘要（**绝不含**公钥、密钥、恢复码哈希）。 */
export interface FactorSummary {
  password: boolean;
  passkeys: Array<{ id: string; kind: CredentialKind; label: string; createdAt: number; lastUsedAt: number }>;
  totp: { enabled: boolean; account: string; createdAt: number };
  twoFactor: TwoFactorConfig;
  /** 当前可用于「第一因子」的方式，顺序即界面顺序 */
  firstFactors: Array<'password' | 'passkey' | 'webauthn' | 'totp'>;
  /** 可用于「第二因子」的方式（必须与第一因子不同） */
  secondFactors: SecondFactor[];
}

/**
 * 因子仓库：`<DATA_DIR>/auth_factors.json`。
 * 坏文件按空库处理（不让一个损坏的 JSON 把用户彻底锁在门外）。
 */
export class AuthFactorsStore {
  readonly file: string;
  private data: FactorsFile | null = null;

  constructor(file: string) {
    this.file = file;
  }

  private load(): FactorsFile {
    if (this.data) return this.data;
    let parsed: FactorsFile = emptyFile();
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<FactorsFile>;
        if (raw && typeof raw === 'object') {
          const credentials = Array.isArray(raw.credentials) ? raw.credentials.filter((c) => !!c && typeof c.id === 'string') : [];
          const totp =
            raw.totp && typeof raw.totp.secret === 'string' && raw.totp.secret
              ? {
                  secret: raw.totp.secret,
                  account: typeof raw.totp.account === 'string' ? raw.totp.account : '',
                  createdAt: Number(raw.totp.createdAt) || 0,
                  lastStep: Number(raw.totp.lastStep) || 0,
                }
              : null;
          const tf = raw.twoFactor;
          const second: SecondFactor =
            tf && (tf.second === 'passkey' || tf.second === 'webauthn' || tf.second === 'totp') ? tf.second : 'totp';
          const twoFactor: TwoFactorConfig = { enabled: !!(tf && tf.enabled), second };
          // 第二因子不存在时不允许保持开启（例如用户删掉了那把密钥）
          const hasSecond =
            second === 'totp' ? !!totp : credentials.some((c) => c.kind === second);
          parsed = {
            version: 1,
            credentials,
            totp,
            twoFactor: hasSecond ? twoFactor : { enabled: false, second },
            recovery: Array.isArray(raw.recovery) ? raw.recovery.filter((r) => typeof r === 'string') : [],
          };
        }
      }
    } catch {
      parsed = emptyFile();
    }
    this.data = parsed;
    return parsed;
  }

  private save(): void {
    const data = this.load();
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      /* 写盘失败：内存里仍然生效，不阻塞本次操作 */
    }
  }

  /** 重新从磁盘加载（测试与「外部改文件」场景用）。 */
  reload(): void {
    this.data = null;
    this.load();
  }

  credentials(kind?: CredentialKind): StoredCredential[] {
    const list = this.load().credentials;
    return kind ? list.filter((c) => c.kind === kind) : list.slice();
  }

  findCredential(id: string): StoredCredential | null {
    return this.load().credentials.find((c) => c.id === id) || null;
  }

  /** 新增/覆盖一条凭据（同 id 视为更新，避免重复注册塞两份）。 */
  addCredential(cred: Omit<StoredCredential, 'createdAt' | 'lastUsedAt'> & { createdAt?: number }): StoredCredential {
    const data = this.load();
    const now = Date.now();
    const prev = data.credentials.find((c) => c.id === cred.id);
    const row: StoredCredential = {
      id: cred.id,
      kind: cred.kind,
      label: cred.label,
      publicKeyJwk: cred.publicKeyJwk,
      alg: cred.alg,
      counter: cred.counter,
      createdAt: prev?.createdAt || cred.createdAt || now,
      lastUsedAt: 0,
    };
    data.credentials = [...data.credentials.filter((c) => c.id !== cred.id), row];
    this.save();
    return row;
  }

  removeCredential(id: string): boolean {
    const data = this.load();
    const before = data.credentials.length;
    data.credentials = data.credentials.filter((c) => c.id !== id);
    if (data.credentials.length === before) return false;
    // 删掉后第二因子若不存在则自动关闭双重认证
    if (data.twoFactor.enabled) {
      const exists =
        data.twoFactor.second === 'totp' ? !!data.totp : data.credentials.some((c) => c.kind === data.twoFactor.second);
      if (!exists) data.twoFactor = { enabled: false, second: data.twoFactor.second };
    }
    this.save();
    return true;
  }

  /** 登录成功后写回计数器与时间。 */
  markCredentialUsed(id: string, counter: number): void {
    const data = this.load();
    const row = data.credentials.find((c) => c.id === id);
    if (!row) return;
    row.counter = counter;
    row.lastUsedAt = Date.now();
    this.save();
  }

  totp(): TotpRecord | null {
    return this.load().totp;
  }

  /** 建立或替换 TOTP（换密钥等于作废旧验证器）。 */
  setTotp(secret: string, account: string, recovery: string[] = []): TotpRecord {
    const data = this.load();
    const row: TotpRecord = { secret, account, createdAt: Date.now(), lastStep: 0 };
    data.totp = row;
    data.recovery = recovery.map(hashRecoveryCode);
    this.save();
    return row;
  }

  clearTotp(): boolean {
    const data = this.load();
    if (!data.totp) return false;
    data.totp = null;
    data.recovery = [];
    if (data.twoFactor.enabled && data.twoFactor.second === 'totp') {
      data.twoFactor = { enabled: false, second: 'totp' };
    }
    this.save();
    return true;
  }

  /** 记录 TOTP 成功步号（防重放）。 */
  markTotpStep(step: number): void {
    const data = this.load();
    if (!data.totp) return;
    data.totp.lastStep = Math.max(data.totp.lastStep, step);
    this.save();
  }

  twoFactor(): TwoFactorConfig {
    return { ...this.load().twoFactor };
  }

  /**
   * 开关双重认证。
   * `enabled=true` 时第二因子必须真实存在，否则拒绝（返回 null 由调用方给 400）。
   */
  setTwoFactor(enabled: boolean, second: SecondFactor): TwoFactorConfig | null {
    const data = this.load();
    if (enabled) {
      const exists = second === 'totp' ? !!data.totp : data.credentials.some((c) => c.kind === second);
      if (!exists) return null;
    }
    data.twoFactor = { enabled: !!enabled, second };
    this.save();
    return { ...data.twoFactor };
  }

  /** 校验并消费一个恢复码（成功即作废）。 */
  consumeRecoveryCode(code: string): boolean {
    const data = this.load();
    const hash = hashRecoveryCode(code);
    const idx = data.recovery.indexOf(hash);
    if (idx < 0) return false;
    data.recovery.splice(idx, 1);
    this.save();
    return true;
  }

  remainingRecoveryCodes(): number {
    return this.load().recovery.length;
  }

  /** 给浏览器的摘要。 */
  summary(passwordSet: boolean): FactorSummary {
    const data = this.load();
    const firstFactors: FactorSummary['firstFactors'] = [];
    if (passwordSet) firstFactors.push('password');
    if (data.credentials.some((c) => c.kind === 'passkey')) firstFactors.push('passkey');
    if (data.credentials.some((c) => c.kind === 'webauthn')) firstFactors.push('webauthn');
    if (data.totp) firstFactors.push('totp');
    const secondFactors: SecondFactor[] = [];
    if (data.totp) secondFactors.push('totp');
    if (data.credentials.some((c) => c.kind === 'passkey')) secondFactors.push('passkey');
    if (data.credentials.some((c) => c.kind === 'webauthn')) secondFactors.push('webauthn');
    return {
      password: passwordSet,
      passkeys: data.credentials.map((c) => ({
        id: c.id,
        kind: c.kind,
        label: c.label,
        createdAt: c.createdAt,
        lastUsedAt: c.lastUsedAt,
      })),
      totp: data.totp
        ? { enabled: true, account: data.totp.account, createdAt: data.totp.createdAt }
        : { enabled: false, account: '', createdAt: 0 },
      twoFactor: { ...data.twoFactor },
      firstFactors,
      secondFactors,
    };
  }
}
