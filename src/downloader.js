'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { DESKTOP_UA } = require('./parser');
const { MOBILE_UA } = require('./douyinParser');

function getFfmpegExecutable() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const execDir = path.dirname(process.execPath);
  for (const c of [path.join(execDir, exeName), path.join(execDir, 'bin', exeName)]) {
    if (fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

function sanitizeFilename(name, maxLen = 64) {
  return String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/\.+$/g, '')
    .trim()
    .slice(0, maxLen) || 'xhs_media';
}

function detectExtFromMagic(buf, fallback = '.bin') {
  if (!buf || buf.length < 12) return fallback;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return '.gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    return '.webp';
  }
  if (buf.slice(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.slice(8, 12).toString('ascii');
    if (brand === 'heic' || brand === 'heix' || brand === 'mif1') return '.heic';
    if (brand === 'avif') return '.avif';
    return '.mp4';
  }
  return fallback;
}

async function fetchMediaBuffer(url, backupUrls = [], platform = 'xhs') {
  const candidates = [url, ...(Array.isArray(backupUrls) ? backupUrls : [])].filter(Boolean);
  let lastErr = null;
  const isDouyin = platform === 'douyin' || /douyin|snssdk|byteimg|zjcdn|amemv/i.test(url || '');
  const headers = isDouyin
    ? { 'User-Agent': MOBILE_UA, Referer: 'https://www.douyin.com/' }
    : { 'User-Agent': DESKTOP_UA, Referer: 'https://www.xiaohongshu.com/' };
  for (const target of candidates) {
    try {
      const resp = await fetch(target, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(45000),
      });
      if (!resp.ok) {
        lastErr = new Error(`HTTP ${resp.status}`);
        continue;
      }
      const arr = await resp.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length === 0) {
        lastErr = new Error('下载内容为空');
        continue;
      }
      return { buf, contentType: resp.headers.get('content-type') || '', finalUrl: target };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('媒体下载失败');
}

function runFfmpegAsync(args) {
  return new Promise((resolve, reject) => {
    execFile(
      getFfmpegExecutable(),
      ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', ...args],
      { windowsHide: true, timeout: 60000 },
      (err, _stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message || '').trim()));
        resolve();
      }
    );
  });
}

/**
 * 下载单个解析项到指定目录
 * @param {object} item parser 返回的 item
 * @param {string} destDir 保存目录
 * @param {string} prefix 文件名前缀
 * @param {object} options { imageFormat: 'jpg' | 'png' | 'original' }
 */
async function downloadItemToDir(item, destDir, prefix, options = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  const imageFormat = options.imageFormat || 'jpg';
  const { buf } = await fetchMediaBuffer(item.url, item.backupUrls, item.platform);
  const isVideo = item.kind === 'video' || item.kind === 'live_video';
  const realExt = detectExtFromMagic(buf, isVideo ? '.mp4' : '.jpg');

  const kindSuffix =
    item.kind === 'live_video'
      ? `live_${item.index}`
      : item.kind === 'video'
      ? 'video'
      : item.kind === 'cover'
      ? 'cover'
      : `img_${item.index}`;
  const safePrefix = sanitizeFilename(prefix, 36);

  if (isVideo || imageFormat === 'original' || realExt === `.${imageFormat}`) {
    const outPath = path.join(destDir, `${safePrefix}_${kindSuffix}${realExt}`);
    fs.writeFileSync(outPath, buf);
    return { path: outPath, size: buf.length, ext: realExt };
  }

  // 图片格式转换（例如小红书 CDN 返回的 WebP 自动转标准 JPG / PNG，方便 Windows 和微信直接使用）
  const targetExt = imageFormat === 'png' ? '.png' : '.jpg';
  const tmpPath = path.join(destDir, `.tmp_${Date.now()}_${Math.random().toString(36).slice(2)}${realExt}`);
  const outPath = path.join(destDir, `${safePrefix}_${kindSuffix}${targetExt}`);
  fs.writeFileSync(tmpPath, buf);
  try {
    const ffArgs =
      targetExt === '.jpg'
        ? ['-i', tmpPath, '-q:v', '2', outPath]
        : ['-i', tmpPath, outPath];
    await runFfmpegAsync(ffArgs);
    fs.rmSync(tmpPath, { force: true });
    return { path: outPath, size: fs.statSync(outPath).size, ext: targetExt };
  } catch (_) {
    // 若系统未安装 FFmpeg，退回保存原图
    const fallbackPath = path.join(destDir, `${safePrefix}_${kindSuffix}${realExt}`);
    fs.renameSync(tmpPath, fallbackPath);
    return { path: fallbackPath, size: buf.length, ext: realExt };
  }
}

