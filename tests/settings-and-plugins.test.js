'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createDisplayBounds } = require('../src/main/display-bounds');
const { createWindowManager, resolveConfiguredWindowSize } = require('../src/main/window-manager');
const { createCoasterWindow } = require('../src/main/coaster-window');
const { createSettingsWindow } = require('../src/main/settings-window');
const { createMemoryStore } = require('../src/main/services/memory-store');
const { registerIpcBridge } = require('../src/main/ipc-bridge');
const { resolveRuntimePaths } = require('../src/main/runtime-paths');
const {
  validateConfigPatch, loadConfig, saveLocalConfigPatch, sanitizeSettingsForEditor, sanitizeConfigForRenderer,
} = require('../src/main/services/config-store');

const { createTrayManager } = require('../src/main/tray-manager');
const { LORE_METADATA } = require('../src/main/services/ai-chat-service');

const loreOptions = { allowedLoreIds: new Set(LORE_METADATA.map(item => item.id)) };
const defaultEndpoint = 'https://api.deepseek.com';

function temporaryConfig(t) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-settings-'));
  t.after(() => fs.rmSync(repoRoot, { force: true, recursive: true }));
  const dir = path.join(repoRoot, 'config');
  fs.mkdirSync(dir);
  const defaultFile = path.join(dir, 'default.config.jsonc');
  fs.copyFileSync(path.join(__dirname, '../config/default.config.jsonc'), defaultFile);
  return { repoRoot, dir, defaultFile, localFile: path.join(dir, 'local.config.jsonc') };
}

test('旧包名和废弃偏好只在内存迁移，保留个性化音量和自定义包名', t => {
  const { repoRoot, localFile } = temporaryConfig(t);
  const legacy = {
    pet: { activePack: 'femme-official-demo' },
    features: { voiceLines: true, clockBadge: true, hydrationReminder: true },
    audio: { voiceVolume: 1, sfxVolume: 0.36 }, hydration: { intervalMinutes: 10 },
  };
  fs.writeFileSync(localFile, JSON.stringify(legacy));
  const config = loadConfig(repoRoot);
  assert.equal(config.pet.activePack, 'femme-chibi-webm');
  for (const view of [config, sanitizeSettingsForEditor(config), sanitizeConfigForRenderer(config)]) {
    assert.deepEqual(view.audio, { sfxVolume: 0.36 });
    assert.equal(view.hydration, undefined);
    for (const key of Object.keys(legacy.features)) assert.ok(!Object.hasOwn(view.features, key));
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(localFile, 'utf8')), legacy);
  fs.writeFileSync(localFile, JSON.stringify({ pet: { activePack: 'custom' } }));
  assert.equal(loadConfig(repoRoot).pet.activePack, 'custom');
});

test('editor accepts only implemented settings and validated ranges, URLs and lore', t => {
  const { repoRoot } = temporaryConfig(t);
  const config = loadConfig(repoRoot);
  const projected = sanitizeConfigForRenderer(config);
  assert.deepEqual(projected.audio, { sfxVolume: 0.2 });
  assert.equal(projected.hydration, undefined);
  assert.equal(projected.intoxication.circadianMoodBias, true);
  assert.equal(projected.ai.proactiveWhisper, false);
  const safe = sanitizeSettingsForEditor(config);
  assert.deepEqual(safe.physics, { motionMode: 'roam', roamStyle: 'free2d', bounceDamping: 0.62 });
  assert.equal(projected.physics.roamStyle, 'free2d');
  assert.equal(projected.physics.bounceDamping, 0.62);
  for (const project of [sanitizeSettingsForEditor, sanitizeConfigForRenderer]) {
    assert.deepEqual(project({ physics: { roamStyle: 'unsupported', bounceDamping: 1 } }).physics, {});
  }
  for (const bounceDamping of [0.2, 0.92]) {
    const physics = { roamStyle: 'horizontal', bounceDamping };
    assert.deepEqual(validateConfigPatch({ physics }), { physics });
  }
  assert.equal(Object.keys(safe.features).length, 20);
  assert.equal(safe.features.chatHotkey, true);
  assert.equal(projected.features.chatHotkey, true);
  assert.equal(safe.features.actionDebugBadge, false);
  assert.equal(safe.features.nowPlayingMusic, true);
  assert.equal(safe.features.autoGamePause, false);
  assert.equal(safe.features.voiceLines, undefined);
  assert.equal(safe.ai.apiKeyMasked, '');
  assert.equal(safe.ai.provider, 'deepseek');
  assert.equal(safe.ai.includeWeather, false);
  assert.equal(safe.ai.memoryRounds, 12);
  assert.equal(safe.ai.baseUrl, defaultEndpoint);
  assert.equal(projected.ai.provider, undefined);
  assert.equal(safe.agentHook.tokenMasked, '');
  assert.equal(safe.ai.systemPrompt, undefined);
  assert.equal(safe.agentHook.host, undefined);
  const valid = {
    pet: { activePack: 'chibi', alwaysOnTop: false, scale: 0.5, confineToCurrentDisplay: true, skipTaskbar: false },
    features: safe.features, intoxication: { sleepIdleMinutes: 0, soberDecayPerMinute: 1.5, circadianMoodBias: false },
    physics: { motionMode: 'stay' }, weather: { latitude: -90, longitude: 180, cityName: '洛阳', refreshMinutes: 5 },
    focusTimer: { defaultMinutes: 180 }, audio: { sfxVolume: 1 },
    persona: { ...safe.persona, locale: 'ja-JP', bartalkPhase: 'CHALLENGE', intimacy: 100,
      unlockedLoreIds: ['PAST_TRILOGY', 'PHASE010_050'] },
    ai: { provider: 'deepseek', baseUrl: defaultEndpoint, model: 'chat', memoryRounds: 0, proactiveWhisper: true, apiKey: 'k'.repeat(512) },
    agentHook: { port: 65535, token: 't'.repeat(256) },
  };
  const parsed = validateConfigPatch(valid, loreOptions);
  assert.deepEqual(parsed, valid);
  assert.notEqual(parsed.persona.unlockedLoreIds, valid.persona.unlockedLoreIds);
  for (const baseUrl of ['https://example.org/v1', 'http://localhost', 'http://127.0.0.1:9000', 'http://[::1]/v1']) {
    assert.doesNotThrow(() => validateConfigPatch({ ai: { baseUrl } }));
  }
  for (const baseUrl of ['http://example.com', 'ftp://localhost', 'https://me@api.example', 'https://:pass@host',
    'http://localhost.example', 'https://user:pass@host', 'http://127.0.0.2', 'file:///a', '', {}]) {
    assert.throws(() => validateConfigPatch({ ai: { baseUrl } }), TypeError);
  }
  for (const [section, key, ...values] of [
    ['pet', 'scale', 0.49, 2.1, NaN, '1'], ['pet', 'activePack', '../bad', 'AUX', 'C:foo', ''],
    ['pet', 'alwaysOnTop', 0], ['features', 'subtleAnomalies', true], ['features', 'roaming', 'true'],
    ['features', 'nowPlayingMusic', 'true'], ['features', 'autoGamePause', 1], ['features', 'chatHotkey', 1, 'true', null],
    ['intoxication', 'sleepIdleMinutes', -1, 241], ['intoxication', 'soberDecayPerMinute', 21, -0.1],
    ['physics', 'motionMode', 'run'], ['weather', 'latitude', Infinity, 91], ['weather', 'longitude', -181],
    ['physics', 'roamStyle', 'roam', 'Free2D', null, 1, ['free2d']],
    ['physics', 'bounceDamping', 0.1999, 0.9201, NaN, Infinity, -Infinity, '0.76', true, null],
    ['weather', 'cityName', '', ' ', 'a'.repeat(41)], ['weather', 'refreshMinutes', 4, 361],
    ['focusTimer', 'defaultMinutes', 0, 181], ['audio', 'sfxVolume', -0.1, 1.1, '1'],
    ['features', 'voiceLines', true], ['features', 'clockBadge', true], ['audio', 'voiceVolume', 0.1],
    ['persona', 'bartalkPhase', 'P040'], ['persona', 'intimacy', 0.5, -1, 101], ['persona', 'locale', 'en'],
    ['persona', 'unlockedLoreIds', ['PHASE000_250', 'PHASE000_250'], ['fake'], [null], Array(1), 'PHASE000_250'],
    ['ai', 'memoryRounds', 51, 0.1], ['ai', 'includeWeather', 'true', 1],
    ['ai', 'apiKey', true, 'z'.repeat(513)], ['ai', 'clearApiKey', 1],
    ['ai', 'model', '   ', 'm'.repeat(121)], ['ai', 'systemPrompt', 'test'], ['ai', 'provider', 'fake', '__proto__', {}],
    ['agentHook', 'port', 1023, 65536, 9000.1], ['agentHook', 'token', 'x'.repeat(257)],
    ['agentHook', 'clearToken', null], ['agentHook', 'host', 'localhost'],
  ]) {
    for (const v of values) assert.throws(() => validateConfigPatch({ [section]: { [key]: v } }, loreOptions),
      TypeError, section + '.' + key);
  }
});

test('plain-object patch validation rejects inherited fields, accessors and prototype keys at both levels', () => {
  for (const bad of [null, [], new Date(), false, { typo: {} }, Object.create({ admin: true }),
    { pet: { activePack: 'demo', [Symbol('test')]: true } }, { ai: { get model() { throw new Error('read'); } } }]) {
    assert.throws(() => validateConfigPatch(bad), TypeError);
  }
  for (const key of ['__proto__', 'constructor', 'prototype', 'toString']) {
    const value = JSON.parse('{"' + key + '":{"admin":true}}');
    assert.throws(() => validateConfigPatch(value), TypeError);
    assert.throws(() => validateConfigPatch({ features: value }), TypeError);
  }
  assert.equal({}.admin, undefined);
});

test('local writes preserve unrelated overrides, mask both secrets and never persist commands', t => {
  const { repoRoot, dir, defaultFile, localFile } = temporaryConfig(t);
  const template = fs.readFileSync(defaultFile, 'utf8');
  fs.writeFileSync(localFile, '// legacy\n{"pet":{"baseWidth":300},"ai":{"apiKey":"sk-secret-1234"},' +
    '"agentHook":{"token":"hook-secret-5678"},"custom":"/*preserve*/"}');
  const { config, localConfig, ok } = saveLocalConfigPatch(repoRoot, { pet: { scale: 1.25 },
    persona: { unlockedLoreIds: ['PHASE000_250'] }, ai: { clearApiKey: false } }, loreOptions);
  assert.equal(ok, true);
  assert.deepEqual(loadConfig(repoRoot), config);
  assert.equal(localConfig.custom, '/*preserve*/');
  assert.deepEqual(localConfig.pet, { baseWidth: 300, baseHeight: 440, scale: 1.25, scaleVersion: 2 });
  assert.equal(localConfig.ai.apiKey, 'sk-secret-1234');
  assert.equal(localConfig.agentHook.token, 'hook-secret-5678');
  const editor = sanitizeSettingsForEditor(config);
  assert.equal(editor.ai.hasApiKey, true);
  assert.equal(editor.ai.apiKeyMasked, 'sk-***1234');
  assert.equal(editor.agentHook.hasToken, true);
  assert.equal(editor.agentHook.tokenMasked, '***5678');
  editor.persona.unlockedLoreIds.pop();
  assert.deepEqual(config.persona.unlockedLoreIds, ['PHASE000_250']);
  assert.doesNotMatch(JSON.stringify([editor, sanitizeConfigForRenderer(config)]), /secret-|apiKey"|token"/);
  assert.equal(sanitizeSettingsForEditor({ ai: { apiKey: 'abc' } }).ai.apiKeyMasked, '***');
  assert.match(fs.readFileSync(localFile, 'utf8'), /^\/\/.*UTF-8/);
  const cleared = saveLocalConfigPatch(repoRoot, { ai: { clearApiKey: true }, agentHook: { clearToken: true } });
  assert.equal(cleared.config.ai.apiKey, '');
  assert.equal(cleared.config.agentHook.token, '');
  assert.doesNotMatch(fs.readFileSync(localFile, 'utf8'), /clearToken|clearApiKey|secret-/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['default.config.jsonc', 'local.config.jsonc']);
  assert.equal(fs.readFileSync(defaultFile, 'utf8'), template);
});

