'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const { DESKTOP_UA, extractXhsUrls, parseXhsUrl } = require('./parser');
const { MOBILE_UA, extractDouyinUrls, parseDouyinUrl } = require('./douyinParser');
const {
  sanitizeFilename,
  downloadNoteItems,
  downloadItemToDir,
  convertVideoItemToWechatGif,
  convertItemToTelegramSticker,
} = require('./downloader');
const { AppStore } = require('./store');

const APP_ROOT = path.resolve(__dirname, '..');
const DATA_ROOT = process.env.XHS_DATA_ROOT || APP_ROOT;
const PUBLIC_DIR = path.join(APP_ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 2 * 1024 * 1024) {
        req.destroy();
        reject(new Error('请求体过大'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const txt = Buffer.concat(chunks).toString('utf8').trim();
        resolve(txt ? JSON.parse(txt) : {});
      } catch (_) {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function isAllowedMediaHost(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    const allowed = [
      'xhscdn.com',
      'xiaohongshu.com',
      'douyin.com',
      'iesdouyin.com',
      'douyinpic.com',
      'douyinvod.com',
      'douyincdn.com',
      'byteimg.com',
      'bytedance.com',
      'snssdk.com',
      'zjcdn.com',
      'amemv.com',
      'ibytedtos.com',
      'toutiaovod.com',
    ];
    return allowed.some((d) => h === d || h.endsWith('.' + d));
  } catch (_) {
    return false;
  }
}

function isDouyinHost(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return /(douyin|byte|snssdk|zjcdn|amemv|toutiao)/i.test(h);
  } catch (_) {
    return false;
  }
}

function openExplorer(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  if (process.platform === 'win32') {
    spawn('explorer.exe', [dirPath], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [dirPath], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [dirPath], { detached: true, stdio: 'ignore' }).unref();
  }
}

function pickFolderDialog(initialDir) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ ok: false, error: '请直接输入路径' });
    const safeInit = String(initialDir || '').replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
      '$d.Description = "选择小红书下载保存目录";',
      safeInit ? `if (Test-Path '${safeInit}') { $d.SelectedPath = '${safeInit}'; }` : '',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join(' ');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', ps],
      { encoding: 'utf8', timeout: 60000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve({ ok: false, error: err.message });
        const picked = (stdout || '').trim();
        resolve({ ok: Boolean(picked), path: picked });
      }
    );
  });
}

