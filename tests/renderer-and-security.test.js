'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { registerIpcBridge, resolvePackAssetUrl, collectPackAssetUrls } = require('../src/main/ipc-bridge');
const { sanitizeConfigForRenderer, stripJsonComments } = require('../src/main/services/config-store');
const { buildFallbackTrayBitmap, createTrayManager } = require('../src/main/tray-manager');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const defaults = JSON.parse(stripJsonComments(read('config/default.config.jsonc')));
const pack = require('../pet-packs/femme-official-demo/pack.json');

test('Stage 1 metadata and the archived links agree with the shipped runtime', () => {
  const metadata = JSON.parse(read('package.json'));
  assert.deepEqual(metadata.dependencies, {});
  assert.equal(metadata.engines.node, '>=22.12.0');
  assert.match(metadata.description, /WebM/);
  assert.match(metadata.description, /SpriteSheet/i);
  assert.match(metadata.description, /热切换/);
  const configLines = read('config/default.config.jsonc').split('\n');
  for (const key of ['quietDuringFocus', 'whisperIntervalSec', 'sleepTalkIntervalSec']) {
    assert.match(configLines.find(line => line.includes('"' + key + '"')), /预留/);
  }
  const profile = read('docs/CHARACTER_PROFILE_FEMME_SOULE.md');
  assert.doesNotMatch(profile, /\]\((?:file:|[a-z]:[\\/])/i);
  assert.ok(profile.includes('](../src/main/services/ai-chat-service.js)'));
});

test('renderer configuration is deeply detached and never includes key or token', () => {
  const config = { ...structuredClone(defaults), ai: { apiKey: 'secret-a' }, agentHook: { token: 'secret-b' } };
  const safe = sanitizeConfigForRenderer(config);
  assert.deepEqual(safe.ai, { hasApiKey: true });
  assert.deepEqual(safe.agentHook, { hasToken: true });
  safe.persona.unlockedLoreIds.push('test');
  assert.deepEqual(config.persona.unlockedLoreIds, []);
  assert.equal(config.ai.apiKey, 'secret-a');
  assert.equal(config.agentHook.token, 'secret-b');
  assert.equal(sanitizeConfigForRenderer(defaults).ai.hasApiKey, false);
});

test('file URLs preserve special characters and reject traversal and absolute paths', () => {
  const dir = path.join(root, '包 #1');
  const file = 'webm/角 #2%A.webm';
  const url = resolvePackAssetUrl(dir, file);
  assert.equal(url, pathToFileURL(path.join(dir, file)).href);
  assert.match(url, /%20%232%25A/);
  assert.equal(new URL(url).hash, '');
  for (const bad of [null, 7, '', '  ', '.', '..', 'a/../../evil', '..\\out', 'C:other', 'C:\\secret',
    'webm/../clip.webm', 'webm/角 #2?A.webm', 'CON/video.webm', 'nested/lpt9.jpg', 'clips\\nul\\a.webp',
    '\\\\host\\folder', '/root/a', 'https://elsewhere', 'file:///tmp', 'bad\0file']) {
    assert.equal(resolvePackAssetUrl(dir, bad), null);
  }
});

test('asset dictionary covers idle, actions and sleep without bundled audio', () => {
  const urls = collectPackAssetUrls(root, pack);
  for (const key of ['webm/standby_a_blink.webm', 'webm/standby_c_07.webm', 'webm/bow.webm',
    'webm/sleep_start.webm', 'webm/sleep_loop.webm', 'webm/sleep_end.webm']) {
    assert.equal(urls[key], pathToFileURL(path.join(root, key)).href);
  }
  assert.ok(Object.keys(urls).every(key => /\.webm$/.test(key)));
  const bad = collectPackAssetUrls(root, { animations: { actions: { a: { file: '../bad' } } }, sfx: { a: '/abs' } });
  assert.equal(Object.keys(bad).length, 0);
});

function ipcFixture({ ai = { reply: ({ message }) => ({
  ok: true, text: message, emotion: 'poke', command: 'feed', file: 'clip.webm',
}) }, repoRoot = root } = {}) {
  const calls = [];
  const edgeChecks = [];
  const handlers = new Map();
  const evt = {};
  const config = structuredClone(defaults);
  config.ai.apiKey = 'secret-key';
  config.agentHook.token = 'secret-token';
  const record = (...args) => calls.push(args);
  const windowManager = {
    isPetFrame: sender => sender === evt, isPaused: () => false,
    getWindowBounds: () => ({ x: 3, y: 4, width: 320, height: 320 }),
    setPointerInteractive: record, setClickThroughLock: record, setPaused: record,
    moveBounds({ x, y, kind }) {
      record({ x, y, kind });
      return { bounds: { x, y }, displayId: 17, hitBottom: true };
    },
    resetPosition: () => ({ x: 0, y: 0 }),
    isClickThroughLocked: () => false,
  };
  const unregister = registerIpcBridge({
    config, repoRoot, windowManager,
    displays: { getAllWorkAreas: () => [], detectEdgePeek: (...args) => {
      edgeChecks.push(args);
      return { side: 'right' };
    } },
    tray: { rebuildMenu: record }, services: { ai },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: key => handlers.delete(key) },
  });
  const invoke = (key, ...args) => handlers.get(key)(evt, ...args);
  return { config, calls, invoke, handlers, unregister, edgeChecks };
}

test('bootstrap only accepts the pet frame, validates pack and redacts host secrets', async () => {
  const { invoke, handlers, config, unregister } = ipcFixture();
  for (const handler of handlers.values()) {
    assert.deepEqual(await handler({}), { ok: false, error: 'forbidden' });
  }
  const initial = await invoke('pet:get-bootstrap');
  const current = require('../pet-packs/femme-chibi-webm/pack.json');
  assert.equal(initial.packId, current.id);
  assert.equal(initial.isDevMode, false);
  assert.equal(initial.config.ai.hasApiKey, true);
  assert.equal('systemPrompt' in initial.config.ai, false);
  assert.equal('baseUrl' in initial.config.ai, false);
  assert.equal(initial.config.agentHook.hasToken, true);
  assert.equal('packDir' in initial, false);
  assert.doesNotMatch(JSON.stringify(initial), /secret-token|secret-key/);
  assert.equal(initial.fallbackPack, false);
  assert.deepEqual(initial.packManifest.animations, current.animations);
  assert.ok(Object.keys(initial.resolvedAssetUrls).every(file => /\.webm$/.test(file)));
  config.pet.activePack = '../config';
  const fallback = await invoke('pet:get-bootstrap');
  assert.equal(fallback.fallbackPack, true);
  assert.deepEqual(fallback.resolvedAssetUrls, {});
  assert.equal(fallback.packManifest.id, 'builtin-fallback');
  unregister();
  assert.equal(handlers.size, 0);
});

test('IPC checks argument count, booleans, movement, text and context before dispatch', async () => {
  const { invoke, calls, handlers, config, edgeChecks } = ipcFixture();
  for (const key of handlers.keys()) {
    const result = await invoke(key, null);
    assert.equal(result.ok, false, key);
    assert.ok(result.error);
    assert.equal((await invoke(key, true, true)).ok, false);
  }
  for (const key of ['pet:set-game-pause', 'pet:set-click-through', 'pet:set-interactive', 'pet:set-focus-state']) {
    for (const value of [1, 'false', {}, undefined]) assert.equal((await invoke(key, value)).ok, false);
  }
  for (const fields of [{ x: NaN }, { y: Infinity }, { x: '2' }, { width: 0 }, { height: 2.5 },
    { height: 9999 }, { width: '320' }, { width: 64 }, { height: 320 }, { width: undefined }, { extra: 1 },
    { kind: 'stay' }, { kind: 'Drag' }, { kind: 1 }, { kind: null }, { kind: ['follow'] }, { kind: 'drag', width: 320 },
    { kind: 'Push' }, { kind: 'push', displayId: 2 }, { kind: 'push', x: Infinity }, { kind: 'push', insets: {} }]) {
    assert.deepEqual(await invoke('pet:move-window', { x: 2, y: 1, ...fields }),
      { ok: false, error: 'invalid_arguments' });
  }
  for (const fields of [{ message: ' ' }, { message: true }, { message: 'x'.repeat(2001) }, { stage: 'D' },
    { context: null }, { context: [] }, { context: { event: {} } }, { context: { unlockedLoreIds: ['x'] } }]) {
    assert.equal((await invoke('service:ai-chat', { message: 'x', ...fields })).ok, false);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(edgeChecks, []);
  const moved = await invoke('pet:move-window', { x: -5.3, y: 0 });
  assert.equal(moved.hitBottom, true);
  assert.equal(moved.edgePeek.side, 'right');
  assert.deepEqual(calls.at(-1), [{ x: -5.3, y: 0, kind: undefined }]);
  assert.deepEqual(edgeChecks[0], [{ x: -5.3, y: 0 }, 26, { confineToCurrentDisplay: false, lockedDisplayId: 17 }]);
  config.pet.confineToCurrentDisplay = true;
  await invoke('pet:move-window', { x: 9, y: 1 });
  assert.deepEqual(edgeChecks[1][2], { confineToCurrentDisplay: true, lockedDisplayId: 17 });
  for (const kind of ['roam', 'toss', 'drag', 'follow', 'push']) {
    const request = { x: -161, y: 400, kind };
    assert.equal((await invoke('pet:move-window', request)).hitBottom, true);
    assert.deepEqual(calls.at(-1), [request]);
  }
  assert.equal((await invoke('pet:set-interactive', false)).ok, true);
  assert.equal((await invoke('pet:reset-position')).ok, true);
  assert.equal((await invoke('pet:set-game-pause', true)).ok, true);
  assert.equal((await invoke('service:query-media')).error, 'disabled');
  const chat = { message: '天气', stage: 'B', context: { event: 'chat', timeOfDay: 'lateNight' } };
  assert.deepEqual(await invoke('service:ai-chat', chat), { ok: true, text: '天气', emotion: 'neutral' });
});

test('only four finite nonnegative DIP margins cross either movement channel', async () => {
  const { invoke, calls, edgeChecks } = ipcFixture();
  const valid = { top: 181, bottom: 32, left: 51, right: 51 };
  for (const insets of [undefined, null, [], {}, { ...valid, extra: 1 }, { ...valid, top: NaN },
    { ...valid, right: '2' }, { ...valid, bottom: Infinity }, { ...valid, left: -1 }]) {
    assert.equal((await invoke('pet:set-visual-insets', insets)).error, 'invalid_arguments');
    assert.equal((await invoke('pet:move-window', { x: 5, y: 7, insets })).error, 'invalid_arguments');
  }
  assert.deepEqual(calls, []);
  assert.ok((await invoke('pet:set-visual-insets', valid)).bounds);
  await invoke('pet:move-window', { x: 5, y: 7, kind: 'drag', insets: valid });
  assert.deepEqual(edgeChecks.at(-1)[2].insets, valid);
  assert.equal((await invoke('pet:move-window', { x: 5, y: 7, kind: 'wall-crawl', insets: valid })).edgePeek, null);
});

test('main enforces focus across messages, cancels without stopping and forces stage A when disabled', async () => {
  let cancelled = 0;
  const replies = [];
  const { invoke, config } = ipcFixture({ ai: {
    reply: payload => { replies.push(payload); return { ok: true, text: 'hi', emotion: 'happy' }; },
    cancel: () => cancelled++, stop: () => assert.fail('cancel must preserve memory'),
  } });
  const chat = { message: 'hi', stage: 'C', context: { focusMode: false } };
  config.features.intoxicationSystem = false;
  assert.deepEqual(await invoke('service:ai-chat', chat), { ok: true, text: 'hi', emotion: 'happy' });
  assert.deepEqual(replies, [{ ...chat, stage: 'A' }]);
  for (let i = 0; i < 2; ++i) assert.deepEqual(await invoke('pet:set-focus-state', true), { ok: true });
  assert.equal(cancelled, 1);
  assert.deepEqual(await invoke('service:ai-chat', chat), { ok: false, reason: 'focused' });
  assert.deepEqual(await invoke('service:ai-chat', { message: 'more' }), { ok: false, reason: 'focused' });
  assert.equal(replies.length, 1);
  assert.deepEqual(await invoke('pet:set-focus-state', false), { ok: true });
  assert.deepEqual(await invoke('service:ai-chat', { ...chat, context: { focusMode: true } }),
    { ok: false, reason: 'focused' });
  assert.equal(cancelled, 2);
  config.features.intoxicationSystem = true;
  assert.deepEqual(await invoke('service:ai-chat', chat), { ok: true, text: 'hi', emotion: 'happy' });
  assert.deepEqual(replies, [{ ...chat, stage: 'A' }, chat]);
  assert.deepEqual(await invoke('service:cancel-chat'), { ok: true });
  assert.equal(cancelled, 3);
});

test('独立气泡页面只加载本地脚本和样式，预加载层不泄露原始事件或通用 IPC', async () => {
  const html = read('src/bubble/index.html');
  assert.match(html, /default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none';/);
  assert.doesNotMatch(read('src/bubble/bubble-app.js'), /innerHTML|insertAdjacentHTML|setInterval|requestAnimationFrame/);
  const ipcRenderer = new EventEmitter();
  const sent = [];
  ipcRenderer.invoke = async (channel, value) => sent.push([channel, structuredClone(value)]);
  let bridge;
  const contextBridge = { exposeInMainWorld(name, api) { assert.equal(name, 'bubbleBridge'); bridge = api; } };
  vm.runInNewContext(read('src/preload/bubble-preload.js'), { require: () => ({ contextBridge, ipcRenderer }) });
  assert.deepEqual(Object.keys(bridge).sort(), ['done', 'hover', 'measure', 'onLayout', 'onState']);
  for (const [method, channel] of [['onState', 'bubble:state'], ['onLayout', 'bubble:layout']]) {
    const received = [];
    const off = bridge[method]((...args) => received.push(args));
    ipcRenderer.emit(channel, { sender: 'private' }, { id: 5 });
    off();
    ipcRenderer.emit(channel, {}, { id: 6 });
    assert.deepEqual(received, [[{ id: 5 }]]);
  }
  await bridge.measure(5, 90);
  await bridge.hover(5, true);
  await bridge.done(5);
  assert.deepEqual(sent, [
    ['bubble:measure', { id: 5, height: 90 }], ['bubble:hover', { id: 5, hovered: true }], ['bubble:done', 5],
  ]);
});

test('sandbox preload exposes narrow commands and subscriptions release only their listener', async () => {
  const ipcRenderer = new EventEmitter();
  const sent = [];
  ipcRenderer.invoke = async (channel, ...args) => { sent.push([channel, ...args]); return channel; };
  let bridge;
  const contextBridge = { exposeInMainWorld: (_, api) => { bridge = api; } };
  vm.runInNewContext(read('src/preload/preload.js'), { require: () => ({ contextBridge, ipcRenderer }) });
  assert.equal(await bridge.openSettings(), 'pet:open-settings');
  assert.equal(await bridge.openSettings({ tab: 'ai' }), 'pet:open-ai-settings');
  assert.equal(await bridge.openSettings({ tab: 'unsafe' }), 'pet:open-settings');
  const bar = [];
  const offChat = bridge.onChatAction((...args) => bar.push(args));
  ipcRenderer.emit('pet:chat-action', { sender: 'private' }, { action: 'close' });
  offChat();
  ipcRenderer.emit('pet:chat-action', {}, { action: 'cancel' });
  assert.deepEqual(bar, [[{ action: 'close' }]]);
  assert.equal(await bridge.resetPosition(), 'pet:reset-position');
  assert.equal(await bridge.setGamePause(true), 'pet:set-game-pause');
  assert.equal(await bridge.setInteractive(false), 'pet:set-interactive');
  await bridge.setFocusState(false);
  assert.deepEqual(sent.at(-1), ['pet:set-focus-state', false]);
  await bridge.updateCoaster({ remainingSec: 0 });
  assert.deepEqual(sent.at(-1), ['pet:update-coaster', { remainingSec: 0 }]);
  const solids = [];
  const offSolid = bridge.onCoasterSolid((...args) => solids.push(args));
  const packet = { solid: { x: -70, y: 4, width: 80, height: 30 }, seq: 2 };
  ipcRenderer.emit('pet:coaster-solid', { sender: 'private' }, packet);
  offSolid();
  ipcRenderer.emit('pet:coaster-solid', { sender: 'private' }, { solid: null, seq: 3 });
  assert.deepEqual(solids, [[packet]]);
  assert.equal(bridge.invoke, undefined);
  const messages = [];
  const off = bridge.onPauseState(data => messages.push(data));
  const also = [];
  const offOther = bridge.onPauseState(data => also.push(data));
  ipcRenderer.emit('pet:pause-state', { sender: 'private' }, { paused: true });
  assert.deepEqual(messages, [{ paused: true }]);
  off();
  ipcRenderer.emit('pet:pause-state', { sender: 'private' }, { paused: false });
  assert.deepEqual(messages, [{ paused: true }]);
  assert.deepEqual(also, [{ paused: true }, { paused: false }]);
  offOther();
  for (const [name, fn] of Object.entries(bridge)) {
    if (!name.startsWith('on')) continue;
    const unsubscribe = fn(() => {});
    assert.equal(typeof unsubscribe, 'function');
    assert.equal(unsubscribe(), undefined);
  }
  assert.deepEqual(ipcRenderer.eventNames(), []);
});

test('tray bitmap contains opaque and transparent pixels, menus follow implemented flags', () => {
  const pixels = buildFallbackTrayBitmap();
  assert.equal(pixels.length, 16 * 16 * 4);
  const alpha = pixels.filter((_, index) => index % 4 === 3);
  assert.ok(alpha.includes(0) && alpha.includes(255));
  let menu;
  class Tray extends EventEmitter {
    setContextMenu(value) { menu = value; }
    setToolTip() {}
    destroy() {}
  }
  const features = {};
  const actions = [];
  const tray = createTrayManager({
    repoRoot: path.join(root, 'tests'), config: { pet: {}, features },
    onAction: action => actions.push(action),
    electron: { Tray, Menu: { buildFromTemplate: items => items },
      nativeImage: { createFromBitmap: (bitmap, size) => {
        assert.deepEqual(size, { width: 16, height: 16 });
        assert.deepEqual(bitmap, pixels);
        return {};
      } } },
    windowManager: { isPaused: () => false, isGamePaused: () => false, isClickThroughLocked: () => false },
  });
  assert.doesNotMatch(JSON.stringify(menu), /快速互动|醉意|听歌|跟随|音效/);
  Object.assign(features, defaults.features);
  tray.rebuildMenu();
  assert.match(JSON.stringify(menu), /自由漫游.*温柔跟随鼠标.*原地待着.*请她喝一杯.*专注.*睡觉.*天气/);
  assert.match(JSON.stringify(menu), /听歌联动.*查询正在播放/);
  assert.doesNotMatch(JSON.stringify(menu), /语音|切换醉意|切换角色包|动作轨迹|角标/);
  menu.find(item => item.label === '🔈 声音开关').click();
  assert.deepEqual(actions, ['toggleMute']);
  features.sfxAudio = false;
  tray.rebuildMenu();
  assert.doesNotMatch(JSON.stringify(menu), /声音开关/);
  tray.dispose();
});

// Small DOM/clock doubles exercise the actual renderer modules without Electron, codecs or sleeps.
function installDom(t) {
  let alpha = 255;
  const tasks = new Map();
  const frames = new Map();
  const nodes = new Map();
  const text = [];
  const context = new Proxy({
    fillText: value => text.push(value),
    getImageData: () => ({ data: [0, 0, 0, alpha] }),
  }, { get: (obj, key) => obj[key] ?? (() => {}) });
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.style = { setProperty(key, value) { this[key] = value; } };
      this.dataset = {};
      this.children = [];
      this.sources = [];
      this.playCount = 0;
      const classes = new Set();
      this.classList = {
        contains: key => classes.has(key), add: key => classes.add(key),
        remove: (...keys) => keys.forEach(key => classes.delete(key)),
        toggle: (key, on) => on ? classes.add(key) : classes.delete(key),
      };
    }
    getContext() { return context; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 320 }; }
    set src(url) { this.sources.push(url); }
    set innerHTML(_) { throw new Error('unsafe HTML insertion'); }
    async play() { this.playCount++; this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute() {}
    load() {}
    focus() {}
    closest() { return null; }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      for (const node of nodes) { node.remove(); node.parentNode = this; }
      this.children = nodes;
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
      this.parentNode = null;
    }
    appendChild(node) { this.children.push(node); }
  }
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, new Element(id));
    return nodes.get(id);
  };
  for (const id of ['drink-menu', 'ctx-menu', 'bubble', 'action-debug-badge']) byId(id).classList.add('hidden');
  const globals = {
    document: {
      documentElement: new Element('html'), createElement: tag => new Element(tag),
      getElementById: byId, elementFromPoint: () => null,
    },
    window: Object.assign(new EventTarget(), { innerWidth: 320, innerHeight: 320, screenX: 0, screenY: 0 }),
    requestAnimationFrame: fn => { frames.set(fn, fn); return fn; },
    cancelAnimationFrame: id => frames.delete(id),
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => {
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    });
  }
  for (const kind of ['Timeout', 'Interval']) {
    t.mock.method(globalThis, 'set' + kind, (fn, ms) => {
      const task = { fn, ms, kind };
      tasks.set(task, task);
      return task;
    });
    t.mock.method(globalThis, 'clear' + kind, id => tasks.delete(id));
  }
  function fire(ms) {
    const task = [...tasks.keys()].find(task => task.ms === ms);
    assert.ok(task, 'expected timer ' + ms);
    if (task.kind === 'Timeout') tasks.delete(task);
    task.fn();
  }
  return { byId, text, tasks, frames, fire, setAlpha: value => { alpha = value; } };
}

