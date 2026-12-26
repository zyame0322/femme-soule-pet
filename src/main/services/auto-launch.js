'use strict';

const path = require('node:path');
const { isWindowsPathSegment } = require('../runtime-paths');

const LOGIN_ITEM_NAME = 'femme-soule-pet';

function validExecutablePath(candidate, platform = process.platform, fs = require('node:fs')) {
  if (typeof candidate !== 'string' || !candidate.trim() || !path.isAbsolute(candidate)) return false;
  if (platform === 'win32') {
    if (path.parse(candidate).root.length === 1) return false;
    if (!candidate.replace(/^[a-z]:/i, '').split(/[\\/]/).every(part => !part || isWindowsPathSegment(part))) {
      return false;
    }
  }
  try {
    return fs.statSync(path.resolve(candidate)).isFile();
  } catch {
    return false;
  }
}

function quoteWinArg(value) {
  const clean = String(value).replace(/"/g, '');
  return `"${clean}"`;
}

function resolveLaunchTarget({
  app, repoRoot, env = process.env, execPath = process.execPath,
  platform = process.platform, fs = require('node:fs'),
}) {
  const packaged = app?.isPackaged === true;
  if (packaged) {
    const portable = env.PORTABLE_EXECUTABLE_FILE;
    if (platform === 'win32' && validExecutablePath(portable, platform, fs)) {
      return { path: path.resolve(portable), args: [] };
    }
    const exe = typeof app?.getPath === 'function' ? app.getPath('exe') : execPath;
    return { path: exe || execPath, args: [] };
  }
  const appPath = repoRoot ? path.resolve(repoRoot) : '';
  return {
    path: execPath,
    args: appPath ? [platform === 'win32' ? quoteWinArg(appPath) : appPath] : [],
  };
}

function createAutoLaunchManager({
  app, repoRoot, env = process.env, execPath = process.execPath,
  platform = process.platform, fs = require('node:fs'),
}) {
  function supported() {
    return typeof app?.setLoginItemSettings === 'function' && (platform === 'win32' || platform === 'darwin');
  }

  function apply(enabled, { startup = false } = {}) {
    const openAtLogin = enabled === true;
    if (!supported()) return { ok: true, supported: false, openAtLogin };
    const target = resolveLaunchTarget({ app, repoRoot, env, execPath, platform, fs });
    const options = platform === 'win32'
      ? { openAtLogin, path: target.path, args: target.args, name: LOGIN_ITEM_NAME }
      : { openAtLogin };
    try {
      // On startup when autoLaunch is false, avoid touching the OS registry
      // unless this app already has an active login item.
      if (startup && !openAtLogin && typeof app.getLoginItemSettings === 'function') {
        const query = platform === 'win32' ? { path: target.path, args: target.args } : undefined;
        const current = app.getLoginItemSettings(query);
        const active = Boolean(current?.openAtLogin)
          || Boolean(Array.isArray(current?.launchItems) && current.launchItems.some(item => item?.name === LOGIN_ITEM_NAME));
        if (!active) return { ok: true, supported: true, openAtLogin: false, skipped: true };
      }
      app.setLoginItemSettings(options);
      return { ok: true, supported: true, openAtLogin, target };
    } catch {
      console.warn('[femme-soule-pet] 无法更新开机自启动设置');
      return { ok: false, supported: true, openAtLogin };
    }
  }

  return {
    apply,
    supported,
    resolveLaunchTarget: () => resolveLaunchTarget({ app, repoRoot, env, execPath, platform, fs }),
  };
}

module.exports = { createAutoLaunchManager, resolveLaunchTarget, LOGIN_ITEM_NAME };