test('failed sibling rename or corrupt input keeps previous local bytes and leaves no temporary secrets', t => {
  const { repoRoot, dir, localFile } = temporaryConfig(t);
  const before = '// kept\n{"pet":{"scale":1.1}}';
  fs.writeFileSync(localFile, before);
  const rename = t.mock.method(fs, 'renameSync', (temp, file) => {
    assert.equal(path.dirname(temp), dir);
    assert.equal(file, localFile);
    assert.notEqual(file, temp);
    assert.equal(fs.readFileSync(localFile, 'utf8'), before);
    throw new Error('rename failed');
  });
  assert.throws(() => saveLocalConfigPatch(repoRoot, { ai: { baseUrl: defaultEndpoint, apiKey: 'private' } }), /rename failed/);
  assert.equal(fs.readFileSync(localFile, 'utf8'), before);
  assert.equal(fs.readdirSync(dir).length, 2);
  for (const invalid of ['{bad json', 'null', '[]']) {
    fs.writeFileSync(localFile, invalid);
    assert.throws(() => saveLocalConfigPatch(repoRoot, { features: { roaming: true } }));
    assert.equal(fs.readFileSync(localFile, 'utf8'), invalid);
  }
  assert.equal(rename.mock.callCount(), 1);
});

function desktop(t, { persistMemory = false, isDevMode = true, safeStorage, syncHotkey } = {}) {
  const { repoRoot, localFile } = temporaryConfig(t);
  const { config } = saveLocalConfigPatch(repoRoot, {
    features: { weatherBubble: false, aiChatAndWhisper: false }, ai: { baseUrl: defaultEndpoint, apiKey: 'sk-test-1234' },
    agentHook: { token: 'hook-secret' },
  });
  for (const id of [config.pet.activePack, 'demo']) {
    const dir = path.join(repoRoot, 'pet-packs', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pack.json'), JSON.stringify({
      id, name: id, animations: { idle: { A: [{ file: 'idle.webm' }] } },
    }));
  }
  const windows = [], handlers = new Map(), services = {};
  let menu, tooltip, quits = 0;
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.sent = [];
      this.focused = 0;
      this.visible = options.show !== false;
      this.topmost = options.alwaysOnTop;
      this.skip = options.skipTaskbar;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, send: (...args) => this.sent.push(args),
        setWindowOpenHandler: fn => { this.popup = fn; },
      });
      this.event = { sender: this.webContents, senderFrame: this.webContents.mainFrame };
      const { x, y, width, height } = options;
      this.bounds = { x, y, width, height };
      windows.push(this);
    }
    loadFile(file) { this.file = file; }
    isDestroyed() { return !!this.destroyed; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; }
    show() { this.visible = true; }
    focus() { this.focused++; }
    close() { this.destroy(); }
    destroy() { this.destroyed = true; this.emit('closed'); }
    isVisible() { return this.visible; }
    hide() { this.visible = false; }
    showInactive() { this.visible = true; }
    setIgnoreMouseEvents() {}
    isAlwaysOnTop() { return this.topmost; }
    setAlwaysOnTop(value) { this.topmost = value; }
    setSkipTaskbar(value) { this.skip = value; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    getBounds() { return { ...this.bounds }; }
  }
  class Tray extends EventEmitter {
    setContextMenu(items) { menu = items; }
    setToolTip(value) { tooltip = value; }
    destroy() {}
  }
  const primary = { id: 1, workArea: { x: 0, y: 0, width: 1280, height: 800 } };
  const left = { id: 2, workArea: { x: -1024, y: 0, width: 1024, height: 768 } };
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => [left, primary], getPrimaryDisplay: () => primary,
  });
  const electron = {
    BrowserWindow, screen, Tray, app: { quit: () => quits++ },
    Menu: { buildFromTemplate: items => items },
    nativeImage: { createFromBitmap: () => ({ isEmpty: () => false }) },
  };
  const displays = createDisplayBounds(screen);
  const send = (...args) => pet.webContents.send(...args);
  const coasterWindow = createCoasterWindow({ repoRoot, config, displays, electron, send });
  const manager = createWindowManager({ repoRoot, config, displays, electron, coasterWindow });
  const settingsWindow = createSettingsWindow({ repoRoot, electron });
  const pet = manager.createPetWindow();
  const tray = createTrayManager({ repoRoot, config, isDevMode, electron, windowManager: manager, settingsWindow });
  const memoryStore = persistMemory ? createMemoryStore({ filePath: path.join(repoRoot, 'memory.json') }) : undefined;
  const unregister = registerIpcBridge({
    repoRoot, config, isDevMode, displays, windowManager: manager, settingsWindow, services, tray, memoryStore,
    runtimePaths: { ...resolveRuntimePaths({ repoRoot }), safeStorage },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) },
    send, coasterWindow, syncHotkey,
  });
  t.after(() => {
    unregister();
    assert.equal(handlers.size, 0);
    for (const service of Object.values(services)) service.stop();
    tray.dispose();
    settingsWindow.dispose();
    coasterWindow.dispose();
    manager.dispose();
  });
  const invoke = (win, channel, ...args) => handlers.get(channel)(win.event, ...args);
  windows[1].webContents.emit('dom-ready');
  coasterWindow.connect();
  const save = patch => invoke(windows.at(-1), 'settings:save', patch);
  return {
    windows, pet, coaster: windows[1], manager, config, settingsWindow, handlers, repoRoot, localFile,
    services, save, invoke, screen, tray,
    menu: () => menu, tooltip: () => tooltip, quits: () => quits,
  };
}

test('settings, pet and coaster admit only their own sandboxed top-level frames', async t => {
  const { windows, pet, coaster, manager, settingsWindow, menu, invoke, handlers, quits } = desktop(t);
  assert.equal(settingsWindow.isOpen(), false);
  menu().find(item => item.label === '⚙️ 偏好设置').click();
  const editor = windows[2];
  assert.equal(settingsWindow.isOpen(), true);
  const { width, height, minWidth, minHeight, frame, alwaysOnTop, transparent, backgroundColor, webPreferences } = editor.options;
  assert.deepEqual([width, height, minWidth, minHeight], [580, 680, 480, 540]);
  assert.deepEqual([frame, alwaysOnTop, transparent, backgroundColor], [true, false, false, '#140b17']);
  assert.equal(editor.options.title, '万魔殿 · 桌宠偏好设置');
  assert.equal(path.basename(webPreferences.preload), 'settings-preload.js');
  assert.deepEqual([webPreferences.contextIsolation, webPreferences.nodeIntegration, webPreferences.sandbox], [true, false, true]);
  assert.equal(editor.file.endsWith(path.join('settings', 'index.html')), true);
  assert.deepEqual(editor.popup(), { action: 'deny' });
  let prevented = false;
  editor.webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  editor.minimized = true;
  assert.deepEqual(await invoke(pet, 'pet:open-settings'), { ok: true });
  assert.equal(editor.minimized, false);
  assert.equal(editor.focused, 1);
  assert.equal(windows.length, 3);
  assert.equal(manager.isPetFrame(editor.event), false);
  assert.equal(settingsWindow.isSettingsFrame(pet.event), false);
  for (const [channel, handler] of handlers) {
    const owner = channel.startsWith('settings:') ? editor : channel.startsWith('coaster:') ? coaster : pet;
    for (const other of windows.filter(win => win !== owner)) {
      assert.deepEqual(await handler(other.event), { ok: false, error: 'forbidden' }, channel);
    }
    assert.deepEqual(await handler({ ...owner.event, senderFrame: {} }), { ok: false, error: 'forbidden' }, channel);
  }
  const state = await invoke(editor, 'settings:get-state');
  assert.deepEqual(state.loreMetadata, LORE_METADATA);
  assert.doesNotMatch(JSON.stringify(state), /sk-test-|hook-secret|systemPrompt/);
  assert.equal(state.config.ai.apiKeyMasked, 'sk-***1234');
  settingsWindow.close();
  assert.equal(quits(), 0);
  assert.equal(pet.isDestroyed(), false);
  assert.equal(settingsWindow.isOpen(), false);
  const next = settingsWindow.open();
  assert.notEqual(editor, next);
  assert.equal((await invoke(editor, 'settings:get-state')).error, 'forbidden');
  settingsWindow.dispose();
  assert.equal(next.isDestroyed(), true);
});

test('快捷键开关仅在设置成功保存后热更新，重复保存和失败都不触发', async t => {
  const changes = [];
  const { settingsWindow, save } = desktop(t, { syncHotkey: enabled => changes.push(enabled) });
  settingsWindow.open();
  const features = { chatHotkey: false };
  assert.ok((await save({ features })).ok);
  assert.ok((await save({ features })).ok);
  assert.deepEqual(changes, [false]);
  features.chatHotkey = true;
  assert.ok(!(await save({ features, expectedRevision: 'conflict' })).ok);
  assert.deepEqual(changes, [false]);
  assert.ok((await save({ features })).ok);
  assert.deepEqual(changes, [false, true]);
});

test('齿轮直达 AI 页，首次加载后切页、重复唤起复用窗口，普通唤起不切页', t => {
  const { settingsWindow } = desktop(t);
  const first = settingsWindow.open({ tab: 'ai' });
  assert.deepEqual(first.sent, []);
  first.webContents.emit('did-finish-load');
  const select = ['settings:select-tab', 'ai'];
  assert.deepEqual(first.sent, [select]);
  first.minimized = true;
  assert.equal(settingsWindow.open({ tab: 'ai' }), first);
  assert.equal(first.minimized, false);
  assert.equal(first.focused, 1);
  settingsWindow.open();
  settingsWindow.open({ tab: 'invalid' });
  assert.deepEqual(first.sent, [select, select]);
  first.close();
  const second = settingsWindow.open();
  settingsWindow.open({ tab: 'ai' });
  second.webContents.emit('did-finish-load');
  assert.deepEqual(second.sent, [select]);
});

test('设置保存新凭据自动开启并热加载对话，显式关闭与其他设置优先', async t => {
  const { settingsWindow, save, config, services, pet, repoRoot } = desktop(t);
  settingsWindow.open();
  const off = { aiChatAndWhisper: false };
  const ai = { baseUrl: defaultEndpoint, apiKey: ' '.repeat(3) };
  assert.equal((await save({ ai })).state.config.features.aiChatAndWhisper, false);
  assert.equal(pet.sent.at(-1)[1].ai.hasApiKey, false);
  ai.apiKey = 'x'.repeat(16);
  const enabled = await save({ ai, features: { chatHotkey: false } });
  assert.equal(enabled.state.config.features.aiChatAndWhisper, true);
  assert.equal(enabled.state.config.features.chatHotkey, false);
  assert.equal(loadConfig(repoRoot).features.aiChatAndWhisper, true);
  assert.deepEqual(pet.sent.at(-2), ['service:chat-history-reset', { keepDraft: true }]);
  assert.equal(pet.sent.at(-1)[1].features.chatHotkey, false);
  assert.ok(services.ai);
  assert.ok(!JSON.stringify([pet.sent, enabled]).includes(ai.apiKey));
  const disabled = await save({ ai: { ...ai, apiKey: 'y'.repeat(16) }, features: off });
  assert.equal(disabled.state.config.features.aiChatAndWhisper, false);
  assert.equal(services.ai, undefined);
  for (const patch of [{ features: { chatHotkey: true } }, { pet: { scale: 1.2 } },
    { ai: { model: 'remote-model' } }, { ai: { clearApiKey: true } }]) {
    assert.ok((await save(patch)).ok);
    assert.equal(config.features.aiChatAndWhisper, false);
  }
});

