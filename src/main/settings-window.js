'use strict';

const path = require('node:path');
const { loadOptionalIcon } = require('./tray-manager');

function createSettingsWindow({ repoRoot, assetsDir = path.join(repoRoot, 'assets'), electron = require('electron') }) {
  let win = null;
  let loaded = false, pendingAi = false;
  const isOpen = () => Boolean(win && !win.isDestroyed());

  function open({ tab } = {}) {
    if (isOpen()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      if (tab === 'ai') {
        if (loaded) win.webContents.send('settings:select-tab', 'ai');
        else pendingAi = true;
      }
      return win;
    }
    const icon = loadOptionalIcon(assetsDir, electron.nativeImage);
    const current = new electron.BrowserWindow({
      ...(icon && { icon }),
      width: 580, height: 680, minWidth: 480, minHeight: 540,
      title: '万魔殿 · 桌宠偏好设置',
      frame: true, transparent: false, alwaysOnTop: false, backgroundColor: '#140b17',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(repoRoot, 'src', 'preload', 'settings-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    win = current;
    loaded = false;
    pendingAi = tab === 'ai';
    current.webContents.once('did-finish-load', () => {
      if (current !== win || !isOpen()) return;
      loaded = true;
      if (pendingAi) current.webContents.send('settings:select-tab', 'ai');
    });
    current.once('closed', () => {
      if (win === current) win = null;
    });
    current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    current.webContents.on('will-navigate', event => event.preventDefault());
    current.loadFile(path.join(repoRoot, 'src', 'settings', 'index.html'))?.catch(() => {
      console.error('[femme-soule-pet] 偏好设置加载失败');
      if (!current.isDestroyed()) current.destroy();
    });
    return current;
  }

  function dispose() {
    const current = win;
    win = null;
    if (current && !current.isDestroyed()) current.destroy();
  }

  return {
    open, isOpen, dispose,
    close() { if (isOpen()) win.close(); },
    isSettingsFrame: event => isOpen() && event.sender === win.webContents
      && Boolean(event.senderFrame) && event.senderFrame === win.webContents.mainFrame,
    send(channel, payload) { if (isOpen()) win.webContents.send(channel, payload); },
  };
}

module.exports = { createSettingsWindow };
