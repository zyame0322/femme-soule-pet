'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { createDisplayBounds } = require('../src/main/display-bounds');
const { createWindowManager } = require('../src/main/window-manager');
const { createTrayManager } = require('../src/main/tray-manager');
const {
  registerIpcBridge, BUILTIN_FALLBACK_MANIFEST, validateAndNormalizeManifest, existingAssetUrls,
} = require('../src/main/ipc-bridge');

const mainDir = path.resolve(__dirname, '../src/main');
const entry = fs.readFileSync(path.join(mainDir, 'index.js'), 'utf8');

test('P1-07 mislaunch as Node exits before touching any Electron API', () => {
  for (const electron of ['electron.exe', {}, undefined]) {
    const exits = [], log = [];
    vm.runInNewContext(entry, {
      require(name) { assert.equal(name, 'electron'); return electron; },
      process: { exit: code => exits.push(code) },
      console: { error: message => log.push(message) },
    });
    assert.deepEqual(exits, [3]);
    assert.match(log[0], /ELECTRON_RUN_AS_NODE.*npm start/);
  }
});

function runMain(fault, globalShortcut, chatHotkey = true) {
  const calls = [], errors = [], handlers = new Map();
  const windows = new Set();
  let sessionEnds = 0;
  const app = Object.assign(new EventEmitter(), {
    setName() {}, commandLine: { appendSwitch() {} }, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), exit: code => calls.push('exit ' + code),
    quit: () => calls.push('quit'), getPath: () => mainDir,
  });
  const display = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => [display], getPrimaryDisplay: () => display,
  });
  const powerMonitor = new EventEmitter();
  const ipcMain = {
    handle(channel, fn) {
      if (fault === 'IPC' && handlers.size === 3) throw new Error(fault);
      handlers.set(channel, fn);
    },
    removeHandler: channel => handlers.delete(channel),
  };
  class BrowserWindow extends EventEmitter {
    constructor({ x, y, width, height, show = true }) {
      super();
      windows.add(this);
      calls.push(handlers.has('pet:get-bootstrap') ? 'IPC ready' : 'IPC missing');
      this.bounds = { x, y, width, height };
      this.visible = show;
      this.sent = [];
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, setWindowOpenHandler() {}, send: (...args) => this.sent.push(args),
      });
      this.event = { sender: this.webContents, senderFrame: this.webContents.mainFrame };
    }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setAlwaysOnTop() {}
    setSkipTaskbar() {}
    isVisible() { return this.visible && !this.isDestroyed(); }
    hide() { this.visible = false; }
    showInactive() { this.visible = true; }
    show() { this.visible = true; }
    focus() { this.focused = true; }
    isMinimized() { return false; }
    isDestroyed() { return Boolean(this.destroyed); }
    setIgnoreMouseEvents(ignore) { calls.push(ignore ? 'pass through' : 'interactive'); }
    loadFile(file) {
      const fail = fault === 'load' || (fault === 'coaster' && path.basename(path.dirname(file)) === 'coaster');
      return fail ? Promise.reject(new Error(fault)) : Promise.resolve();
    }
    close() { this.destroy(); }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      windows.delete(this);
      calls.push('destroy window');
      const last = windows.size === 0;
      this.emit('closed');
      if (last && windows.size === 0) app.emit('window-all-closed');
    }
  }
  class Tray extends EventEmitter {
    constructor() {
      super();
      if (fault === 'tray') throw new Error(fault);
    }
    setToolTip() {}
    setContextMenu() {}
    destroy() { calls.push('destroy tray'); }
  }
  const electron = {
    app, screen, powerMonitor, ipcMain, BrowserWindow, Tray, globalShortcut,
    Menu: { buildFromTemplate: items => items },
    nativeImage: { createFromBitmap: () => ({ isEmpty: () => false }) },
  };
  const modules = {
    electron, 'node:path': path,
    './runtime-paths': require('../src/main/runtime-paths'),
    './services/win32-bridge': { createWin32Bridge: () => ({
      stop(options) { if (options?.force === true) calls.push('bridge terminated'); },
    }) },
    './live-services': require('../src/main/live-services'),
    './settings-window': require('../src/main/settings-window'),
    './services/memory-store': { createMemoryStore: () => ({
      recordSessionStart: () => ({ returningAfterHours: 0 }), recordSessionEnd() { sessionEnds++; },
      getSummary: () => null,
    }) },
    './display-bounds': { createDisplayBounds: () => createDisplayBounds(screen) },
    './window-manager': { createWindowManager: opts => createWindowManager({ ...opts, electron }) },
    './coaster-window': require('../src/main/coaster-window'),
    './chat-window': require('../src/main/chat-window'),
    './bubble-window': require('../src/main/bubble-window'),
    './tray-manager': { createTrayManager: opts => createTrayManager({ ...opts, electron }) },
    './ipc-bridge': { registerIpcBridge: opts => registerIpcBridge({
      ...opts, ipcMain,
      // Settings refreshes on suspend/resume use the real configuration reader.
      runtimePaths: { ...opts.runtimePaths, localConfigPath: path.join(__dirname, 'fixtures', 'bootstrap-preferences.jsonc') },
    }) },
    './services/config-store': { loadConfig: () => ({
      features: { weatherBubble: true, agentHookServer: true, chatHotkey },
      pet: { activePack: 'demo', alwaysOnTop: true, skipTaskbar: true, autoLaunch: false },
      physics: { topmostWatchdogMs: 5000, taskbarWatchdogMs: 5000 },
    }) },
    './services/auto-launch': require('../src/main/services/auto-launch'),
    './services/weather-service': { createWeatherService: () => ({
      start: () => calls.push('weather started'),
      stop() {
        calls.push('weather stopped');
        if (fault === 'tray') throw new Error('secondary failure');
      },
    }) },
    './services/agent-hook-server': { createAgentHookServer: () => ({
      start: (_, onError) => {
        if (fault === 'hook') queueMicrotask(() => onError(new Error(fault)));
        if (fault === 'busy') queueMicrotask(() => onError(Object.assign(new Error(fault), { code: 'EADDRINUSE' })));
      },
      stop: () => calls.push('hook stopped'),
    }) },
  };
  vm.runInNewContext(entry, {
    __dirname: mainDir, require: name => modules[name] ?? {}, process: { platform: 'win32' },
    console: { error: (message, error) => errors.push([message, error.message]), warn: (_, code) => calls.push(code) },
  });
  return { app, calls, errors, handlers, screen, powerMonitor, windows, sessionEnds: () => sessionEnds };
}