test('免密本机仅在接口实际改动时自动开启，渲染层只收到布尔标识', t => {
  const { repoRoot } = temporaryConfig(t);
  const save = patch => saveLocalConfigPatch(repoRoot, patch).config;
  const features = { aiChatAndWhisper: false };
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const ai = { baseUrl: 'http://' + host + ':11434/v1', provider: 'custom', model: 'local' };
    const enabled = save({ ai });
    assert.equal(enabled.features.aiChatAndWhisper, true);
    const projected = sanitizeConfigForRenderer(enabled).ai;
    assert.equal(projected.localEndpoint, true);
    assert.equal(projected.hasApiKey, false);
    assert.equal(projected.baseUrl, undefined);
    assert.equal(save({ features, ai: { model: 'alternate' } }).features.aiChatAndWhisper, false);
    assert.equal(save({ ai: { ...ai, model: 'alternate' } }).features.aiChatAndWhisper, false);
    assert.equal(save({ ai: { memoryRounds: 4 }, features: { chatHotkey: true } }).features.aiChatAndWhisper, false);
    assert.equal(save({ ai: { model: 'local' } }).features.aiChatAndWhisper, true);
    save({ features });
  }
  const remote = save({ ai: { baseUrl: 'https://localhost.example/v1' } });
  assert.equal(remote.features.aiChatAndWhisper, false);
  assert.equal(sanitizeConfigForRenderer(remote).ai.localEndpoint, undefined);
});

test('专注计时开关热更新只同步杯垫展示权限，关闭立即拒绝旧按钮请求', async t => {
  const { coaster, settingsWindow, invoke, save } = desktop(t);
  settingsWindow.open();
  await invoke(coaster, 'coaster:resize', 110);
  for (const enabled of [false, true]) {
    assert.ok((await save({ features: { focusCoasterTimer: enabled } })).ok);
    assert.deepEqual(coaster.sent.at(-1), ['coaster:state', {
      canFocus: enabled, paused: false, locked: false, focusActive: false,
      remainingSec: 0, song: '', weatherText: '', pendingHint: null,
    }]);
    assert.equal((await invoke(coaster, 'coaster:enter-focus')).ok, enabled);
  }
});

test('正式模式拒绝切包、角标和轨迹操作，开发模式同时开放设置和托盘', async t => {
  for (const isDevMode of [false, true]) {
    const { pet, menu, invoke, settingsWindow, save } = desktop(t, { isDevMode });
    const editor = settingsWindow.open();
    assert.equal((await invoke(pet, 'pet:get-bootstrap')).isDevMode, isDevMode);
    const state = await invoke(editor, 'settings:get-state');
    assert.equal(state.isDevMode, isDevMode);
    assert.equal(state.packs.length, isDevMode ? 2 : 0);
    for (const label of ['切换醉意测试', '切换角色包']) {
      assert.equal(menu().some(item => item.label?.startsWith(label)), isDevMode);
    }
    assert.equal((await save({ isDevMode: true })).error, 'invalid_arguments');
    if (isDevMode) continue;
    for (const channel of ['pet:prepare-pack', 'pet:switch-pack', 'pet:copy-text', 'settings:switch-pack']) {
      assert.equal((await invoke(channel.startsWith('pet:') ? pet : editor, channel, 'demo')).error, 'forbidden');
    }
    assert.equal((await save({ pet: { activePack: 'demo' } })).error, 'forbidden');
    assert.equal((await save({ features: { actionDebugBadge: true } })).error, 'forbidden');
  }
});

test('tray and Settings use the on-disk pack ID for case variants and switch commands', async t => {
  const { pet, tray, menu, tooltip, config, invoke, settingsWindow, save, manager } = desktop(t);
  const editor = settingsWindow.open();
  const id = config.pet.activePack;
  config.pet.activePack = id.toUpperCase();
  tray.rebuildMenu();
  const choices = menu().find(item => item.label === '切换角色包').submenu;
  const windows = process.platform === 'win32';
  assert.equal(choices.find(item => item.label === id).checked, windows);
  assert.equal(tooltip().includes('当前不可用'), !windows);
  const state = await invoke(editor, 'settings:get-state');
  assert.equal(state.caseInsensitivePackIds, windows);
  assert.equal(state.config.pet.activePack, windows ? id : id.toUpperCase());
  if (!windows) {
    assert.equal((await invoke(editor, 'settings:switch-pack', 'DEMO')).ok, false);
    return;
  }
  assert.ok(tooltip().endsWith(id));
  manager.setPaused(true);
  assert.equal((await save({ pet: { activePack: id } })).ok, true, 'a casing change needs no live switch');
  manager.setPaused(false);
  assert.equal((await invoke(editor, 'settings:switch-pack', 'DEMO')).ok, true);
  assert.deepEqual(pet.sent.at(-1), ['pet:command', { action: 'switchPack', payload: 'demo' }]);
  const saved = await save({ pet: { activePack: 'DEMO' } });
  assert.equal(saved.state.defaultPack, 'demo');
  assert.deepEqual(pet.sent.at(-1), ['pet:command', { action: 'switchPack', payload: 'demo' }]);
});

test('settings saves hot-apply geometry, confinement, tray and sanitized broadcasts without moving a session pack to disk', async t => {
  const { pet, coaster, settingsWindow, manager, invoke, config, menu, save, localFile } = desktop(t);
  const editor = settingsWindow.open();
  const initialPack = config.pet.activePack;
  assert.equal((await invoke(editor, 'settings:list-packs')).length, 2);
  manager.setPaused(true);
  assert.equal((await invoke(editor, 'settings:switch-pack', 'demo')).error, 'paused');
  assert.equal((await save({ pet: { activePack: 'demo' } })).error, 'paused');
  manager.setPaused(false);
  assert.equal((await invoke(editor, 'settings:switch-pack', 'demo')).ok, true);
  assert.deepEqual(pet.sent.at(-1), ['pet:command', { action: 'switchPack', payload: 'demo' }]);
  assert.equal(config.pet.activePack, initialPack);
  assert.equal((await invoke(pet, 'pet:switch-pack', 'demo')).ok, true);
  manager.moveBounds({ x: -320, y: 448 });
  assert.equal((await save({ pet: { scale: 3 } })).error, 'invalid_arguments');
  const result = await save({
    pet: { scale: 2, alwaysOnTop: false, skipTaskbar: false, confineToCurrentDisplay: true },
    features: { roaming: false, systemMonitor: false },
  });
  assert.equal(result.ok, true);
  assert.equal(result.state.defaultPack, initialPack);
  assert.equal(config.pet.activePack, 'demo');
  assert.doesNotMatch(fs.readFileSync(localFile, 'utf8'), /activePack/);
  assert.deepEqual(pet.bounds, { x: -424, y: 162, width: 416, height: 572 });
  assert.equal(manager.moveBounds({ x: 250, y: 0 }).bounds.x, -416);
  assert.deepEqual([pet.topmost, pet.skip], [false, false]);
  assert.deepEqual([coaster.topmost, coaster.skip], [false, false]);
  assert.deepEqual(coaster.sent.map(([channel, state]) => [channel, state.paused]),
    [['coaster:state', true], ['coaster:state', false]], 'only pause and resume should reach the coaster');
  assert.equal(menu().some(item => item.label === '活动模式'), false);
  assert.equal(pet.sent.at(-2)[1].action, 'syncGeometry');
  assert.deepEqual(pet.sent.at(-1), ['pet:config-updated', sanitizeConfigForRenderer(config)]);
  assert.deepEqual(editor.sent.at(-1), ['settings:state-updated', result.state]);
  assert.doesNotMatch(JSON.stringify([pet.sent, editor.sent, coaster.sent, result]), /sk-test-|hook-secret/);
  assert.equal((await save({ pet: { activePack: initialPack } })).ok, true);
  assert.deepEqual(pet.sent.at(-1), ['pet:command', { action: 'switchPack', payload: initialPack }]);
});

test('motion settings save to disk and broadcast immediately, rejecting invalid and stale edits', async t => {
  const { pet, settingsWindow, save, config, invoke, repoRoot, localFile } = desktop(t);
  const editor = settingsWindow.open();
  const before = await invoke(editor, 'settings:get-state');
  const expectedRevision = before.revision;
  const original = fs.readFileSync(localFile, 'utf8');
  for (const physics of [{ roamStyle: 'random' }, { bounceDamping: 0.94 }, { bounceDamping: '0.6' }]) {
    assert.equal((await save({ expectedRevision, physics })).error, 'invalid_arguments');
  }
  assert.equal(fs.readFileSync(localFile, 'utf8'), original);
  assert.equal(pet.sent.length, 0);
  const physics = { roamStyle: 'free2d', bounceDamping: 0.6 };
  const saved = await save({ expectedRevision, physics });
  assert.ok(saved.ok);
  assert.notEqual(saved.state.revision, expectedRevision);
  assert.deepEqual(saved.state.config.physics, { motionMode: 'roam', ...physics });
  assert.deepEqual(loadConfig(repoRoot).physics, config.physics);
  assert.deepEqual(pet.sent, [['pet:config-updated', sanitizeConfigForRenderer(config)]]);
  assert.equal(pet.sent[0][1].physics.roamStyle, 'free2d');
  assert.equal(pet.sent[0][1].physics.bounceDamping, 0.6);
  const stale = await save({ expectedRevision, physics: { roamStyle: 'horizontal', bounceDamping: 0.92 } });
  assert.equal(stale.error, 'conflict');
  assert.deepEqual(stale.state.config.physics, saved.state.config.physics);
  assert.equal(pet.sent.length, 1);
});

test('IPC binds new keys to a visible endpoint and rejects stale revisions before and during preparation', async t => {
  const { settingsWindow, invoke, save, localFile, config, manager } = desktop(t);
  const editor = settingsWindow.open();
  const getState = () => invoke(editor, 'settings:get-state');
  const initial = await getState();
  assert.deepEqual(initial.aiProviders.map(item => item.id).sort(),
    ['custom', 'deepseek', 'gemini', 'minimax-cn', 'minimax-io', 'openai']);
  assert.deepEqual(await invoke(editor, 'settings:get'), initial);
  assert.match(initial.revision, /^[a-f0-9]{64}$/);
  assert.equal((await save({ ai: { apiKey: 'replacement' } })).error, 'invalid_arguments');
  assert.equal((await save({ expectedRevision: 123 })).error, 'invalid_arguments');
  let reads = 0;
  for (const key of ['expectedRevision', 'ai']) {
    const accessor = { get [key]() { reads++; return {}; } };
    assert.equal((await save(accessor)).error, 'invalid_arguments');
  }
  assert.equal(reads, 0);
  assert.equal((await save(Object.defineProperty({}, 'ai', { value: {} }))).error, 'invalid_arguments');
  const external = '{"ai":{"baseUrl":"https://other.example/v1","apiKey":"external-key"}}';
  fs.writeFileSync(localFile, external);
  const ai = { baseUrl: initial.config.ai.baseUrl, apiKey: 'replacement' };
  const rejected = await save({ ai, expectedRevision: initial.revision });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'conflict');
  assert.equal(rejected.state.config.ai.baseUrl, 'https://other.example/v1');
  assert.notEqual(rejected.state.revision, initial.revision);
  assert.deepEqual(await getState(), rejected.state);
  assert.doesNotMatch(JSON.stringify(rejected), /replacement|external-key|sk-test-1234/);
  assert.equal(config.ai.baseUrl, defaultEndpoint);
  assert.equal(config.ai.apiKey, 'sk-test-1234');
  assert.equal(fs.readFileSync(localFile, 'utf8'), external);

  const original = manager.snapshotConfig();
  const pending = save({ expectedRevision: rejected.state.revision, ai, pet: { scale: 2 } });
  fs.appendFileSync(localFile, '\n// external edit');
  const raced = await pending;
  assert.equal(raced.error, 'conflict');
  assert.notEqual(raced.state.revision, rejected.state.revision);
  assert.equal(fs.readFileSync(localFile, 'utf8'), external + '\n// external edit');
  assert.deepEqual(manager.snapshotConfig(), original);
  assert.equal(config.ai.apiKey, 'sk-test-1234');
  const saved = await save({ ai, expectedRevision: raced.state.revision });
  assert.ok(saved.ok);
  assert.equal(config.ai.apiKey, 'replacement');
  assert.equal(config.ai.baseUrl, ai.baseUrl);
  assert.equal(saved.state.revision, (await getState()).revision);
  assert.equal(editor.sent.at(-1)[1].revision, saved.state.revision);
  assert.doesNotMatch(fs.readFileSync(localFile, 'utf8'), /expectedRevision/);
});