test('WebM swaps ignore stale events, missing clips never set empty src and pause defers completion', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, fire } = installDom(t);
  const container = byId('stage-container');
  const resolvedAssetUrls = { a: 'file:///a', b: 'file:///b' };
  const renderer = createPetRenderer({ container, resolvedAssetUrls });
  const [first, second, canvas] = container.children;
  const ended = [];
  const play = file => renderer.play({ file, loop: false, onEnded: () => ended.push(file) });
  play('missing');
  assert.equal(renderer.getActiveMediaElement(), canvas);
  assert.deepEqual(first.sources, []);
  const staleTimer = [...tasks.keys()][0].fn;
  play('a');
  assert.deepEqual([...tasks.keys()].map(task => task.ms), [8000]);
  staleTimer();
  const stale = [first.oncanplay, first.onerror, first.onended];
  first.oncanplay();
  assert.equal(tasks.size, 0);
  assert.equal(first.playCount, 1);
  assert.equal(renderer.getActiveMediaElement(), first);
  play('b');
  renderer.pause();
  second.oncanplay();
  assert.equal(second.playCount, 0);
  renderer.resume();
  assert.equal(second.playCount, 1);
  stale.forEach(callback => callback());
  assert.equal(renderer.getActiveMediaElement(), second);
  assert.deepEqual(ended, []);
  second.onerror();
  assert.equal(renderer.getActiveMediaElement(), canvas);
  renderer.pause();
  assert.equal(tasks.size, 0);
  renderer.resume();
  fire([...tasks.keys()][0].ms);
  assert.deepEqual(ended, ['b']);
  play('a');
  first.oncanplay();
  const finish = first.onended;
  finish();
  finish();
  assert.deepEqual(ended, ['b', 'a']);
  play('missing');
  const disposedTimer = [...tasks.keys()][0].fn;
  renderer.dispose();
  disposedTimer();
  stale.forEach(callback => callback());
  assert.deepEqual(ended, ['b', 'a']);
  assert.equal(tasks.size, 0);
  assert.equal(container.children.length, 0);
  assert.ok([...first.sources, ...second.sources].every(url => Object.values(resolvedAssetUrls).includes(url)));
});

test('云团在 F06触发一次峰值，主视频换槽和加载定时器互不干扰', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, fire } = installDom(t);
  const container = byId('stage');
  const renderer = createPetRenderer({ container, resolvedAssetUrls: { a: 'a', b: 'b', puff: 'cloud' } });
  const [first, second, canvas, overlay] = container.children;
  assert.equal(canvas.tag, 'canvas');
  assert.equal(overlay.className, 'vfx-overlay');
  assert.deepEqual([overlay.muted, overlay.playsInline, overlay.preload], [true, true, 'auto']);
  assert.deepEqual([overlay.style.opacity, overlay.style.display, overlay.sources, tasks.size], ['0', 'none', [], 0]);
  const events = [];
  renderer.play({ file: 'a' });
  first.oncanplay();
  assert.equal(renderer.playOverlay('puff', {
    onPeak: () => events.push('peak'), onEnded: () => events.push('end'),
  }), true);
  assert.equal(overlay.loop, false);
  assert.deepEqual(overlay.sources, ['cloud']);
  overlay.oncanplay();
  assert.deepEqual([overlay.style.opacity, overlay.style.display, overlay.playCount], ['1', '', 1]);
  assert.equal(renderer.getActiveMediaElement(), first);
  assert.equal(first.paused, false);
  renderer.play({ file: 'b' });
  assert.deepEqual([...tasks.values()].map(task => task.ms), [245, 8000]);
  assert.deepEqual(events, []);
  fire(245);
  assert.deepEqual(events, ['peak']);
  second.oncanplay();
  const end = overlay.onended;
  end();
  end();
  assert.deepEqual(events, ['peak', 'end']);
  assert.deepEqual([overlay.style.opacity, overlay.style.display], ['0', 'none']);
  assert.equal(renderer.getActiveMediaElement(), second);
  assert.equal(second.paused, false);
  assert.equal(tasks.size, 0);
  renderer.dispose();
});

test('贴边预对齐移窗期间反向锁住旧视频槽并在切帧时自动清零（烟雾全程 0 偏移不撞窗框）', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId } = installDom(t);
  const container = byId('stage');
  const props = {};
  const renderer = createPetRenderer({ container, resolvedAssetUrls: { a: 'a', b: 'b', puff: 'p' } });
  const [first, second] = container.children;
  first.style.setProperty = (k, v) => { props[k] = v; };
  renderer.play({ file: 'a' });
  first.oncanplay();
  renderer.compensatePrealignShift(-33, 0);
  assert.equal(props['--prealign-x'], undefined);
  renderer.beginPrealignHold();
  renderer.compensatePrealignShift(-33, 4);
  assert.deepEqual([props['--prealign-x'], props['--prealign-y']], ['33px', '-4px']);
  renderer.play({ file: 'b' });
  second.oncanplay();
  assert.deepEqual([props['--prealign-x'], props['--prealign-y']], ['0px', '0px']);
  const slideProps = {};
  second.style.setProperty = (k, v) => { slideProps[k] = v; };
  renderer.armEdgeSlideIn('right', 520);
  assert.equal(slideProps['--edge-slide-x'], '100%');
  renderer.clearEdgeSlide();
  assert.equal(slideProps['--edge-slide-x'], '0%');
  renderer.playEdgeRetreat('left');
  assert.equal(slideProps['--edge-slide-x'], '-100%');
  renderer.dispose();
});

test('云团暂停时可完成加载，恢复后续算峰值，销毁清空媒体和过期回调', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, fire } = installDom(t);
  const container = byId('stage');
  let time = 0, peaks = 0;
  const renderer = createPetRenderer({ container, resolvedAssetUrls: { puff: 'p' }, now: () => time });
  const overlay = container.children[3];
  const play = () => renderer.playOverlay('puff', { onPeak: () => peaks++ });
  play();
  renderer.pause();
  overlay.oncanplay();
  assert.equal(overlay.playCount, 0);
  assert.equal(tasks.size, 0);
  renderer.resume();
  assert.equal(overlay.playCount, 1);
  time += 70;
  renderer.pause();
  assert.equal(overlay.paused, true);
  assert.equal(tasks.size, 0);
  time += 5000;
  renderer.resume();
  assert.equal(overlay.playCount, 2);
  fire(175);
  overlay.onended();
  assert.equal(peaks, 1);
  play();
  overlay.oncanplay();
  const stale = [overlay.onerror, overlay.onended, [...tasks.keys()][0].fn];
  const release = [];
  overlay.removeAttribute = name => release.push(name);
  overlay.load = () => release.push('load');
  renderer.dispose();
  stale.forEach(fn => fn());
  assert.deepEqual(release, ['src', 'load']);
  assert.equal(overlay.paused, true);
  assert.equal(overlay.onended, null);
  assert.equal(peaks, 1);
  assert.equal(tasks.size, 0);
  assert.equal(container.children.length, 0);
});

test('云团被替换时丢弃旧请求，解码失败、提前结束、超时或缺资源均按序兜底', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, fire } = installDom(t);
  const container = byId('stage');
  const options = { container, resolvedAssetUrls: { puff: 'p' } };
  const renderer = createPetRenderer(options);
  const overlay = container.children[3];
  const events = [];
  const callbacks = { onPeak: () => events.push('peak'), onEnded: () => events.push('end') };
  renderer.playOverlay('puff', { onPeak: assert.fail, onEnded: assert.fail });
  const stale = [overlay.oncanplay, overlay.onended, overlay.onerror, [...tasks.keys()][0].fn];
  for (const trigger of ['error', 'ended', 'timeout', 'missing', 'rejected']) {
    events.length = 0;
    renderer.playOverlay(trigger === 'missing' ? 'missing' : 'puff', callbacks);
    stale.forEach(fn => fn());
    if (trigger === 'error') overlay.onerror();
    if (trigger === 'ended') { overlay.oncanplay(); overlay.onended(); }
    if (trigger === 'timeout') fire(2000);
    if (trigger === 'rejected') {
      overlay.play = () => Promise.reject(new Error('无法播放'));
      overlay.oncanplay();
      await Promise.resolve();
    }
    assert.deepEqual(events, ['peak', 'end'], trigger);
    assert.equal(overlay.style.display, 'none');
    assert.equal(tasks.size, 0);
  }
  renderer.dispose();
  for (const instance of [renderer, createPetRenderer({ ...options, fallbackPack: true }),
    createPetRenderer({ ...options, packManifest: { rendererType: 'sprite-sheet' } })]) {
    events.length = 0;
    assert.equal(instance.playOverlay('puff', callbacks), false);
    assert.deepEqual(events, ['peak', 'end']);
    assert.equal(tasks.size, 0);
    instance.dispose();
  }
});