test('快捷键仅在桌宠可见且未暂停时切换输入，挂起、恢复和退出只操作本应用的组合键', async () => {
  const calls = [];
  let press;
  const { app, windows, powerMonitor, handlers } = runMain(null, {
    register(key, fn) { calls.push('+' + key); press = fn; return true; },
    unregister(key) { calls.push('-' + key); },
  });
  await new Promise(resolve => setImmediate(resolve));
  const [pet] = windows;
  const toggles = () => pet.sent.filter(([, item]) => item?.action === 'toggleChat').length;
  press();
  assert.equal(toggles(), 1);
  pet.hide();
  press();
  pet.show();
  await handlers.get('pet:set-game-pause')(pet.event, true);
  press();
  assert.equal(toggles(), 1);
  powerMonitor.emit('suspend');
  press();
  powerMonitor.emit('resume');
  press();
  assert.equal(toggles(), 1);
  await handlers.get('pet:set-game-pause')(pet.event, false);
  press();
  assert.equal(toggles(), 2);
  app.emit('before-quit');
  press();
  assert.equal(toggles(), 2);
  assert.deepEqual(calls, ['+Alt+Shift+C', '-Alt+Shift+C', '+Alt+Shift+C', '-Alt+Shift+C']);
});

test('快捷键关闭时启动、挂起后恢复、退出均不调用系统快捷键接口', async () => {
  const events = [];
  const { app, powerMonitor } = runMain(null, {
    register() { events.push('register'); return true; },
    unregister() { events.push('unregister'); },
  }, false);
  await new Promise(resolve => setImmediate(resolve));
  powerMonitor.emit('suspend');
  powerMonitor.emit('resume');
  app.emit('before-quit');
  assert.deepEqual(events, []);
});