test('设置可清除换机后无法解密的凭据并切到免密 Ollama，也可直接换新凭据', async t => {
  const safeStorage = {
    isEncryptionAvailable: () => true,
    decryptString: bytes => bytes.toString(),
    encryptString: value => Buffer.from(value),
  };
  const { settingsWindow, invoke, save, localFile, config, services } = desktop(t, { safeStorage });
  const editor = settingsWindow.open();
  const sealed = {
    ai: { apiKey: { safeStorage: 'YWJj' } }, agentHook: { token: { safeStorage: 'ZGVm' } },
    features: { agentHookServer: true },
  };
  fs.writeFileSync(localFile, JSON.stringify(sealed));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  await invoke(editor, 'settings:get-state');
  const probe = invoke(editor, 'settings:test-ai-connection', {});
  safeStorage.decryptString = () => { throw new Error('OS vault changed'); };
  const { config: locked } = await invoke(editor, 'settings:get-state');
  assert.equal((await probe).reason, 'cancelled');
  assert.equal(locked.ai.apiKeyLocked, true);
  assert.equal(locked.agentHook.tokenLocked, true);
  assert.equal(locked.ai.hasApiKey, false);
  assert.equal(locked.agentHook.hasToken, false);
  assert.doesNotMatch(JSON.stringify(locked), /safeStorage|YWJj|ZGVm/);
  const preserved = await save({ pet: { scale: 1.2 } });
  assert.equal(preserved.state.config.ai.apiKeyLocked, true);
  assert.equal(preserved.state.config.agentHook.tokenLocked, true);
  assert.equal(config.features.agentHookServer, false);
  const local = { provider: 'custom', baseUrl: 'http://localhost:11434/v1', model: 'local' };
  assert.equal((await save({ ai: local })).error, 'api_key_required');
  const cleared = await save({ ai: { ...local, clearApiKey: true }, agentHook: { clearToken: true } });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.state.config.ai.apiKeyLocked, false);
  assert.equal(cleared.state.config.agentHook.tokenLocked, false);
  assert.equal(config.ai.baseUrl, local.baseUrl);
  assert.equal(config.ai.apiKey, '');
  assert.equal(services.agentHook, undefined);
  assert.doesNotMatch(fs.readFileSync(localFile, 'utf8'), /safeStorage|Locked|clearApiKey|clearToken/);
  fs.writeFileSync(localFile, JSON.stringify({ ai: sealed.ai, agentHook: sealed.agentHook }));
  const replaced = await save({ ai: { baseUrl: defaultEndpoint, apiKey: 'replacement' }, agentHook: { token: 'new' } });
  assert.equal(replaced.state.config.ai.hasApiKey, true);
  assert.equal(replaced.state.config.agentHook.hasToken, true);
  assert.equal(replaced.state.config.ai.apiKeyLocked, false);
  assert.equal(replaced.state.config.agentHook.tokenLocked, false);
  assert.doesNotMatch(fs.readFileSync(localFile, 'utf8'), /replacement|YWJj|ZGVm/);
});

test('a probe uses the displayed credential after rotation and is retired by a committed save', async t => {
  const { settingsWindow, save, invoke, localFile, config } = desktop(t);
  const editor = settingsWindow.open();
  const requests = [];
  t.mock.method(globalThis, 'fetch', (url, options) => {
    requests.push({ url, ...options });
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
  });
  const probe = () => invoke(editor, 'settings:test-ai-connection', { baseUrl: defaultEndpoint });
  await invoke(editor, 'settings:get-state');
  const first = probe();
  assert.equal(requests[0].headers.Authorization, 'Bearer sk-test-1234');
  fs.writeFileSync(localFile, fs.readFileSync(localFile, 'utf8').replace('sk-test-1234', 'sk-rotated-5678'));
  const state = await invoke(editor, 'settings:get-state');
  assert.equal(state.config.ai.apiKeyMasked, 'sk-***5678');
  assert.equal((await first).reason, 'cancelled');
  const second = probe();
  assert.equal(requests[1].headers.Authorization, 'Bearer sk-rotated-5678');
  assert.equal(config.ai.apiKey, 'sk-test-1234');
  assert.equal((await save({ expectedRevision: state.revision, ai: { model: 'test' } })).ok, true);
  assert.equal((await second).reason, 'cancelled');
});

test('live Settings endpoint switches isolate local and remote history and a global clear removes both', async t => {
  const { pet, settingsWindow, save, invoke } = desktop(t, { persistMemory: true });
  const editor = settingsWindow.open();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { messages } = JSON.parse(options.body);
    requests.push({ url, key: options.headers.Authorization, dialogue: messages.slice(1).map(m => m.content) });
    return Response.json({ choices: [{ message: { content: 'answer' } }] });
  });
  let { revision } = await invoke(editor, 'settings:get-state');
  async function chat(ai, message) {
    const result = await save({ ai, features: { aiChatAndWhisper: true }, expectedRevision: revision });
    assert.ok(result.ok);
    revision = result.state.revision;
    const answer = await invoke(pet, 'service:ai-chat', { message });
    assert.deepEqual(answer, { ok: true, text: 'answer', emotion: 'neutral' });
    return requests.at(-1);
  }
  const local = { baseUrl: 'http://localhost:11434/v1', clearApiKey: true };
  const remote = { baseUrl: 'https://remote.example/v1', apiKey: 'remote-key' };
  await chat(local, 'local private');
  const recent = async () => (await invoke(pet, 'service:chat-history')).history.map(turn => turn.content);
  assert.deepEqual(await recent(), ['local private', 'answer']);
  assert.deepEqual(await chat(remote, 'remote private'), {
    url: remote.baseUrl + '/chat/completions', key: 'Bearer remote-key', dialogue: ['remote private'],
  });
  assert.deepEqual(await recent(), ['remote private', 'answer']);
  assert.deepEqual(await chat(local, 'local again'), {
    url: local.baseUrl + '/chat/completions', key: undefined,
    dialogue: ['local private', 'answer', 'local again'],
  });
  assert.deepEqual(await recent(), ['local private', 'answer', 'local again', 'answer']);
  assert.equal((await invoke(editor, 'settings:get-memory-summary')).historyRounds, 3);
  assert.equal((await invoke(editor, 'settings:clear-memory')).ok, true);
  assert.deepEqual(await recent(), []);
  const resets = pet.sent.filter(([channel]) => channel === 'service:chat-history-reset');
  assert.equal(resets.length, 4);
  assert.ok(resets.every(([, data]) => !data?.historyOnly));
  assert.deepEqual((await chat(local, 'local after clear')).dialogue, ['local after clear']);
  assert.deepEqual((await chat(remote, 'remote after clear')).dialogue, ['remote after clear']);
  assert.doesNotMatch(JSON.stringify(editor.sent), /local private|remote private|remote-key/);
});

test('only Settings can manage notes and stats, and the pet can read only three recent rounds', async t => {
  const { pet, settingsWindow, save, invoke, localFile } = desktop(t, { persistMemory: true });
  const editor = settingsWindow.open();
  const summary = () => invoke(editor, 'settings:get-memory-summary');
  const notes = ['手写偏好'];
  assert.equal((await invoke(pet, 'settings:save-notes', notes)).error, 'forbidden');
  assert.equal((await invoke(editor, 'settings:save-notes', [false])).error, 'invalid_arguments');
  assert.ok((await invoke(editor, 'settings:save-notes', notes)).ok);
  assert.deepEqual((await summary()).notes, notes);
  assert.doesNotMatch(fs.readFileSync(localFile, 'utf8'), /手写偏好/);
  assert.deepEqual(await invoke(pet, 'service:chat-history'), { ok: true, history: [] });
  const result = await save({ features: { aiChatAndWhisper: true, shortTermMemory: false },
    ai: { includeWeather: true } });
  assert.ok(result.state.config.ai.includeWeather);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'yes' } }] }));
  for (const message of ['one', 'two', 'three', 'four']) {
    assert.ok((await invoke(pet, 'service:ai-chat', { message })).ok);
  }
  assert.equal((await invoke(editor, 'service:chat-history')).error, 'forbidden');
  assert.equal((await invoke(pet, 'service:chat-history', 'override')).error, 'invalid_arguments');
  const expected = ['two', 'three', 'four'].flatMap(content => [
    { role: 'user', content }, { role: 'assistant', content: 'yes' },
  ]);
  assert.deepEqual(await invoke(pet, 'service:chat-history'), { ok: true, history: expected });
  assert.ok((await save({ ai: { memoryRounds: 0 } })).ok);
  assert.deepEqual(pet.sent.findLast(([channel]) => channel === 'service:chat-history-reset')[1], { historyOnly: true });
  assert.deepEqual(await invoke(pet, 'service:chat-history'), { ok: true, history: [] });
  assert.ok((await save({ ai: { memoryRounds: 12 } })).ok);
  assert.deepEqual(await invoke(pet, 'service:chat-history'), { ok: true, history: expected });
  assert.equal((await invoke(pet, 'settings:clear-stats')).error, 'forbidden');
  assert.ok((await invoke(editor, 'settings:clear-stats')).ok);
  const cleared = await summary();
  assert.equal(cleared.lastSeenAt, null);
  assert.equal(cleared.historyRounds, 4);
  assert.deepEqual(cleared.notes, notes);
  assert.ok((await invoke(editor, 'settings:save-notes', [])).ok);
  assert.deepEqual((await summary()).notes, []);
  assert.equal((await summary()).historyRounds, 4);
  assert.doesNotMatch(JSON.stringify(pet.sent), /手写偏好/);
});

test('changing the model at the same endpoint cancels the reply without resetting the chat', async t => {
  const { settingsWindow, save, pet, invoke } = desktop(t);
  settingsWindow.open();
  assert.ok((await save({ features: { aiChatAndWhisper: true } })).ok);
  pet.sent.length = 0;
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => pending.promise);
  const chat = invoke(pet, 'service:ai-chat', { message: 'hi' });
  assert.ok((await save({ ai: { model: 'other-model' } })).ok);
  pending.resolve(Response.json({ choices: [{ message: { content: 'late' } }] }));
  assert.deepEqual(await chat, { ok: false, reason: 'cancelled', text: '' });
  assert.ok(!pet.sent.some(([channel]) => channel === 'service:chat-history-reset'));
});

test('saving unrelated live settings or switching proactive whispers off preserves a user chat', async t => {
  const { settingsWindow, save, pet, invoke } = desktop(t);
  settingsWindow.open();
  const pending = Promise.withResolvers();
  let signal;
  t.mock.method(globalThis, 'fetch', (_url, options) => { signal = options.signal; return pending.promise; });
  const enabled = await save({ features: { aiChatAndWhisper: true }, ai: { proactiveWhisper: true } });
  assert.ok(enabled.ok);
  const chat = invoke(pet, 'service:ai-chat', { message: 'hi' });
  for (const patch of [
    { pet: { scale: 1.25 } }, { features: { sfxAudio: false } }, { weather: { cityName: '北京' } },
    { ai: { proactiveWhisper: false } },
  ]) {
    assert.equal((await save(patch)).ok, true);
    assert.equal(signal.aborted, false);
  }
  pending.resolve(Response.json({ choices: [{ message: { content: 'hello' } }] }));
  assert.deepEqual(await chat, { ok: true, text: 'hello', emotion: 'neutral' });
});

test('native pause transitions update open Settings, including nested suspend and game pause', async t => {
  const { settingsWindow, manager, menu, invoke } = desktop(t);
  const editor = settingsWindow.open();
  const { revision } = await invoke(editor, 'settings:get-state');
  const pause = () => menu().find(item => item.label.includes('游戏免打扰'));
  pause().click({ checked: true });
  manager.setPaused(true, 'suspend');
  manager.setPaused(false, 'suspend');
  assert.equal(editor.sent.at(-1)[1].paused, true);
  pause().click({ checked: false });
  manager.toggleVisible();
  manager.revealPet();
  assert.deepEqual(editor.sent.map(([channel, state]) => {
    assert.equal(channel, 'settings:state-updated');
    assert.equal(state.revision, revision);
    return state.paused;
  }), [true, true, true, false, true, false]);
});