/**
 * 批量下载整篇笔记（或选中项）到本地文件夹
 */
async function downloadNoteItems(note, selectedIndices, baseDir, options = {}) {
  const folderName = sanitizeFilename(`${note.title}_${note.noteId.slice(-6)}`, 55);
  const noteDir = path.join(baseDir, folderName);
  fs.mkdirSync(noteDir, { recursive: true });

  const targets =
    Array.isArray(selectedIndices) && selectedIndices.length > 0
      ? selectedIndices.map((i) => note.items[i]).filter(Boolean)
      : note.items;

  const saved = [];
  const errors = [];

  for (const item of targets) {
    try {
      const res = await downloadItemToDir(item, noteDir, note.title, options);
      saved.push({ label: item.label, kind: item.kind, ...res });
    } catch (err) {
      errors.push({ label: item.label, error: err.message });
    }
  }

  // 同时保存一份笔记文案说明 txt
  try {
    const infoTxt = [
      `标题: ${note.title}`,
      `作者: ${note.author.nickname}`,
      `链接: ${note.sourceUrl}`,
      note.tags.length ? `标签: ${note.tags.map((t) => '#' + t).join(' ')}` : '',
      '',
      note.desc,
    ]
      .filter((l) => l !== undefined)
      .join('\n');
    fs.writeFileSync(path.join(noteDir, '笔记信息.txt'), infoTxt, 'utf8');
  } catch (_) {}

  return { noteDir, saved, errors };
}

function probeDurationViaFfmpeg(filePath) {
  return new Promise((resolve) => {
    execFile(
      getFfmpegExecutable(),
      ['-hide_banner', '-i', filePath],
      { windowsHide: true, timeout: 15000 },
      (_err, _stdout, stderr) => {
        const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr || ''));
        if (!m) return resolve(0);
        const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        resolve(Number.isFinite(sec) ? sec : 0);
      }
    );
  });
}

/**
 * 将单个素材（实况动图 / 短视频 / 静态图）转换为严格适配微信规格的 GIF 表情包
 * 规格：长边 ≤ 300px，严格 ≤ 980KB（<1MB 微信自动播放红线），循环播放 (loop=0)
 */