test('全局快捷键冲突或注册抛错时仍完成启动，不注销别人的快捷键', async () => {
  for (const throws of [false, true]) {
    const { app, calls, errors, windows } = runMain(null, {
      register() { if (throws) throw Error(); return false; },
      unregister() { calls.push('unexpected'); },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(windows.size, 2);
    assert.deepEqual(errors, []);
    assert.ok(calls.includes('Alt+Shift+C'));
    app.emit('before-quit');
    assert.ok(!calls.includes('unexpected'));
  }
});

test('轻聊只接受本窗主框架的白名单操作，齿轮直达 AI，专注和暂停销毁窗口', async t => {
  const { app, handlers, windows } = runMain();
  t.after(() => app.emit('before-quit'));
  await new Promise(resolve => setImmediate(resolve));
  const [pet, bar] = windows;
  const state = { ready: false, busy: false, expanded: false, draft: '', status: '', history: [], focus: true };
  const show = handlers.get('pet:show-chat'), action = handlers.get('chat:action');
  for (const extra of [{ hidden: true }, { focus: 1 }, { status: 'x'.repeat(121) },
    { history: Object.assign(Array(1), { other: 'invalid' }) },
    { history: [{ role: 'system', content: 'no' }] }, { history: Array(7).fill({ role: 'user', content: 'hi' }) }]) {
    assert.equal((await show(pet.event, { ...state, ...extra })).error, 'invalid_arguments');
  }
  assert.equal((await show(bar.event, state)).error, 'forbidden');
  assert.equal((await show(pet.event, state)).ok, true);
  const chat = [...windows][2];
  chat.webContents.emit('did-finish-load');
  assert.deepEqual(chat.sent.at(-1), ['chat:state', state]);
  assert.ok(chat.focused);
  for (const event of [pet.event, bar.event, { ...chat.event, senderFrame: {} }]) {
    assert.equal((await action(event, { action: 'close' })).error, 'forbidden');
  }
  assert.equal((await handlers.get('service:chat-history')(chat.event)).error, 'forbidden');
  assert.equal((await handlers.get('settings:get')(chat.event)).error, 'forbidden');
  for (const payload of [{ action: 'send', message: ' ' }, { action: 'draft', message: 'x'.repeat(401) },
    { action: 'expand', expanded: 1 }, { action: 'settings', tab: 'other' }, { action: 'quit' }]) {
    assert.equal((await action(chat.event, payload)).error, 'invalid_arguments');
  }
  for (const payload of [{ action: 'draft', message: '嗨' }, { action: 'expand', expanded: true },
    { action: 'send', message: '问'.repeat(400) }, { action: 'cancel' }]) {
    assert.ok((await action(chat.event, payload)).ok);
    assert.deepEqual(pet.sent.at(-1), ['pet:chat-action', payload]);
  }
  assert.equal(windows.size, 3);
  assert.ok((await action(chat.event, { action: 'settings' })).ok);
  const editor = [...windows][3];
  editor.webContents.emit('did-finish-load');
  assert.deepEqual(editor.sent.at(-1), ['settings:select-tab', 'ai']);
  chat.destroy();
  assert.equal((await show(pet.event, { ...state, focus: false })).error, 'inactive');
  assert.ok((await show(pet.event, state)).ok);
  const beforeFocus = [...windows].at(-1);
  await handlers.get('pet:set-focus-state')(pet.event, true);
  assert.ok(beforeFocus.isDestroyed());
  assert.equal((await show(pet.event, state)).error, 'inactive');
  await handlers.get('pet:set-focus-state')(pet.event, false);
  await show(pet.event, state);
  const reopened = [...windows].at(-1);
  await handlers.get('pet:set-game-pause')(pet.event, true);
  assert.ok(reopened.isDestroyed());
  assert.equal((await show(pet.event, state)).error, 'inactive');
});

for (const fault of ['IPC', 'tray', 'load', 'coaster', 'hook']) {
  test('P1-07 startup rollback after failure in ' + fault, async () => {
    const { app, calls, errors, handlers, screen, powerMonitor } = runMain(fault);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(errors[0][0], /初始化失败/);
    assert.equal(errors[0][1], fault);
    assert.equal(handlers.size, 0);
    assert.deepEqual(screen.eventNames(), []);
    assert.deepEqual(powerMonitor.eventNames(), []);
    assert.deepEqual(app.eventNames(), []);
    app.emit('before-quit');
    const expected = [];
    if (fault !== 'IPC') expected.push('IPC ready', 'pass through', 'IPC ready');
    const trayCreated = ['load', 'coaster', 'hook'].includes(fault);
    if (trayCreated) expected.push('weather started');
    expected.push('weather stopped', 'hook stopped', 'bridge terminated');
    if (fault !== 'IPC') expected.push('destroy window', 'interactive', 'destroy window');
    if (trayCreated) expected.push('destroy tray');
    expected.push('exit 1');
    assert.deepEqual(calls, expected);
  });
}

test('a busy optional hook at startup leaves the pet, tray and settings running', async () => {
  const { app, calls, errors, handlers } = runMain('busy');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, []);
  assert.ok(calls.includes('EADDRINUSE'));
  assert.ok(handlers.has('pet:get-bootstrap') && handlers.has('settings:save'));
  assert.ok(!calls.includes('exit 1') && !calls.includes('quit'));
  app.emit('before-quit');
  assert.ok(calls.includes('destroy window') && calls.includes('destroy tray'));
  assert.equal(handlers.size, 0);
});

test('native Pet close while Settings is open shuts down exactly once, Settings alone leaves Pet alive', async t => {
  const watchdogs = new Set();
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    const timer = { fn, ms };
    watchdogs.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', timer => watchdogs.delete(timer));
  const { app, calls, errors, handlers, screen, powerMonitor, windows, sessionEnds } = runMain();
  await new Promise(resolve => setImmediate(resolve));
  const [pet, coaster] = windows;
  assert.ok(coaster && !coaster.isVisible());
  coaster.webContents.emit('dom-ready');
  await handlers.get('coaster:get-state')(coaster.event);
  await handlers.get('coaster:resize')(coaster.event, 102);
  assert.ok(coaster.isVisible());
  const open = () => handlers.get('pet:open-settings')(pet.event);
  assert.equal((await open()).ok, true);
  assert.equal(windows.size, 3);
  const first = [...windows][2];
  first.close();
  assert.deepEqual([...windows], [pet, coaster]);
  assert.equal(watchdogs.size, process.platform === 'win32' ? 2 : 0);
  assert.equal(sessionEnds(), 0);
  assert.ok(!calls.includes('quit') && !calls.includes('weather stopped'));
  assert.equal((await open()).ok, true);
  const settings = [...windows][2];
  assert.equal(windows.size, 3);
  powerMonitor.emit('suspend');
  assert.ok(!pet.isVisible() && !coaster.isVisible());
  assert.equal(watchdogs.size, 0);
  powerMonitor.emit('resume');
  assert.ok(pet.isVisible() && coaster.isVisible());
  assert.equal(watchdogs.size, process.platform === 'win32' ? 2 : 0);
  assert.deepEqual(settings.sent.map(([channel, state]) => [channel, state.paused]), [
    ['settings:state-updated', true], ['settings:state-updated', false],
  ]);
  pet.close();
  assert.ok(coaster.isDestroyed());
  assert.ok(settings.isDestroyed());
  assert.equal(windows.size, 0);
  assert.equal(watchdogs.size, 0);
  assert.equal(handlers.size, 0);
  assert.deepEqual(screen.eventNames(), []);
  assert.deepEqual(powerMonitor.eventNames(), []);
  assert.deepEqual(app.eventNames(), []);
  app.emit('before-quit');
  app.emit('window-all-closed');
  assert.equal(sessionEnds(), 1);
  for (const action of ['weather stopped', 'hook stopped', 'bridge terminated', 'destroy tray', 'quit']) {
    assert.equal(calls.filter(call => call === action).length, 1, action);
  }
  assert.deepEqual(errors, []);
});

test('closing the Pet with its coaster and explicit application quit do not re-enter cleanup', async () => {
  for (const nativeClose of [true, false]) {
    const { app, calls, windows, sessionEnds } = runMain();
    await new Promise(resolve => setImmediate(resolve));
    if (nativeClose) [...windows][0].close();
    else app.emit('before-quit');
    assert.equal(calls.filter(call => call === 'quit').length, Number(nativeClose));
    assert.equal(calls.filter(call => call === 'bridge terminated').length, 1);
    assert.equal(sessionEnds(), 1);
    assert.equal(windows.size, 0);
  }
});

function temporaryPacks(t) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-pack-test-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const dir = path.join(repoRoot, 'pet-packs', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  return { repoRoot, dir: fs.realpathSync(dir) };
}

test('P1-07 missing, malformed and structurally invalid packs keep a usable bootstrap', async t => {
  const { repoRoot, dir } = temporaryPacks(t);
  const handlers = new Map();
  const config = { pet: { activePack: 'missing' }, features: { roaming: false } };
  const bounds = { x: 8, y: 9, width: 320, height: 320 };
  const unregister = registerIpcBridge({
    isDevMode: true, repoRoot, config, services: {}, displays: { getAllWorkAreas: () => [] },
    windowManager: { isPetFrame: () => true, isPaused: () => false, getWindowBounds: () => bounds },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
  });
  t.after(unregister);
  const get = () => handlers.get('pet:get-bootstrap')({});
  async function assertFallback() {
    const result = await get();
    assert.equal(result.fallbackPack, true);
    assert.deepEqual(result.packManifest, BUILTIN_FALLBACK_MANIFEST);
    assert.deepEqual(result.resolvedAssetUrls, {});
    assert.equal(result.config.features.roaming, false);
    assert.deepEqual(result.bounds, bounds);
    assert.equal(result.paused, false);
    assert.match(result.packError, /角色包/);
    assert.doesNotMatch(JSON.stringify(result), /secret|SyntaxError|ENOENT|pet-pack-test-/);
    assert.deepEqual(await handlers.get('pet:list-packs')({}), []);
  }
  await assertFallback();
  config.pet.activePack = 'demo';
  const file = path.join(dir, 'pack.json');
  await assertFallback();
  fs.writeFileSync(file, '{"secret": invalid JSON');
  await assertFallback();
  const animations = { idle: { A: [{ file: 'missing.webm' }] } };
  for (const bad of [null, [], {}, { animations: null }, { animations: {} },
    { animations: { idle: { A: [] } } }, { animations: { idle: { A: [null] } } },
    { animations: { ...animations, actions: { x: null } } }, { animations: { ...animations, sleep: { start: [1] } } },
    { animations, drinks: {} }, { animations, drinks: [null] }, { animations, lines: null },
    { animations, hitZones: { head: { x: [1, 0] } } }, { animations, rendererType: {} }]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    await assertFallback();
  }
  fs.writeFileSync(file, JSON.stringify({ animations }));
  const recovered = await get();
  assert.equal(recovered.fallbackPack, false);
  assert.deepEqual(recovered.packManifest.drinks, []);
  assert.deepEqual(recovered.packManifest.animations.idle, animations.idle);
  assert.deepEqual(Object.keys(recovered.resolvedAssetUrls), []);
  assert.deepEqual(await handlers.get('pet:list-packs')({}), [
    { id: 'demo', name: 'demo', rendererType: 'webm-alpha' },
  ]);
  assert.equal(validateAndNormalizeManifest({ rendererType: 'live2d' }).rendererType, 'live2d');
});

test('P2-11 existing local files require the right media type before and after link resolution', t => {
  const { dir } = temporaryPacks(t);
  fs.mkdirSync(path.join(dir, '..local'));
  // Even an existing normal file with the right extension is forbidden across the boundary.
  fs.writeFileSync(path.join(dir, '..', 'outside.webm'), 'external');
  const allowed = ['..local/intro.webm', 'upper.WEBM', 'a.wav', 'b.ogg', 'c.mp3', 'd.m4a'];
  for (const key of [...allowed, 'pack.json', 'fake.webm.exe', 'fake.webm', 'wrong.wav', 'wrong.webm',
    'outside.webm', 'dual.webm']) fs.writeFileSync(path.join(dir, key), '');
  const realpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', file => {
    if (file === path.join(dir, 'fake.webm')) return path.join(dir, 'pack.json');
    if (file === path.join(dir, 'outside.webm')) return path.join(dir, '..', 'outside.webm');
    return realpath(file);
  });
  const urls = existingAssetUrls(dir, {
    animations: {
      idle: { A: [{ file: allowed[0] }, { file: 'wrong.wav' }, { file: 'fake.webm.exe' }] },
      actions: { good: { file: 'upper.WEBM' }, bad: { file: 'pack.json' } },
      sleep: { loop: ['fake.webm', 'outside.webm', 'dual.webm'] },
    },
    drinks: [{ sfx: 'a.wav' }, { sfx: 'wrong.webm' }],
    sfx: { b: 'b.ogg', c: 'c.mp3', d: 'd.m4a', bad: 'pack.json', dual: 'dual.webm' },
  });
  assert.deepEqual(Object.keys(urls).sort(), allowed.sort());
  for (const key of allowed) assert.equal(urls[key], pathToFileURL(path.join(dir, key)).href);
});