test('an unconfined resize can move from an undersized screen and rollback restores its display ID', async t => {
  const { screen, settingsWindow, manager, save, pet } = desktop(t);
  settingsWindow.open();
  const left = { id: 2, workArea: { x: -600, y: 0, width: 500, height: 520 } };
  screen.getAllDisplays = () => [left, screen.getPrimaryDisplay()];
  manager.moveBounds({ x: -570, y: 175 });
  const previous = manager.snapshotConfig();
  assert.equal(previous.displayId, left.id);
  const patch = { pet: { scale: 2, confineToCurrentDisplay: false } };
  let tentative;
  const rename = t.mock.method(fs, 'renameSync', () => {
    tentative = manager.snapshotConfig();
    throw new Error('rename failed');
  });
  assert.equal((await save(patch)).error, 'operation_failed');
  assert.equal(tentative.displayId, 1);
  assert.deepEqual(tentative.bounds, { x: 0, y: 0, width: 416, height: 572 });
  assert.deepEqual(manager.snapshotConfig(), previous);
  assert.deepEqual(pet.bounds, { x: -570, y: 175, width: 208, height: 286 });
  rename.mock.restore();
  assert.equal((await save(patch)).ok, true);
  assert.deepEqual(manager.snapshotConfig(), tentative);
  assert.deepEqual(pet.sent.at(-2)[1].payload.bounds, tentative.bounds);
});

test('post-rename read faults and broken tray, Pet or Settings notifications cannot undo a commit', async t => {
  const { localFile, config, pet, tray, settingsWindow, save, invoke, services } = desktop(t);
  const editor = settingsWindow.open();
  const { revision } = await invoke(editor, 'settings:get-state');
  const rename = fs.renameSync, read = fs.readFileSync;
  let committed = false, readsAfter = 0;
  t.mock.method(fs, 'renameSync', (temp, target) => {
    rename(temp, target);
    if (target === localFile) committed = true;
  });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (committed && file === localFile) {
      readsAfter++;
      throw Object.assign(new Error('read denied'), { code: 'EPERM' });
    }
    return read(file, ...args);
  });
  const attempts = [];
  const fail = name => { attempts.push([name, committed]); throw new Error('closed'); };
  const rebuild = t.mock.method(tray, 'rebuildMenu', () => fail('tray'));
  t.mock.method(editor.webContents, 'send', () => fail('settings'));
  t.mock.method(pet.webContents, 'send', (channel, value) => fail(value?.action ?? channel));
  t.mock.method(console, 'warn', () => {});
  const saved = await save({
    expectedRevision: revision, pet: { scale: 2, activePack: 'demo' }, features: { aiChatAndWhisper: true },
  });
  assert.equal(saved.ok, true);
  assert.notEqual(saved.state.revision, revision);
  assert.equal(config.pet.scale, 2);
  assert.equal(pet.bounds.width, 416);
  assert.ok(services.ai);
  assert.match(read(localFile, 'utf8'), /"scale": 2/);
  assert.deepEqual(attempts, [
    'service:chat-history-reset', 'tray', 'syncGeometry', 'pet:config-updated', 'switchPack', 'settings',
  ].map(n => [n, true]));
  rebuild.mock.restore();
  const pack = await invoke(pet, 'pet:switch-pack', 'demo');
  assert.ok(pack.ok);
  assert.equal(config.pet.activePack, 'demo');
  assert.equal(attempts.filter(([n]) => n === 'settings').length, 2);
  assert.equal(readsAfter, 0);
});

test('polling starts only after the file is committed and the initial weather snapshot reaches Pet', async t => {
  const { timers, setIntervalFn, clearIntervalFn } = intervalClock();
  t.mock.method(globalThis, 'setInterval', setIntervalFn);
  t.mock.method(globalThis, 'clearInterval', clearIntervalFn);
  const { pet, services, localFile, save, settingsWindow, manager } = desktop(t);
  settingsWindow.open();
  const requests = [], samples = [];
  let committed = false;
  const cpus = os.cpus;
  t.mock.method(os, 'cpus', () => { samples.push(committed); return cpus(); });
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push({ committed, url, active: Boolean(services.weather) });
    return { ok: true, json: async () => ({
      current: { temperature_2m: 11, apparent_temperature: 10, weather_code: 0 },
    }) };
  });
  const rename = fs.renameSync;
  let fail = true;
  t.mock.method(fs, 'renameSync', (temp, target) => {
    if (fail) throw new Error('disk full');
    rename(temp, target);
    committed = target === localFile;
  });
  const patch = {
    features: { weatherBubble: true, systemMonitor: true },
    weather: { latitude: 1.234, longitude: 45.678, cityName: 'test' },
  };
  assert.equal((await save(patch)).error, 'operation_failed');
  assert.deepEqual(requests, []);
  assert.deepEqual(samples, []);
  assert.deepEqual(services, {});
  fail = false;
  assert.equal((await save(patch)).ok, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(samples, [true]);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].committed && requests[0].active);
  assert.match(requests[0].url, /latitude=1.234&longitude=45.678/);
  assert.deepEqual(pet.sent.filter(([type]) => type === 'service:weather'), [
    ['service:weather', services.weather.getSnapshot()],
  ]);
  assert.equal(services.weather.getSnapshot().tempC, 11);
  const running = services.weather;
  fail = true;
  assert.equal((await save({ weather: { latitude: -15 } })).error, 'operation_failed');
  assert.equal(requests.length, 1);
  assert.equal(services.weather, running);
  manager.setPaused(true);
  assert.equal(timers.size, 2);
});

test('saving services starts, updates and stops only the affected instances and never forwards a saved key to another URL', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return Response.json({
      current: { temperature_2m: 10, apparent_temperature: 9, weather_code: 1 },
      choices: [{ message: { content: 'answer' } }],
    });
  });
  const timers = new Set();
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    const task = { fn, ms };
    timers.add(task);
    return task;
  });
  t.mock.method(globalThis, 'clearInterval', task => timers.delete(task));
  const { services, invoke, pet, save, settingsWindow, config, manager } = desktop(t);
  const settings = settingsWindow.open();
  const probe = overrides => invoke(settings, 'settings:test-ai-connection', overrides);
  const openai = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' };
  assert.equal((await probe(openai)).reason, 'missing_api_key');
  assert.equal((await probe({ provider: 'custom', baseUrl: defaultEndpoint, model: 'local' })).reason, 'missing_api_key');
  assert.equal((await probe({ ...openai, baseUrl: openai.baseUrl + '/chat/completions' })).reason, 'full_chat_url');
  assert.equal((await probe({ baseUrl: 'https://other.example' })).reason, 'missing_api_key');
  assert.equal((await probe({ systemPrompt: 'untrusted' })).error, 'invalid_arguments');
  assert.equal((await save({ ai: { baseUrl: 'https://other.example' } })).error, 'api_key_required');
  assert.equal(requests.length, 0);
  assert.equal((await probe({ ...openai, apiKey: 'replacement' })).ok, true);
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer replacement');
  assert.equal(requests.at(-1).url, openai.baseUrl + '/chat/completions');
  assert.equal((await probe({})).ok, true);
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer sk-test-1234');
  assert.equal(services.ai, undefined);
  const toggle = enabled => ({ features: { aiChatAndWhisper: enabled, weatherBubble: enabled, systemMonitor: enabled } });
  assert.equal((await save(toggle(true))).ok, true);
  const { weather, sysmon, ai, media } = services;
  assert.ok(weather && sysmon && ai && media);
  const originalWeather = [...timers].find(task => task.ms === 1_800_000);
  assert.ok(originalWeather);
  assert.equal((await save({ weather: { cityName: '北京', refreshMinutes: 45 },
    ai: { baseUrl: 'http://127.0.0.1:8000/v1', model: 'local', clearApiKey: true } })).ok, true);
  assert.notEqual(services.weather, weather);
  assert.equal(services.sysmon, sysmon);
  assert.equal(services.ai, ai);
  assert.equal(timers.has(originalWeather), false);
  assert.ok([...timers].some(task => task.ms === 2_700_000));
  assert.equal(config.weather.cityName, '北京');
  assert.equal((await invoke(pet, 'service:ai-chat', { message: 'hello' })).ok, true);
  const chat = requests.at(-1);
  assert.equal(chat.url, 'http://127.0.0.1:8000/v1/chat/completions');
  assert.equal(chat.options.headers.Authorization, undefined);
  assert.equal(JSON.parse(chat.options.body).model, 'local');
  assert.equal((await save(toggle(false))).ok, true);
  manager.setPaused(true); // Stop Windows' two native window watchdogs as well.
  assert.equal(timers.size, 0);
  assert.deepEqual(services, { media });
  manager.setPaused(false);
  assert.equal((await invoke(pet, 'service:ai-chat', { message: 'test' })).error, 'disabled');
});

test('port conflicts and failed writes roll back the candidate listener, token changes keep the active port', async t => {
  const servers = [];
  t.mock.method(http, 'createServer', handler => {
    const server = Object.assign(new EventEmitter(), {
      closed: false,
      close() { this.closed = true; },
      listen(port, host) {
        assert.equal(host, '127.0.0.1');
        queueMicrotask(() => {
          if (port === 18001) this.emit('error', Object.assign(new Error('in use'), { code: 'EADDRINUSE' }));
          else this.emit('listening');
        });
      },
      health(token) {
        let code;
        handler({ url: '/health', method: 'GET', headers: { authorization: 'Bearer ' + token } },
          { writeHead: status => { code = status; }, end() {} });
        return code;
      },
    });
    servers.push(server);
    return server;
  });
  const { settingsWindow, config, services, save, localFile, pet, coaster, manager } = desktop(t);
  const editor = settingsWindow.open();
  const pending = save({ features: { agentHookServer: true }, agentHook: { port: 18000 } });
  assert.equal((await save({ agentHook: { port: 18002 } })).error, 'busy');
  assert.equal((await pending).ok, true);
  const original = services.agentHook;
  assert.equal(servers[0].health('hook-secret'), 200);
  assert.equal((await save({ agentHook: { token: 'rotated' } })).ok, true);
  assert.equal(servers.length, 1);
  assert.equal(servers[0].health('hook-secret'), 401);
  assert.equal(servers[0].health('rotated'), 200);
  const before = fs.readFileSync(localFile, 'utf8');
  const updateCount = editor.sent.length;
  const failure = await save({ pet: { scale: 1.5 }, agentHook: { port: 18001 } });
  assert.equal(failure.error, 'agent_hook_unavailable');
  assert.equal(servers[1].closed, true);
  assert.equal(config.agentHook.port, 18000);
  assert.equal(services.agentHook, original);
  assert.equal(servers[0].closed, false);
  assert.equal(fs.readFileSync(localFile, 'utf8'), before);
  const geometry = manager.snapshotConfig();
  const beforeMessages = pet.sent.slice();
  assert.deepEqual(geometry.bounds, { x: 1048, y: 514, width: 208, height: 286 });
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('secret file path'); });
  assert.deepEqual(await save({
    pet: { scale: 2, alwaysOnTop: false, skipTaskbar: false, confineToCurrentDisplay: true },
    agentHook: { port: 18002 },
  }),
    { ok: false, error: 'operation_failed' });
  rename.mock.restore();
  assert.deepEqual(pet.bounds, geometry.bounds);
  assert.deepEqual(manager.snapshotConfig(), geometry);
  assert.deepEqual([pet.topmost, pet.skip], [true, true]);
  assert.deepEqual([coaster.topmost, coaster.skip], [true, true]);
  assert.deepEqual(pet.sent, beforeMessages);
  assert.equal(config.pet.scale, 1);
  assert.equal(servers[2].closed, true);
  assert.equal(editor.sent.length, updateCount);
  assert.equal(servers[0].closed, false);
  assert.equal(fs.readFileSync(localFile, 'utf8'), before);
  assert.equal((await save({ agentHook: { port: 18003 } })).ok, true);
  assert.equal(servers[0].closed, true);
  assert.equal(servers[3].health('rotated'), 200);
  assert.equal((await save({ features: { agentHookServer: false } })).ok, true);
  assert.equal(servers[3].closed, true);
  assert.equal(services.agentHook, undefined);
});

