'use strict';

/**
 * 零依赖生成 XHS Downloader 的 512×512 PNG 与多尺寸 Windows .ico 应用图标
 * （小红书红渐变圆角底 + 简洁白色下载箭头与底托）
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const mix = (a, b, t) => a + (b - a) * clamp(t, 0, 1);

function sdRoundBox(px, py, bx, by, r) {
  const dx = Math.abs(px) - bx + r;
  const dy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay || 1), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function renderIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const half = size / 2;
  const boxHalf = half - size * 0.06;
  const rCorner = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x++) {
      const px = x + 0.5 - half;
      const py = y + 0.5 - half;

      const dBg = sdRoundBox(px, py, boxHalf, boxHalf, rCorner);
      const bgAlpha = clamp(0.5 - dBg, 0, 1);
      if (bgAlpha <= 0) continue;

      // 小红书品牌红渐变 #ff2442 -> #ff6b6b
      const t = clamp((x + y) / (size * 2), 0, 1);
      let r = mix(255, 232, t);
      let g = mix(42, 24, t);
      let b = mix(76, 98, t);

      // 中央白色粗圆润下载箭头 + 托盘横杠
      const stroke = size * 0.055;
      const dShaft = sdSegment(px, py, 0, -size * 0.24, 0, size * 0.09) - stroke;
      const dLeft = sdSegment(px, py, -size * 0.16, -size * 0.05, 0, size * 0.11) - stroke;
      const dRight = sdSegment(px, py, size * 0.16, -size * 0.05, 0, size * 0.11) - stroke;
      const dTray = sdSegment(px, py, -size * 0.22, size * 0.23, size * 0.22, size * 0.23) - stroke * 0.9;
      const dTrayL = sdSegment(px, py, -size * 0.22, size * 0.16, -size * 0.22, size * 0.23) - stroke * 0.9;
      const dTrayR = sdSegment(px, py, size * 0.22, size * 0.16, size * 0.22, size * 0.23) - stroke * 0.9;

      const dIcon = Math.min(dShaft, dLeft, dRight, dTray, dTrayL, dTrayR);
      const iconAlpha = clamp(0.5 - dIcon, 0, 1);

      // 右上角白色小星点（代表无水印/实况）
      const sx = px - size * 0.24;
      const sy = py + size * 0.24;
      const dDot = Math.hypot(sx, sy) - size * 0.05;
      const dotAlpha = clamp(0.5 - dDot, 0, 1);

      const fg = clamp(Math.max(iconAlpha, dotAlpha * 0.9), 0, 1);
      r = mix(r, 255, fg);
      g = mix(g, 255, fg);
      b = mix(b, 255, fg);

      const off = rowOff + 1 + x * 4;
      raw[off] = Math.round(r);
      raw[off + 1] = Math.round(g);
      raw[off + 2] = Math.round(b);
      raw[off + 3] = Math.round(bgAlpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildIcoFromPngs(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  const dirs = [];
  let offset = 6 + count * 16;
  for (const { size, data } of pngEntries) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    dirs.push(e);
    offset += data.length;
  }
  return Buffer.concat([header, ...dirs, ...pngEntries.map((x) => x.data)]);
}

const buildDir = path.resolve(__dirname, '..', 'build');
fs.mkdirSync(buildDir, { recursive: true });
const icoEntries = [16, 32, 48, 64, 128, 256].map((size) => ({ size, data: renderIconPng(size) }));
fs.writeFileSync(path.join(buildDir, 'icon.png'), renderIconPng(512));
fs.writeFileSync(path.join(buildDir, 'icon.ico'), buildIcoFromPngs(icoEntries));
console.log('✅ 已生成应用图标: build/icon.png (512×512) & build/icon.ico');
