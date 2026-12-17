/**
 * PowerShell 输出的「乱码自适应解码」：纯函数、无 IO，便于单测。
 *
 * 背景：Proc 用 StringDecoder('utf8') 解 stdout/stderr；一旦子进程按 GBK(cp936) 或
 * UTF-16LE 写出原始字节，UTF-8 解码就会得到 U+FFFD 替换字符，而且原始字节在解码时
 * 就被丢掉了。因此 powershell 工具改为同时保留原始字节，按下面的顺序逐级换方案：
 *
 *   1) UTF-8（默认，零变化）—— 分数 0 直接返回
 *   2) 同一份原始字节重解码：UTF-16LE（BOM / 隔字节 NUL）→ GBK(cp936) → 逐行混合
 *   3) 以上都救不回来（PowerShell 自己用 UTF-8 解原生输出时已经把字节换成 U+FFFD）：
 *      由调用方按系统 OEM 控制台编码重跑一次脚本，再走 2) 的自适应解码
 */

import { TextDecoder } from 'node:util';

export type DecodeChannel = 'utf8' | 'gbk' | 'utf16le' | 'mixed';

export interface AdaptiveDecodeResult {
  text: string;
  channel: DecodeChannel;
  /** 0 = 干净；越大越像乱码 */
  score: number;
  /** 是否切换过方案（channel !== 'utf8'） */
  switched: boolean;
}

/**
 * 乱码打分：0 = 干净。
 * - U+FFFD 替换字符：解码失败的铁证（+12/个）
 * - U+0000：UTF-16 字节被当 UTF-8 读的典型特征（+2/个）
 * - C1 控制区 U+0080–U+009F：正常文本几乎不出现（+3/个，封顶 20 个）
 * - 「锟斤拷」：UTF-8 的 U+FFFD 被按 GBK 再读回来的经典产物（+12/次）
 * - C2/C3 后跟 Latin-1 扩展字符：UTF-8 被按 Latin-1 解出来的碎片（+2/处）
 */
export function garbleScore(text: string): number {
  if (!text) return 0;
  let score = 0;
  let c1 = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0xfffd) score += 12;
    else if (c === 0) score += 2;
    else if (c >= 0x80 && c <= 0x9f) c1++;
  }
  if (c1) score += Math.min(c1, 20) * 3;
  const k = text.split('锟斤拷').length - 1;
  if (k) score += k * 12;
  const dbl = text.match(/[\u00c2\u00c3][\u0080-\u00bf]/g);
  if (dbl) score += dbl.length * 2;
  return score;
}

/** UTF-16LE 形态：有 BOM `FF FE`，或「隔一个字节就是 0x00」占比很高。 */
export function looksUtf16le(buf: Buffer): boolean {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return true;
  const n = Math.min(buf.length, 8192);
  if (n < 8) return false;
  let zeroOdd = 0;
  let odd = 0;
  for (let i = 1; i < n; i += 2) {
    odd++;
    if (buf[i] === 0) zeroOdd++;
  }
  return odd >= 4 && zeroOdd / odd > 0.3;
}

const decoderCache = new Map<string, TextDecoder>();

/** 用指定编码解码；编码不可用/解码抛错返回 null。结果顺带剥掉 BOM。 */
function decodeWith(enc: string, buf: Buffer): string | null {
  try {
    let td = decoderCache.get(enc);
    if (!td) {
      td = new TextDecoder(enc);
      decoderCache.set(enc, td);
    }
    let s = td.decode(buf);
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return s;
  } catch {
    return null;
  }
}

/** 按 0x0A 切行（0x0A 不可能是 UTF-8 续字节或 GBK 尾字节，按行切安全）。 */
function splitLines(buf: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      out.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start <= buf.length) out.push(buf.subarray(start));
  return out;
}

interface LineDecode {
  text: string;
  score: number;
  /** 中文行里选出 GBK 的行数 / 选出 UTF-8 的行数（ASCII-only 行不计票） */
  gbkLines: number;
  utf8Lines: number;
}

/**
 * 逐行各挑更优编码（UTF-8 行与 GBK 行混排的场景）。
 * ASCII-only 行两种解码结果相同，不计票。
 */
function decodeLines(raw: Buffer): LineDecode {
  const lines = splitLines(raw);
  let gbkLines = 0;
  let utf8Lines = 0;
  const picked: string[] = [];
  for (const lb of lines) {
    const a = decodeWith('utf-8', lb) ?? lb.toString('utf8');
    const b = decodeWith('gbk', lb);
    const sa = garbleScore(a);
    const sb = b === null ? Number.POSITIVE_INFINITY : garbleScore(b);
    let use = a;
    let usedGbk = false;
    if (sb < sa) {
      use = b as string;
      usedGbk = true;
    }
    if (usedGbk) gbkLines++;
    else if (/[^\x00-\x7f]/.test(use)) utf8Lines++;
    picked.push(use);
  }
  const text = picked.join('\n');
  return { text, score: garbleScore(text), gbkLines, utf8Lines };
}

/**
 * 对一段原始字节做乱码自适应解码。
 * 干净（UTF-8 下 score=0）时与 `raw.toString('utf8')` 完全一致。
 */
export function decodeAdaptive(raw: Buffer): AdaptiveDecodeResult {
  if (!raw || raw.length === 0) {
    return { text: '', channel: 'utf8', score: 0, switched: false };
  }
  const utf8 = decodeWith('utf-8', raw) ?? raw.toString('utf8');
  const s8 = garbleScore(utf8);
  if (s8 === 0) return { text: utf8, channel: 'utf8', score: 0, switched: false };

  const candidates: Array<{ channel: DecodeChannel; text: string; score: number }> = [
    { channel: 'utf8', text: utf8, score: s8 },
  ];
  if (looksUtf16le(raw)) {
    const u16 = decodeWith('utf-16le', raw);
    if (u16 !== null) candidates.push({ channel: 'utf16le', text: u16, score: garbleScore(u16) });
  }
  const gbk = decodeWith('gbk', raw);
  if (gbk !== null) candidates.push({ channel: 'gbk', text: gbk, score: garbleScore(gbk) });

  // 稳定排序：同分时保留靠前的候选（utf8 优先），避免把干净文本误判成切换
  candidates.sort((a, b) => a.score - b.score);
  const best = candidates[0];
  if (best.score === 0) {
    // 整段按 GBK 解出 0 分也可能是 mojibake（UTF-8 中文行的字节按 GBK 读恰好不产生 U+FFFD）；
    // 逐行各自挑更优编码能让 UTF-8 行与 GBK 行同时干净 → 以 mixed 为准。
    if (best.channel === 'gbk') {
      const byLine = decodeLines(raw);
      if (byLine.score === 0 && byLine.gbkLines > 0 && byLine.utf8Lines > 0) {
        return { text: byLine.text, channel: 'mixed', score: 0, switched: true };
      }
    }
    return { text: best.text, channel: best.channel, score: 0, switched: best.channel !== 'utf8' };
  }

  // 逐行混合：整段两种编码都残留乱码时，按行各挑更优（UTF-8 行与 GBK 行混排的典型场景）
  const byLine = decodeLines(raw);
  if (byLine.score < best.score) {
    const channel: DecodeChannel =
      byLine.gbkLines > 0 && byLine.utf8Lines > 0 ? 'mixed' : byLine.gbkLines > 0 ? 'gbk' : 'utf8';
    return { text: byLine.text, channel, score: byLine.score, switched: true };
  }
  return { text: best.text, channel: best.channel, score: best.score, switched: best.channel !== 'utf8' };
}