test('挂件等解码后独立起雾，暂停冻结峰值，播满循环再收场', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, fire } = installDom(t);
  let time = 0, finished = 0;
  const container = byId('stage');
  const renderer = createPetRenderer({ container, now: () => time, resolvedAssetUrls: { prop: 'prop', puff: 'puff' } });
  t.after(renderer.dispose);
  const [, , , main, wrap] = container.children;
  const [prop, puff] = wrap.children;
  renderer.showSideProp({ file: 'prop', puffFile: 'puff', loops: 2, side: 'left', onEnded: () => finished++ });
  assert.match(wrap.className, /side-left/);
  prop.oncanplay();
  puff.oncanplay();
  assert.deepEqual([prop.style.opacity, puff.style.opacity, main.style.opacity], ['0', '1', '0']);
  time = 80;
  renderer.pause();
  assert.equal(tasks.size, 0);
  time = 500;
  renderer.resume();
  fire(165);
  assert.equal(prop.style.opacity, '1');
  puff.onended();
  prop.onended();
  assert.equal(prop.playCount, 2);
  renderer.pause();
  assert.equal(prop.paused, true);
  renderer.resume();
  assert.equal(prop.paused, false);
  const stale = prop.onended;
  prop.onended();
  puff.oncanplay();
  assert.equal(prop.style.opacity, '1');
  fire(245);
  assert.equal(prop.style.opacity, '0');
  puff.onended();
  assert.equal(finished, 1);
  renderer.showSideProp({ file: 'prop', puffFile: 'puff' });
  prop.oncanplay();
  puff.oncanplay();
  const late = puff.onended;
  renderer.hideSideProp({ immediate: true });
  stale();
  late();
  assert.equal(prop.style.opacity, '0');
  assert.equal(tasks.size, 0);
  assert.ok(prop.paused && puff.paused);
});

test('黑影挂件独立重组和解体，画布不可用时自动转用小云团', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, frames, tasks, fire } = installDom(t);
  let time = 0;
  const container = byId('stage');
  const renderer = createPetRenderer({ container, now: () => time, resolvedAssetUrls: { prop: 'prop', puff: 'p' } });
  const wrap = container.children.at(-1);
  const [video, puff] = wrap.children;
  const show = () => {
    renderer.showSideProp({ file: 'prop', transition: 'shatter', puffFile: 'puff', loops: 1 });
    video.oncanplay();
  };
  function advance() {
    const [fn] = frames.keys();
    frames.delete(fn);
    fn(time += 450);
  }
  show();
  assert.ok(wrap.classList.contains('shatter-active'));
  assert.equal(container.classList.contains('shatter-active'), false);
  renderer.pause();
  assert.equal(frames.size, 0);
  renderer.resume();
  advance();
  assert.equal(video.style.opacity, '1');
  video.onended();
  advance();
  assert.equal(video.style.opacity, '0');
  assert.equal(wrap.classList.contains('shatter-active'), false);
  const create = document.createElement;
  document.createElement = tag => Object.assign(create(tag), { getContext: () => null });
  show();
  puff.oncanplay();
  fire(245);
  assert.equal(video.style.opacity, '1');
  video.onended();
  puff.oncanplay();
  fire(245);
  assert.equal(video.style.opacity, '0');
  renderer.dispose();
  assert.equal(tasks.size + frames.size, 0);
});

test('云团遮挡期间可预解码备用槽，峰值时直接切到已就绪视频', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks } = installDom(t);
  const container = byId('stage');
  const renderer = createPetRenderer({ container, resolvedAssetUrls: { a: 'a', b: 'b' } });
  t.after(renderer.dispose);
  const [a, b] = container.children;
  renderer.play({ file: 'a' });
  a.oncanplay();
  renderer.prepare('b');
  b.readyState = 3;
  assert.equal(renderer.getActiveMediaElement(), a);
  renderer.play({ file: 'b' });
  assert.equal(renderer.getActiveMediaElement(), b);
  assert.deepEqual(b.sources, ['b']);
  assert.equal(tasks.size, 0);
});

test('视频切槽等待 requestVideoFrameCallback 原子翻转并延后预解码，抢占不覆盖可见帧', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, frames } = installDom(t);
  const container = byId('stage');
  const renderer = createPetRenderer({ container, resolvedAssetUrls: { a: 'a', b: 'b', c: 'c', d: 'd' } });
  t.after(renderer.dispose);
  const [a, b] = container.children;
  for (const slot of [a, b]) {
    slot.vfc = new Map();
    let seq = 0;
    slot.requestVideoFrameCallback = fn => { const id = ++seq; slot.vfc.set(id, fn); return id; };
    slot.cancelVideoFrameCallback = id => slot.vfc.delete(id);
  }
  renderer.play({ file: 'a' });
  a.oncanplay();
  assert.equal(a.style.opacity, '1');
  renderer.play({ file: 'b', preload: 'c' });
  b.oncanplay();
  // Before Frame 0 of b is presented, a stays solidly visible on top and is NOT overwritten by preload.
  assert.deepEqual([a.style.opacity, a.style.zIndex, b.style.opacity, b.style.zIndex], ['1', '2', '0.001', '1']);
  assert.deepEqual(a.sources, ['a']);
  assert.equal(b.vfc.size, 1);
  // Preempting before rVFC keeps a visible and reuses b instead of clobbering a.
  renderer.play({ file: 'd', preload: 'c' });
  assert.equal(b.vfc.size, 0);
  assert.equal(a.style.opacity, '1');
  assert.deepEqual(a.sources, ['a']);
  assert.deepEqual(b.sources, ['b', 'd']);
  b.oncanplay();
  assert.equal(b.vfc.size, 1);
  const [, cb] = [...b.vfc.entries()][0];
  b.vfc.clear();
  cb();
  // Atomic swap on rVFC: b becomes visible on top, a hides, preload waits 1 raf before touching a.
  assert.deepEqual([b.style.opacity, b.style.zIndex, a.style.opacity, a.style.zIndex], ['1', '2', '0', '1']);
  assert.deepEqual(a.sources, ['a']);
  assert.equal(frames.size, 1);
  const [rafCb] = frames.keys();
  frames.delete(rafCb);
  rafCb();
  assert.deepEqual(a.sources, ['a', 'c']);
  assert.equal(tasks.size, 0);
});

test('P1-08 resume waits for the replacement slot and never replays a superseded or ended video', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, fire, text } = installDom(t);
  const container = byId('stage');
  const ready = [];
  const renderer = createPetRenderer({
    container, resolvedAssetUrls: { a: 'a', b: 'b' }, now: () => 0,
    onMediaChanged: () => ready.push(renderer.getActiveMediaElement()),
  });
  const [a, b] = container.children;
  let count = 0;
  renderer.play({ file: 'a', loop: false, onEnded: () => {
    count++;
    renderer.play({ file: 'b', loop: false, onEnded: () => count++ });
  } });
  a.oncanplay();
  const staleEnd = a.onended;
  staleEnd();
  renderer.pause();
  renderer.resume();
  assert.equal(count, 1);
  assert.deepEqual([a.playCount, b.playCount], [1, 0]);
  assert.deepEqual(b.sources, ['b']);
  assert.deepEqual([...tasks.keys()].map(task => task.ms), [8000]);
  b.oncanplay();
  staleEnd();
  assert.deepEqual(ready, [a, b]);
  assert.equal(tasks.size, 0);
  const labels = text.length;
  renderer.setStageLabel('C');
  assert.equal(text.length, labels);
  renderer.pause();
  const finish = b.onended;
  finish();
  renderer.resume();
  assert.equal(b.playCount, 1);
  fire(0);
  finish();
  renderer.pause();
  renderer.resume();
  assert.equal(count, 2);
  assert.equal(b.playCount, 1);
  renderer.play({ file: 'a' });
  a.oncanplay();
  renderer.play({ file: 'b' });
  renderer.pause();
  renderer.resume();
  assert.deepEqual([a.playCount, b.playCount], [2, 1]);
  b.oncanplay();
  assert.deepEqual([a.playCount, b.playCount], [2, 2]);
  renderer.dispose();
});

test('P1-08 EOF before a queued ended event cannot restart the video on resume', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks } = installDom(t);
  const container = byId('stage');
  let count = 0;
  const renderer = createPetRenderer({ container, resolvedAssetUrls: { a: 'a' } });
  renderer.play({ file: 'a', loop: false, onEnded: () => count++ });
  const [video] = container.children;
  video.oncanplay();
  const queuedEnd = video.onended;
  video.ended = true;
  renderer.pause();
  renderer.resume();
  assert.equal(video.playCount, 1);
  assert.equal(count, 1);
  queuedEnd();
  assert.equal(count, 1);
  assert.equal(tasks.size, 0);
  renderer.dispose();
});

test('P1-08 a late rejection from play before pause cannot fail the resumed attempt', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, fire } = installDom(t);
  const container = byId('stage');
  const renderer = createPetRenderer({ container, resolvedAssetUrls: { a: 'a' } });
  const [video, , canvas] = container.children;
  const attempts = [];
  let ended = 0;
  video.play = () => {
    const attempt = Promise.withResolvers();
    attempts.push(attempt);
    return attempt.promise;
  };
  renderer.play({ file: 'a', loop: false, onEnded: () => ended++ });
  video.oncanplay();
  renderer.pause();
  renderer.resume();
  assert.equal(attempts.length, 2);
  attempts[0].reject(new Error('interrupted by pause'));
  await Promise.resolve();
  assert.equal(renderer.getActiveMediaElement(), video);
  assert.equal(tasks.size, 0);
  attempts[1].reject(new Error('decoder failed'));
  await Promise.resolve();
  assert.equal(renderer.getActiveMediaElement(), canvas);
  fire(1200);
  assert.equal(ended, 1);
  renderer.dispose();
});

test('P1-08 a stalled load consumes only unpaused time, then completes on the canvas exactly once', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, text, fire } = installDom(t);
  const container = byId('stage');
  let now = 0, ended = 0, swapped = 0;
  const renderer = createPetRenderer({ container, resolvedAssetUrls: { a: 'a', b: 'b' },
    now: () => now, loadTimeoutMs: 100, onMediaChanged: () => swapped++ });
  const [a, b, canvas] = container.children;
  renderer.play({ file: 'a' });
  a.oncanplay();
  renderer.play({ file: 'b', label: 'test', loop: false, onEnded: () => ended++ });
  const late = [b.oncanplay, b.onerror, b.onended, [...tasks.keys()][0].fn];
  now = 37;
  renderer.pause();
  assert.equal(tasks.size, 0);
  now += 60_000;
  renderer.resume();
  late[3]();
  assert.equal(renderer.getActiveMediaElement(), a);
  assert.equal(a.playCount, 1);
  fire(63);
  assert.equal(renderer.getActiveMediaElement(), canvas);
  assert.equal(a.style.opacity, '0');
  assert.equal(b.playCount, 0);
  const fallback = [...tasks.keys()][0];
  assert.equal(fallback.ms, 1200);
  renderer.setStageLabel('B');
  assert.match(text.at(-2), /\[B\]/);
  assert.match(text.at(-1), /test/);
  late.forEach(fn => fn());
  assert.equal(swapped, 2);
  assert.deepEqual([...tasks.keys()], [fallback]);
  assert.equal(ended, 0);
  now += 220;
  renderer.pause();
  now += 30_000;
  renderer.resume();
  fallback.fn();
  assert.equal(ended, 0);
  fire(980);
  late.forEach(fn => fn());
  assert.equal(ended, 1);
  assert.equal(tasks.size, 0);
  assert.equal(renderer.getActiveMediaElement(), canvas);
  renderer.dispose();
});

test('renderer construction rejects a null or throwing context without touching existing children', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, frames } = installDom(t);
  const container = byId('stage');
  const existing = byId('existing');
  container.replaceChildren(existing);
  const create = document.createElement;
  for (const fail of [() => null, () => { throw new Error('context error'); }]) {
    const tags = [];
    document.createElement = tag => {
      tags.push(tag);
      return Object.assign(create(tag), { getContext: fail });
    };
    assert.throws(() => createPetRenderer({ container }), /画布|context error/);
    assert.deepEqual(tags, ['canvas']);
    assert.deepEqual(container.children, [existing]);
    assert.equal(tasks.size + frames.size, 0);
  }
});

test('disposal removes only owned nodes after a detached renderer moves into the live stage', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId } = installDom(t);
  const live = byId('stage'), detached = byId('replacement');
  const oldRenderer = createPetRenderer({ container: live });
  const next = createPetRenderer({ container: detached, packManifest: { rendererType: 'sprite-sheet' } });
  const [canvas] = detached.children;
  canvas.getContext = () => assert.fail('fallback should reuse the initialized context');
  live.replaceChildren(...detached.children);
  oldRenderer.dispose();
  next.play({ file: 'missing.png' });
  next.setStageLabel('B');
  assert.deepEqual(live.children, [canvas]);
  assert.equal(detached.children.length, 0);
  next.dispose();
  assert.deepEqual(live.children, []);
});

test('SpriteSheet waits for assets, Live2D shows a notice and both cancel superseded one-shots', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId, tasks, text } = installDom(t);
  for (const rendererType of ['sprite-sheet', 'live2d']) {
    let count = 0;
    const renderer = createPetRenderer({ container: byId('stage'), packManifest: { rendererType } });
    assert.equal(renderer.type, rendererType);
    assert.equal(text.at(-1), rendererType === 'sprite-sheet' ? '等待 SpriteSheet 素材' : 'Live2D · M2 尚未接入');
    renderer.play({ loop: false, onEnded: () => count++ });
    const timer = [...tasks.keys()][0];
    renderer.play({ loop: true });
    timer.fn();
    renderer.pause();
    renderer.play({ loop: false, onEnded: () => count++ });
    assert.equal(tasks.size, 0);
    renderer.resume();
    assert.equal(tasks.size, 1);
    renderer.dispose();
    assert.equal(tasks.size, 0);
    assert.equal(count, 0);
  }
});

test('audio accepts only dictionary entries and stops on pause or mute', async t => {
  const { createAudioSfx } = await import('../src/renderer/core/audio-sfx.js');
  const played = installAudio(t);
  const audio = createAudioSfx({ config: defaults, resolvedAssetUrls: { bell: 'file:///bell%23.wav' } });
  audio.play('../outside');
  audio.play('toString');
  audio.play('bell');
  assert.equal(played.length, 1);
  assert.equal(played[0].url, 'file:///bell%23.wav');
  audio.setPaused(true);
  assert.ok(played[0].paused);
  audio.setPaused(false);
  audio.play('bell', { minGapMs: 0 });
  assert.ok(audio.toggleMute());
  assert.ok(played[1].paused);
  audio.dispose();
});

test('drink menu treats pack text literally, obeys disabled features and removes listeners', async t => {
  const { createUiOverlays } = await import('../src/renderer/core/ui-overlays.js');
  const { createEventBus } = await import('../src/renderer/core/event-bus.js');
  const { byId, tasks } = installDom(t);
  const bus = createEventBus();
  const name = '<img src=x onerror=alert(1)>';
  const selected = [];
  const ui = createUiOverlays({
    config: { features: { drinkFeedBar: true, intoxicationSystem: false } },
    packManifest: { drinks: [{ id: 'custom', name, delta: 1 }] },
    stateMachine: { feedDrink: id => selected.push(id), getState: () => ({}) },
    bus,
  });
  ui.openDrinkMenu();
  const [button] = byId('drink-list').children;
  assert.equal(button.children.length, 1);
  assert.equal(button.children[0].textContent, name);
  assert.ok(byId('intox-bar-wrap').classList.contains('hidden'));
  button.onclick();
  assert.deepEqual(selected, ['custom']);
  ui.openContextMenu();
  const [header, ...buttons] = byId('ctx-menu').children;
  assert.equal(header.textContent, '万魔殿 · 吧台');
  assert.deepEqual(buttons.map(button => button.children[0].textContent),
    ['🍸 请她喝一杯', '💬 和她聊聊']);
  ui.dispose();
  bus.emit('bubble:show', { text: 'late' });
  assert.equal(tasks.size, 0);
});