test('settings preload exports only dedicated methods and removes the exact subscription without exposing IPC events', async () => {
  const root = path.join(__dirname, '../src');
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (channel, ...args) => [channel, ...args];
  let bridge;
  const contextBridge = { exposeInMainWorld(name, api) { assert.equal(name, 'settingsBridge'); bridge = api; } };
  require('node:vm').runInNewContext(fs.readFileSync(path.join(root, 'preload/settings-preload.js'), 'utf8'),
    { require: () => ({ ipcRenderer, contextBridge }) });
  const calls = {
    getState: ['settings:get-state'], saveConfig: ['settings:save', { pet: { scale: 1.2 } }],
    listPacks: ['settings:list-packs'], switchPack: ['settings:switch-pack', 'demo'],
    testAiConnection: ['settings:test-ai-connection', { model: 'm' }], clearMemory: ['settings:clear-memory'],
    saveNotes: ['settings:save-notes', ['少糖']], clearStats: ['settings:clear-stats'],
    getMemorySummary: ['settings:get-memory-summary'],
  };
  assert.deepEqual(Object.keys(bridge).sort(), [...Object.keys(calls), 'onStateUpdated', 'onSelectTab'].sort());
  for (const [name, expected] of Object.entries(calls)) assert.deepEqual(await bridge[name](...expected.slice(1)), expected);
  const messages = [];
  const off = bridge.onStateUpdated((...args) => messages.push(args));
  ipcRenderer.emit('settings:state-updated', { sender: 'private' }, { x: 1 });
  off();
  ipcRenderer.emit('settings:state-updated', {}, { x: 2 });
  assert.deepEqual(messages, [[{ x: 1 }]]);
  const offTab = bridge.onSelectTab((...args) => messages.push(args));
  ipcRenderer.emit('settings:select-tab', { sender: 'private' }, 'ai');
  offTab();
  ipcRenderer.emit('settings:select-tab', {}, 'ai');
  assert.deepEqual(messages, [[{ x: 1 }], ['ai']]);
  const html = fs.readFileSync(path.join(root, 'settings/index.html'), 'utf8');
  assert.ok(html.includes("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none';"));
});

