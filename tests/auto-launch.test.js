'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAutoLaunchManager, resolveLaunchTarget, LOGIN_ITEM_NAME } = require('../src/main/services/auto-launch');
const { validateConfigPatch, sanitizeSettingsForEditor, loadConfig } = require('../src/main/services/config-store');

test('resolveLaunchTarget prefers validated PORTABLE_EXECUTABLE_FILE on packaged Windows builds', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'femme-autolaunch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const portableExe = path.join(dir, 'femme-soule-pet-0.1.0-portable-x64.exe');
  fs.writeFileSync(portableExe, '');
  const app = { isPackaged: true, getPath: () => 'C:\\Temp\\extracted\\femme-soule-pet.exe' };

  const target = resolveLaunchTarget({
    app, repoRoot: dir, platform: 'win32',
    env: { PORTABLE_EXECUTABLE_FILE: portableExe },
  });
  assert.deepEqual(target, { path: path.resolve(portableExe), args: [] });

  // Invalid or missing portable file falls back to the packaged executable.
  const fallback = resolveLaunchTarget({
    app, repoRoot: dir, platform: 'win32',
    env: { PORTABLE_EXECUTABLE_FILE: path.join(dir, 'missing.exe') },
  });
  assert.deepEqual(fallback, { path: 'C:\\Temp\\extracted\\femme-soule-pet.exe', args: [] });
});

test('resolveLaunchTarget quotes repoRoot in unpackaged Windows mode', () => {
  const app = { isPackaged: false };
  const target = resolveLaunchTarget({
    app, repoRoot: 'E:\\My Projects\\femme-soule-pet',
    execPath: 'E:\\electron.exe', platform: 'win32', env: {},
  });
  assert.deepEqual(target, {
    path: 'E:\\electron.exe',
    args: ['"E:\\My Projects\\femme-soule-pet"'],
  });
});

test('autoLaunch manager skips unnecessary startup writes when disabled, syncs when enabled, and handles errors', () => {
  const calls = [];
  let registered = false;
  const app = {
    isPackaged: true,
    getPath: () => 'E:\\Pet\\femme-soule-pet.exe',
    getLoginItemSettings() {
      return { openAtLogin: registered, launchItems: registered ? [{ name: LOGIN_ITEM_NAME }] : [] };
    },
    setLoginItemSettings(options) {
      calls.push(options);
      registered = Boolean(options.openAtLogin);
    },
  };
  const manager = createAutoLaunchManager({ app, repoRoot: 'E:\\Pet', env: {}, platform: 'win32' });

  const skip = manager.apply(false, { startup: true });
  assert.equal(skip.ok, true);
  assert.equal(skip.skipped, true);
  assert.equal(calls.length, 0);

  const enable = manager.apply(true);
  assert.equal(enable.ok, true);
  assert.deepEqual(calls.at(-1), {
    openAtLogin: true,
    path: 'E:\\Pet\\femme-soule-pet.exe',
    args: [],
    name: LOGIN_ITEM_NAME,
  });

  // Startup with disabled config clears an existing stale entry.
  const clearStale = manager.apply(false, { startup: true });
  assert.equal(clearStale.ok, true);
  assert.equal(clearStale.skipped, undefined);
  assert.equal(calls.at(-1).openAtLogin, false);
  assert.equal(calls.at(-1).name, LOGIN_ITEM_NAME);

  // Unsupported platforms degrade cleanly.
  const linux = createAutoLaunchManager({ app, repoRoot: '/app', env: {}, platform: 'linux' });
  assert.equal(linux.supported(), false);
  assert.deepEqual(linux.apply(true), { ok: true, supported: false, openAtLogin: true });

  // Registry errors never throw out of apply().
  const broken = createAutoLaunchManager({
    app: { ...app, setLoginItemSettings() { throw new Error('denied'); } },
    repoRoot: 'E:\\Pet', env: {}, platform: 'win32',
  });
  assert.equal(broken.apply(true).ok, false);
});

test('pet.autoLaunch is editable, sanitized for settings, and defaults to false', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const defaults = loadConfig({
    defaultConfigPath: path.join(repoRoot, 'config', 'default.config.jsonc'),
    localConfigPath: path.join(repoRoot, 'config', 'nonexistent.local.config.jsonc'),
  });
  assert.equal(defaults.pet.autoLaunch, false);
  const editor = sanitizeSettingsForEditor(defaults);
  assert.equal(editor.pet.autoLaunch, false);
  assert.deepEqual(validateConfigPatch({ pet: { autoLaunch: true } }), { pet: { autoLaunch: true } });
  assert.throws(() => validateConfigPatch({ pet: { autoLaunch: 'yes' } }), TypeError);
});