test('头顶气泡只接收主窗的合法文本，测量、悬停与结束仅授权给气泡窗主框架', async t => {
  const { app, handlers, windows, screen, calls } = runMain();
  screen.getCursorScreenPoint = () => ({ x: 0, y: 0 });
  t.after(() => app.emit('before-quit'));
  await new Promise(resolve => setImmediate(resolve));
  const [pet, bar] = windows;
  const show = handlers.get('pet:show-bubble'), hide = handlers.get('pet:hide-bubble');
  const measure = handlers.get('bubble:measure'), hover = handlers.get('bubble:hover'), done = handlers.get('bubble:done');
  const state = { id: 1, segments: ['早上好呀。', '今天喝点什么？'], thought: false, durationMs: 5000 };
  for (const extra of [{ id: 0 }, { thought: 1 }, { durationMs: -1 }, { durationMs: 60_001 }, { history: [] },
    ...[[], Array(1), Array(5).fill('好'), [null], [' '], ['字'.repeat(4097)]].map(segments => ({ segments }))]) {
    assert.equal((await show(pet.event, { ...state, ...extra })).error, 'invalid_arguments');
  }
  for (const event of [bar.event, { ...pet.event, senderFrame: {} }]) {
    assert.equal((await show(event, state)).error, 'forbidden');
  }
  assert.equal(windows.size, 2);
  assert.ok((await show(pet.event, state)).ok);
  const bubble = [...windows][2];
  const size = { id: 1, height: 128 }, hit = { id: 1, hovered: true };
  assert.equal((await measure(bubble.event, size)).error, 'forbidden');
  bubble.webContents.emit('did-finish-load');
  const [channel, { layout, ...payload }] = bubble.sent.at(-1);
  assert.equal(channel, 'bubble:state');
  assert.deepEqual(payload, state);
  assert.equal(layout.id, state.id);
  assert.ok(!bubble.isVisible());
  for (const event of [pet.event, bar.event, { ...bubble.event, senderFrame: {} }]) {
    for (const [report, data] of [[measure, size], [hover, hit], [done, 1]]) {
      assert.equal((await report(event, data)).error, 'forbidden');
    }
  }
  assert.equal((await handlers.get('service:chat-history')(bubble.event)).error, 'forbidden');
  assert.equal((await hide(bubble.event, 1)).error, 'forbidden');
  for (const [report, data] of [[measure, { ...size, height: 0 }], [measure, { ...size, height: 601 }],
    [hover, { ...hit, hovered: 1 }], [hover, { ...hit, extra: true }], [done, '1']]) {
    assert.equal((await report(bubble.event, data)).error, 'invalid_arguments');
  }
  assert.ok((await measure(bubble.event, size)).ok);
  assert.ok(bubble.isVisible() && !bubble.focused);
  assert.equal(bubble.bounds.height, size.height);
  assert.ok((await hover(bubble.event, hit)).ok);
  assert.equal(calls.at(-1), 'interactive');

  assert.ok((await show(pet.event, { ...state, id: 2 })).ok);
  assert.equal(calls.at(-1), 'pass through');
  await measure(bubble.event, { ...size, height: 300 });
  await hover(bubble.event, hit);
  await done(bubble.event, 1);
  await hide(pet.event, 1);
  assert.equal(calls.at(-1), 'pass through');
  assert.equal(bubble.bounds.height, size.height);
  assert.ok(bubble.isVisible());
  await done(bubble.event, 2);
  assert.ok(!bubble.isVisible());
  assert.deepEqual(bubble.sent.at(-1), ['bubble:state', null]);
  assert.deepEqual(pet.sent.at(-1), ['pet:bubble-end', { id: 2, failed: false }]);
});