function createServerApp() {
  const store = new AppStore(DATA_ROOT);
  const parsedCache = new Map(); // noteId -> full note object

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';

    try {
      if (method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, {
          settings: {
            downloadDir: store.settings.downloadDir,
            imageFormat: store.settings.imageFormat,
            theme: store.settings.theme || 'light',
            hasCookie: Boolean(store.settings.cookie),
            cookiePreview: store.settings.cookie
              ? `${store.settings.cookie.slice(0, 18)}...（共 ${store.settings.cookie.length} 字符）`
              : '',
          },
          history: store.history,
        });
      }

      if (method === 'PATCH' && pathname === '/api/settings') {
        const patch = await readJson(req);
        const next = {};
        if (typeof patch.downloadDir === 'string' && patch.downloadDir.trim()) {
          next.downloadDir = patch.downloadDir.trim();
        }
        if (['jpg', 'png', 'original'].includes(patch.imageFormat)) {
          next.imageFormat = patch.imageFormat;
        }
        if (['light', 'dark'].includes(patch.theme)) {
          next.theme = patch.theme;
        }
        if (typeof patch.cookie === 'string') {
          next.cookie = patch.cookie.trim();
        }
        store.updateSettings(next);
        return sendJson(res, 200, { ok: true });
      }

      // 解析一条或多条小红书 / 抖音分享链接或口令（支持混合粘贴）
      if (method === 'POST' && pathname === '/api/parse') {
        const body = await readJson(req);
        const text = String(body.text || '').trim();
        const xhsUrls = extractXhsUrls(text).map((url) => ({ platform: 'xhs', url }));
        const dyUrls = extractDouyinUrls(text).map((url) => ({ platform: 'douyin', url }));
        const tasks = [...xhsUrls, ...dyUrls];
        if (tasks.length === 0) {
          return sendJson(res, 400, {
            ok: false,
            error: '未识别到有效的小红书或抖音链接（支持 xhslink.com / xiaohongshu.com / v.douyin.com / douyin.com）',
          });
        }

        const results = [];
        const errors = [];
        for (const item of tasks.slice(0, 10)) {
          try {
            const note =
              item.platform === 'douyin'
                ? await parseDouyinUrl(item.url)
                : await parseXhsUrl(item.url, { cookie: store.settings.cookie });
            parsedCache.set(`${note.platform}:${note.noteId}`, note);
            store.pushHistory(note);
            results.push(note);
          } catch (err) {
            errors.push({ url: item.url, platform: item.platform, error: err.message });
          }
        }

        if (results.length === 0) {
          return sendJson(res, 400, {
            ok: false,
            error: errors[0] ? errors[0].error : '解析失败',
            errors,
          });
        }
        return sendJson(res, 200, { ok: true, notes: results, errors, history: store.history });
      }

      // 批量保存整篇笔记（或选中项）到本地文件夹
      if (method === 'POST' && pathname === '/api/download-note') {
        const body = await readJson(req);
        const note = body.note || parsedCache.get(body.noteId);
        if (!note || !Array.isArray(note.items)) {
          return sendJson(res, 404, { ok: false, error: '未找到解析记录，请重新解析' });
        }
        const resDl = await downloadNoteItems(note, body.indices, store.settings.downloadDir, {
          imageFormat: store.settings.imageFormat,
        });
        return sendJson(res, 200, { ok: true, ...resDl });
      }

      // 单个素材保存
      if (method === 'POST' && pathname === '/api/download-item') {
        const body = await readJson(req);
        if (!body.item || !body.item.url) {
          return sendJson(res, 400, { ok: false, error: '缺少素材信息' });
        }
        const saved = await downloadItemToDir(
          body.item,
          store.settings.downloadDir,
          body.title || 'xhs',
          { imageFormat: store.settings.imageFormat }
        );
        return sendJson(res, 200, { ok: true, ...saved, dir: store.settings.downloadDir });
      }

      // 单个素材转为微信 <980KB GIF 表情包（支持传 subDir / fileStem 供批量模式统一归档）
      if (method === 'POST' && pathname === '/api/to-wechat-gif') {
        const body = await readJson(req);
        if (!body.item || !body.item.url) {
          return sendJson(res, 400, { ok: false, error: '缺少素材信息' });
        }
        const subFolder = body.subDir ? sanitizeFilename(body.subDir, 60) : 'WeChat_GIFs';
        const gifDir = path.join(store.settings.downloadDir, subFolder);
        const out = await convertVideoItemToWechatGif(
          body.item,
          gifDir,
          body.title || 'xhs',
          body.fileStem ? sanitizeFilename(body.fileStem, 52) : ''
        );
        return sendJson(res, 200, { ok: true, ...out, dir: gifDir });
      }

      // 单个素材转为 Telegram 贴纸格式（动图/视频 -> 512px ≤256KB WebM；静态图 -> 512px ≤512KB WebP）
      if (method === 'POST' && pathname === '/api/to-tg-sticker') {
        const body = await readJson(req);
        if (!body.item || !body.item.url) {
          return sendJson(res, 400, { ok: false, error: '缺少素材信息' });
        }
        const subFolder = body.subDir ? sanitizeFilename(body.subDir, 60) : 'TG_Stickers';
        const tgDir = path.join(store.settings.downloadDir, subFolder);
        const out = await convertItemToTelegramSticker(
          body.item,
          tgDir,
          body.title || 'xhs',
          body.fileStem ? sanitizeFilename(body.fileStem, 52) : ''
        );
        return sendJson(res, 200, { ok: true, ...out, dir: tgDir });
      }

      // 防盗链媒体预览代理（严格限定仅允许小红书与抖音官方 CDN 域名）
      if (method === 'GET' && pathname === '/api/proxy') {
        const target = reqUrl.searchParams.get('url') || '';
        if (!isAllowedMediaHost(target)) {
          res.writeHead(403);
          return res.end('Forbidden host');
        }
        const isDy = isDouyinHost(target);
        const upstreamHeaders = isDy
          ? { 'User-Agent': MOBILE_UA, Referer: 'https://www.douyin.com/' }
          : { 'User-Agent': DESKTOP_UA, Referer: 'https://www.xiaohongshu.com/' };
        if (req.headers.range) upstreamHeaders.Range = req.headers.range;

        const upstream = await fetch(target, {
          headers: upstreamHeaders,
          redirect: 'follow',
          signal: AbortSignal.timeout(30000),
        });
        const respHeaders = {
          'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'public, max-age=3600',
        };
        for (const h of ['content-length', 'content-range', 'accept-ranges']) {
          const v = upstream.headers.get(h);
          if (v) respHeaders[h] = v;
        }
        res.writeHead(upstream.status, respHeaders);
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.end(buf);
        return;
      }

      if (method === 'POST' && pathname === '/api/open-dir') {
        const body = await readJson(req);
        openExplorer(body.dir || store.settings.downloadDir);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/pick-dir') {
        const picked = await pickFolderDialog(store.settings.downloadDir);
        if (picked.ok && picked.path) {
          store.updateSettings({ downloadDir: picked.path });
        }
        return sendJson(res, 200, picked);
      }

      if (method === 'POST' && pathname === '/api/history/clear') {
        store.clearHistory();
        return sendJson(res, 200, { ok: true });
      }

      // 静态前端资源
      if (method === 'GET') {
        const rel = pathname === '/' ? '/index.html' : pathname;
        const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
        const full = path.join(PUBLIC_DIR, safe);
        if (full.startsWith(PUBLIC_DIR) && fs.existsSync(full) && fs.statSync(full).isFile()) {
          const ext = path.extname(full).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
          fs.createReadStream(full).pipe(res);
          return;
        }
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message || '服务异常' });
    }
  });

  return { server, store };
}

function startServer(port = Number(process.env.PORT) || 3858, autoOpen = process.argv.includes('--open')) {
  const { server } = createServerApp();
  const tryListen = (p) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && p < 3920) tryListen(p + 1);
      else process.exit(1);
    });
    server.listen(p, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${p}`;
      console.log('');
      console.log('======================================================');
      console.log('  XHS Downloader · 小红书无水印解析下载工具（自用版）');
      console.log(`  访问地址: ${url}`);
      console.log('  提示: 使用期间请保持此窗口运行（最小化即可）');
      console.log('======================================================');
      console.log('');
      if (autoOpen) {
        if (process.platform === 'win32') {
          spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
        }
      }
    });
  };
  tryListen(port);
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = { createServerApp, startServer };