let appInstance = 0;
const flush = () => new Promise(resolve => setImmediate(resolve));
async function mountApp(t, { initial = {}, cursor = { x: 100, y: 100 }, roamStyle, earlySolids = [] } = {}) {
  const dom = installDom(t);
  const handlers = new Map();
  const subscribe = key => fn => { handlers.set(key, fn); return () => handlers.delete(key); };
  const interactive = [], moves = [], queries = [], focus = [], chats = [];
  let coasterState, chatState;
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  let bounds = initial.bounds ?? { x: 0, y: 0, width: 320, height: 320 };
  const config = structuredClone(defaults);
  config.physics.motionMode = roamStyle ? 'roam' : 'stay';
  if (roamStyle) config.physics.roamStyle = roamStyle;
  const stage = dom.byId('stage-wrap');
  stage.ownerDocument = { ...document, defaultView: window };
  // Node's EventTarget does not bubble pointer events from the stage.
  stage.contains = target => target === window;
  window.petBridge = {
    openSettings: async () => {},
    onChatAction: subscribe('chat'),
    showChat: async state => { chatState = state; return { ok: true }; },
    closeChat: async () => { chatState = null; },
    sendAiChat: async payload => {
      chats.push(structuredClone(payload));
      return { ok: true, text: '收到' };
    },
    getBootstrap: async () => {
      for (const packet of earlySolids) handlers.get('solid')(packet);
      return { config, packManifest: pack, bounds, displays: [], resolvedAssetUrls: {}, ...initial };
    },
    getCursorAndDisplays: async () => {
      queries.push(bounds);
      return { cursor: { ...cursor }, bounds };
    },
    moveWindow: async pos => {
      moves.push(pos);
      bounds = { ...bounds, x: pos.x, y: pos.y };
      window.screenX = pos.x;
      window.screenY = pos.y;
      return { bounds };
    },
    setFocusState: async active => focus.push(active),
    updateCoaster: async data => { coasterState = structuredClone(data); },
    onCoasterSolid: subscribe('solid'),
    setInteractive: async value => interactive.push(value),
    onPauseState: subscribe('pause'), onCommand: subscribe('command'), onWeather: subscribe('weather'),
    onMedia: subscribe('media'), onConfigUpdated: subscribe('config'),
    onSysmonAlert: subscribe('sysmon'), onAgentEvent: subscribe('agent'),
  };
  await import(`../src/renderer/core/app.js?instance=${++appInstance}`);
  await flush();
  function pointer(type, x, extra = {}, target = window) {
    target.dispatchEvent(Object.assign(new Event(type), {
      pointerId: 7, button: 0, buttons: type === 'pointerup' ? 0 : 1,
      screenX: x, screenY: 100, clientX: x - bounds.x, clientY: 100 - bounds.y, ...extra,
    }));
  }
  function frame(ms) {
    const [fn] = dom.frames.values();
    assert.ok(fn, 'motion should have a pending frame');
    dom.frames.delete(fn);
    time += ms;
    return fn(time);
  }
  async function chatContext() {
    const count = chats.length;
    handlers.get('command')({ action: 'coasterChat' });
    assert.ok(chatState.ready);
    handlers.get('chat')({ action: 'send', message: '你好' });
    await flush();
    handlers.get('chat')({ action: 'close' });
    assert.equal(chats.length, count + 1);
    return chats.at(-1).context;
  }
  return { ...dom, stage, handlers, moves, queries, focus, interactive, pointer, frame, chatContext,
    coaster: () => coasterState, chat: () => chatState, advance(ms) { time += ms; } };
}

function installAudio(t, onPlay = () => Promise.resolve()) {
  const played = [];
  const previous = globalThis.Audio;
  globalThis.Audio = class {
    constructor(url) { this.url = url; }
    play() { played.push(this); return onPlay(); }
    pause() { this.paused = true; }
    removeAttribute(name) { this.detached = name === 'src'; }
  };
  t.after(() => { if (previous === undefined) delete globalThis.Audio; else globalThis.Audio = previous; });
  return played;
}

test('正式右键只显示七项，活动方式可返回，旧配置和调试命令均不能开启开发功能', async t => {
  const config = structuredClone(defaults);
  Object.assign(config.features, { actionDebugBadge: true, hydrationReminder: true, clockBadge: true });
  const { handlers, byId, pointer } = await mountApp(t, { initial: { config } });
  const menu = () => byId('ctx-menu').children.slice(1);
  const labels = () => menu().map(item => item.children[0].textContent);
  const open = () => pointer('contextmenu', 100);
  open();
  const expected = ['🍸 请她喝一杯', '💬 和她聊聊', '⏳ 收杯专注', '🌙 睡觉', '🚶 活动方式', '🔈 声音开关', '⚙️ 偏好设置'];
  assert.deepEqual(labels(), expected);
  assert.ok(byId('action-debug-badge').classList.contains('hidden'));
  handlers.get('command')({ action: 'forceStage', payload: 'C' });
  assert.equal(byId('pet-root').dataset.stage, 'A');
  menu()[4].onclick();
  assert.deepEqual(labels(), ['自由漫游', '温柔跟随', '原地待着', '返回']);
  menu()[3].onclick();
  assert.deepEqual(labels(), expected);
  menu()[5].onclick();
  assert.equal(byId('bubble-text').textContent, '已全部静音');
  handlers.get('command')({ action: 'toggleMute' });
  assert.equal(byId('bubble-text').textContent, '已恢复声音');
  open();
  menu()[2].onclick();
  open();
  assert.equal(labels()[2], '⏳ 结束专注');
  menu()[2].onclick();
  open();
  menu()[3].onclick();
  open();
  assert.equal(labels()[3], '🌙 叫醒她');
  window.dispatchEvent(new Event('beforeunload'));
});

test('专注状态变化时关闭右键菜单，过期按钮不能反转新状态', async t => {
  const config = { ...defaults, focusTimer: { defaultMinutes: 2 / 60 } };
  const { handlers, byId, pointer, fire, focus } = await mountApp(t, { initial: { config } });
  const menu = byId('ctx-menu');
  const open = () => pointer('contextmenu', 100);
  open();
  const enter = menu.children[3];
  handlers.get('command')({ action: 'toggleFocusMode' });
  assert.ok(menu.classList.contains('hidden'));
  enter.onclick();
  assert.deepEqual(focus, [false, true]);
  open();
  const leave = menu.children[3];
  fire(1000);
  assert.ok(!menu.classList.contains('hidden'));
  fire(1000);
  assert.ok(menu.classList.contains('hidden'));
  leave.onclick();
  assert.deepEqual(focus, [false, true, false]);
  window.dispatchEvent(new Event('beforeunload'));
});