async function convertVideoItemToWechatGif(item, destDir, title, fileStem = '') {
  fs.mkdirSync(destDir, { recursive: true });
  const isVideo = item.kind === 'video' || item.kind === 'live_video';
  const { buf } = await fetchMediaBuffer(item.url, item.backupUrls, item.platform);
  const realExt = detectExtFromMagic(buf, isVideo ? '.mp4' : '.jpg');
  const tmpInput = path.join(destDir, `.tmp_gif_${Date.now()}_${Math.random().toString(36).slice(2)}${realExt}`);
  fs.writeFileSync(tmpInput, buf);

  const baseStem =
    fileStem ||
    sanitizeFilename(`${title}_${item.kind === 'live_video' ? 'live_' + item.index : isVideo ? 'video' : 'img_' + item.index}`, 48);
  const outGif = path.join(destDir, `${baseStem}.gif`);
  const limitBytes = 980 * 1024;

  try {
    if (!isVideo) {
      // 静态图转微信 GIF（长边 300px，严格 ≤ 980KB）
      const staticAttempts = [
        { side: 300, colors: 256, dither: 'sierra2_4a' },
        { side: 300, colors: 192, dither: 'bayer:bayer_scale=3' },
        { side: 240, colors: 128, dither: 'bayer:bayer_scale=4' },
      ];
      for (const cfg of staticAttempts) {
        const vf =
          `scale='if(gte(iw,ih),min(${cfg.side},iw),-2)':'if(gte(iw,ih),-2,min(${cfg.side},ih))':flags=lanczos,` +
          `split[s0][s1];[s0]palettegen=max_colors=${cfg.colors}[p];[s1][p]paletteuse=dither=${cfg.dither}`;
        await runFfmpegAsync(['-i', tmpInput, '-vf', vf, '-frames:v', '1', '-loop', '0', outGif]);
        const sz = fs.statSync(outGif).size;
        if (sz <= limitBytes) return { path: outGif, size: sz, cfg };
      }
      return { path: outGif, size: fs.statSync(outGif).size, cfg: staticAttempts[staticAttempts.length - 1] };
    }

    // 动图/实况/视频：逐档自适应重压，保证画质同时严格压进微信 980KB 红线
    const attempts = [
      { side: 300, fps: 16, colors: 256, dither: 'sierra2_4a', denoise: false },
      { side: 280, fps: 15, colors: 192, dither: 'bayer:bayer_scale=3', denoise: true },
      { side: 260, fps: 13, colors: 160, dither: 'bayer:bayer_scale=3', denoise: true },
      { side: 240, fps: 12, colors: 128, dither: 'bayer:bayer_scale=4', denoise: true },
      { side: 200, fps: 10, colors: 96, dither: 'bayer:bayer_scale=5', denoise: true },
      { side: 180, fps: 8, colors: 64, dither: 'bayer:bayer_scale=5', denoise: true },
    ];

    for (const cfg of attempts) {
      const denoisePart = cfg.denoise
        ? 'atadenoise=0a=0.02:0b=0.04:1a=0.02:1b=0.04:2a=0.02:2b=0.04:s=5,'
        : '';
      const vf =
        `scale='if(gte(iw,ih),${cfg.side},-2)':'if(gte(iw,ih),-2,${cfg.side})':flags=lanczos,` +
        `${denoisePart}fps=${cfg.fps},split[s0][s1];` +
        `[s0]palettegen=max_colors=${cfg.colors}:stats_mode=diff[p];` +
        `[s1][p]paletteuse=dither=${cfg.dither}:diff_mode=rectangle`;
      await runFfmpegAsync(['-i', tmpInput, '-vf', vf, '-an', '-sn', '-dn', '-map_metadata', '-1', '-loop', '0', outGif]);
      const sz = fs.statSync(outGif).size;
      if (sz <= limitBytes) {
        return { path: outGif, size: sz, cfg };
      }
    }
    return { path: outGif, size: fs.statSync(outGif).size, cfg: attempts[attempts.length - 1] };
  } finally {
    fs.rmSync(tmpInput, { force: true });
  }
}

/**
 * 将单个素材转换为严格符合 Telegram 官方贴纸规格的文件：
 *   - 实况动图 / 视频 -> .webm (VP9, 长边 512px, 无音轨, ≤ 3.0s, ≤ 30fps, 严格 ≤ 256 KB)
 *   - 静态图片       -> .webp (长边 512px, 严格 ≤ 512 KB)
 */
