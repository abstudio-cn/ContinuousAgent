// 从 public/assets/logo.svg 生成 app.ico：
//   1) 用 headless Chrome 在 1024×1024 视口渲染一帧（实测 ≤300 的视口会被 Chrome 放大裁切，故只取大尺寸）
//   2) 用面积平均（alpha 预乘）降采样到 16/24/32/48/64/128/256
//   3) 打包 PNG-in-ICO，并逐项回读校验（尺寸 + 不透明像素 > 0）
// 用法: node launcher/render-icons.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = 'C:/Users/abstudio/Documents/ContinuousAgent';
const LAUNCHER = path.join(ROOT, 'launcher');
const ICONDIR = path.join(LAUNCHER, 'icons');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const BASE = 1024;
const ALPHA_MIN = 12;

fs.mkdirSync(ICONDIR, { recursive: true });

// ---------- 最小 PNG 解码（8bit RGBA，Chrome 输出即为 colorType 6） ----------
function decodePng(buf) {
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.slice(pos + 4, pos + 8).toString('ascii');
    const data = buf.slice(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') { idat.push(data); }
    else if (type === 'IEND') { break; }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6) throw new Error('不支持的 PNG 格式 depth=' + bitDepth + ' ct=' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = 4, stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  const zero = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[p++];
    const line = raw.slice(p, p + stride); p += stride;
    const cur = out.slice(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.slice((y - 1) * stride, y * stride) : zero;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (ft === 1) { v += a; }
      else if (ft === 2) { v += b; }
      else if (ft === 3) { v += (a + b) >> 1; }
      else if (ft === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 0xff;
    }
  }
  return { width, height, rgba: out };
}

function bbox(img) {
  const { width: w, height: h, rgba: d } = img;
  let minX = w, minY = h, maxX = -1, maxY = -1, n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] > ALPHA_MIN) {
        n++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { n: n, minX: minX, minY: minY, maxX: maxX, maxY: maxY };
}

// ---------- 面积平均降采样（alpha 预乘，避免边缘发黑） ----------
function resample(src, size) {
  const sw = src.width, sh = src.height, sd = src.rgba;
  const out = Buffer.alloc(size * size * 4);
  const rx = sw / size, ry = sh / size;
  for (let y = 0; y < size; y++) {
    const y0 = Math.floor(y * ry);
    const y1 = Math.min(sh, Math.max(y0 + 1, Math.ceil((y + 1) * ry)));
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * rx);
      const x1 = Math.min(sw, Math.max(x0 + 1, Math.ceil((x + 1) * rx)));
      let r = 0, g = 0, b = 0, a = 0, wsum = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const o = (yy * sw + xx) * 4;
          const sa = sd[o + 3] / 255;
          r += sd[o] * sa; g += sd[o + 1] * sa; b += sd[o + 2] * sa;
          a += sd[o + 3]; wsum += sa; n++;
        }
      }
      const o = (y * size + x) * 4;
      if (wsum > 0 && n > 0) {
        out[o] = Math.round(r / wsum);
        out[o + 1] = Math.round(g / wsum);
        out[o + 2] = Math.round(b / wsum);
      }
      out[o + 3] = n > 0 ? Math.round(a / n) : 0;
    }
  }
  return { width: size, height: size, rgba: out };
}

// ---------- PNG 编码 ----------
let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) { c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); }
      CRC_TABLE[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) { crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8); }
  return crc ^ -1;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crcBuf]);
}

function encodePng(img) {
  const { width, height, rgba } = img;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

// ---------- 渲染中文案 ----------
let svg = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'logo.svg'), 'utf8');
svg = svg.replace(/\swidth="48"/, '').replace(/\sheight="48"/, '')
         .replace('<svg ', '<svg preserveAspectRatio="xMidYMid meet" ');

const htmlPath = path.join(ICONDIR, 'render.html');
fs.writeFileSync(htmlPath, [
  '<!DOCTYPE html>',
  '<html><head><meta charset="utf-8"><style>',
  'html,body{margin:0;padding:0;background:transparent;width:100%;height:100%;overflow:hidden}',
  'svg{display:block;width:100%;height:100%}',
  '</style></head><body>', svg, '</body></html>'
].join('\n'), 'utf8');