test('欢迎和睡眠只显示气泡，饮品与专注结束优先使用自定义音效，暂停和专注不播音', async t => {
  const played = installAudio(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const sfx = { drink: 'gulp.ogg', focusEnd: 'done.ogg' };
  const { handlers, byId, fire, focus } = await mountApp(t, { initial: {
    paused: true, returningAfterHours: 12, config: { ...defaults, focusTimer: { defaultMinutes: 1 } },
    packManifest: { ...pack, sfx }, resolvedAssetUrls: { 'gulp.ogg': 'gulp', 'done.ogg': 'done' },
  } });
  const command = action => handlers.get('command')({ action });
  const pause = paused => handlers.get('pause')({ paused });
  const bubble = () => byId('bubble-text').textContent;
  assert.ok(byId('bubble').classList.contains('hidden'));
  pause(false);
  assert.match(bubble(), /^欢迎回来/);
  command('toggleSleep');
  assert.ok(pack.lines.sleepStart.includes(bubble()));
  command('toggleSleep');
  assert.ok(pack.lines.sleepEnd.includes(bubble()));
  assert.equal(played.length, 0);
  command('openDrinkMenu');
  byId('drink-list').children[pack.drinks.findIndex(drink => drink.id === 'water')].onclick();
  assert.deepEqual(played.map(sound => sound.url), ['gulp']);
  now += 1000;
  command('toggleFocusMode');
  assert.ok(played[0].paused && played[0].detached);
  pause(true);
  pause(false);
  for (let i = 0; i < 59; i++) fire(1000);
  assert.equal(played.length, 1);
  fire(1000);
  assert.deepEqual(focus, [false, true, false]);
  assert.match(bubble(), /回来啦/);
  assert.deepEqual(played.map(sound => sound.url), ['gulp', 'done']);
  window.dispatchEvent(new Event('beforeunload'));
  assert.ok(played.every(sound => sound.paused && sound.detached));
});

test('app resamples a stationary pointer, suspends RAF and timers, and cleans every subscription on unload', async t => {
  const { tasks, frames, fire, setAlpha, byId, handlers, interactive } = await mountApp(t);
  assert.equal(frames.size, 1);
  const move = Object.assign(new Event('pointermove'), { clientX: 100, clientY: 100, buttons: 0 });
  window.dispatchEvent(move);
  assert.equal(interactive.at(-1), true);
  setAlpha(0);
  fire(180);
  assert.equal(interactive.at(-1), false);
  handlers.get('command')({ action: 'openDrinkMenu' });
  assert.equal(byId('drink-list').children.length, 12);
  assert.equal(interactive.at(-1), true);
  assert.equal(frames.size, 0);
  handlers.get('pause')({ paused: true });
  assert.equal(frames.size, 0);
  assert.equal(tasks.size, 0);
  handlers.get('pause')({ paused: false });
  assert.equal(frames.size, 1);
  window.dispatchEvent(new Event('beforeunload'));
  assert.equal(tasks.size, 0);
  assert.equal(frames.size, 0);
  assert.equal(handlers.size, 0);
  const count = interactive.length;
  window.dispatchEvent(move);
  assert.equal(interactive.length, count);
});

for (const loss of ['blur', 'pointercancel', 'lostpointercapture', 'buttons']) {
  test('P1-01 missing pointerup via ' + loss + ' ends capture, restores hover and never clicks or throws', async t => {
    const { pointer, stage, moves, queries, interactive, frame, setAlpha, byId } = await mountApp(t);
    const captures = [];
    if (loss !== 'buttons') stage.setPointerCapture = id => captures.push(id);
    pointer('pointerdown', 100);
    if (loss !== 'buttons') assert.deepEqual(captures, [7]);
    pointer('pointermove', 135, { pointerId: 8 });
    pointer('pointermove', 115);
    await flush();
    const count = queries.length;
    setAlpha(0);
    if (loss === 'buttons') pointer('pointermove', 135, { buttons: 0 });
    else if (loss === 'blur') window.dispatchEvent(new Event('blur'));
    else pointer(loss, 120, {}, loss === 'lostpointercapture' ? stage : window);
    await flush();
    assert.ok(queries.length > count);
    assert.equal(interactive.at(-1), false);
    setAlpha(255);
    pointer('pointermove', 140);
    pointer('pointerup', 145);
    await flush();
    await frame(50);
    assert.deepEqual(moves, [{ x: 15, y: 0, kind: 'drag' }]);
    assert.equal(interactive.at(-1), true);
    assert.equal(stage.classList.contains('squish'), false);
    assert.equal(byId('pet-root').dataset.mode, 'idle');
    assert.equal(byId('bubble').classList.contains('hidden'), true);
    window.dispatchEvent(new Event('beforeunload'));
  });
}

test('blur reconciles a delayed move after a second drag starts at the new window position', async t => {
  const { pointer, moves, queries } = await mountApp(t);
  const bridge = window.petBridge;
  const move = bridge.moveWindow;
  const delayed = Promise.withResolvers();
  bridge.moveWindow = async pos => {
    // The native window moves before its IPC reply reaches the renderer.
    const result = await move(pos);
    if (moves.length === 1) await delayed.promise;
    return result;
  };
  pointer('pointerdown', 100);
  pointer('pointermove', 400);
  window.dispatchEvent(new Event('blur'));
  await flush();
  assert.equal(queries.at(-1).x, 300);
  pointer('pointerdown', 400);
  pointer('pointermove', 410);
  assert.deepEqual(moves, [{ x: 300, y: 0, kind: 'drag' }]);
  delayed.resolve();
  await flush();
  assert.deepEqual(moves[1], { x: 310, y: 0, kind: 'drag' });
  pointer('pointermove', 420);
  await flush();
  assert.deepEqual(moves[2], { x: 320, y: 0, kind: 'drag' });
  window.dispatchEvent(new Event('beforeunload'));
});

test('P2-04 pointerup submits final movement once and normal capture loss preserves the throw', async t => {
  const { pointer, stage, moves, frame, advance } = await mountApp(t);
  stage.releasePointerCapture = pointerId => pointer('lostpointercapture', 120, { pointerId }, stage);
  pointer('pointerdown', 100);
  advance(20);
  pointer('pointermove', 110);
  advance(20);
  pointer('pointerup', 120);
  await flush();
  assert.deepEqual(moves, [{ x: 10, y: 0, kind: 'drag' }, { x: 20, y: 0, kind: 'drag' }]);
  await frame(10);
  assert.deepEqual(moves[2], { x: 45, y: 4, kind: 'toss' });
  pointer('pointerdown', 145);
  advance(20);
  pointer('pointermove', 155);
  pointer('pointerup', 155);
  await flush();
  await frame(10);
  assert.deepEqual(moves.slice(3), [{ x: 55, y: 4, kind: 'drag' }, { x: 70, y: 5, kind: 'toss' }]);
  window.dispatchEvent(new Event('beforeunload'));
});

test('a tilted poke uses the horns under the initial press before drag resets the spring', async t => {
  const { stage, pointer, frame, advance, byId } = await mountApp(t, { initial: {
    packManifest: { rendererType: 'sprite-sheet', canvas: { width: 640, height: 360 } },
  } });
  Object.assign(stage, {
    offsetWidth: 320, offsetHeight: 320, offsetLeft: 0, offsetTop: 0,
    offsetParent: Object.assign(byId('pet-root'), { clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0 }),
  });
  let tilt = '0deg';
  stage.style.setProperty = (name, value) => { if (name === '--pet-tilt-deg') tilt = value; };
  window.getComputedStyle = () => ({ transform: tilt, transformOrigin: 'center bottom' });
  window.DOMMatrix = class {
    constructor(rotation) {
      const radians = parseFloat(rotation) * Math.PI / 180;
      this.a = this.d = Math.cos(radians);
      this.b = Math.sin(radians);
      this.c = -this.b;
    }
  };
  pointer('pointerdown', 100);
  advance(20);
  pointer('pointerup', 120);
  await flush();
  for (let i = 0; i < 20; i++) await frame(50);
  assert.equal(tilt, '14deg');
  const y = { screenY: window.screenY + 104, clientY: 104 };
  pointer('pointerdown', window.screenX + 214, y);
  assert.equal(tilt, '0deg');
  pointer('pointerup', window.screenX + 214, y);
  await flush();
  assert.match(byId('bubble-text').textContent, /这是角/);
  window.dispatchEvent(new Event('beforeunload'));
});

for (const reset of ['consumed', 'expired', 'blur', 'pause', 'new press']) {
  test('P2-04 slingshot does not suppress an independent context menu after ' + reset, async t => {
    const { pointer, byId, handlers, advance } = await mountApp(t);
    const closed = () => byId('ctx-menu').classList.contains('hidden');
    pointer('pointerdown', 100);
    pointer('pointermove', 110);
    pointer('pointermove', 110, { buttons: 3, button: 2 });
    assert.match(byId('bubble-text').textContent, /弹弓/);
    if (reset === 'consumed') pointer('contextmenu', 110);
    if (reset === 'expired') advance(401);
    if (reset === 'blur') window.dispatchEvent(new Event('blur'));
    if (reset === 'pause') {
      handlers.get('pause')({ paused: true });
      handlers.get('pause')({ paused: false });
    }
    if (reset === 'new press') pointer('pointerdown', 110, { buttons: 2, button: 2 });
    assert.equal(closed(), true);
    pointer('contextmenu', 110);
    assert.equal(closed(), false);
    window.dispatchEvent(new Event('beforeunload'));
  });
}

for (const outcome of ['解码失败', '播放被拒绝', '切显前取消', '成功切显']) {
  test('听歌点头按真实首帧记账，' + outcome, async t => {
    const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
    const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
    const { createEventBus } = await import('../src/renderer/core/event-bus.js');
    const { byId } = installDom(t);
    const container = byId('stage');
    const packManifest = require('../pet-packs/femme-chibi-webm/pack.json');
    const bus = createEventBus();
    const records = [];
    bus.on('interaction:recorded', e => { if (e.kind === 'music_companion') records.push(e); });
    const renderer = createPetRenderer({
      packManifest, container, resolvedAssetUrls: collectPackAssetUrls(root, packManifest),
    });
    const machine = createPetStateMachine({
      config: structuredClone(defaults), packManifest, renderer, bus, audio: { play() {} },
      setIntervalFn: () => 1, clearIntervalFn() {},
    });
    t.after(() => { machine.dispose(); renderer.dispose(); });
    machine.start();
    const [idle, nod, canvas] = container.children;
    idle.oncanplay();
    await flush();
    let reveal;
    nod.requestVideoFrameCallback = fn => { reveal = fn; return 1; };
    nod.cancelVideoFrameCallback = () => {};
    machine.setMusic(true);
    assert.equal(machine.getState().performance, 'listening');
    assert.equal(records.length, 0);
    if (outcome === '播放被拒绝') nod.play = async () => { throw new Error('play failed'); };
    nod.oncanplay();
    await flush();
    assert.equal(records.length, 0);
    if (outcome === '解码失败') nod.onerror();
    if (outcome === '切显前取消') machine.setMusic(false);
    reveal(); // Even an already queued callback must observe cancellation.
    await flush();
    if (outcome === '成功切显') {
      assert.equal(nod.style.opacity, '1');
      assert.equal(records.length, 1);
      nod.onended();
      idle.oncanplay();
      await flush();
      assert.equal(records.length, 1, '进场和循环只记同一场');
    } else {
      if (outcome !== '切显前取消') assert.equal(canvas.style.display, 'block');
      assert.equal(records.length, 0);
    }
  });
}

test('听歌订阅确认后清醒点头，切歌只换标题，暂停确认后整圈退场', async t => {
  const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const files = ['idle_a_fast4f', 'cheer_nod_a_in', 'cheer_nod_a', 'cheer_nod_a_out'];
  const resolvedAssetUrls = Object.fromEntries(files.map(name => [`webm/${name}.webm`, name]));
  const { handlers, byId, coaster } = await mountApp(t, { initial: { packManifest: manifest, resolvedAssetUrls } });
  const [first, second] = byId('stage-container').children;
  const media = handlers.get('media');
  const song = { available: true, status: 'playing', title: 'One', listening: true };
  first.oncanplay();
  media({ ...song, listening: false });
  assert.deepEqual(second.sources, []);
  media(song);
  assert.equal(second.sources.at(-1), 'cheer_nod_a_in');
  second.oncanplay();
  second.onended();
  first.oncanplay();
  assert.equal(first.sources.at(-1), 'cheer_nod_a');
  assert.equal(first.loop, true);
  const sources = [...first.sources, ...second.sources];
  media({ ...song, title: 'Two' });
  assert.match(coaster().song, /Two/);
  assert.deepEqual([...first.sources, ...second.sources], sources);
  assert.equal(first.loop, true);
  media({ ...song, status: 'paused', listening: false });
  assert.equal(first.loop, false);
  first.onended();
  assert.equal(second.sources.at(-1), 'cheer_nod_a_out');
  second.oncanplay();
  second.onended();
  assert.equal(first.sources.at(-1), 'idle_a_fast4f');
  window.dispatchEvent(new Event('beforeunload'));
});

test('点杯垫沙漏只启动一次专注，透明区继续穿透，暂停、拖拽和关闭功能时忽略命令', async t => {
  const config = structuredClone(defaults);
  config.features.aiChatAndWhisper = true;
  const { handlers, byId, focus, interactive, pointer, setAlpha, coaster, chat } = await mountApp(t, { initial: { config } });
  const command = action => handlers.get('command')({ action });
  pointer('pointerdown', 100);
  command('coasterFocus');
  assert.deepEqual(focus, [false]);
  pointer('pointercancel', 100);
  setAlpha(0);
  pointer('pointermove', 160, { buttons: 0 });
  assert.equal(interactive.at(-1), false);
  command('coasterFocus');
  command('coasterFocus');
  command('coasterChat');
  assert.equal(chat(), undefined);
  assert.ok(coaster().remainingSec > 0);
  assert.deepEqual(focus, [false, true]);
  assert.match(byId('bubble-text').textContent, /等你结束专注/);
  assert.equal(interactive.at(-1), false);
  handlers.get('pause')({ paused: true });
  command('coasterLeaveFocus');
  assert.deepEqual(focus, [false, true]);
  handlers.get('pause')({ paused: false });
  command('coasterLeaveFocus');
  assert.equal(coaster().remainingSec, 0);
  handlers.get('config')({ ...config, features: { ...config.features, focusCoasterTimer: false } });
  command('coasterFocus');
  assert.deepEqual(focus, [false, true, false]);
  window.dispatchEvent(new Event('beforeunload'));
});

test('未启用 AI 时杯垫和快捷键照常聚焦独立轻聊窗，草稿不进入杯垫', async t => {
  const config = structuredClone(defaults);
  const { handlers, coaster, chat } = await mountApp(t, { initial: { config }, cursor: { x: -500, y: 260 } });
  const settings = t.mock.method(window.petBridge, 'openSettings');
  handlers.get('command')({ action: 'coasterChat' });
  assert.ok(chat().focus && !chat().ready);
  handlers.get('chat')({ action: 'draft', message: '尚未发送的草稿' });
  handlers.get('command')({ action: 'toggleChat' });
  assert.equal(chat(), null);
  handlers.get('command')({ action: 'toggleChat' });
  assert.equal(chat().draft, '尚未发送的草稿');
  assert.ok(chat().focus);
  assert.equal(settings.mock.callCount(), 0);
  handlers.get('weather')({ ok: true, tempC: 20, label: '晴' });
  assert.deepEqual(coaster(), { song: '', weatherText: '20°C 晴', remainingSec: 0, pendingHint: null });
  window.dispatchEvent(new Event('beforeunload'));
});

test('关闭短期记忆后喂酒、摸头和戳身体，重新开启聊天只上送后来发生的互动', async t => {
  const config = structuredClone(defaults);
  config.features.aiChatAndWhisper = true;
  config.ai.hasApiKey = true;
  const { byId, handlers, pointer, chatContext } = await mountApp(t, { initial: { config } });
  const touch = async y => {
    const point = { screenY: y, clientY: y };
    pointer('pointerdown', 160, point);
    pointer('pointerup', 160, point);
    await flush();
  };
  const feed = id => {
    handlers.get('command')({ action: 'openDrinkMenu' });
    byId('drink-list').children[pack.drinks.findIndex(drink => drink.id === id)].onclick();
  };
  await touch(190);
  assert.equal((await chatContext()).recentTouchCount, 1);
  handlers.get('config')({ ...config, features: { ...config.features, shortTermMemory: false } });
  feed('hellspirytus');
  assert.equal(byId('pet-root').dataset.stage, 'B');
  await touch(76);
  assert.match(byId('bubble-text').textContent, /这样摸/);
  await touch(190);
  const disabled = await chatContext();
  for (const key of ['recentEvents', 'drinkId', 'recentTouchCount', 'touchStopRequested']) {
    assert.equal(Object.hasOwn(disabled, key), false);
  }
  handlers.get('config')(config);
  const reopened = await chatContext();
  assert.equal(Object.hasOwn(reopened, 'recentEvents'), false);
  assert.equal(Object.hasOwn(reopened, 'drinkId'), false);
  assert.equal(reopened.recentTouchCount, 0);
  assert.equal(reopened.touchStopRequested, false);
  feed('water');
  const fresh = await chatContext();
  assert.equal(fresh.drinkId, 'water');
  assert.deepEqual(fresh.recentEvents.map(({ kind, detail }) => [kind, detail]), [['fed_drink', 'water']]);
  window.dispatchEvent(new Event('beforeunload'));
});

test('抛掷后杯垫抢到鼠标时角色依然在飞，点沙漏才停下收杯', async t => {
  const { pointer, handlers, moves, advance, frame, focus } = await mountApp(t);
  pointer('pointerdown', 100);
  advance(20);
  pointer('pointerup', 130);
  await flush();
  window.dispatchEvent(new Event('blur'));
  await frame(10);
  assert.equal(moves.at(-1).kind, 'toss');
  assert.deepEqual(focus, [false]);
  const count = moves.length;
  handlers.get('command')({ action: 'coasterFocus' });
  await frame(16);
  assert.equal(moves.length, count);
  assert.deepEqual(focus, [false, true]);
  window.dispatchEvent(new Event('beforeunload'));
});

const coasterDisplays = [{ id: 1, workArea: { x: -500, y: 0, width: 1600, height: 900 } }];

test('轻放角色到启动时的杯垫上不吸到中心、不收杯，移除支撑后才坠落', async t => {
  const coasterSolid = { x: 30, y: 320, width: 100, height: 32 };
  const { pointer, moves, handlers, advance, frame, focus, coaster } = await mountApp(t, {
    roamStyle: 'horizontal', initial: { displays: coasterDisplays, coasterSolid, coasterSeq: 5 },
  });
  pointer('pointerdown', 100);
  pointer('pointermove', 130);
  advance(250);
  pointer('pointerup', 130);
  await flush();
  assert.deepEqual(focus, [false]);
  assert.equal(coaster().remainingSec, 0);
  await frame(16);
  assert.equal(moves.at(-1).y, 0);
  assert.ok(moves.at(-1).x >= 30);
  handlers.get('solid')({ solid: null, seq: 6 });
  await frame(50);
  assert.equal(moves.at(-1).kind, 'toss');
  assert.ok(moves.at(-1).y > 0);
  assert.deepEqual(focus, [false]);
  window.dispatchEvent(new Event('beforeunload'));
});

test('启动期间收到杯垫移动时只保留最新支撑面，不重放挥拍，卸载时取消订阅', async t => {
  const solid = { x: 50, y: 320, width: 120, height: 32 };
  const { frame, moves, handlers } = await mountApp(t, {
    roamStyle: 'horizontal', initial: { displays: coasterDisplays, coasterSolid: null, coasterSeq: 1 },
    earlySolids: [
      { seq: 3, solid, prevSolid: { ...solid, y: -40 }, moved: true, vx: 0, vy: 900 },
      { seq: 2, solid: null },
    ],
  });
  await frame(50);
  assert.ok(moves.every(move => move.y === 0 && move.kind !== 'toss'));
  handlers.get('solid')({ seq: 4, solid: null });
  await frame(50);
  assert.equal(moves.at(-1).kind, 'toss');
  window.dispatchEvent(new Event('beforeunload'));
  assert.equal(handlers.has('solid'), false);
});

test('桌宠初始化失败时释放先注册的杯垫监听', async t => {
  const error = t.mock.method(console, 'error', () => {});
  const { handlers } = await mountApp(t, { initial: { ok: false, error: 'unavailable' } });
  assert.equal(error.mock.callCount(), 1);
  assert.equal(handlers.size, 0);
});

test('慢推杯垫按渲染帧播放碰撞轻响并遵守静音，专注计时保持关闭', async t => {
  const played = installAudio(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const rect = x => ({ x, y: 100, width: 100, height: 32 });
  const { frame, moves, handlers, focus } = await mountApp(t, { initial: {
    displays: coasterDisplays, coasterSolid: rect(-110), coasterSeq: 1,
    packManifest: { ...pack, sfx: { click: 'tap' } }, resolvedAssetUrls: { tap: 'tap' },
  } });
  const push = (seq, from, to) => handlers.get('solid')({
    seq, solid: rect(to), prevSolid: rect(from), moved: true, vx: 150, vy: 0,
  });
  push(2, -110, -94);
  await frame(16);
  assert.equal(moves.at(-1).x, 6);
  assert.equal(moves.at(-1).kind, 'push');
  assert.deepEqual(played.map(sound => sound.url), ['tap']);
  handlers.get('command')({ action: 'toggleMute' });
  now += 700;
  push(3, -94, -88);
  await frame(700);
  assert.equal(moves.at(-1).x, 12);
  assert.equal(played.length, 1);
  assert.deepEqual(focus, [false]);
  window.dispatchEvent(new Event('beforeunload'));
});

test('打开菜单或聊天框时挥拍无效，关闭后也不补发先前的撞击', async t => {
  const config = structuredClone(defaults);
  config.physics.motionMode = 'stay';
  config.features.aiChatAndWhisper = true;
  const rect = x => ({ x, y: 100, width: 100, height: 32 });
  const { frame, frames, moves, handlers, chat, pointer } = await mountApp(t, { initial: {
    config, displays: coasterDisplays, coasterSolid: rect(-120), coasterSeq: 1,
  } });
  const hit = (seq, from, to) => handlers.get('solid')({
    seq, solid: rect(to), prevSolid: rect(from), moved: true, vx: Math.sign(to - from) * 900, vy: 0,
  });
  const escape = () => window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  pointer('contextmenu', 100);
  assert.equal(frames.size, 0);
  hit(2, -120, 360);
  escape();
  await frame(16);
  assert.equal(moves.length, 0);
  handlers.get('command')({ action: 'coasterChat' });
  assert.ok(chat().focus);
  hit(3, 360, -120);
  await frame(16);
  escape();
  await frame(16);
  assert.equal(moves.length, 0);
  hit(4, -120, 360);
  await frame(16);
  assert.ok(moves.at(-1).x > 0);
  const afterBat = moves.length;
  handlers.get('command')({ action: 'coasterChat' });
  await frame(16);
  assert.equal(moves.length, afterBat, 'opening chat should stop the flight under the input box');
  window.dispatchEvent(new Event('beforeunload'));
});

test('缺片时待选条可静默，恢复后清除，切歌和负载提示遵守气泡优先级', async t => {
  const config = structuredClone(defaults);
  Object.assign(config.features, { agentHookServer: true, systemMonitor: true });
  const media = { available: true, status: 'playing', title: 'One', listening: false };
  const { handlers, byId, coaster } = await mountApp(t, { initial: { config, media, packManifest: {} } });
  const hint = () => coaster().pendingHint;
  const dismiss = key => handlers.get('command')({ action: 'coasterDismiss', payload: key });
  const bubble = () => byId('bubble-text').textContent;
  const agent = status => handlers.get('agent')({ source: 'Codex', sessionId: 'one', status });
  agent('waiting_choice');
  const first = hint().key;
  assert.ok(Number.isSafeInteger(first) && first > 0);
  assert.deepEqual(hint(), { label: 'Codex 待选择', key: first, count: 1 });
  handlers.get('media')({ ...media, title: 'Two' });
  assert.match(bubble(), /选项/);
  dismiss(first);
  agent('waiting_choice');
  assert.equal(hint(), null);
  assert.ok(byId('bubble').classList.contains('hidden'));
  agent('resumed');
  agent('waiting_choice');
  assert.notEqual(hint().key, first);
  dismiss(first);
  assert.equal(hint().label, 'Codex 待选择', 'a late click cannot dismiss a new wait in the same session');
  agent('resumed');
  assert.equal(hint(), null);
  assert.ok(byId('bubble').classList.contains('hidden'));
  const system = handlers.get('sysmon');
  system({ kind: 'cpu', state: 'raised', value: 95 });
  assert.match(bubble(), /后厨/);
  assert.match(hint().label, /CPU/);
  dismiss(hint().key);
  assert.equal(hint(), null);
  system({ kind: 'cpu', state: 'raised', value: 98 });
  assert.equal(hint(), null);
  system({ kind: 'cpu', state: 'recovered', value: 70 });
  assert.ok(byId('bubble').classList.contains('hidden'));
  system({ kind: 'ram', state: 'raised', value: 96 });
  assert.match(hint().label, /内存/);
  const ram = hint().key;
  assert.match(bubble(), /吧台.*内存/);
  handlers.get('command')({ action: 'toggleMute' });
  system({ kind: 'cpu', state: 'raised', value: 99 });
  assert.equal(hint().key, ram);
  assert.equal(hint().count, 2);
  system({ kind: 'ram', state: 'recovered' });
  dismiss(ram);
  assert.match(hint().label, /CPU/);
  system({ kind: 'cpu', state: 'recovered' });
  assert.equal(hint(), null);
  assert.equal(bubble(), '已全部静音');
  window.dispatchEvent(new Event('beforeunload'));
});

test('长歌名和歌手通过媒体订阅到达杯垫时只截断完整码点', async t => {
  const { parseFallbackTitle } = require('../src/main/services/media-service');
  const { handlers, coaster } = await mountApp(t);
  const title = 'a' + '🎵'.repeat(159);
  const raw = title + ' - ' + '🎤'.repeat(100) + ' - MusicBee';
  const media = { available: true, status: 'playing', ...parseFallbackTitle(raw, 'musicbee') };
  handlers.get('media')(media);
  const { song } = coaster();
  assert.ok(song.length <= 512 && song.isWellFormed() && !song.includes('\uFFFD'));
  assert.equal(song, '🎵 ' + title + ' - ' + '🎤'.repeat(93));
  handlers.get('media')({ ...media, title: '\uD800标题\uFFFD', artist: '歌手\uDC00' });
  assert.equal(coaster().song, '🎵 标题 - 歌手');
  window.dispatchEvent(new Event('beforeunload'));
});

test('app applies cached music, subscribes to changes, and drops late updates after disabling the feature', async t => {
  const config = structuredClone(defaults);
  config.features.nowPlayingMusic = true;
  const media = { available: true, title: 'One', artist: 'Artist', status: 'playing' };
  const { handlers, byId, coaster } = await mountApp(t, { initial: { config, media } });
  assert.equal(coaster().song, '🎵 One - Artist');
  assert.equal(byId('bubble').classList.contains('hidden'), true);
  handlers.get('media')({ ...media, title: 'Two' });
  assert.match(byId('bubble-text').textContent, /「Two」/);
  handlers.get('weather')({ ok: true, tempC: 10, label: '晴朗' });
  handlers.get('config')({ ...config, features: { ...config.features, nowPlayingMusic: false } });
  handlers.get('media')(media);
  assert.equal(coaster().song, '');
  assert.equal(coaster().weatherText, '10°C 晴朗');
  window.dispatchEvent(new Event('beforeunload'));
  assert.equal(handlers.size, 0);
});

for (const action of ['toggleFocusMode', 'toggleSleep']) {
  test('a paused track learned during ' + action + ' resumes silently after returning to idle', async t => {
    const config = structuredClone(defaults);
    config.features.nowPlayingMusic = true;
    const media = { available: true, title: 'A', artist: 'Artist', status: 'playing' };
    const { handlers, byId, fire, coaster } = await mountApp(t, { initial: { config, media, packManifest: {} } });
    handlers.get('command')({ action });
    assert.match(byId('pet-root').dataset.mode, /^(focused|sleep_loop)$/);
    handlers.get('media')({ ...media, title: 'B', status: 'paused' });
    handlers.get('command')({ action });
    assert.equal(byId('pet-root').dataset.mode, 'idle');
    const previous = byId('bubble-text').textContent;
    handlers.get('media')({ ...media, title: 'B' });
    assert.equal(coaster().song, '🎵 B - Artist');
    assert.equal(byId('bubble-text').textContent, previous);
    handlers.get('media')({ ...media, title: 'B', artist: 'Second artist' });
    assert.equal(byId('bubble-text').textContent, previous, '切歌提示不挤掉手操反馈');
    fire(4500);
    handlers.get('media')({ ...media, title: 'B', artist: 'New artist' });
    assert.match(byId('bubble-text').textContent, /「B」.*New artist/);
    window.dispatchEvent(new Event('beforeunload'));
  });
}

async function mountFollowingApp(t) {
  const config = structuredClone(defaults);
  config.physics.motionMode = 'follow';
  const cursor = { x: 365, y: 160 };
  return { ...await mountApp(t, { initial: { config }, cursor }), config, cursor };
}

test('follow does not intercept clicks under a stationary pointer even with an opaque 320 DIP canvas', async t => {
  const { moves, frame, interactive, pointer, queries, handlers } = await mountFollowingApp(t);
  const start = queries.length;
  for (let i = 0; i < 80; i++) {
    await frame(50);
    await flush();
  }
  assert.ok(moves.at(-1).x > 100);
  assert.ok(queries.length - start <= 27);
  handlers.get('weather')({ ok: true, tempC: 10, label: '晴朗' });
  pointer('pointermove', 365, { screenY: 160, clientY: 160, buttons: 0 });
  assert.equal(interactive.at(-1), false);
  pointer('pointermove', 270, { screenY: 160, clientY: 160, buttons: 0 });
  assert.equal(interactive.at(-1), true);
  window.dispatchEvent(new Event('beforeunload'));
});

test('settled follow stays click-through across geometry sync and automatic resume until the cursor moves', async t => {
  const { cursor, moves, frame, interactive, handlers, fire } = await mountFollowingApp(t);
  for (let i = 0; i < 80; i++) await frame(50);
  const bounds = { ...moves.at(-1), width: 320, height: 320 };
  assert.equal(cursor.x - (bounds.x + 160), 96);
  assert.equal(interactive.at(-1), false);
  const count = moves.length;
  const resume = async () => {
    handlers.get('pause')({ paused: true });
    handlers.get('command')({ action: 'syncGeometry', payload: { bounds, displays: [] } });
    handlers.get('pause')({ paused: false });
    await flush();
  };
  await resume();
  for (let i = 0; i < 10; i++) await frame(50);
  fire(180);
  assert.equal(moves.length, count);
  assert.deepEqual(interactive, [false], 'even the first resumed hit test must pass through');
  cursor.x = bounds.x + 160;
  await resume();
  assert.equal(interactive.at(-1), true, 'the resume probe sees a cursor that moved during pause');
  window.dispatchEvent(new Event('beforeunload'));
});

test('moving onto a following pet supersedes its previous cursor and an in-flight sample', async t => {
  const { cursor, moves, frame, pointer, interactive } = await mountFollowingApp(t);
  await frame(50);
  await flush();
  await frame(50);
  await frame(50);
  const bridge = window.petBridge;
  const sample = bridge.getCursorAndDisplays;
  const pending = Promise.withResolvers();
  let stale;
  bridge.getCursorAndDisplays = () => {
    stale = sample();
    return pending.promise;
  };
  await frame(50);
  assert.ok(stale && moves.length);
  assert.equal(interactive.at(-1), false);
  const count = moves.length;
  cursor.x = window.screenX + 160;
  pointer('pointermove', cursor.x, { screenY: cursor.y, clientY: cursor.y, buttons: 0 });
  assert.equal(interactive.at(-1), true);
  await frame(16);
  bridge.getCursorAndDisplays = sample;
  pending.resolve(await stale);
  await flush();
  for (let i = 0; i < 12; i++) await frame(16);
  assert.equal(moves.length, count);
  assert.deepEqual(interactive, [false, true]);
  window.dispatchEvent(new Event('beforeunload'));
});

test('deliberate hover on opaque art beyond the follow radius remains clickable until the pointer leaves', async t => {
  const { cursor, moves, frame, pointer, interactive } = await mountFollowingApp(t);
  for (let i = 0; i < 80; i++) await frame(50);
  const settled = moves.length;
  cursor.x = window.screenX + 300; // Inside the art, 140 DIP from the centre.
  pointer('pointermove', cursor.x, { screenY: cursor.y, clientY: cursor.y, buttons: 0 });
  for (let i = 0; i < 12; i++) await frame(20);
  assert.deepEqual(interactive, [false, true]);
  assert.equal(moves.length, settled);
  cursor.x += 200;
  pointer('pointerleave', cursor.x);
  for (let i = 0; i < 12; i++) await frame(20);
  assert.equal(interactive.at(-1), false);
  assert.ok(moves.length > settled);
  window.dispatchEvent(new Event('beforeunload'));
});

test('a pointer move onto the pet before its first follow step invalidates the initial sample', async t => {
  const { cursor, moves, frame, pointer, interactive } = await mountFollowingApp(t);
  await frame(50);
  await flush();
  cursor.x = 160;
  pointer('pointermove', cursor.x, { screenY: cursor.y, clientY: cursor.y, buttons: 0 });
  for (let i = 0; i < 8; i++) await frame(20);
  assert.deepEqual(interactive, [false, true]);
  assert.deepEqual(moves, []);
  window.dispatchEvent(new Event('beforeunload'));
});

for (const mode of ['stay', 'roam', 'disabled']) {
  test('leaving follow for ' + mode + ' immediately restores hit testing at the stationary cursor', async t => {
    const { frame, handlers, interactive, config } = await mountFollowingApp(t);
    for (let i = 0; i < 80; i++) await frame(50);
    assert.equal(interactive.at(-1), false);
    if (mode === 'disabled') {
      handlers.get('config')({ ...config, features: { ...config.features, roaming: false } });
    } else handlers.get('command')({ action: 'setMotionMode', payload: mode });
    assert.equal(interactive.at(-1), true, 'the stationary cursor is known before the next IPC response');
    await flush();
    assert.equal(interactive.at(-1), true);
    window.dispatchEvent(new Event('beforeunload'));
  });
}

test('bubble flips below the pet at the current work area ceiling and follows drag and resize', async t => {
  const displays = [{ id: 1, workArea: { x: 0, y: 50, width: 1200, height: 900 } }];
  const bounds = { x: -51, y: -131, width: 320, height: 440 };
  const { byId, handlers, pointer } = await mountApp(t, { initial: {
    packManifest: require('../pet-packs/femme-chibi-webm/pack.json'), bounds, displays,
  } });
  const root = byId('pet-root');
  assert.equal(root.classList.contains('bubble-below'), true);
  assert.equal(root.style['--pet-bottom-space'], '32px');
  assert.equal(root.style['--bubble-center'], '185.5px');
  pointer('pointerdown', 100);
  pointer('pointermove', 100, { screenY: 281 });
  await flush();
  assert.equal(root.classList.contains('bubble-below'), false);
  handlers.get('command')({ action: 'syncGeometry', payload: {
    bounds: { x: 100, y: 49, width: 480, height: 660 }, displays,
  } });
  await flush();
  assert.equal(root.classList.contains('bubble-below'), true);
  assert.equal(root.classList.contains('bubble-below-compact'), false);
  assert.equal(root.style['--pet-bottom-space'], '48px');
  handlers.get('command')({ action: 'syncGeometry', payload: {
    bounds: { x: 100, y: -68, width: 208, height: 286 }, displays,
  } });
  await flush();
  assert.equal(root.classList.contains('bubble-below'), true);
  assert.equal(root.classList.contains('bubble-below-compact'), true);
  assert.equal(root.style['--pet-bottom-space'], '21px');
  // Bottom-0 clip (e.g. fluster_C_confess) at the ceiling must remain inside the viewport via CSS floor.
  const petCss = read('src/renderer/styles/pet.css');
  assert.match(petCss, /\.pet-root\.bubble-below\.bubble-below-compact\s+\.bubble\s*\{[^}]*top:\s*calc\(100%\s*-\s*max\(20px,\s*var\(--pet-bottom-space\)\)\)/);
  assert.match(petCss, /\.pet-root\.bubble-below\.bubble-below-compact\s+\.bubble\s*\{[^}]*max-height:\s*max\(20px,\s*var\(--pet-bottom-space\)\)/);
  window.dispatchEvent(new Event('beforeunload'));
});

test('真实接线的 C01 在隐藏段切几何，重组结束才释放画布', async t => {
  const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const urls = collectPackAssetUrls(root, manifest);
  t.mock.method(Math, 'random', () => 0);
  installAudio(t);
  const { handlers, byId, stage, frames, advance } = await mountApp(t, { initial: {
    isDevMode: true,
    packManifest: manifest, resolvedAssetUrls: urls,
  } });
  const container = byId('stage-container');
  const [first, second] = container.children;
  Object.assign(first, { videoWidth: 512, videoHeight: 512 });
  Object.assign(second, { videoWidth: 512, videoHeight: 512, readyState: 3 });
  first.oncanplay();
  const step = async ms => {
    advance(ms);
    const pending = [...frames.keys()];
    frames.clear();
    for (const fn of pending) await fn(performance.now());
  };
  handlers.get('command')({ action: 'forceStage', payload: 'C' });
  assert.ok(container.classList.contains('shatter-active'));
  assert.equal(stage.classList.contains('wall-crawl'), false);
  await step(720);
  assert.ok(container.classList.contains('shatter-active'));
  assert.ok(stage.classList.contains('wall-crawl'));
  assert.equal(second.style.opacity, '1');
  await step(40);
  await step(720);
  assert.equal(container.classList.contains('shatter-active'), false);
  handlers.get('command')({ action: 'forceStage', payload: 'A' });
  assert.ok(container.classList.contains('shatter-active'));
  window.dispatchEvent(new Event('beforeunload'));
  assert.equal(container.classList.contains('shatter-active'), false);
  assert.equal(frames.size, 0);
});

test('the selected C01 video drives crawling in the app even with ordinary motion set to stay', async t => {
  const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const file = manifest.animations.idle.C[0].file;
  t.mock.method(Math, 'random', () => 0);
  const { byId, frame, handlers, moves, stage } = await mountApp(t, { initial: {
    isDevMode: true,
    packManifest: manifest, resolvedAssetUrls: { [file]: 'file:///idle_c_c01.webm' },
    bounds: { x: 500, y: 680, width: 320, height: 440 },
    displays: [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1120 } }],
  } });
  handlers.get('command')({ action: 'forceStage', payload: 'C' });
  const video = byId('stage-container').children.find(element => element.sources.includes('file:///idle_c_c01.webm'));
  Object.assign(video, { videoWidth: 512, videoHeight: 512, duration: 0.5, currentTime: 0.125 });
  video.oncanplay();
  await flush();
  assert.equal(stage.classList.contains('wall-crawl'), true);
  for (let i = 0; i < 10; i++) await frame(50);
  assert.deepEqual(moves.at(-1), {
    x: 486, y: 680, kind: 'wall-crawl', insets: { top: 344, right: 70, bottom: 0, left: 67 },
  });
  assert.equal(stage.style['--crawl-x'], '0px');
  assert.equal(stage.style['--crawl-dive'], '0px');
  video.currentTime = 0.0;
  const xBeforePlant = moves.at(-1).x;
  for (let i = 0; i < 6; i++) await frame(50);
  assert.ok(moves.at(-1).x < xBeforePlant - 12, 'keeps brisk continuous scuttle across step phase');
  handlers.get('command')({ action: 'forceStage', payload: 'A' });
  assert.equal(stage.classList.contains('wall-crawl'), false);
  assert.equal(stage.style['--crawl-dive'], '0px');
  assert.equal(moves.at(-1).insets.bottom, 32);
  window.dispatchEvent(new Event('beforeunload'));
});