test('进入专注或暂停清空气泡，气泡进程失效通知降级，主窗重载撤销旧窗权限', async t => {
  const { app, handlers, windows, screen } = runMain();
  screen.getCursorScreenPoint = () => ({ x: 0, y: 0 });
  t.after(() => app.emit('before-quit'));
  await new Promise(resolve => setImmediate(resolve));
  const [pet] = windows;
  const show = handlers.get('pet:show-bubble'), measure = handlers.get('bubble:measure');
  const state = { segments: ['……'], thought: true, durationMs: 0 };
  async function open(id) {
    assert.ok((await show(pet.event, { ...state, id })).ok);
    const bubble = [...windows][2];
    if (!bubble.sent.length) bubble.webContents.emit('did-finish-load');
    await measure(bubble.event, { id, height: 60 });
    assert.ok(bubble.isVisible());
    return bubble;
  }
  for (const [id, channel] of [[1, 'pet:set-focus-state'], [2, 'pet:set-game-pause']]) {
    const bubble = await open(id);
    await handlers.get(channel)(pet.event, true);
    assert.ok(!bubble.isVisible());
    assert.deepEqual(bubble.sent.at(-1), ['bubble:state', null]);
    await measure(bubble.event, { id, height: 100 });
    assert.ok(!bubble.isVisible());
    if (channel === 'pet:set-game-pause') assert.equal((await show(pet.event, { ...state, id })).error, 'inactive');
    await handlers.get(channel)(pet.event, false);
  }
  const failed = await open(3);
  failed.webContents.emit('render-process-gone');
  assert.ok(failed.isDestroyed());
  assert.deepEqual(pet.sent.at(-1), ['pet:bubble-end', { id: 3, failed: true }]);
  const reloaded = await open(4);
  pet.webContents.emit('did-start-loading');
  assert.ok(reloaded.isDestroyed());
  assert.equal((await measure(reloaded.event, { id: 4, height: 60 })).error, 'forbidden');
});