const basePng = path.join(ICONDIR, 'icon-base-' + BASE + '.png');
let baseImg = null;
for (let attempt = 1; attempt <= 3; attempt++) {
  const profile = path.join(os.tmpdir(), 'ca-launcher-icon-' + BASE + '-' + attempt + '-' + Date.now());
  execFileSync(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars',
    '--no-first-run', '--no-default-browser-check',
    '--force-device-scale-factor=1',
    '--run-all-compositor-stages-before-draw',
    '--virtual-time-budget=2000',
    '--user-data-dir=' + profile.replace(/\\/g, '/'),
    '--default-background-color=00000000',
    '--window-size=' + BASE + ',' + BASE,
    '--screenshot=' + basePng.replace(/\\/g, '/'),
    'file:///' + htmlPath.replace(/\\/g, '/')
  ], { stdio: 'pipe', timeout: 120000 });
  const buf = fs.readFileSync(basePng);
  if (buf.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('不是 PNG');
  const img = decodePng(buf);
  if (img.width !== BASE || img.height !== BASE) throw new Error('尺寸不符 ' + img.width + 'x' + img.height);
  const b = bbox(img);
  const touches = b.minX <= 2 || b.minY <= 2 || b.maxX >= BASE - 3 || b.maxY >= BASE - 3;
  console.log('base %sx%s  不透明 %s  内容 bbox=(%s,%s)-(%s,%s)  贴边=%s',
    img.width, img.height, b.n, b.minX, b.minY, b.maxX, b.maxY, touches);
  if (b.n > 0 && !touches) { baseImg = img; break; }
  console.log('  第 %s 次渲染不合格（空图或被裁切），重试', attempt);
}
if (!baseImg) throw new Error('1024 基准帧渲染失败（3 次）');

// ---------- 逐尺寸降采样 ----------
const entries = [];
for (const size of SIZES) {
  const img = resample(baseImg, size);
  const b = bbox(img);
  if (b.n <= 0) throw new Error(size + 'px 降采样后全透明');
  const png = encodePng(img);
  fs.writeFileSync(path.join(ICONDIR, 'icon-' + size + '.png'), png);
  console.log('build %sx%s  %s B  不透明 %s (%.1f%%)', size, size, png.length, b.n, b.n / (size * size) * 100);
  entries.push({ size: size, png: png });
}

// ---------- 打包 ICO ----------
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(entries.length, 4);

const dir = Buffer.alloc(16 * entries.length);
let offset = 6 + 16 * entries.length;
const blobs = [];
entries.forEach((e, i) => {
  const o = i * 16;
  const dim = e.size >= 256 ? 0 : e.size;
  dir.writeUInt8(dim, o); dir.writeUInt8(dim, o + 1);
  dir.writeUInt8(0, o + 2); dir.writeUInt8(0, o + 3);
  dir.writeUInt16LE(1, o + 4); dir.writeUInt16LE(32, o + 6);
  dir.writeUInt32LE(e.png.length, o + 8); dir.writeUInt32LE(offset, o + 12);
  offset += e.png.length;
  blobs.push(e.png);
});

const icoPath = path.join(LAUNCHER, 'app.ico');
fs.writeFileSync(icoPath, Buffer.concat([header, dir].concat(blobs)));

// ---------- 回读校验 ----------
const back = fs.readFileSync(icoPath);
if (back.readUInt16LE(0) !== 0 || back.readUInt16LE(2) !== 1) throw new Error('ICO 头非法');
const cnt = back.readUInt16LE(4);
if (cnt !== SIZES.length) throw new Error('ICO 条目数不符: ' + cnt);
const report = [];
for (let i = 0; i < cnt; i++) {
  const o = 6 + i * 16;
  const w = back.readUInt8(o) === 0 ? 256 : back.readUInt8(o);
  const len = back.readUInt32LE(o + 8);
  const off = back.readUInt32LE(o + 12);
  const blob = back.slice(off, off + len);
  if (blob.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('第 ' + i + ' 项不是 PNG');
  const img = decodePng(blob);
  if (img.width !== w || img.height !== w) throw new Error('第 ' + i + ' 项尺寸不符 ' + img.width + 'x' + img.height);
  const b = bbox(img);
  if (b.n <= 0) throw new Error('第 ' + i + ' 项（' + w + 'px）全透明');
  report.push(w + 'px:' + b.n);
}
console.log('ico 条目校验通过 ->', report.join(', '));
console.log('OK ->', icoPath, back.length, 'B');