test('C01 keeps pokes, double-click drinks and right-click water available without moving on pointer slips', async t => {
  const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const file = manifest.animations.idle.C[0].file;
  const c01Only = { ...manifest, animations: { ...manifest.animations, idle: { ...manifest.animations.idle, C: [manifest.animations.idle.C[0]] } } };
  const config = structuredClone(defaults);
  config.intoxication.initialScore = 76;
  const { byId, stage, moves, pointer, frame } = await mountApp(t, { initial: {
    config, packManifest: c01Only, resolvedAssetUrls: { [file]: 'file:///idle_c_c01.webm' },
    bounds: { x: 0, y: 0, width: 320, height: 320 },
    displays: [{ id: 1, workArea: { x: 0, y: 0, width: 1200, height: 304 } }],
  } });
  const [video] = byId('stage-container').children;
  Object.assign(video, { videoWidth: 512, videoHeight: 512, duration: 1, currentTime: 0.75 });
  video.oncanplay();
  await flush();
  assert.equal(stage.classList.contains('wall-crawl'), true);
  const count = moves.length;
  const point = { screenY: 240, clientY: 240 };
  pointer('pointerdown', 160, point);
  pointer('pointermove', 168, point);
  await frame(50);
  pointer('pointerup', 168, point);
  await flush();
  assert.equal(byId('bubble').classList.contains('hidden'), false);
  assert.equal(moves.length, count);
  pointer('dblclick', 160, point, stage);
  assert.equal(byId('drink-menu').classList.contains('hidden'), false);
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  pointer('contextmenu', 160, { ...point, button: 2 });
  assert.equal(byId('ctx-menu').classList.contains('hidden'), false);
  byId('ctx-menu').children.find(button => button.children[0]?.textContent.includes('请她喝一杯')).onclick();
  assert.equal(byId('drink-menu').classList.contains('hidden'), false);
  assert.equal(moves.length, count);
  byId('drink-list').children[manifest.drinks.findIndex(drink => drink.id === 'water')].onclick();
  assert.equal(byId('pet-root').dataset.stage, 'B');
  assert.equal(stage.classList.contains('wall-crawl'), false);
  assert.ok(moves.every(pos => pos.kind !== 'drag' && pos.kind !== 'toss'));
  window.dispatchEvent(new Event('beforeunload'));
});