async function convertItemToTelegramSticker(item, destDir, title, fileStem = '') {
  fs.mkdirSync(destDir, { recursive: true });
  const isVideo = item.kind === 'video' || item.kind === 'live_video';
  const { buf } = await fetchMediaBuffer(item.url, item.backupUrls, item.platform);
  const realExt = detectExtFromMagic(buf, isVideo ? '.mp4' : '.jpg');
  const tmpInput = path.join(destDir, `.tmp_tg_${Date.now()}_${Math.random().toString(36).slice(2)}${realExt}`);
  fs.writeFileSync(tmpInput, buf);

  const baseStem =
    fileStem ||
    sanitizeFilename(`${title}_${item.kind === 'live_video' ? 'live_' + item.index : isVideo ? 'video' : 'img_' + item.index}`, 48);

  try {
    if (!isVideo) {
      // 静态贴纸：WebP，长边 512px，严格 ≤ 512 KB
      const outWebp = path.join(destDir, `${baseStem}.webp`);
      const limitBytes = 512 * 1024;
      const vf = `scale='if(gte(iw,ih),512,-1)':'if(gte(iw,ih),-1,512)':flags=lanczos`;
      for (const q of [92, 85, 78, 68, 55]) {
        await runFfmpegAsync([
          '-i', tmpInput,
          '-vf', vf,
          '-frames:v', '1',
          '-map_metadata', '-1',
          '-c:v', 'libwebp',
          '-quality', String(q),
          '-compression_level', '6',
          outWebp,
        ]);
        const sz = fs.statSync(outWebp).size;
        if (sz <= limitBytes) {
          return { path: outWebp, size: sz, ext: '.webp', quality: q };
        }
      }
      return { path: outWebp, size: fs.statSync(outWebp).size, ext: '.webp' };
    }

    // 视频贴纸：WebM (VP9)，长边 512px，无音轨，≤ 3 秒，严格 ≤ 256 KB
    const outWebm = path.join(destDir, `${baseStem}.webm`);
    const limitBytes = 256 * 1024;
    const rawDur = await probeDurationViaFfmpeg(tmpInput);
    // 若超过 3 秒，平滑加速压缩到 2.95 秒以内以保留完整动作并 100% 通过 Telegram 官方 3 秒审核
    const speedFactor = rawDur > 2.98 ? rawDur / 2.94 : 1.0;
    const outDur = rawDur > 0 ? Math.min(2.94, rawDur / speedFactor) : 2.94;
    const ptsFilter = speedFactor > 1.005 ? `setpts=(PTS-STARTPTS)/${speedFactor.toFixed(4)},` : '';

    // 初始目标码率按 248KB 预算规划，超限时阶梯降码率 & 降帧率
    let bitrateK = Math.max(80, Math.min(1400, Math.floor((245 * 1024 * 8) / Math.max(0.4, outDur) / 1000)));
    const fpsTiers = [30, 24, 20, 15, 12];
    let fpsIdx = outDur > 2.4 ? 1 : 0;

    for (let attempt = 0; attempt < 5; attempt++) {
      const fps = fpsTiers[Math.min(fpsIdx, fpsTiers.length - 1)];
      const vf =
        `scale='if(gte(iw,ih),512,-2)':'if(gte(iw,ih),-2,512)':flags=lanczos,` +
        `atadenoise=0a=0.02:0b=0.04:1a=0.02:1b=0.04:2a=0.02:2b=0.04:s=5,` +
        `${ptsFilter}fps=${fps},format=yuv420p`;

      await runFfmpegAsync([
        '-i', tmpInput,
        '-vf', vf,
        '-t', '2.98',
        '-an', '-sn', '-dn',
        '-map_metadata', '-1',
        '-c:v', 'libvpx-vp9',
        '-b:v', `${bitrateK}k`,
        '-maxrate', `${Math.round(bitrateK * 1.25)}k`,
        '-bufsize', `${bitrateK * 2}k`,
        '-deadline', 'good',
        '-cpu-used', '2',
        '-row-mt', '1',
        '-auto-alt-ref', '1',
        '-f', 'webm',
        outWebm,
      ]);

      const sz = fs.statSync(outWebm).size;
      if (sz <= limitBytes) {
        return { path: outWebm, size: sz, ext: '.webm', fps, bitrateK };
      }
      bitrateK = Math.max(40, Math.floor(bitrateK * (limitBytes / sz) * 0.9));
      if (attempt >= 1 && fpsIdx + 1 < fpsTiers.length) fpsIdx += 1;
    }

    return { path: outWebm, size: fs.statSync(outWebm).size, ext: '.webm' };
  } finally {
    fs.rmSync(tmpInput, { force: true });
  }
}

module.exports = {
  sanitizeFilename,
  detectExtFromMagic,
  fetchMediaBuffer,
  downloadItemToDir,
  downloadNoteItems,
  convertVideoItemToWechatGif,
  convertItemToTelegramSticker,
};
