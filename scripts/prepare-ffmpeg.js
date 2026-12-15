'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'vendor', 'bin');
const isWin = process.platform === 'win32';
const ffName = isWin ? 'ffmpeg.exe' : 'ffmpeg';

function findFfmpeg() {
  const argDir = process.argv.slice(2).find((a) => a.startsWith('--ffmpeg-dir='));
  const customDir = argDir ? argDir.slice('--ffmpeg-dir='.length) : (process.env.FFMPEG_BIN_DIR || '');
  if (customDir) {
    const p = path.join(customDir, ffName);
    if (fs.existsSync(p)) return p;
  }
  try {
    const out = execFileSync(isWin ? 'where.exe' : 'which', ['ffmpeg'], { encoding: 'utf8' });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  } catch (_) {}
  return '';
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const ffSrc = findFfmpeg();
if (ffSrc) {
  const dest = path.join(OUT_DIR, ffName);
  fs.copyFileSync(ffSrc, dest);
  if (!isWin) fs.chmodSync(dest, 0o755);
  const mb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(1);
  console.log(`✅ 已准备内置 FFmpeg: ${ffSrc} (${mb} MB)`);
} else {
  console.warn('⚠️ 未找到本机 ffmpeg，运行时将使用系统 PATH 中的 ffmpeg。');
}