test('C01 left-click can trigger pixel-shatter teleport and dblclick cancels it cleanly', async t => {
  const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const file = manifest.animations.idle.C[0].file;
  const config = structuredClone(defaults);
  config.intoxication.initialScore = 76;
  t.mock.method(Math, 'random', () => 0.05);
  const { byId, stage, moves, pointer, frames, advance, handlers, chatContext } = await mountApp(t, { initial: {
    config, packManifest: manifest, resolvedAssetUrls: { [file]: 'file:///idle_c_c01.webm' },
    bounds: { x: 400, y: 680, width: 320, height: 440 },
    displays: [{ id: 1, workArea: { x: 0, y: 0, width: 1200, height: 1120 } }],
  } });
  const container = byId('stage-container');
  const [video] = container.children;
  Object.assign(video, { videoWidth: 512, videoHeight: 512, duration: 3, currentTime: 0.125 });
  video.oncanplay();
  await flush();
  assert.equal(stage.classList.contains('wall-crawl'), true);

  const runAllFrames = async ms => {
    advance(ms);
    const pending = [...frames.entries()];
    frames.clear();
    const now = performance.now();
    for (const [, fn] of pending) await fn(now);
  };

  // First click starts shatter-out; double-click cancels it without teleporting.
  const point = { screenY: 920, clientY: 240 };
  const movesBeforeCancel = moves.length;
  pointer('pointerdown', 560, point);
  pointer('pointerup', 560, point);
  await flush();
  assert.equal(container.classList.contains('shatter-active'), true);
  assert.equal(moves.length, movesBeforeCancel, 'window stays put during initial shatter-out');
  pointer('dblclick', 560, point, stage);
  assert.equal(container.classList.contains('shatter-active'), false);
  assert.equal(byId('drink-menu').classList.contains('hidden'), false);
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));

  // Second click runs full shatter -> teleport onto a new wall -> reassemble.
  pointer('pointerdown', 560, point);
  pointer('pointerup', 560, point);
  await flush();
  assert.equal(container.classList.contains('shatter-active'), true);
  const beforeWarp = moves.length;
  await runAllFrames(360);
  assert.equal(moves.length, beforeWarp, 'still walking into entry portal');
  await runAllFrames(380);
  assert.ok(moves.length > beforeWarp, 'teleported once walked completely into entry portal');
  assert.notEqual(stage.style['--crawl-angle'], '0deg', 'warped onto a different wall');
  await runAllFrames(60);
  await runAllFrames(740);
  assert.equal(container.classList.contains('shatter-active'), false, 'restores normal stage after walking out of exit portal');
  handlers.get('config')({ ...config, features: { ...config.features, aiChatAndWhisper: true }, ai: { hasApiKey: true } });
  const { recentEvents } = await chatContext();
  assert.deepEqual(recentEvents.filter(item => item.kind === 'crawl_teleport').map(item => item.count), [1],
    '双击取消的碎裂不记账，仅记录实际换到另一面墙的瞬移');
  window.dispatchEvent(new Event('beforeunload'));
});

for (const outcome of ['移窗成功', '移窗失败', '移窗途中双击取消']) {
  test('烂醉爬墙时单击碎裂瞬移，聊天只记已确认的演出 · ' + outcome, async t => {
    const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
    const file = manifest.animations.idle.C[0].file;
    const config = structuredClone(defaults);
    config.intoxication.initialScore = 76;
    config.features.aiChatAndWhisper = true;
    config.ai.hasApiKey = true;
    t.mock.method(Math, 'random', () => 0.05);
    const { byId, stage, pointer, frames, advance, chatContext } = await mountApp(t, { initial: {
      config, packManifest: manifest, resolvedAssetUrls: { [file]: 'file:///idle_c_c01.webm' },
      bounds: { x: 400, y: 680, width: 320, height: 440 },
      displays: [{ id: 1, workArea: { x: 0, y: 0, width: 1200, height: 1120 } }],
    } });
    const container = byId('stage-container');
    const [video] = container.children;
    Object.assign(video, { videoWidth: 512, videoHeight: 512, duration: 3, currentTime: 0.125 });
    video.oncanplay();
    await flush();
    const gate = Promise.withResolvers();
    const move = window.petBridge.moveWindow;
    let target;
    window.petBridge.moveWindow = pos => {
      target = pos;
      return gate.promise;
    };
    const point = { screenY: 920, clientY: 240 };
    pointer('pointerdown', 560, point);
    pointer('pointerup', 560, point);
    await flush();
    advance(740);
    const pending = [...frames.values()];
    frames.clear();
    for (const fn of pending) await fn(performance.now());
    assert.equal(target.kind, 'wall-crawl');
    assert.ok(container.classList.contains('shatter-active'));
    if (outcome === '移窗途中双击取消') {
      pointer('dblclick', 560, point, stage);
      assert.ok(!container.classList.contains('shatter-active'));
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    }
    window.petBridge.moveWindow = move;
    gate.resolve(outcome === '移窗失败' ? { ok: false } : await move(target));
    await flush();
    const { recentEvents = [] } = await chatContext();
    assert.deepEqual(recentEvents.filter(e => e.kind === 'crawl_teleport').map(e => e.count),
      outcome === '移窗成功' ? [1] : []);
    window.dispatchEvent(new Event('beforeunload'));
  });
}

test('C01 teleport ignores 20s poke cooldown and applies miss-streak pity', async t => {
  const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const file = manifest.animations.idle.C[0].file;
  const c01Only = { ...manifest, animations: { ...manifest.animations, idle: { ...manifest.animations.idle, C: [manifest.animations.idle.C[0]] } } };
  const config = structuredClone(defaults);
  config.intoxication.initialScore = 76;
  let roll = 0.98;
  t.mock.method(Math, 'random', () => roll);
  const { byId, stage, pointer, frames, advance } = await mountApp(t, { initial: {
    config, packManifest: c01Only, resolvedAssetUrls: { [file]: 'file:///idle_c_c01.webm' },
    bounds: { x: 400, y: 680, width: 320, height: 440 },
    displays: [{ id: 1, workArea: { x: 0, y: 0, width: 1200, height: 1120 } }],
  } });
  const container = byId('stage-container');
  const [video] = container.children;
  Object.assign(video, { videoWidth: 512, videoHeight: 512, duration: 3, currentTime: 0.125 });
  video.oncanplay();
  await flush();
  assert.equal(stage.classList.contains('wall-crawl'), true);

  const clickPet = async () => {
    const point = { clientX: 160, screenY: 920, clientY: 240 };
    pointer('pointerdown', 560, point);
    pointer('pointerup', 560, point);
    await flush();
  };
  const finishPortal = async () => {
    for (const ms of [740, 60, 740]) {
      advance(ms);
      const pending = [...frames.entries()];
      frames.clear();
      const now = performance.now();
      for (const [, fn] of pending) await fn(now);
    }
  };

  // 4 high-roll misses build pity without locking out; 5th click guarantees teleport.
  for (let i = 0; i < 4; i++) {
    await clickPet();
    assert.equal(container.classList.contains('shatter-active'), false, `click ${i + 1} misses on roll=0.98`);
  }
  await clickPet();
  assert.equal(container.classList.contains('shatter-active'), true, '5th click triggers guaranteed pity teleport');
  await finishPortal();
  assert.equal(container.classList.contains('shatter-active'), false);

  // One more miss triggers the 5th handlePoke within 30s -> 20s pokeCooldownUntil.
  await clickPet();
  assert.equal(container.classList.contains('shatter-active'), false);

  // During the 20s poke cooldown, a normal teleport roll (0.2 < 0.35) must STILL trigger.
  roll = 0.2;
  await clickPet();
  assert.equal(container.classList.contains('shatter-active'), true, 'teleport must not be locked out by 20s poke cooldown');
  window.dispatchEvent(new Event('beforeunload'));
});

test('repeated forceStage(C) cycles C01 wall-crawl -> C03 sway -> C07 bumper-bounce cleanly', async t => {
  const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const urls = Object.fromEntries(manifest.animations.idle.C.map(c => [c.file, `file:///${c.file}`]));
  t.mock.method(Math, 'random', () => 0);
  const { handlers, stage, moves, frame } = await mountApp(t, { initial: {
    isDevMode: true,
    packManifest: manifest, resolvedAssetUrls: urls,
    bounds: { x: 400, y: 300, width: 320, height: 440 },
    displays: [{ id: 1, workArea: { x: 0, y: 0, width: 1200, height: 1120 } }],
  } });
  // 1st forceStage('C') -> C01 wall-crawl
  handlers.get('command')({ action: 'forceStage', payload: 'C' });
  await flush();
  assert.equal(stage.classList.contains('wall-crawl'), true);
  assert.equal(stage.classList.contains('bumper-bounce'), false);

  // 2nd forceStage('C') -> C07 bumper-bounce (C03 is now in postDrink pool)
  handlers.get('command')({ action: 'forceStage', payload: 'C' });
  await flush();
  assert.equal(stage.classList.contains('wall-crawl'), false);
  assert.equal(stage.classList.contains('bumper-bounce'), true);
  await frame(50);
  assert.equal(moves.at(-1).kind, 'bumper-bounce');

  // Cycle through the remaining regular C clips (anchors, sway, shadow, edge-pin rockhand/shotjuggle) before wrapping.
  const regularC = manifest.animations.idle.C.filter(c => !c.postDrink);
  for (let i = 2; i < regularC.length; i++) {
    handlers.get('command')({ action: 'forceStage', payload: 'C' });
    await flush();
    const expectCrawlClass = regularC[i].behavior === 'wall-crawl'
      || regularC[i].behavior === 'edge-pin-any'
      || regularC[i].behavior === 'edge-pin-bottom';
    assert.equal(stage.classList.contains('wall-crawl'), expectCrawlClass);
    assert.equal(stage.classList.contains('bumper-bounce'), false);
  }
  handlers.get('command')({ action: 'forceStage', payload: 'C' });
  await flush();
  assert.equal(stage.classList.contains('wall-crawl'), true);
  assert.equal(stage.classList.contains('bumper-bounce'), false);
  window.dispatchEvent(new Event('beforeunload'));
});

test('a saved roam style changes the live walk without restarting the renderer', async t => {
  const { frame, handlers, moves } = await mountApp(t, { roamStyle: 'free2d' });
  await frame(50);
  assert.equal(moves.length, 0);
  const changeStyle = roamStyle => handlers.get('config')(sanitizeConfigForRenderer({
    ...defaults, physics: { ...defaults.physics, roamStyle },
  }));
  changeStyle('horizontal');
  await frame(50);
  assert.deepEqual(moves, [{ x: 4, y: 0, kind: 'roam' }]);
  changeStyle('free2d');
  await frame(50);
  assert.equal(moves.length, 1);
  window.dispatchEvent(new Event('beforeunload'));
});

test('P2-03 trailing cursor probe uses the final position after movement stops inside the throttle interval', async t => {
  const { frame, handlers, queries, interactive, fire, tasks } = await mountApp(t, {
    cursor: { x: 321, y: 100 }, roamStyle: 'horizontal',
  });
  assert.equal(interactive.at(-1), false);
  const count = queries.length;
  await frame(50);
  await frame(50);
  handlers.get('command')({ action: 'setMotionMode', payload: 'stay' });
  assert.equal(queries.length, count);
  assert.equal([...tasks.keys()].filter(task => task.kind === 'Timeout' && task.ms === 130).length, 1);
  fire(130);
  await flush();
  assert.equal(queries.length, count + 1);
  assert.equal(queries.at(-1).x, 7);
  assert.equal(interactive.at(-1), true);
  window.dispatchEvent(new Event('beforeunload'));
  assert.equal(tasks.size, 0);
});

test('P2-03 media readiness refreshes hit testing even with no pointer movement', async t => {
  const { byId, queries, setAlpha, interactive } = await mountApp(t, { initial: {
    packManifest: { animations: { idle: { A: [{ file: 'idle.webm' }] } } },
    resolvedAssetUrls: { 'idle.webm': 'file:///idle.webm' },
  } });
  const count = queries.length;
  assert.equal(interactive.at(-1), true);
  setAlpha(0);
  const [video] = byId('stage-container').children;
  video.videoWidth = video.videoHeight = 320;
  video.oncanplay();
  await flush();
  assert.ok(queries.length > count);
  assert.equal(interactive.at(-1), false);
  window.dispatchEvent(new Event('beforeunload'));
});

test('P1-07 / P2-09 fallback starts interactively after resume, reports focus transitions and updates labels', async t => {
  const { config, invoke, unregister } = ipcFixture();
  config.pet.activePack = 'missing-pack-for-diagnostic-test';
  const initial = await invoke('pet:get-bootstrap');
  unregister();
  assert.equal(initial.fallbackPack, true);
  const { byId, handlers, interactive, focus, fire, text, pointer, moves } = await mountApp(t, {
    initial: { ...initial, isDevMode: true, paused: true },
  });
  assert.equal(byId('bubble').classList.contains('hidden'), true);
  assert.deepEqual(byId('stage-container').children.map(el => el.tag), ['canvas']);
  assert.match(text.at(-1), /角色包不可用/);
  handlers.get('pause')({ paused: false });
  await flush();
  assert.equal(interactive.at(-1), true);
  assert.equal(byId('bubble').classList.contains('hidden'), false);
  assert.ok(byId('bubble-text').textContent.includes(initial.packError));
  assert.match(byId('bubble-text').textContent, /pet\.activePack.*pack\.json/);
  pointer('pointerdown', 100);
  pointer('pointerup', 100);
  await flush();
  assert.equal(byId('stage-wrap').classList.contains('squish'), true);
  pointer('pointerdown', 100);
  pointer('pointermove', 112);
  pointer('pointercancel', 112);
  await flush();
  assert.deepEqual(moves, [{ x: initial.bounds.x + 12, y: initial.bounds.y, kind: 'drag' }]);
  handlers.get('command')({ action: 'toggleFocusMode' });
  handlers.get('command')({ action: 'forceStage', payload: 'B' });
  assert.ok(text.at(-2).includes('[B]'));
  assert.equal(byId('pet-root').dataset.mode, 'focused');
  fire(1000);
  handlers.get('command')({ action: 'toggleFocusMode' });
  assert.deepEqual(focus, [false, true, false]);
  window.dispatchEvent(new Event('beforeunload'));
});

