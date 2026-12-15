'use strict';

const { app, BrowserWindow, Menu, dialog, shell, clipboard, ipcMain, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const XHS_LOGIN_PARTITION = 'persist:xhs-login';
const XHS_DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function configureEnvironment() {
  if (!app.isPackaged) return;
  const resBin = path.join(process.resourcesPath, 'bin');
  const ff = path.join(resBin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (fs.existsSync(ff)) process.env.FFMPEG_PATH = ff;

  if (process.platform === 'darwin') {
    process.env.XHS_DATA_ROOT = app.getPath('userData');
  } else {
    const exeDir = path.dirname(app.getPath('exe'));
    let root = exeDir;
    try {
      fs.accessSync(exeDir, fs.constants.W_OK);
    } catch (_) {
      root = app.getPath('userData');
    }
    process.env.XHS_DATA_ROOT = root;
  }
}

let mainWindow = null;
let httpServer = null;

async function startLocalBackend() {
  const { createServerApp } = require('../src/server');
  const { server } = createServerApp();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  httpServer = server;
  return server.address().port;
}

function createMainWindow(port) {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 860,
    minHeight: 620,
    title: '小红书 & 抖音无水印解析下载',
    backgroundColor: '#0f131a',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'quit' }] },
        {
          label: '编辑',
          submenu: [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' },
          ],
        },
      ])
    );
  } else {
    Menu.setApplicationMenu(null);
  }

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}/`);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function formatCookiesHeader(cookies) {
  const map = new Map();
  for (const c of cookies || []) {
    if (c && c.name && c.value) {
      map.set(c.name, c.value);
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/**
 * 打开小红书官方网页弹窗，等待用户真正用小红书 App 扫码登录后，自动读取真实登录态 Cookie 并关闭窗口。
 * 注意：小红书网页未登录时也会下发游客 web_session Cookie，因此绝不能只看 web_session 存在与否，
 * 必须校验官方 /user/me 返回 guest === false 且存在真实 user_id（或页面已出现个人主页入口且 web_session 发生变化）。
 */
async function openXhsQrLoginWindow() {
  const loginSession = session.fromPartition(XHS_LOGIN_PARTITION);

  try {
    await loginSession.clearStorageData({ storages: ['cookies', 'localstorage'] });
  } catch (_) {}

  return new Promise((resolve) => {
    let finished = false;
    let pollTimer = null;
    let pageLoaded = false;
    let guestWebSession = '';

    const loginWin = new BrowserWindow({
      parent: mainWindow || undefined,
      modal: false,
      width: 1020,
      height: 760,
      center: true,
      title: '请用小红书 App 扫码登录（登录成功后会自动保存 Cookie 并关闭窗口）',
      backgroundColor: '#ffffff',
      autoHideMenuBar: true,
      webPreferences: {
        partition: XHS_LOGIN_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    const done = (result) => {
      if (finished) return;
      finished = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (!loginWin.isDestroyed()) {
        loginWin.close();
      }
      resolve(result);
    };

    const getWebSessionValue = async () => {
      try {
        const list = await loginSession.cookies.get({ domain: 'xiaohongshu.com', name: 'web_session' });
        return (list[0] && list[0].value) || '';
      } catch (_) {
        return '';
      }
    };

    const probeRealLoginInPage = async () => {
      if (finished || !pageLoaded || loginWin.isDestroyed()) return;
      try {
        const curWs = await getWebSessionValue();
        if (!guestWebSession && curWs) {
          // 记录首次打开页面时系统自动下发的游客 web_session
          guestWebSession = curWs;
        }

        const status = await loginWin.webContents.executeJavaScript(`
          (async () => {
            try {
              const r = await fetch('https://edith.xiaohongshu.com/api/sns/web/v2/user/me', {
                credentials: 'include'
              });
              if (r.ok) {
                const j = await r.json();
                const d = j && j.data;
                if (d && d.user_id && d.guest === false) {
                  return { loggedIn: true, nickname: d.nickname || '', userId: d.user_id };
                }
                if (d && d.guest === true) {
                  return { loggedIn: false, reason: 'guest' };
                }
              }
            } catch (_) {}

            // 兜底 DOM 检查：已登录时左侧栏一定会出现「我」的个人主页链接且登录弹窗消失
            const profileLink = document.querySelector('a[href*="/user/profile/"]');
            const hasLoginModal = Boolean(document.querySelector('.login-container, .qrcode-img, [class*="login-modal"]'));
            if (profileLink && !hasLoginModal) {
              return { loggedIn: true, nickname: '', userId: 'dom', viaDom: true };
            }
            return { loggedIn: false, reason: 'waiting' };
          })()
        `);

        if (!status || !status.loggedIn) return;
        // 如果是 DOM 兜底命中，额外要求存在 web_session 且与游客 session 不同（防止误判）
        if (status.viaDom && (!curWs || (guestWebSession && curWs === guestWebSession))) {
          return;
        }

        // 已确认真实登录！稍等 1 秒让补充 Cookie 写入完成
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        setTimeout(async () => {
          if (finished) return;
          try {
            const finalCookies = await loginSession.cookies.get({ domain: 'xiaohongshu.com' });
            const header = formatCookiesHeader(finalCookies);
            done({
              ok: true,
              cookie: header,
              count: finalCookies.length,
              nickname: status.nickname || '',
            });
          } catch (err) {
            done({ ok: false, error: err.message });
          }
        }, 1000);
      } catch (_) {}
    };

    loginWin.webContents.on('did-finish-load', async () => {
      pageLoaded = true;
      if (!guestWebSession) {
        guestWebSession = await getWebSessionValue();
      }
    });

    pollTimer = setInterval(probeRealLoginInPage, 1500);

    loginWin.on('closed', () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (!finished) {
        finished = true;
        resolve({ ok: false, cancelled: true, error: '已取消扫码登录' });
      }
    });

    loginWin.loadURL('https://www.xiaohongshu.com/explore', { userAgent: XHS_DESKTOP_UA });
    loginWin.focus();
  });
}

function registerIpc() {
  ipcMain.handle('clipboard:read', () => clipboard.readText() || '');
  ipcMain.handle('dialog:pick-dir', async (_ev, defaultPath) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择小红书下载保存目录',
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled || !res.filePaths.length ? '' : res.filePaths[0];
  });
  ipcMain.handle('shell:open-path', async (_ev, targetPath) => {
    if (!targetPath) return false;
    fs.mkdirSync(targetPath, { recursive: true });
    await shell.openPath(targetPath);
    return true;
  });
  ipcMain.handle('xhs:qr-login', () => openXhsQrLoginWindow());
  ipcMain.handle('xhs:logout-session', async () => {
    try {
      const loginSession = session.fromPartition(XHS_LOGIN_PARTITION);
      await loginSession.clearStorageData({ storages: ['cookies'] });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    configureEnvironment();
    registerIpc();
    try {
      const port = await startLocalBackend();
      createMainWindow(port);
    } catch (err) {
      dialog.showErrorBox('启动失败', String(err.stack || err.message || err));
      app.quit();
    }
  });

  app.on('before-quit', () => {
    if (httpServer) {
      try {
        if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
        httpServer.close();
      } catch (_) {}
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (!mainWindow && httpServer) createMainWindow(httpServer.address().port);
  });
}