// This same scenario runs against the editor in Node and, with CHROME_PATH, Chromium.
async function exerciseSettingsEditor(window, document) {
  const id = name => document.getElementById(name);
  const input = (field, value) => {
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const check = (condition, description) => {
    if (!condition) throw new Error(description);
  };
  const snapshot = revision => ({
    revision, isDevMode: true, paused: false, packs: [{ id: 'demo', name: 'Demo' }], loreMetadata: [],
    aiProviders: [
      { id: 'custom', label: '自定义', baseUrl: '', model: '', models: [] },
      { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', models: ['gpt-4.1-mini'] },
      { id: 'gemini', label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        model: 'gemini-2.5-flash', models: ['gemini-2.5-flash'] },
    ],
    config: {
      pet: { activePack: 'demo', scale: 1 }, weather: {}, features: { aiChatAndWhisper: false, chatHotkey: true }, focusTimer: {},
      physics: { motionMode: 'roam', roamStyle: 'free2d', bounceDamping: 0.76 },
      persona: { unlockedLoreIds: [], intimacy: 10 }, intoxication: {},
      ai: { provider: 'custom', baseUrl: 'https://' + revision + '.example/v1', model: 'test', apiKeyMasked: 'sk-***1234' },
      agentHook: { tokenMasked: '***5678' },
    },
  });
  const ready = Promise.withResolvers();
  const saves = [], probes = [];
  let update, select, result, current = snapshot('first');
  const ledger = { writable: true, notes: [], historyRounds: 3, sessions: 2 };
  window.settingsBridge = {
    getState: () => current,
    getMemorySummary: () => ledger,
    saveNotes(notes) { ledger.notes = notes; return { ok: true }; },
    clearMemory() { ledger.historyRounds = 0; return { ok: true }; },
    clearStats() { ledger.sessions = 0; return { ok: true }; },
    onStateUpdated(fn) { update = fn; ready.resolve(); return () => {}; },
    onSelectTab(fn) { select = fn; return () => {}; },
    saveConfig(patch) { saves.push(patch); return result; },
    testAiConnection(overrides) {
      const probe = Promise.withResolvers();
      probes.push({ overrides, resolve: probe.resolve });
      return probe.promise;
    },
  };
  await ready.promise;
  select('ai');
  check(!id('ai').hidden && id('features').hidden, 'chat gear opens AI settings');
  id('tab-features').click();
  select('invalid');
  check(id('ai').hidden && !id('features').hidden, 'unknown route ignored');
  select('ai');
  check(!id('ai').hidden, 'already open settings can navigate again');
  check(!id('pack-controls').hidden && !id('debug-controls').hidden, 'dev tools enabled');
  update({ ...current, isDevMode: false });
  check(id('pack-controls').hidden && id('debug-controls').hidden && id('switch-pack').disabled, 'dev tools hidden');
  update(current);
  const apiKey = id('api-key'), endpoint = document.querySelector('[name="ai.baseUrl"]');
  const model = document.querySelector('[name="ai.model"]');
  const status = id('status'), connection = id('connection-status');
  const style = document.querySelector('[name="physics.roamStyle"]');
  const bounce = document.querySelector('[name="physics.bounceDamping"]');
  check(style.value === 'free2d' && id('bounce-damping-value').value === '76%', 'motion defaults');
  const upper = { ...current, defaultPack: 'DEMO', config: { ...current.config, pet: { activePack: 'DEMO', scale: 1 } } };
  update({ ...upper, caseInsensitivePackIds: true });
  check(id('pack-summary').textContent.includes('Demo') && id('pack').value === 'demo'
    && !id('switch-pack').disabled, 'case-variant Windows selection keeps the current pack');
  input(id('pack'), 'demo');
  check(id('save').disabled, 'canonical spelling alone does not dirty the form');
  update({ ...upper, caseInsensitivePackIds: false });
  check(id('pack-summary').textContent.includes('占位画布') && id('switch-pack').disabled, 'case-sensitive IDs stay distinct');
  update(current);
  check(apiKey.placeholder === 'sk-***1234' && apiKey.value === '', 'masked key is a placeholder');
  check(id('token').placeholder === '***5678' && id('token').value === '', 'masked token is a placeholder');
  update({ ...current, memorySummary: { writable: false } });
  check(!id('memory-status').hidden && id('clear-memory').disabled, 'session-only memory is identified');
  check(id('save-note').disabled && id('clear-stats').disabled, 'session-only notes and ledger are protected');
  update({ ...current, memorySummary: ledger });
  check(id('memory-status').hidden && !id('clear-memory').disabled, 'persistent memory can be cleared');
  async function clickMemory(button, confirm = false) {
    button.click();
    if (confirm) id('confirm').click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }
  input(id('note'), '少糖');
  await clickMemory(id('save-note'));
  const noteRow = () => id('note-list').children[0].children;
  check(noteRow()[0].textContent === '少糖' && id('save').disabled, 'note creation is separate from config');
  noteRow()[1].click();
  check(id('note').value === '少糖', 'note editor shows the selected text');
  input(id('note'), '无糖');
  await clickMemory(id('save-note'));
  check(ledger.notes.join() === '无糖', 'editing replaces only the selected note');
  input(id('note'), '多冰');
  await clickMemory(id('save-note'));
  await clickMemory(noteRow()[2], true);
  check(ledger.notes.join() === '多冰', 'delete removes one note');
  id('clear-notes').click();
  id('cancel').click();
  check(ledger.notes.length === 1, 'cancel prevents a wipe');
  await clickMemory(id('clear-stats'), true);
  check(!ledger.sessions && ledger.notes.length && ledger.historyRounds, 'only stats cleared');
  await clickMemory(id('clear-memory'), true);
  check(!ledger.historyRounds && ledger.notes.length, 'only conversations cleared');
  await clickMemory(id('clear-notes'), true);
  check(!ledger.notes.length && id('clear-notes').disabled, 'all notes cleared');
  input(apiKey, 'replacement');
  input(style, 'horizontal');
  input(bounce, '0.52');
  update({ ...current, paused: true });
  check(id('switch-pack').disabled && apiKey.value === 'replacement', 'pause keeps edits');
  check(style.value === 'horizontal' && id('bounce-damping-value').value === '52%', 'pause keeps motion edits');
  update(current);
  check(!id('switch-pack').disabled, 'resume enables the pack switch immediately');

  current = snapshot('second');
  window.dispatchEvent(new Event('focus'));
  await Promise.resolve();
  check(endpoint.value === 'https://first.example/v1', 'focus cannot rebind a pending key');
  result = { ok: false, error: 'conflict', state: current };
  id('save').click();
  await Promise.resolve();
  check(saves[0].expectedRevision === 'first' && saves[0].ai.apiKey === 'replacement'
    && saves[0].ai.baseUrl === 'https://first.example/v1', 'key bound to the visible endpoint and revision');
  check(status.dataset.state === 'error' && status.textContent.includes('刷新'), 'conflict feedback');
  check(endpoint.value === 'https://second.example/v1' && !apiKey.value, 'refresh drops the stale key');
  check(style.value === 'free2d' && id('bounce-damping-value').value === '76%', 'refresh restores saved motion');

  input(model, 'new-model');
  id('test-ai').click();
  check(!('apiKey' in probes[0].overrides) && id('test-ai').disabled, 'probe omits masked secrets');
  current = snapshot('third');
  current.config.ai = { ...current.config.ai, baseUrl: endpoint.value, model: model.value };
  result = { ok: true, state: current };
  id('save').click();
  await Promise.resolve();
  check(saves[1].expectedRevision === 'second' && saves[1].ai.model === 'new-model'
    && !('apiKey' in saves[1].ai) && !('agentHook' in saves[1]), 'model save omits masked credentials');
  check(connection.textContent === '' && !id('test-ai').disabled, 'saving immediately retires a pending probe');
  probes[0].resolve({ ok: false, reason: 'request_error' });
  await Promise.resolve();
  check(status.textContent === '设置已保存' && connection.textContent === '', 'no stale connection error');
  id('test-ai').click();
  probes[1].resolve({ ok: false, reason: 'cancelled' });
  await Promise.resolve();
  check(connection.textContent === '', 'cancelled probe is not a failed connection');
  id('clear-api-key').click();
  id('save').click();
  await Promise.resolve();
  check(saves[2].expectedRevision === 'third' && saves[2].ai.clearApiKey === true
    && !('apiKey' in saves[2].ai), 'explicit clear sends a command only');
  const field = name => document.querySelector('[name="' + name + '"]');
  const hotkey = field('features.chatHotkey'), chat = field('features.aiChatAndWhisper');
  check(hotkey.checked && !chat.checked, 'shortcut is independent of AI');
  hotkey.checked = false;
  hotkey.dispatchEvent(new Event('input', { bubbles: true }));
  for (const name of ['features.nowPlayingMusic', 'features.autoGamePause', 'music.showBubbleOnTrackChange']) {
    field(name).checked = true;
    field(name).dispatchEvent(new Event('input', { bubbles: true }));
  }
  input(field('music.pollIntervalMs'), '5000');
  input(field('autoGamePause.pollIntervalMs'), '1500');
  input(field('autoGamePause.confirmPolls'), '3');
  input(field('physics.motionMode'), 'follow');
  input(style, 'horizontal');
  input(bounce, '0.92');
  check(id('bounce-damping-value').value === '92%', 'slider previews the percentage before save');
  id('save').click();
  await Promise.resolve();
  const patch = saves[3];
  check(patch.features.chatHotkey === false && !('aiChatAndWhisper' in patch.features), 'shortcut alone leaves AI alone');
  check(patch.physics.roamStyle === 'horizontal' && patch.physics.bounceDamping === 0.92, 'motion patch types');
  check(patch.features.nowPlayingMusic && patch.features.autoGamePause && patch.music.showBubbleOnTrackChange
    && patch.music.pollIntervalMs === 5000 && patch.autoGamePause.pollIntervalMs === 1500
    && patch.autoGamePause.confirmPolls === 3 && patch.physics.motionMode === 'follow', 'Windows preferences and follow');

  const provider = field('ai.provider');
  input(apiKey, 'unsaved');
  input(provider, 'openai');
  check(endpoint.value === 'https://api.openai.com/v1' && model.value === 'gpt-4.1-mini', 'preset fills URL and model');
  check(!apiKey.value && !apiKey.placeholder.includes('1234'), 'switch removes pending key and previous mask');
  id('test-ai').click();
  check(probes[2].overrides.provider === 'openai' && !probes[2].overrides.apiKey, 'new provider never receives old key');
  input(provider, 'gemini');
  probes[2].resolve({ ok: true });
  await Promise.resolve();
  check(!apiKey.value && endpoint.value.endsWith('/v1beta/openai') && !connection.textContent, 'switch drops stale probe');
  input(model, 'my-model');
  input(apiKey, 'gemini-only');
  check(chat.checked, 'new key previews automatic activation');
  const activated = snapshot('activated');
  activated.config.features.aiChatAndWhisper = true;
  result = { ok: true, state: activated };
  id('save').click();
  await Promise.resolve();
  check(saves[4].features.aiChatAndWhisper && chat.checked && status.textContent.includes('自动开启'), 'saved with AI enabled');
  check(saves[4].ai.provider === 'gemini' && saves[4].ai.model === 'my-model' && saves[4].ai.apiKey === 'gemini-only'
    && saves[4].ai.baseUrl.endsWith('/v1beta/openai'), 'save binds replacement to visible preset and edited model');
  update(current);
  result = { ok: true, state: current };
  input(provider, 'openai');
  input(provider, 'custom');
  check(!endpoint.value && !model.value, 'custom endpoint and model require explicit input');
  input(apiKey, 'other-key');
  input(endpoint, 'http://localhost:11434/v1');
  check(!apiKey.value, 'editing the URL clears the pending key immediately');
  input(model, 'local-model');
  check(chat.checked, 'local endpoint does not require a key for automatic activation');
  chat.checked = false;
  chat.dispatchEvent(new Event('input', { bubbles: true }));
  input(model, 'another-local-model');
  check(!chat.checked, 'manual opt-out survives endpoint edits');
  id('test-ai').click();
  probes[3].resolve({ ok: false, status: 200, reason: 'empty_response' });
  await Promise.resolve();
  check(connection.dataset.state === 'error' && connection.textContent.includes('未返回对话正文'),
    'an empty 200 response displays an actionable failure');
  id('save').click();
  await Promise.resolve();
  check(saves.at(-1).features.aiChatAndWhisper === false && !chat.checked
    && !status.textContent.includes('自动开启'), 'unchecking back to the original value explicitly opts out');
  id('reset').click();
  id('test-ai').click();
  update(snapshot('fourth'));
  probes[4].resolve({ ok: true });
  await Promise.resolve();
  check(!connection.textContent && !id('test-ai').disabled, 'a refreshed endpoint cannot inherit stale probe results');
  const locked = snapshot('locked');
  Object.assign(locked.config.ai, { apiKeyMasked: '', apiKeyLocked: true });
  Object.assign(locked.config.agentHook, { tokenMasked: '', tokenLocked: true });
  update(locked);
  check(!id('clear-api-key').disabled && !id('clear-token').disabled, 'locked credentials can be cleared');
  input(endpoint, 'http://localhost:11434/v1');
  id('clear-api-key').click();
  id('clear-token').click();
  id('save').click();
  await Promise.resolve();
  const cleared = saves.at(-1);
  check(cleared.ai.baseUrl === 'http://localhost:11434/v1' && cleared.ai.clearApiKey && cleared.agentHook.clearToken
    && !('apiKey' in cleared.ai) && !('token' in cleared.agentHook), 'send only clear flags for locked credentials');
}

test('settings editor binds credentials, refreshes conflicts and synchronizes pause and probes', { timeout: 25000 }, async t => {
  const dir = path.join(__dirname, '../src/settings');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const script = path.join(dir, 'settings.js');
  if (process.env.CHROME_PATH) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-settings-dom-'));
    t.after(() => fs.rmSync(temp, { force: true, recursive: true, maxRetries: 5 }));
    const page = path.join(temp, 'index.html');
    fs.writeFileSync(page, html.replace('<script src="./settings.js"', '<script src="./test.js" defer></script>$&'));
    fs.copyFileSync(script, path.join(temp, 'settings.js'));
    fs.copyFileSync(path.join(dir, 'settings.css'), path.join(temp, 'settings.css'));
    fs.writeFileSync(path.join(temp, 'test.js'), '(' + exerciseSettingsEditor.toString()
      + ')(window, document).then(() => document.body.textContent = "TEST_PASSED",'
      + 'error => document.body.textContent = String(error));');
    const run = require('node:child_process').spawnSync(process.env.CHROME_PATH, [
      '--headless', '--no-first-run', '--disable-background-networking', '--disable-component-update',
      '--disable-extensions', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + path.join(temp, 'profile'), '--dump-dom', require('node:url').pathToFileURL(page).href,
    ], { windowsHide: true, timeout: 20000, encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /<body>TEST_PASSED<\/body>/);
    return;
  }

  // Keep the normal Node suite dependency-free. Read the actual controls from the
  // template and route input events through the editor's delegated listener.
  const controls = [];
  class Control extends EventTarget {
    constructor() {
      super();
      this.dataset = {};
      this.value = '';
      controls.push(this);
    }
    get valueAsNumber() { return Number(this.value); }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    dispatchEvent(event) {
      super.dispatchEvent(event);
      if (event.bubbles) editor.dispatchEvent(Object.defineProperty(new Event(event.type), 'target', { value: this }));
    }
    checkValidity() { return true; }
    querySelectorAll(query) { return query === '[name]' ? controls.filter(input => input.name) : []; }
    setCustomValidity() {}
    getAttribute(name) { return this[name]; }
    setAttribute(name, value) { this[name] = value; }
    contains() { return false; }
    add() {}
    append(...children) { this.children = children; }
    replaceChildren(...children) { this.children = children; }
    focus() {}
    showModal() {}
    close() { this.dispatchEvent(new Event('close')); }
  }
  for (const [tag] of html.matchAll(/<(?:input|select|datalist|button|div|output|p|dd|label|h2)\b[^>]*>/g)) {
    const element = new Control();
    for (const [, key, value] of tag.matchAll(/\b(id|name|type|role|aria-controls)="([^"]*)"/g)) element[key] = value;
  }
  const editor = new Control(), dialog = new Control(), window = new EventTarget();
  const document = {
    getElementById: id => controls.find(control => control.id === id),
    createElement: () => new Control(),
    querySelectorAll: selector => selector === '[role="tab"]' ? controls.filter(c => c.role === 'tab') : [],
    querySelector: selector => selector === 'main' ? editor : selector === 'dialog' ? dialog
      : controls.find(c => selector === '[name="' + c.name + '"]'),
  };
  const vm = require('node:vm');
  const context = vm.createContext({ window, document, Event, URL, Option: class {} });
  const scenario = vm.runInContext('(' + exerciseSettingsEditor.toString() + ')(window, document)', context);
  vm.runInContext(fs.readFileSync(script, 'utf8'), context);
  await scenario;
});

async function newRegistry() {
  const { createActionRegistry } = await import('../src/renderer/core/action-registry.js');
  return createActionRegistry();
}

test('actions validate metadata and resolve ties, visibility and enablement at invocation time', async () => {
  const registry = await newRegistry();
  const demo = { id: 'demo', label: 'Demo', run: (ctx, value) => ctx.n + value };
  for (const fields of [{ id: '' }, { id: 'a b' }, { id: '../bad' }, { id: '__proto__' }, { label: '  ' },
    { run: true }, { group: 5 }, { order: NaN }, { isVisible: false }, { dispose: 1 }]) {
    assert.throws(() => registry.register({ ...demo, ...fields }), TypeError);
  }
  const remove = registry.register(demo);
  assert.throws(() => registry.register(demo), /duplicate/i);
  registry.register({ ...demo, id: 'second', isVisible: ctx => ctx.show });
  registry.register({ ...demo, id: 'first', order: 5, isEnabled: ctx => ctx.active });
  const items = registry.listMenuItems({ show: true });
  assert.deepEqual(items.map(item => item.id), ['first', 'demo', 'second']);
  assert.equal(items[0].enabled, false);
  assert.deepEqual(items[1], { id: 'demo', label: 'Demo', enabled: true, order: 100, group: 'interaction' });
  assert.deepEqual(registry.trigger('demo', { n: 2 }, 3), { ok: true, result: 5 });
  for (const id of ['first', 'second', 'missing']) assert.equal(registry.trigger(id).ok, false);
  remove();
  registry.register(demo);
  remove(); // A stale remover cannot unregister the replacement.
  assert.deepEqual(registry.listMenuItems().map(item => item.id), ['first', 'demo']);
});

test('extension registration isolates duplicate IDs and disposes only partially installed actions', async t => {
  const { registerInteractions } = await import('../src/renderer/interactions/index.js');
  const registry = await newRegistry();
  const warnings = t.mock.method(console, 'warn', () => {});
  const disposed = [];
  const add = (scope, id) => scope.register({ id, label: id, run: () => id, dispose: () => disposed.push(id) });
  registerInteractions(registry, {}, [
    scope => add(scope, 'original'),
    scope => {
      add(scope, 'partial');
      add(scope, 'original');
    },
    scope => {
      add(scope, 'other-partial');
      throw new Error('setup failed');
    },
    scope => add(scope, 'last'),
  ]);
  assert.deepEqual(registry.listMenuItems().map(item => item.id), ['original', 'last']);
  assert.equal(warnings.mock.callCount(), 2);
  assert.equal(registry.trigger('original').result, 'original');
  assert.deepEqual(disposed, ['partial', 'other-partial']);
  registry.disposeAll();
  assert.deepEqual(disposed, ['partial', 'other-partial', 'original', 'last']);
});

test('legacy settings do not restore timed reminders or on-demand actions', async () => {
  const { registerInteractions } = await import('../src/renderer/interactions/index.js');
  const registry = await newRegistry();
  const clock = intervalClock();
  registerInteractions(registry, { config: { features: { hydrationReminder: true } }, ...clock });
  assert.deepEqual(registry.listMenuItems(), []);
  assert.equal(clock.timers.size, 0);
  registry.disposeAll();
});

test('a failing extension cannot block menu, action, lifecycle or cleanup of other extensions', async t => {
  const registry = await newRegistry();
  t.mock.method(console, 'error', () => {});
  const fail = () => { throw new Error('failed'); };
  const events = [];
  registry.register({ id: 'bad', label: 'bad', run: fail, onPauseChanged: fail, onConfigUpdated: fail, dispose: fail });
  registry.register({ id: 'bad-async', label: 'async', run: async () => fail() });
  registry.register({ id: 'bad-menu', label: 'menu', run: fail, isVisible: fail });
  const remove = registry.register({
    id: 'good', label: 'ok', run: async () => 1, onPauseChanged: p => events.push(p),
    onConfigUpdated: cfg => events.push(cfg), dispose: () => events.push('disposed'),
  });
  assert.deepEqual(registry.listMenuItems().map(item => item.id), ['bad', 'bad-async', 'good']);
  for (const id of ['bad', 'bad-async', 'bad-menu']) {
    assert.deepEqual(await registry.trigger(id), { ok: false, error: 'failed' });
  }
  assert.deepEqual(await registry.trigger('good'), { ok: true, result: 1 });
  registry.notifyPauseChanged(true);
  registry.notifyConfigUpdated({ features: {} });
  registry.disposeAll();
  remove();
  assert.deepEqual(events, [true, { features: {} }, 'disposed']);
  assert.deepEqual(registry.listMenuItems(), []);
});

function intervalClock() {
  const timers = new Set();
  return {
    timers,
    setIntervalFn(fn, ms) {
      const task = { fn, ms };
      timers.add(task);
      return task;
    },
    clearIntervalFn: task => timers.delete(task),
    tick(ms) {
      const tasks = [...timers].filter(task => task.ms === ms);
      assert.equal(tasks.length, 1, 'expected a single timer at ' + ms);
      tasks[0].fn();
    },
  };
}

test('live pet settings retire disabled modes and timers and count accepted drinks exactly once', async () => {
  const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
  const { createAudioSfx } = await import('../src/renderer/core/audio-sfx.js');
  const { timers, setIntervalFn, clearIntervalFn, tick } = intervalClock();
  const drinks = [];
  const config = {
    features: { sfxAudio: true, focusCoasterTimer: true, innerThoughtBubble: true, threeStageSleep: true },
    intoxication: { soberDecayPerMinute: 2 }, focusTimer: { defaultMinutes: 1 },
  };
  const audio = createAudioSfx({ config });
  const machine = createPetStateMachine({
    config, audio, renderer: { play() {} },
    bus: { emit(name, id) { if (name === 'drink:served') drinks.push(id); } },
    packManifest: { drinks: [{ id: 'demo', delta: 80 }] },
    setIntervalFn, clearIntervalFn,
  });
  machine.start();
  machine.feedDrink('unknown');
  machine.feedDrink('demo');
  assert.equal(machine.getState().stage, 'C');
  machine.toggleFocusMode();
  tick(1000);
  machine.updateConfig({ ...config, focusTimer: { defaultMinutes: 10 } });
  assert.equal(machine.getState().focusRemainingSec, 59);
  const disabled = { features: {
    sfxAudio: false, focusCoasterTimer: false, innerThoughtBubble: false, threeStageSleep: false,
    intoxicationSystem: false, drinkFeedBar: false,
  } };
  audio.updateConfig(disabled);
  machine.updateConfig(disabled);
  machine.feedDrink('demo');
  assert.deepEqual(drinks, ['demo']);
  assert.equal(machine.getState().mode, 'idle');
  assert.equal(machine.getState().stage, 'A');
  assert.equal(audio.isMuted(), true);
  assert.equal(timers.size, 0);
  machine.setPaused(true);
  machine.updateConfig(config);
  assert.equal(timers.size, 0);
  machine.setPaused(false);
  assert.equal(timers.size, 2);
  machine.startSleep();
  machine.updateConfig(disabled);
  assert.equal(machine.getState().mode, 'idle');
  machine.dispose();
  audio.dispose();
});

test('live menus use literal action labels and proactive AI yields to sleep, pause, focus and user chat', async t => {
  const { createEventBus } = await import('../src/renderer/core/event-bus.js');
  const { createUiOverlays } = await import('../src/renderer/core/ui-overlays.js');
  const { timers, setIntervalFn, clearIntervalFn, tick } = intervalClock();
  const nodes = new Map(), messages = [], replies = [];
  t.mock.method(globalThis, 'setInterval', setIntervalFn);
  t.mock.method(globalThis, 'clearInterval', clearIntervalFn);
  const element = () => {
    const classes = new Set(['hidden']);
    return Object.assign(new EventTarget(), {
      classList: { add: k => classes.add(k), remove: k => classes.delete(k), contains: k => classes.has(k),
        toggle: (k, value) => value ? classes.add(k) : classes.delete(k) },
      children: [], replaceChildren(...children) { this.children = children; }, appendChild(el) { this.children.push(el); },
    });
  };
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const old = globalThis.document;
  globalThis.document = { createElement: element, getElementById: byId };
  t.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old; });
  const bus = createEventBus(), actionRegistry = await newRegistry();
  let mode = 'idle', opened = false, cancellations = 0, onChat;
  actionRegistry.register({ id: 'literal', label: '<label>', run: () => {} });
  const config = { features: { aiChatAndWhisper: true }, ai: { localEndpoint: true } };
  const ui = createUiOverlays({
    config, actionRegistry, bus, stateMachine: { getState: () => ({ mode }) },
    bridge: {
      openSettings() { opened = true; }, cancelAiChat: async () => { cancellations++; },
      onChatAction(fn) { onChat = fn; }, showChat: async () => ({ ok: true }), closeChat: async () => {},
      sendAiChat(payload) {
        messages.push(payload);
        return new Promise(resolve => replies.push(resolve));
      },
    },
  });
  t.after(ui.dispose);
  ui.openContextMenu();
  const menu = byId('ctx-menu').children.slice(1);
  assert.ok(menu.some(node => node.children[0].textContent === '<label>'));
  menu.find(node => node.children[0].textContent === '⚙️ 偏好设置').onclick();
  assert.equal(opened, true);
  assert.equal(timers.size, 0);
  ui.updateConfig({ ...config, ai: { ...config.ai, proactiveWhisper: true } });
  const whisper = () => tick(420_000);
  mode = 'sleep_loop';
  whisper();
  mode = 'idle';
  bus.emit('focus:tick', { active: true, remainingSec: 10 });
  assert.equal(timers.size, 0);
  bus.emit('focus:tick', { active: false, remainingSec: 0 });
  assert.equal(messages.length, 0);
  ui.setPaused(true);
  assert.equal(timers.size, 0);
  ui.setPaused(false);
  whisper();
  whisper();
  ui.openChat();
  onChat({ action: 'send', message: 'hi' });
  whisper();
  assert.deepEqual(messages.map(m => m.context.event), ['whisper', 'chat']);
  for (const change of [
    { pet: { scale: 1.75 } }, { features: { aiChatAndWhisper: true, clockBadge: true } },
    { weather: { cityName: '北京' } },
  ]) {
    ui.updateConfig({ ...config, ...change, ai: { ...config.ai, proactiveWhisper: true } });
    assert.equal(timers.size, 1);
    whisper();
    assert.equal(messages.length, 2);
    assert.equal(cancellations, 0);
    assert.equal(byId('bubble-text').textContent, '……');
    assert.equal(byId('bubble').classList.contains('hidden'), false);
  }
  ui.updateConfig(config); // Changing proactive whispers alone must preserve the user's chat.
  assert.equal(timers.size, 0);
  replies[0]({ ok: true, text: 'stale whisper' });
  replies[1]({ ok: true, text: 'reply to hi' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(byId('bubble-text').textContent, 'reply to hi');
  assert.equal(byId('bubble').classList.contains('hidden'), false);
  for (const stop of ['disable', 'pause', 'focus']) {
    ui.updateConfig(config);
    ui.openChat();
    onChat({ action: 'send', message: 'pending' });
    const previous = cancellations;
    if (stop === 'disable') ui.updateConfig({ features: { aiChatAndWhisper: false } });
    if (stop === 'pause') ui.setPaused(true);
    if (stop === 'focus') bus.emit('focus:tick', { active: true, remainingSec: 1 });
    assert.equal(cancellations, previous + 1, stop);
    replies.at(-1)({ ok: true, text: 'late' });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(byId('bubble').classList.contains('hidden'));
    ui.setPaused(false);
  }
});

test('旧缩放只在内存换算，保存后标记版本，反复读取保留原可见尺寸', t => {
  const { repoRoot, localFile } = temporaryConfig(t);
  assert.equal(loadConfig(repoRoot).pet.scaleVersion, 2);
  for (const [scale, width, height] of [[0.5, 160, 220], [0.65, 208, 286], [1, 320, 440], [0.1, 104, 143], [1.3, 416, 572]]) {
    const raw = JSON.stringify({ pet: { scale }, other: { keep: true } });
    fs.writeFileSync(localFile, raw);
    const { pet } = loadConfig(repoRoot);
    assert.deepEqual(resolveConfiguredWindowSize(pet), { width, height });
    assert.equal(fs.readFileSync(localFile, 'utf8'), raw);
    const saved = saveLocalConfigPatch(repoRoot, { features: { sfxAudio: false } });
    assert.deepEqual(saved.localConfig.pet, { scale: pet.scale, scaleVersion: 2 });
    assert.ok(saved.localConfig.other.keep);
    assert.deepEqual(loadConfig(repoRoot), saved.config);
    const next = saveLocalConfigPatch(repoRoot, { pet: { scale: 0.65 } });
    assert.equal(next.localConfig.pet.scaleVersion, 2);
    assert.equal(loadConfig(repoRoot).pet.scale, 0.65);
  }
});

test('无版本但明确写入新版基准的单轴或双轴尺寸不重复放大，连续保存保持相同字节', t => {
  const { repoRoot, localFile } = temporaryConfig(t);
  for (const axes of [{ baseWidth: 208 }, { baseHeight: 286 }, { baseWidth: 208, baseHeight: 286 },
    { baseWidth: 208, baseHeight: 300 }, { baseWidth: 250, baseHeight: 286 }]) {
    for (const scale of [undefined, 0.5, 0.65, 1, 1.25, 2]) {
      const raw = JSON.stringify({ pet: { ...axes, scale } });
      fs.writeFileSync(localFile, raw);
      const expected = { baseWidth: 208, baseHeight: 286, ...axes, scale: scale ?? 1, scaleVersion: 2 };
      const size = {
        width: Math.round(expected.baseWidth * expected.scale), height: Math.round(expected.baseHeight * expected.scale),
      };
      assert.deepEqual(resolveConfiguredWindowSize(loadConfig(repoRoot).pet), size, raw);
      assert.equal(fs.readFileSync(localFile, 'utf8'), raw);
      const first = saveLocalConfigPatch(repoRoot, { features: { sfxAudio: false } });
      assert.deepEqual(first.localConfig.pet, expected);
      assert.deepEqual(resolveConfiguredWindowSize(loadConfig(repoRoot).pet), size);
      const second = saveLocalConfigPatch(repoRoot, {}, { expectedRevision: first.revision });
      assert.equal(second.revision, first.revision);
      assert.deepEqual(second.localConfig.pet, expected);
    }
  }
});

test('旧版单边、双边与超出新版滑杆范围的体型保存再读不变形，已标版本不迁移', t => {
  const { repoRoot, localFile } = temporaryConfig(t);
  saveLocalConfigPatch(repoRoot, { pet: { scale: 0.75 } });
  assert.equal(loadConfig(repoRoot).pet.scale, 0.75);
  for (const [pet, width, height] of [
    [{ baseWidth: 320 }, 208, 286], [{ baseHeight: 440 }, 208, 286],
    [{ baseWidth: 320, baseHeight: 440 }, 208, 286],
    [{ baseWidth: 208, baseHeight: 440 }, 135, 286], [{ baseWidth: 320, baseHeight: 286 }, 208, 186],
    [{ scale: 0.65, baseWidth: 320 }, 208, 286], [{ scale: 0.65, baseHeight: 440 }, 208, 286],
    [{ baseWidth: 301 }, 196, 286], [{ baseHeight: 411 }, 208, 267],
    [{ baseWidth: 300, scale: 1.25 }, 375, 550], [{ baseHeight: 400, scale: 1.25 }, 400, 500],
    [{ baseWidth: 300, baseHeight: 400, scale: 0.5 }, 150, 200],
    [{ scale: 2 }, 640, 880], [{ scaleVersion: 2, scale: 0.65 }, 135, 186],
    [{ scale: 2, baseWidth: 320 }, 640, 880], [{ scale: 2, baseHeight: 440 }, 640, 880],
    [{ scale: 2, baseWidth: 320, baseHeight: 440 }, 640, 880],
    [{ scaleVersion: 2, baseWidth: 301 }, 301, 286],
  ]) {
    const raw = JSON.stringify({ pet });
    fs.writeFileSync(localFile, raw);
    assert.deepEqual(resolveConfiguredWindowSize(loadConfig(repoRoot).pet), { width, height });
    assert.equal(fs.readFileSync(localFile, 'utf8'), raw);
    const saved = saveLocalConfigPatch(repoRoot, {}).localConfig.pet;
    assert.deepEqual(saved, pet.scaleVersion ? pet : { baseWidth: 320, baseHeight: 440, scale: 0.65, ...pet, scaleVersion: 2 });
    assert.deepEqual(resolveConfiguredWindowSize(loadConfig(repoRoot).pet), { width, height });
    assert.deepEqual(saveLocalConfigPatch(repoRoot, {}).localConfig.pet, saved);
  }
});
