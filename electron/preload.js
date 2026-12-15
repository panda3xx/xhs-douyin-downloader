'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopApi', {
  isDesktop: true,
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  pickOutputDir: (defaultPath) => ipcRenderer.invoke('dialog:pick-dir', defaultPath),
  openPath: (targetPath) => ipcRenderer.invoke('shell:open-path', targetPath),
  loginXhsQr: () => ipcRenderer.invoke('xhs:qr-login'),
  logoutXhsSession: () => ipcRenderer.invoke('xhs:logout-session'),
});