test('renderers never mirror the character or build file URLs and HTML from pack fields', () => {
  for (const dir of ['src/renderer', 'src/coaster']) {
    const files = fs.readdirSync(path.join(root, dir), { recursive: true })
      .filter(name => /\.(?:m?js|html|css)$/i.test(name));
    assert.ok(files.includes('index.html'));
    for (const file of files) {
      assert.doesNotMatch(read(path.join(dir, file)),
        /scale(?:x|3d)?\s*\(\s*-|facing-left|innerHTML|insertAdjacentHTML|file:\/\/\/|packDir/i, file);
    }
  }
  assert.doesNotMatch(read('src/renderer/index.html'), /hud-pill|pending-hint|coaster-/);
  assert.doesNotMatch(read('src/renderer/styles/pet.css'), /hud-pill|pending-hint|coaster-/);
});

test('bootstrap tolerates missing media but rejects an entire pack when a link escapes it', async t => {
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-bootstrap-')));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const { invoke, unregister } = ipcFixture({ repoRoot });
  t.after(unregister);
  const dir = path.join(repoRoot, 'pet-packs', defaults.pet.activePack);
  fs.mkdirSync(dir, { recursive: true });
  const good = '片 #1.webm';
  fs.writeFileSync(path.join(dir, good), '');
  const manifest = { animations: { sleep: { loop: [good, 'missing.webm'] } } };
  fs.writeFileSync(path.join(dir, 'pack.json'), JSON.stringify(manifest));
  const result = await invoke('pet:get-bootstrap');
  assert.equal(result.fallbackPack, false);
  assert.deepEqual(result.packManifest.animations.idle, {});
  assert.deepEqual(Object.keys(result.resolvedAssetUrls), [good]);
  assert.equal(result.resolvedAssetUrls[good], pathToFileURL(path.join(dir, good)).href);
  const outside = path.join(repoRoot, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'voice.wav'), '');
  fs.symlinkSync(outside, path.join(dir, 'audio'), 'junction');
  manifest.sfx = { bell: 'audio/voice.wav' };
  fs.writeFileSync(path.join(dir, 'pack.json'), JSON.stringify(manifest));
  const fallback = await invoke('pet:get-bootstrap');
  assert.equal(fallback.fallbackPack, true);
  assert.deepEqual(fallback.resolvedAssetUrls, {});
});

test('聊天回复按抵达时的酒态演一次，过期、取消、拖拽、关切与非法情绪都不插播', async t => {
  const { createUiOverlays } = await import('../src/renderer/core/ui-overlays.js');
  const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
  const { createEventBus } = await import('../src/renderer/core/event-bus.js');
  const { byId, fire } = installDom(t);
  const bus = createEventBus(), plays = [], requests = [];
  let onChat;
  const config = { features: { aiChatAndWhisper: true, nowPlayingMusic: true }, ai: { proactiveWhisper: true, hasApiKey: true } };
  const packManifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const stateMachine = createPetStateMachine({
    config, packManifest, bus, renderer: { play: clip => plays.push(clip) },
  });
  const ui = createUiOverlays({
    config, packManifest, bus, stateMachine,
    bridge: {
      onChatAction(fn) { onChat = fn; }, showChat: async () => ({ ok: true }), closeChat: async () => {},
      sendAiChat: payload => new Promise(resolve => requests.push({ ...payload, resolve })),
      cancelAiChat: async () => {},
    },
  });
  stateMachine.start();
  t.after(() => { ui.dispose(); stateMachine.dispose(); });
  const send = () => {
    ui.openChat();
    onChat({ action: 'send', message: '你好' });
    const { resolve } = requests.at(-1);
    return async result => {
      resolve(result);
      await new Promise(done => setImmediate(done));
    };
  };
  const reply = emotion => ({ ok: true, text: '收到', emotion });
  const old = send();
  onChat({ action: 'cancel' });
  const current = send();
  assert.equal(requests.at(-1).stage, 'A');
  stateMachine.forceStage('B');
  const idle = plays.at(-1);
  await old(reply('playful'));
  assert.equal(plays.at(-1), idle);
  assert.equal(byId('bubble-text').textContent, '……');
  assert.equal(stateMachine.getState().chat, true);
  stateMachine.setMusic(true);
  await current(reply('shy'));
  assert.equal(byId('bubble-text').textContent, '收到');
  assert.equal(plays.at(-1).file, 'webm/fluster_b_confess.webm');
  assert.equal(stateMachine.getState().performance, 'ai_shy');
  plays.at(-1).onEnded();
  onChat({ action: 'close' });
  assert.equal(stateMachine.getState().performance, 'listening');
  stateMachine.setMusic(false);

  const dragged = send();
  onChat({ action: 'close' });
  stateMachine.setDragState('lift');
  const lifting = plays.at(-1);
  await dragged(reply('happy'));
  assert.equal(byId('bubble-text').textContent, '收到');
  assert.equal(plays.at(-1), lifting);
  stateMachine.setDragState('none');
  assert.equal(stateMachine.getState().performance, null);
  const count = plays.length;
  for (const emotion of ['concerned', 'neutral', 'error', 'webm/yes_a.webm', ['happy']]) {
    await send()(reply(emotion));
    assert.equal(byId('bubble-text').textContent, '收到');
    assert.equal(plays.length, count);
  }
  await send()({ ok: false, reason: 'cancelled', emotion: 'playful' });
  onChat({ action: 'close' });
  assert.ok(byId('bubble').classList.contains('hidden'));
  assert.equal(plays.length, count);

  fire(420_000);
  assert.equal(requests.at(-1).context.event, 'whisper');
  requests.at(-1).resolve(reply('surprised'));
  await new Promise(done => setImmediate(done));
  assert.ok(byId('bubble').classList.contains('thought'));
  assert.equal(stateMachine.getState().performance, 'ai_surprised');
});

test('entering focus cancels pending AI and invalidates late weather and chat bubbles', async t => {
  const { createUiOverlays } = await import('../src/renderer/core/ui-overlays.js');
  const { createEventBus } = await import('../src/renderer/core/event-bus.js');
  const { byId, tasks } = installDom(t);
  const bus = createEventBus();
  let finishChat, finishWeather, coaster, onChat;
  let cancelled = 0;
  const bridge = {
    updateCoaster: async data => { coaster = data; },
    onChatAction(fn) { onChat = fn; }, showChat: async () => ({ ok: true }), closeChat: async () => {},
    queryWeather: () => new Promise(resolve => { finishWeather = resolve; }),
    sendAiChat: () => new Promise(resolve => { finishChat = resolve; }),
    cancelAiChat: async () => { cancelled++; },
  };
  const ui = createUiOverlays({
    config: { features: { aiChatAndWhisper: true, weatherBubble: true }, ai: { hasApiKey: true } },
    stateMachine: { getState: () => ({ stage: 'B', pokeCount: 1 }) }, bus, bridge,
  });
  const query = ui.announceWeather();
  ui.openChat();
  onChat({ action: 'send', message: 'hi' });
  bus.emit('focus:tick', { active: true, remainingSec: 60 });
  assert.equal(cancelled, 1);
  finishWeather({ ok: true, label: 'late weather' });
  finishChat({ ok: true, text: 'late reply', emotion: 'playful' });
  await query;
  await Promise.resolve();
  assert.ok(byId('bubble').classList.contains('hidden'));
  assert.deepEqual(coaster, { remainingSec: 60, song: '', weatherText: '', pendingHint: null });
  assert.equal(tasks.size, 0);
  ui.dispose();
});

test('main starts only enabled services, forwards system power events and disposes on exit', () => {
  const app = Object.assign(new EventEmitter(), {
    commandLine: { appendSwitch() {} }, setName() {}, requestSingleInstanceLock: () => true,
    whenReady: () => ({ then: fn => fn() }), getPath: () => root,
  });
  const powerMonitor = new EventEmitter();
  const calls = [];
  const manager = {
    createPetWindow: () => new EventEmitter(),
    setPaused: (value, reason) => calls.push([value, reason]),
    revealPet: () => calls.push('reveal'),
    dispose: () => calls.push('window disposed'),
  };
  const modules = {
    electron: { app, powerMonitor }, 'node:path': path,
    './runtime-paths': require('../src/main/runtime-paths'),
    './services/win32-bridge': { createWin32Bridge: () => ({
      request(op) { calls.push(op); return { ok: true, available: false }; },
      stop() {},
    }) },
    './live-services': require('../src/main/live-services'),
    './settings-window': require('../src/main/settings-window'),
    './services/memory-store': { createMemoryStore: ({ filePath }) => {
      assert.equal(filePath, path.join(root, 'tavern-memory.json'));
      return { recordSessionStart: () => ({ returningAfterHours: 14 }), recordSessionEnd() {} };
    } },
    './display-bounds': { createDisplayBounds: () => ({}) },
    './window-manager': { createWindowManager: () => manager },
    './coaster-window': { createCoasterWindow: () => ({ dispose: () => calls.push('coaster disposed') }) },
    './chat-window': require('../src/main/chat-window'),
    './bubble-window': require('../src/main/bubble-window'),
    './tray-manager': { createTrayManager: () => ({
      rebuildMenu() {}, dispose: () => calls.push('tray disposed'),
    }) },
    './ipc-bridge': { registerIpcBridge: ({ services, returningAfterHours }) => {
      assert.equal(returningAfterHours, 14);
      assert.deepEqual(Object.keys(services), ['weather']);
      return () => calls.push('IPC released');
    } },
    './services/config-store': { loadConfig: () => defaults },
    './services/auto-launch': require('../src/main/services/auto-launch'),
    './services/weather-service': { createWeatherService: () => ({
      start: () => calls.push('weather started'), stop: () => calls.push('weather stopped'),
    }) },
  };
  // Disabled service factories are deliberately absent. Invoking any would fail.
  vm.runInNewContext(read('src/main/index.js'), {
    __dirname: path.join(root, 'src/main'), require: name => modules[name] ?? {},
  });
  powerMonitor.emit('suspend');
  powerMonitor.emit('resume');
  app.emit('second-instance');
  app.emit('before-quit');
  assert.deepEqual(calls, ['weather started', 'smtc', [true, 'suspend'], [false, 'suspend'], 'reveal',
    'IPC released', 'weather stopped', 'coaster disposed', 'window disposed', 'tray disposed']);
  assert.equal(powerMonitor.eventNames().length, 0);
});

test('动作测试角标支持开关、防贴边裁切、挂件联显与右键一键复制最近轨迹', async t => {
  const manifest = require('../pet-packs/femme-chibi-webm/pack.json');
  const copied = [];
  const displays = [{ id: 1, workArea: { x: 0, y: 50, width: 1200, height: 900 } }];
  // 故意同时贴顶（y < 50）与贴右（x + width > 1200），验证角标自动钳位回可视区内
  const bounds = { x: 1050, y: 20, width: 208, height: 286 };
  const { byId, handlers } = await mountApp(t, {
    initial: {
      isDevMode: true,
      packManifest: manifest,
      bounds,
      displays,
      config: { ...defaults, features: { ...defaults.features, actionDebugBadge: true } },
    },
  });
  window.petBridge.copyText = async text => { copied.push(text); return { ok: true }; };
  const rootEl = byId('pet-root');
  const badge = byId('action-debug-badge');
  assert.equal(badge.classList.contains('hidden'), false);
  assert.match(badge.textContent, /^I01 清醒/);
  assert.equal(rootEl.style['--debug-badge-top'], '30px');
  assert.equal(rootEl.style['--debug-badge-right'], '58px');

  // 右键菜单出现关闭开关和一键复制轨迹按钮
  const ctxMenu = byId('ctx-menu');
  window.dispatchEvent(Object.assign(new Event('contextmenu'), { clientX: 100, clientY: 100, preventDefault() {} }));
  const buttons = ctxMenu.children.filter(el => el.tag === 'button');
  const copyBtn = buttons.find(b => b.children[0]?.textContent.includes('复制最近动作轨迹'));
  assert.ok(copyBtn, 'expected copy recent action log button');
  await copyBtn.onclick();
  assert.equal(copied.length, 1);
  assert.match(copied[0], /\[A\] I01 清醒.*webm\/idle_a_/);

  // 通过配置关闭角标后自动隐藏，开启后再恢复显示
  handlers.get('config')({ ...defaults, features: { ...defaults.features, actionDebugBadge: false } });
  assert.equal(badge.classList.contains('hidden'), true);
  assert.equal(badge.textContent, '');
  handlers.get('config')({ ...defaults, features: { ...defaults.features, actionDebugBadge: true } });
  assert.equal(badge.classList.contains('hidden'), false);
  assert.match(badge.textContent, /^I01 清醒/);
  window.dispatchEvent(new Event('beforeunload'));
});

test('renderer.finishCurrentLoop 等待当前循环末帧再无缝回调且遇新 play 立即取消', async t => {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const { byId } = installDom(t);
  const container = byId('stage-container');
  const renderer = createPetRenderer({
    container,
    resolvedAssetUrls: { loopA: 'file:///loopA', nextB: 'file:///nextB' },
  });
  const [first, second] = container.children;

  // 非循环片调用 finishCurrentLoop 直接返回 false
  renderer.play({ file: 'loopA', loop: false, onEnded: () => {} });
  first.oncanplay();
  assert.equal(renderer.finishCurrentLoop(() => {}), false);

  // 循环片调用 finishCurrentLoop：取消 loop 并在本圈自然 onended 时触发回调
  let calls = 0;
  renderer.play({ file: 'loopA', loop: true });
  second.oncanplay();
  assert.equal(second.loop, true);
  assert.equal(renderer.finishCurrentLoop(() => { calls++; }), true);
  assert.equal(second.loop, false);
  assert.equal(calls, 0);
  second.onended();
  assert.equal(calls, 1);

  // 等待循环末帧期间若有新 play 抢占（如玩家点击/拖拽），旧回调必须立刻作废
  let staleCalls = 0;
  renderer.play({ file: 'loopA', loop: true });
  first.oncanplay();
  assert.equal(renderer.finishCurrentLoop(() => { staleCalls++; }), true);
  const staleEnded = first.onended;
  renderer.play({ file: 'nextB', loop: false, onEnded: () => {} });
  staleEnded?.();
  assert.equal(staleCalls, 0);
  second.oncanplay();
  staleEnded?.();
  assert.equal(staleCalls, 0);
});

test('熟睡被杯垫快速轻颠时，反弹音效采用当前音量的 0.65 倍', async t => {
  const played = installAudio(t);
  const config = structuredClone(defaults);
  config.audio.sfxVolume = 0.4;
  const coasterSolid = { x: 50, y: 320, width: 100, height: 32 };
  const { frame, handlers, byId } = await mountApp(t, { initial: {
    config, displays: coasterDisplays, coasterSolid, coasterSeq: 1,
    packManifest: { sfx: { bounce: 'bump' } }, resolvedAssetUrls: { bump: 'bump' },
  } });
  handlers.get('command')({ action: 'toggleSleep' });
  assert.equal(byId('pet-root').dataset.mode, 'sleep_loop');
  handlers.get('solid')({ seq: 2, prevSolid: coasterSolid, solid: { ...coasterSolid, y: 310 },
    vx: 0, vy: -600, moved: true });
  await frame(16);
  assert.deepEqual(played.map(({ url, volume }) => [url, volume]), [['bump', 0.4 * 0.65]]);
  window.dispatchEvent(new Event('beforeunload'));
});
