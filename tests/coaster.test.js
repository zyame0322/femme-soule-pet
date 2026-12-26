'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createCoasterWindow, sampleDrag } = require('../src/main/coaster-window');
const { createWindowManager } = require('../src/main/window-manager');
const { createDisplayBounds } = require('../src/main/display-bounds');
const { registerIpcBridge } = require('../src/main/ipc-bridge');

let mountCoaster;
before(async () => {
  ({ mountCoaster } = await import('../src/coaster/coaster-app.js'));
});

function mount(t, bridge) {
  const nodes = new Map(), captures = [], calls = [], widths = [];
  let time = 0, width = 88.5, update, measure;
  const initial = Promise.withResolvers();
  const visible = id => !byId(id).classList.contains('hidden');
  function byId(id) {
    if (!nodes.has(id)) {
      const classes = new Set(), attrs = new Map(), vars = new Map();
      nodes.set(id, Object.assign(new EventTarget(), {
        closest: () => null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => attrs.get(k) ?? null,
        removeAttribute: k => attrs.delete(k),
        style: {
          setProperty: (k, v) => vars.set(k, String(v)),
          getPropertyValue: k => vars.get(k) ?? '',
          removeProperty: k => vars.delete(k),
        },
        classList: {
          add: key => classes.add(key), remove: key => classes.delete(key), contains: key => classes.has(key),
          toggle: (key, enabled) => enabled ? classes.add(key) : classes.delete(key),
        },
        setPointerCapture: id => captures.push(id), releasePointerCapture: id => captures.push(-id),
        getBoundingClientRect: () => ({ width: byId('coaster-toggle').textContent === '›' ? 46 : width }),
      }));
    }
    return nodes.get(id);
  }
  const bar = byId('hud-pill');
  const host = Object.assign(new EventTarget(), {
    devicePixelRatio: 1.5, document: { getElementById: byId },
    ResizeObserver: class {
      constructor(callback) { measure = callback; }
      observe(node) { assert.equal(node, bar); }
      disconnect() { measure = null; }
    },
    coasterBridge: bridge ?? {
      getState: () => initial.promise,
      onState(fn) { update = fn; return () => { update = null; }; },
      resize: value => widths.push(value), move: point => calls.push(point),
      chat: () => calls.push('chat'), dismiss: key => calls.push(key),
      enterFocus: () => calls.push('enterFocus'),
      cancel: () => calls.push('cancel'), leaveFocus: () => calls.push('leaveFocus'),
    },
  });
  mountCoaster(host, () => time);
  const dispose = () => host.dispatchEvent(new Event('pagehide'));
  t.after(dispose);
  const pointer = (type, screenX = 160, screenY = 279, init) => bar.dispatchEvent(Object.assign(new Event(type), {
    pointerId: 1, screenX, screenY, clientX: 15, clientY: 18, button: 0, buttons: type === 'pointerup' ? 0 : 1, ...init,
  }));
  const state = data => ({ paused: false, locked: false, canFocus: true, focusActive: false, remainingSec: 0,
    pendingHint: null, song: '', weatherText: '', ...data });
  return { host, byId, bar, captures, calls, widths, pointer, visible, dispose, tick: ms => { time += ms; },
    click: id => byId(id).dispatchEvent(new Event('click')),
    update: data => update(state(data)), initial: data => initial.resolve(state(data)),
    resize: value => { width = value; measure(); }, disconnected: () => !measure && !update };
}

test('只开天气时保留缓存标记，播放时歌名与天气并存，折叠后仍可静默红点', t => {
  const { byId, visible, click, update, calls, widths, resize } = mount(t);
  const weatherText = '19°C 多云（缓存）';
  update({ weatherText });
  assert.ok(visible('hud-pill') && visible('hud-sub') && !visible('coaster-weather'));
  assert.equal(byId('hud-sub').textContent, weatherText);
  click('coaster-chat');
  assert.deepEqual(calls, ['chat']);
  resize(211.2);
  update({ weatherText, song: '🎵 <夜曲>', pendingHint: { label: 'CPU 繁忙', key: 3, count: 2 } });
  assert.equal(byId('hud-sub').textContent, '🎵 <夜曲>');
  assert.equal(byId('coaster-weather').textContent, weatherText);
  click('coaster-toggle');
  assert.ok(!visible('hud-sub') && !visible('coaster-weather') && !visible('coaster-chat'));
  assert.ok(visible('pending-hint'));
  assert.match(byId('pending-hint').title, /CPU.*\+1/);
  assert.equal(byId('coaster-toggle').textContent, '›');
  byId('pending-hint').dispatchEvent(new Event('pointerdown'));
  click('pending-hint');
  assert.deepEqual(calls, ['chat', 3]);
  click('coaster-toggle');
  assert.ok(visible('coaster-chat') && visible('coaster-weather'));
  assert.equal(byId('coaster-toggle').textContent, '‹');
  update({});
  assert.ok(!visible('pending-hint') && visible('coaster-chat'));
  assert.deepEqual(widths, [101, 224, 58, 224], 'round up plus two 6 DIP margins, no repeated resize');
});

test('订阅优先于初始快照，晚到的旧快照和卸载后的回调不会重绘', async t => {
  const first = mount(t);
  first.update({ focusActive: true, remainingSec: 94 });
  first.initial({ song: 'old' });
  await Promise.resolve();
  assert.equal(first.byId('hud-sub').textContent, '⏳ 01:34');
  const second = mount(t);
  second.initial({ weatherText: '19°C 晴' });
  await Promise.resolve();
  assert.equal(second.byId('hud-sub').textContent, '19°C 晴');
  const third = mount(t);
  third.dispose();
  third.initial({});
  await Promise.resolve();
  assert.deepEqual(third.widths, []);
  assert.ok(third.disconnected());
});

test('按住提醒点时首个会话恢复，松手不会静默接替的会话', t => {
  const { byId, click, update, calls } = mount(t);
  const hint = byId('pending-hint');
  const show = (key, count) => update({ pendingHint: { key, count, label: 'Agent 待选择' } });
  show(1, 2);
  hint.dispatchEvent(new Event('pointerdown'));
  show(2, 1);
  click('pending-hint');
  assert.deepEqual(calls, []);
  hint.dispatchEvent(new Event('pointerdown'));
  show(2, 2);
  click('pending-hint');
  click('pending-hint');
  assert.deepEqual(calls, [2]);
  hint.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  click('pending-hint');
  assert.deepEqual(calls, [2, 2]);
});

test('150% 缩放下客户端坐标不变仍可跨屏拖放，轻点只记录起止位置，按键不启动拖动', t => {
  const { pointer, update, calls, bar, captures } = mount(t);
  update({});
  pointer('pointerdown');
  assert.deepEqual(calls, [{ phase: 'start', x: 160, y: 279 }]);
  pointer('pointerup', 162, 280);
  assert.deepEqual(calls.splice(0), [{ phase: 'start', x: 160, y: 279 }, { phase: 'end', x: 162, y: 280 }]);
  pointer('pointerdown', 160, 279, { button: 2 });
  bar.closest = selector => selector === 'button' ? {} : null;
  pointer('pointerdown');
  pointer('pointermove', -1000, 380);
  pointer('pointerup', -1000, 380);
  assert.deepEqual(calls, []);
  assert.deepEqual(captures, [1, -1]);
  bar.closest = () => null;
  pointer('pointerdown', 1850, 240);
  pointer('pointermove', -750, 180);
  pointer('pointerup', -1080, -10);
  pointer('pointerup', -1080, -10);
  assert.deepEqual(calls, [
    { phase: 'start', x: 1850, y: 240 },
    { phase: 'move', x: -750, y: 180 },
    { phase: 'end', x: -1080, y: -10 },
  ]);
  assert.deepEqual(captures, [1, -1, 1, -1]);
});

test('只有点展开的 ⏳ 才收杯，禁用、折叠或专注时隐藏按钮并忽略延迟点击', t => {
  const { pointer, update, click, calls, visible } = mount(t);
  const button = 'coaster-focus';
  update({});
  assert.ok(visible(button));
  pointer('pointerdown');
  pointer('pointermove', 42, 78);
  click(button);
  pointer('pointerup', 42, 78);
  assert.deepEqual(calls.splice(0).map(item => item.phase), ['start', 'move', 'end']);
  click('coaster-toggle');
  assert.ok(!visible(button));
  click(button);
  click('coaster-toggle');
  assert.ok(visible(button));
  update({ canFocus: false });
  assert.ok(!visible(button));
  click(button);
  update({ locked: true });
  click(button);
  update({ paused: true });
  click(button);
  assert.deepEqual(calls, []);
  update({});
  click(button);
  assert.deepEqual(calls, ['enterFocus']);
  update({ focusActive: true, remainingSec: 61 });
  assert.ok(!visible(button));
  click(button);
  assert.deepEqual(calls, ['enterFocus']);
  update({});
  assert.ok(visible(button));
});

test('从沙漏上起拖后移回或长按松手均不收杯，短按才进入专注', t => {
  const { byId, tick, calls, update } = mount(t);
  update({});
  const fire = (type, screenX = 20) => byId('coaster-focus').dispatchEvent(Object.assign(new Event(type), {
    detail: 1, screenX, screenY: 15, button: 0,
  }));
  fire('pointerdown');
  fire('pointermove', 25);
  fire('click');
  fire('pointerdown');
  tick(601);
  fire('click');
  fire('pointerdown');
  fire('click', 12);
  assert.deepEqual(calls, []);
  fire('pointerdown');
  tick(100);
  fire('click', 21);
  assert.deepEqual(calls, ['enterFocus']);
});

test('切换专注与长按均不会误退出，计时期间可继续拖动，轻点本体或 × 才退出', t => {
  const { pointer, update, byId, tick, calls, click, visible } = mount(t);
  const toggle = byId('coaster-toggle');
  update({});
  click('coaster-toggle');
  toggle.dispatchEvent(new Event('pointerdown'));
  update({ focusActive: true, remainingSec: 1500 });
  assert.equal(toggle.textContent, '×');
  assert.ok(visible('hud-sub') && !visible('coaster-chat'));
  assert.equal(byId('hud-sub').textContent, '⏳ 25:00');
  click('coaster-toggle');
  toggle.dispatchEvent(new Event('pointerdown'));
  tick(800);
  click('coaster-toggle');
  pointer('pointerdown');
  tick(800);
  pointer('pointerup');
  assert.deepEqual(calls.splice(0).map(item => item.phase), ['start', 'end']);
  pointer('pointerdown');
  pointer('pointermove', 80, 120);
  update({ focusActive: true, remainingSec: 1499 });
  pointer('pointerup');
  assert.deepEqual(calls.map(x => x.phase), ['start', 'move', 'end']);
  pointer('pointerdown');
  pointer('pointerup');
  toggle.dispatchEvent(new Event('pointerdown'));
  click('coaster-toggle');
  assert.deepEqual(calls.slice(3).map(item => item.phase || item), ['start', 'end', 'leaveFocus', 'leaveFocus']);
  update({});
  assert.equal(toggle.textContent, '›');
});

test('独立捕获忽略其他指针，丢失按键、失焦、暂停、锁定及卸载均取消拖动', t => {
  const { host, bar, pointer, captures, update, calls, dispose } = mount(t);
  for (const cancel of [
    () => pointer('pointercancel'), () => pointer('lostpointercapture'), () => host.dispatchEvent(new Event('blur')),
    () => pointer('pointermove', 160, 279, { buttons: 0 }), () => update({ paused: true }),
    () => update({ locked: true }), () => update({ focusActive: true }), dispose,
  ]) {
    update({});
    pointer('pointerdown');
    pointer('pointermove', 85, 170);
    pointer('pointercancel', 85, 170, { pointerId: 2 });
    assert.ok(bar.classList.contains('dragging'));
    cancel();
    assert.ok(!bar.classList.contains('dragging'));
    pointer('pointerup');
    assert.equal(captures.at(-1), -1);
    assert.equal(calls.at(-1), 'cancel');
  }
  pointer('pointerdown');
  assert.equal(captures.at(-1), -1);
  assert.equal(calls.filter(item => item.phase === 'end').length, 0);
});

test('杯垫独立页面使用受限 CSP，预加载只允许专用通道且订阅不泄露 IPC 事件', () => {
  const read = file => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', file), 'utf8');
  assert.doesNotMatch(read('renderer/index.html') + read('renderer/styles/pet.css'), /hud-pill|pending-hint|coaster-/);
  const html = read('coaster/index.html');
  assert.match(html, /default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none';/);
  assert.match(html, /<script type="module" src="\.\/coaster-app.js"/);
  assert.match(html, /<button [^>]*id="coaster-focus"[^>]*aria-label="收杯专注">⏳<\/button>/);
  assert.doesNotMatch(html, /放到她脚下收杯专注/);
  assert.doesNotMatch(read('coaster/coaster-app.js'), /innerHTML/);
  const calls = [];
  const ipcRenderer = new (require('node:events').EventEmitter)();
  ipcRenderer.invoke = (...args) => calls.push(args);
  let bridge;
  const contextBridge = { exposeInMainWorld(name, api) { assert.equal(name, 'coasterBridge'); bridge = api; } };
  require('node:vm').runInNewContext(read('preload/coaster-preload.js'), { require: () => ({ contextBridge, ipcRenderer }) });
  assert.deepEqual(Object.keys(bridge).sort(), ['cancel', 'chat', 'dismiss', 'enterFocus', 'getState', 'leaveFocus', 'move', 'onState', 'resize']);
  const point = { phase: 'move', x: -600, y: 25 };
  bridge.getState();
  bridge.resize(120);
  bridge.move(point);
  bridge.cancel();
  bridge.chat();
  bridge.enterFocus('ignored');
  bridge.leaveFocus();
  bridge.dismiss(5);
  assert.deepEqual(calls, [
    ['coaster:get-state'], ['coaster:resize', 120], ['coaster:move', point], ['coaster:cancel'],
    ['coaster:chat'], ['coaster:enter-focus'], ['coaster:leave-focus'], ['coaster:dismiss', 5],
  ]);
  const pushed = [];
  const off = bridge.onState((...args) => pushed.push(args));
  ipcRenderer.emit('coaster:state', {}, { locked: true });
  off();
  ipcRenderer.emit('coaster:state', {}, { locked: false });
  assert.deepEqual(pushed, [[{ locked: true }]]);
  assert.equal(ipcRenderer.listenerCount('coaster:state'), 0);
});

const box = (x, y, width = 100, height = 42) => ({ x, y, width, height });
const margins = { top: 118, right: 33, bottom: 21, left: 33 };

function desktop(t, { locked = false } = {}) {
  const repoRoot = path.resolve(__dirname, '..');
  const config = {
    pet: { baseWidth: 320, baseHeight: 440, scale: 0.65, alwaysOnTop: true, skipTaskbar: true, clickThrough: locked },
    features: { focusCoasterTimer: true }, physics: {},
  };
  const primary = { id: 1, scaleFactor: 1.5, workArea: box(0, 0, 1280, 800) };
  const left = { id: 2, scaleFactor: 1.25, workArea: box(-1000, 180, 1000, 580) };
  const screen = Object.assign(new EventEmitter(), {
    displays: [primary, left], getPrimaryDisplay: () => primary, getAllDisplays: () => screen.displays,
  });
  const windows = [], commands = [], solids = [], timers = new Set(), handlers = new Map();
  let time = 0;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    const timer = { fn, ms };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', timer => timers.delete(timer));
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      const { x, y, width, height } = options;
      this.bounds = { x, y, width, height };
      this.visible = options.show !== false;
      this.sent = [];
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, setWindowOpenHandler: fn => { this.popup = fn; },
        send: (channel, data) => {
          this.sent.push([channel, data]);
          queueMicrotask(() => this.webContents.emit(channel, {}, structuredClone(data)));
        },
      });
      this.event = { sender: this.webContents, senderFrame: this.webContents.mainFrame };
      windows.push(this);
    }
    isDestroyed() { return Boolean(this.destroyed); }
    destroy() { assert.ok(!this.destroyed); this.destroyed = true; this.emit('closed'); }
    setAlwaysOnTop(value, level) { this.top = [value, level]; }
    setSkipTaskbar(value) { this.skip = value; }
    setIgnoreMouseEvents(value) { this.ignore = value; }
    hide() { this.visible = false; this.emit('hide'); }
    showInactive() { this.visible = true; this.emit('show'); }
    focus() { this.focused = true; }
    isVisible() { return this.visible; }
    getBounds() { return { ...this.bounds }; }
    setBounds(rect, animate) {
      assert.equal(animate, false);
      this.bounds = { ...rect };
      this.emit('move');
      this.emit('resize');
    }
    loadFile(file) { this.file = file; }
  }
  const displays = createDisplayBounds(screen);
  const electron = { BrowserWindow, screen };
  const send = (channel, data) => {
    if (channel === 'pet:coaster-solid') solids.push(data);
    else {
      assert.equal(channel, 'pet:command');
      commands.push(data);
    }
    pet.webContents.send(channel, data);
  };
  const coaster = createCoasterWindow({ repoRoot, config, displays, electron, send, now: () => time });
  const manager = createWindowManager({ repoRoot, config, displays, electron, coasterWindow: coaster });
  const editor = {};
  const off = registerIpcBridge({
    repoRoot, config, displays, windowManager: manager, coasterWindow: coaster, send,
    settingsWindow: { isSettingsFrame: event => event === editor, isOpen: () => false },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), removeHandler: name => handlers.delete(name) },
  });
  manager.createPetWindow();
  const [pet, bar] = windows;
  const dispose = () => { off(); coaster.dispose(); manager.dispose(); };
  t.after(dispose);
  const invoke = (window, channel, ...args) => handlers.get(channel)(window.event, ...args);
  bar.webContents.emit('dom-ready');
  coaster.connect();
  const stroke = (phase, x, y) => coaster.move({ phase, x: x + 15, y: y + 20 });
  const start = () => stroke('start', bar.bounds.x, bar.bounds.y);
  const drop = (x, y) => { start(); stroke('end', x, y); };
  const tick = ms => {
    time += ms;
    for (const timer of timers) if (timer.ms <= ms) timer.fn();
  };
  return { pet, bar, config, manager, coaster, commands, solids, timers, handlers, invoke, editor, screen, primary, left,
    stroke, start, drop, tick, dispose };
}

test('以 120ms 内的实际移动量计算 DIP/s，长按、重复时间戳与样本过期时速度保持有限', () => {
  let track = sampleDrag([], box(-300, 500), 0);
  assert.deepEqual([track.vx, track.vy], [0, 0]);
  track = sampleDrag(track.samples, box(-290, 495), 50);
  assert.deepEqual([track.vx, track.vy], [200, -100]);
  track = sampleDrag(track.samples, box(-270, 488), 120);
  assert.deepEqual([track.vx, track.vy], [250, -100]);
  track = sampleDrag(track.samples, box(-300, 485), 150);
  assert.deepEqual([track.vx, track.vy], [-100, -100]);
  assert.equal(track.samples.length, 3);
  track = sampleDrag(track.samples, box(-304, 485), 1150);
  assert.equal(track.samples.length, 1);
  assert.deepEqual([track.vx, track.vy], [-4, 0]);
  track = sampleDrag(track.samples, box(-304, 435), 1150);
  assert.ok(Number.isFinite(track.vy) && track.vy < -320);
});

test('杯垫是独立沙箱窗口，首帧实测后无焦点显示，角色移动不改变杯垫，复位恢复间距', async t => {
  const { pet, bar, coaster, config, manager, invoke, timers, screen, dispose } = desktop(t);
  const { webPreferences, ...options } = bar.options;
  assert.equal(options.parent, undefined);
  for (const key of ['frame', 'resizable', 'hasShadow', 'show']) assert.equal(options[key], false);
  for (const key of ['transparent', 'skipTaskbar', 'alwaysOnTop']) assert.equal(options[key], true);
  assert.equal(options.backgroundColor, '#00000000');
  assert.equal(path.basename(webPreferences.preload), 'coaster-preload.js');
  assert.deepEqual([webPreferences.sandbox, webPreferences.nodeIntegration, webPreferences.contextIsolation], [true, false, true]);
  assert.ok(bar.file.endsWith(path.join('coaster', 'index.html')));
  assert.equal(bar.popup().action, 'deny');
  let prevented = false;
  bar.webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  assert.ok(!bar.isVisible());
  await invoke(bar, 'coaster:resize', 186);
  assert.ok(bar.isVisible() && !bar.focused);
  const home = box(pet.bounds.x - 198, 758, 186);
  assert.deepEqual(bar.bounds, home);
  assert.deepEqual(bar.top, [true, 'screen-saver']);
  for (const kind of ['drag', 'roam', 'follow', 'wall-crawl', 'bumper-bounce', 'toss', 'push']) {
    manager.moveBounds({ kind, x: 300, y: 100, insets: margins });
    assert.deepEqual(bar.bounds, home);
  }
  coaster.resize(370);
  assert.equal(bar.bounds.x + 370, home.x + 186);
  await invoke(pet, 'pet:reset-position');
  assert.equal(bar.bounds.x + 370, pet.bounds.x - 12);
  const saved = manager.snapshotConfig();
  manager.applyConfig({ ...config, pet: { ...config.pet, alwaysOnTop: false, skipTaskbar: false } });
  assert.ok(!bar.top[0] && !bar.skip);
  manager.restoreConfig(saved);
  assert.ok(bar.top[0] && bar.skip);
  assert.equal(timers.size, process.platform === 'win32' ? 2 : 0, 'shared watchdogs');
  dispose();
  assert.ok(bar.isDestroyed() && pet.isDestroyed());
  assert.equal(timers.size, 0);
  assert.deepEqual(screen.eventNames(), []);
});

test('手动隐藏、游戏、休眠互不覆盖，穿透锁同步且角色单独穿透时仍可拖杯垫', async t => {
  const { bar, pet, coaster, manager, invoke, timers, commands, drop } = desktop(t, { locked: true });
  coaster.resize(100);
  const home = bar.getBounds();
  assert.ok(bar.ignore && pet.ignore);
  drop(100, 300);
  assert.deepEqual(bar.bounds, home);
  assert.equal((await invoke(bar, 'coaster:chat')).ok, false);
  manager.setClickThroughLock(false);
  assert.ok(!bar.ignore && pet.ignore);
  drop(100, 300);
  assert.deepEqual(bar.bounds, box(100, 300));
  manager.toggleVisible();
  manager.setPaused(true, 'auto-game');
  manager.setPaused(true, 'suspend');
  manager.setPaused(false, 'suspend');
  manager.setPaused(false, 'auto-game');
  assert.ok(!bar.isVisible() && !pet.isVisible());
  assert.equal(timers.size, 0);
  assert.equal(bar.sent.at(-1)[1].paused, true);
  drop(600, 100);
  assert.deepEqual(bar.bounds, box(100, 300));
  assert.equal((await invoke(bar, 'coaster:chat')).ok, false);
  assert.deepEqual(commands, []);
  manager.revealPet();
  assert.ok(bar.isVisible() && pet.isVisible());
  assert.equal(bar.sent.at(-1)[1].paused, false);
  manager.setPaused(true, 'game');
  manager.resetPosition();
  assert.equal(bar.bounds.x, pet.bounds.x - 112);
  assert.ok(bar.isVisible());
  await invoke(pet, 'pet:set-click-through', true);
  assert.ok(bar.ignore && bar.sent.at(-1)[1].locked);
});

test('150% 与 125% 异高双屏使用 DIP，穿过接缝不掉进黑区，边缘折叠和热拔插后完整可见', t => {
  const { coaster, bar, pet, screen, primary, left, drop } = desktop(t);
  coaster.resize(200);
  drop(-830, 10);
  assert.deepEqual(bar.bounds, box(-830, 180, 200));
  drop(-785, 740);
  assert.deepEqual(bar.bounds, box(-785, 718, 200));
  drop(-120, 205);
  assert.deepEqual(bar.bounds, box(-120, 205, 200));
  drop(-1040, 200);
  coaster.resize(60);
  assert.deepEqual(bar.bounds, box(-1000, 200, 60));
  screen.displays = [primary];
  screen.emit('display-removed', {}, left);
  assert.equal(bar.bounds.x + 60 + 12, pet.bounds.x);
  drop(1270, 639);
  coaster.resize(420);
  assert.deepEqual(bar.bounds, box(860, 639, 420));
  coaster.resize(70);
  assert.deepEqual(bar.bounds, box(1210, 639, 70));
  primary.workArea = box(0, 0, 800, 600);
  screen.emit('display-metrics-changed');
  assert.ok(bar.bounds.x + 70 <= 800 && bar.bounds.y + 42 <= 600);
  screen.displays.push(left);
  screen.emit('display-added');
  drop(-475.8, 270.2);
  assert.deepEqual(bar.bounds, box(-476, 270, 70));
});

test('慢推仅允许桌宠主帧发起，推向跨屏接缝和任务栏时按可见边界停在当前屏', async t => {
  const { pet, bar, editor, handlers, invoke, primary, left } = desktop(t);
  const push = { x: -500, y: 200, kind: 'push', insets: margins };
  for (const event of [bar.event, editor, { ...pet.event, senderFrame: {} }]) {
    assert.equal((await handlers.get('pet:move-window')(event, push)).error, 'forbidden');
  }
  const first = await invoke(pet, 'pet:move-window', push);
  assert.equal(first.displayId, primary.id);
  assert.equal(first.bounds.x + margins.left, primary.workArea.x);
  assert.ok(first.hitLeft && first.clampedX);
  assert.equal(first.edgePeek, null);
  const drag = await invoke(pet, 'pet:move-window', { ...push, kind: 'drag' });
  assert.equal(drag.displayId, left.id);
  const last = await invoke(pet, 'pet:move-window', { ...push, x: 100, y: 1000 });
  assert.equal(last.displayId, left.id);
  assert.equal(last.bounds.x + last.bounds.width - margins.right, left.workArea.x + left.workArea.width);
  assert.equal(last.bounds.y + last.bounds.height - margins.bottom, left.workArea.y + left.workArea.height);
  assert.ok(last.hitRight && last.hitBottom && last.clampedX && last.clampedY);
});

test('跨不同 DPI 时 Windows 把窗口退回原屏，只补一次整窗跨越，后续不反复横跳', t => {
  const { coaster, bar, start, stroke } = desktop(t);
  coaster.resize(100);
  const set = t.mock.method(bar, 'setBounds', rect => {
    bar.bounds = rect.x === -51 ? { ...rect, x: -50 } : rect;
  });
  start();
  stroke('move', -51, 330);
  assert.equal(set.mock.callCount(), 2);
  assert.deepEqual(bar.bounds, box(-100, 330));
  stroke('move', -60, 330);
  assert.deepEqual(bar.bounds, box(-109, 330));
  stroke('end', -70, 330);
  assert.deepEqual(bar.bounds, box(-119, 330));
});

test('首次测量后同步扣除 6 DIP 光晕的实体，缩放、系统移动及复位均不产生拍击速度', async t => {
  const { coaster, pet, bar, manager, solids, invoke, drop } = desktop(t);
  const snapshot = () => invoke(pet, 'pet:get-bootstrap');
  const initial = await snapshot();
  assert.equal(initial.coasterSolid, null);
  assert.equal(initial.coasterSeq, 0);
  coaster.resize(100);
  const home = box(bar.bounds.x + 6, bar.bounds.y + 6, 88, 30);
  assert.deepEqual(solids, [{ solid: home, prevSolid: null, vx: 0, vy: 0, moved: false, seq: 1 }]);
  drop(-460, 330);
  const state = await snapshot();
  assert.deepEqual(state.coasterSolid, box(-454, 336, 88, 30));
  assert.equal(state.coasterSeq, 2);
  coaster.resize(186);
  assert.deepEqual(solids.at(-1), {
    solid: box(-497, 336, 174, 30), prevSolid: state.coasterSolid, moved: false, vx: 0, vy: 0, seq: 3,
  });
  bar.bounds = box(-360, 368, 185, 43);
  bar.emit('move');
  bar.emit('resize');
  assert.deepEqual(solids.at(-1), {
    solid: box(-354, 374, 173, 31), prevSolid: solids[2].solid, moved: false, vx: 0, vy: 0, seq: 4,
  });
  manager.resetPosition();
  assert.deepEqual(solids.at(-1), {
    solid: box(pet.bounds.x - 192, 764, 174, 30), prevSolid: solids[3].solid, moved: false, vx: 0, vy: 0, seq: 5,
  });
});

test('拖动保留每段实际路径和速度，单步飞越身体也只传几何，取消或卡边不会重复发包', async t => {
  const { coaster, pet, bar, manager, start, stroke, drop, tick, commands, solids, invoke } = desktop(t);
  manager.moveBounds({ x: 300, y: 100, insets: margins });
  const before = pet.getBounds();
  coaster.resize(100);
  drop(80, 250);
  start();
  tick(100);
  stroke('move', 100, 240);
  tick(20);
  stroke('move', 750, 240);
  assert.deepEqual(solids.slice(2), [
    { solid: box(106, 246, 88, 30), prevSolid: box(86, 256, 88, 30), moved: true, vx: 200, vy: -100, seq: 3 },
    { solid: box(756, 246, 88, 30), prevSolid: box(106, 246, 88, 30), moved: true,
      vx: 670000 / 120, vy: -10000 / 120, seq: 4 },
  ]);
  tick(150);
  stroke('move', 2000, 240);
  assert.equal(solids.at(-1).vx, 430000 / 150);
  stroke('move', 2500, 240);
  await invoke(bar, 'coaster:cancel');
  stroke('end', 350, 240);
  assert.equal(solids.length, 5);
  assert.deepEqual(commands, []);
  assert.deepEqual(pet.bounds, before);
});

test('连续慢推的逐段起点接续上个终点，原生回调和同一落点不会重复施力', t => {
  const { coaster, bar, start, stroke, drop, tick, solids } = desktop(t);
  coaster.resize(100);
  drop(100, 300);
  start();
  tick(40);
  stroke('move', 104, 300);
  for (let x = 105; x <= 112; x++) {
    tick(10);
    stroke('move', x, 300);
    bar.emit('move');
    bar.emit('resize');
    stroke('move', x, 300);
  }
  stroke('end', 112, 300);
  assert.equal(solids.length, 11);
  for (const [i, packet] of solids.slice(2).entries()) {
    assert.deepEqual(packet, {
      seq: i + 3, prevSolid: solids[i + 1].solid, solid: box(110 + i, 306, 88, 30),
      moved: true, vx: 100, vy: 0,
    });
  }
});

test('杯垫暂停、隐藏、穿透和销毁都清空实体，恢复仅重建当前矩形，不重放历史挥拍', async t => {
  const { coaster, manager, solids, bar, invoke, pet } = desktop(t);
  coaster.resize(100);
  const solid = solids[0].solid;
  for (const toggle of [
    value => manager.setPaused(value),
    value => manager.setClickThroughLock(value),
    value => value ? bar.hide() : bar.showInactive(),
  ]) {
    toggle(true);
    assert.equal(solids.at(-1).solid, null);
    assert.equal((await invoke(pet, 'pet:get-bootstrap')).coasterSolid, null);
    toggle(false);
    assert.deepEqual(solids.at(-1).solid, solid);
    assert.equal(solids.at(-1).prevSolid, null);
  }
  coaster.dispose();
  assert.equal(solids.at(-1).solid, null);
  assert.equal(solids.length, 8);
  assert.ok(solids.every(({ moved, vx, vy }, i) => !moved && !vx && !vy && solids[i].seq === i + 1));
});

test('拖放到脚下不吸附，只有显式收杯能开启专注，开关、暂停、穿透和重复点击均受保护', async t => {
  const { coaster, pet, bar, config, manager, drop, tick, invoke, timers, commands, handlers } = desktop(t);
  manager.moveBounds({ x: 300, y: 535, insets: margins });
  coaster.resize(100);
  drop(120, 758);
  drop(330, 758);
  tick(200);
  assert.deepEqual(commands, []);
  assert.ok(!handlers.has('pet:get-coaster-landing'));
  const enter = () => invoke(bar, 'coaster:enter-focus');
  config.features.focusCoasterTimer = false;
  assert.equal((await invoke(bar, 'coaster:get-state')).canFocus, false);
  assert.equal((await enter()).error, 'disabled');
  config.features.focusCoasterTimer = true;
  manager.setPaused(true);
  assert.equal((await enter()).error, 'inactive');
  manager.setPaused(false);
  manager.setClickThroughLock(true);
  assert.equal((await enter()).error, 'inactive');
  manager.setClickThroughLock(false);
  assert.deepEqual(commands, []);
  const before = timers.size;
  assert.equal((await enter()).ok, true);
  assert.equal(commands.at(-1).action, 'coasterFocus');
  await invoke(pet, 'pet:set-focus-state', true);
  assert.equal((await enter()).error, 'inactive');
  assert.equal(timers.size, before);
  tick(200);
  assert.deepEqual(bar.bounds, box(330, 758));
  assert.equal((await invoke(bar, 'coaster:leave-focus')).ok, true);
  assert.equal(commands.at(-1).action, 'coasterLeaveFocus');
  await invoke(pet, 'pet:set-focus-state', false);
  assert.equal((await invoke(bar, 'coaster:leave-focus')).ok, false);
});

test('三窗 IPC 拒绝错窗和子帧，阻止越界拖动、额外字段与伪造会话，配置、路径和聊天不进杯垫', async t => {
  const { config, invoke, handlers, bar, pet, editor, commands, dispose } = desktop(t);
  const fromBar = (channel, ...args) => invoke(bar, 'coaster:' + channel, ...args);
  const update = state => invoke(pet, 'pet:update-coaster', state);
  const bad = { ok: false, error: 'invalid_arguments' };
  for (const [channel, handler] of handlers) {
    const owner = channel.startsWith('coaster:') ? bar.event : channel.startsWith('settings:') ? editor : pet.event;
    for (const event of [pet.event, bar.event, editor, { ...owner, senderFrame: {} }, { sender: owner.sender }]) {
      if (event !== owner) assert.deepEqual(await handler(event), { ok: false, error: 'forbidden' }, channel);
    }
    if (channel.startsWith('coaster:')) {
      assert.deepEqual(await handler(owner, null), bad);
      assert.deepEqual(await handler(owner, 100, 200), bad);
    }
  }
  for (const width of [0, 47, 481, 1e8, Infinity, 60.5, '200', { width: 100 }]) {
    assert.deepEqual(await fromBar('resize', width), bad);
  }
  for (const point of [{}, { x: NaN }, { y: -Infinity }, { x: 131073 }, { y: '0' }, { phase: 'drag' }, { extra: 0 }]) {
    const move = { x: 1, y: 2, phase: 'start', ...point };
    if (!Object.keys(point).length) delete move.phase;
    assert.deepEqual(await fromBar('move', move), bad);
  }
  for (const key of [0, -2, '1', 1.5, {}, 2 ** 54]) assert.deepEqual(await fromBar('dismiss', key), bad);
  const hint = { key: 1, count: 2, label: 'CPU 负载高' };
  const content = { remainingSec: 0, song: '🎵 曲目', weatherText: '16°C 晴', pendingHint: hint };
  for (const fields of [{ history: [] }, { remainingSec: -1 }, { remainingSec: 1.2 }, { remainingSec: 86401 },
    { weatherText: 3 }, { song: 'a'.repeat(513) }, { pendingHint: { ...hint, key: 'session' } },
    { pendingHint: { ...hint, count: 0 } }, { pendingHint: { ...hint, sessionId: 'x' } }]) {
    assert.deepEqual(await update({ ...content, ...fields }), bad);
  }
  const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
  config.ai = { apiKey: a };
  config.agentHook = { token: b };
  await update({ ...content, song: '🎵 ' + path.resolve(__filename), weatherText: a, pendingHint: { ...hint, label: b } });
  assert.deepEqual(await fromBar('get-state'), {
    focusActive: false, canFocus: true, paused: false, locked: false, remainingSec: 0, song: '🎵 正在播放',
    weatherText: '', pendingHint: { ...hint, label: '待处理提醒' },
  });
  await update(content);
  assert.deepEqual(await fromBar('get-state'), { ...content, focusActive: false, canFocus: true, paused: false, locked: false });
  assert.equal((await fromBar('dismiss', 2)).error, 'stale_hint');
  assert.deepEqual(commands, []);
  await fromBar('dismiss', 1);
  assert.deepEqual(commands.pop(), { action: 'coasterDismiss', payload: 1 });
  await fromBar('chat');
  assert.ok(!pet.focused, '焦点交给独立输入条');
  assert.equal(commands.pop().action, 'coasterChat');
  await invoke(pet, 'pet:set-focus-state', true);
  assert.ok((await fromBar('chat')).ok);
  assert.equal(commands.pop().action, 'coasterChat', '专注中由角色显示轻提示');
  assert.equal((await fromBar('dismiss', 1)).ok, false);
  assert.deepEqual(commands, []);
  const stale = handlers.get('coaster:get-state');
  dispose();
  assert.equal(handlers.size, 0);
  assert.equal((await stale(bar.event)).error, 'forbidden');
});

test('两端预加载与专注状态机联动，拖到脚下只传几何，点沙漏收杯，轻点退出', async t => {
  const { bar, pet, config, manager, invoke, tick, commands } = desktop(t);
  function preload(win, file) {
    let bridge;
    const ipcRenderer = win.webContents;
    ipcRenderer.invoke = (channel, ...args) => invoke(win, channel, ...args);
    const contextBridge = { exposeInMainWorld(name, api) { bridge = api; } };
    const source = require('node:fs').readFileSync(path.join(__dirname, '../src/preload', file), 'utf8');
    require('node:vm').runInNewContext(source, { require: () => ({ contextBridge, ipcRenderer }) });
    return bridge;
  }
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const bridge = preload(pet, 'preload.js');
  const geometry = [];
  const unsubscribe = bridge.onCoasterSolid((...args) => geometry.push(args));
  t.after(unsubscribe);
  const view = mount(t, preload(bar, 'coaster-preload.js'));
  const { createEventBus } = await import('../src/renderer/core/event-bus.js');
  const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
  const bus = createEventBus();
  const machine = createPetStateMachine({
    config, bus, renderer: { play() {} }, packManifest: require('../pet-packs/femme-chibi-webm/pack.json'),
  });
  t.after(machine.dispose);
  t.after(bridge.onCommand(({ action }) => {
    if (action === 'coasterFocus') machine.enterFocus();
    if (action === 'coasterLeaveFocus') machine.leaveFocusMode();
  }));
  const content = { remainingSec: 0, weatherText: '19°C 多云', song: '', pendingHint: null };
  bus.on('focus:tick', ({ active, remainingSec }) => {
    bridge.updateCoaster({ ...content, remainingSec });
    bridge.setFocusState(active);
  });
  machine.start();
  await bridge.updateCoaster(content);
  await flush();
  assert.equal(view.byId('hud-sub').textContent, '19°C 多云');
  assert.ok(bar.isVisible());
  manager.moveBounds({ x: 300, y: 100, insets: margins });
  view.pointer('pointerdown', bar.bounds.x + 14, bar.bounds.y + 16);
  view.pointer('pointermove', 380, 270);
  view.pointer('pointermove', 375, 360);
  assert.equal(machine.getState().mode, 'idle');
  view.pointer('pointerup', 375, 360);
  await flush();
  tick(200);
  assert.equal(machine.getState().mode, 'idle');
  assert.deepEqual(commands, []);
  assert.equal(geometry.length, 3);
  assert.equal(geometry.at(-1).length, 1);
  assert.deepEqual(geometry.at(-1)[0].solid, box(367, 350, 89, 30));
  unsubscribe();
  assert.equal(pet.webContents.listenerCount('pet:coaster-solid'), 0);
  view.click('coaster-focus');
  await flush();
  assert.equal(machine.getState().mode, 'focused');
  assert.equal(view.byId('hud-sub').textContent, '⏳ 25:00');
  assert.deepEqual(commands.map(item => item.action), ['coasterFocus']);
  assert.deepEqual(bar.bounds, box(361, 344, 101));
  view.pointer('pointerdown', 405, 376);
  view.pointer('pointerup', 405, 376);
  await flush();
  assert.equal(machine.getState().mode, 'idle');
  assert.equal(view.byId('hud-sub').textContent, '19°C 多云');
  assert.equal(commands.at(-1).action, 'coasterLeaveFocus');
});

test('天气保持完整不压缩，仅长歌名溢出时启用无缝跑马灯且同状态不打断动画', t => {
  const css = require('node:fs').readFileSync(path.join(__dirname, '../src/coaster/coaster.css'), 'utf8');
  assert.match(css, /#coaster-weather\s*\{[^}]*flex:\s*none;/);
  assert.doesNotMatch(css, /#coaster-weather\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /@keyframes coaster-marquee/);

  const { host, byId, update, click } = mount(t);
  const wrap = byId('hud-sub-wrap');
  const label = byId('hud-sub');
  let labelWidth = 80;
  wrap.clientWidth = 120;
  host.getComputedStyle = () => ({ paddingLeft: '3px', paddingRight: '3px' });
  label.getBoundingClientRect = () => ({ width: labelWidth });

  // 短歌名不滚动
  update({ weatherText: '2°C 晴朗', song: '🎵 夜曲' });
  assert.equal(byId('coaster-weather').textContent, '2°C 晴朗');
  assert.ok(!label.classList.contains('marquee'));
  assert.ok(!wrap.classList.contains('scrolling'));

  // 长歌名溢出启用跑马灯，且只保留单份 textContent
  labelWidth = 210;
  update({ weatherText: '2°C 晴朗', song: "🎵 DEMON'S SHOWDOWN - Aiobahn +81" });
  assert.equal(label.textContent, "🎵 DEMON'S SHOWDOWN - Aiobahn +81");
  assert.equal(label.getAttribute('data-marquee'), "🎵 DEMON'S SHOWDOWN - Aiobahn +81");
  assert.ok(label.classList.contains('marquee'));
  assert.ok(wrap.classList.contains('scrolling'));
  assert.equal(label.style.getPropertyValue('--marquee-shift'), '-242.00px');
  assert.match(label.style.getPropertyValue('--marquee-duration'), /^\d+\.\d{2}s$/);

  // 无关状态更新（如 locked 切换）不清空/重置正在跑的动画
  let cleared = 0;
  const origRemove = label.classList.remove;
  label.classList.remove = key => { if (key === 'marquee') cleared++; origRemove(key); };
  update({ weatherText: '2°C 晴朗', song: "🎵 DEMON'S SHOWDOWN - Aiobahn +81", locked: true });
  update({ weatherText: '2°C 晴朗', song: "🎵 DEMON'S SHOWDOWN - Aiobahn +81", locked: false });
  assert.equal(cleared, 0);
  assert.ok(label.classList.contains('marquee'));

  // 折叠、专注或切回短歌后自动停止跑马灯
  click('coaster-toggle');
  assert.ok(!label.classList.contains('marquee'));
  assert.ok(!wrap.classList.contains('scrolling'));
  click('coaster-toggle');
  assert.ok(label.classList.contains('marquee'));
  update({ weatherText: '2°C 晴朗', song: "🎵 DEMON'S SHOWDOWN - Aiobahn +81", focusActive: true, remainingSec: 90 });
  assert.ok(!label.classList.contains('marquee'));
  assert.equal(label.getAttribute('data-marquee'), null);
});

test('按住杯垫切歌延后重排，只在松手或取消时应用最后一次宽度', t => {
  const { coaster, bar, solids, start, stroke, tick, drop } = desktop(t);
  coaster.resize(100);
  for (const end of ['end', 'cancel']) {
    drop(1170, 330);
    start();
    const count = solids.length;
    coaster.resize(220);
    coaster.resize(300);
    assert.equal(solids.length, count);
    assert.equal(bar.bounds.width, 100);
    tick(100);
    stroke('move', 1175, 330);
    assert.equal(solids.at(-1).vx, 50);
    if (end === 'end') stroke('end', 1175, 330);
    else coaster.cancel();
    assert.equal(bar.bounds.width, 300);
    assert.equal(solids.length, count + 2);
    assert.equal(solids.at(-1).moved, false);
    assert.equal(solids.at(-1).vx, 0);
    coaster.resize(100);
  }
});

test('按住连续切歌时胶囊与实体宽度同步，释放、取消、失焦及丢失捕获只重排最后一首', async t => {
  const { bar, coaster, invoke } = desktop(t);
  const view = mount(t, {
    getState: () => invoke(bar, 'coaster:get-state'),
    onState(fn) {
      const update = (_, state) => fn(state);
      bar.webContents.on('coaster:state', update);
      return () => bar.webContents.off('coaster:state', update);
    },
    resize: width => invoke(bar, 'coaster:resize', width),
    move: point => invoke(bar, 'coaster:move', point),
    cancel: () => invoke(bar, 'coaster:cancel'),
  });
  const label = view.byId('hud-sub');
  view.bar.getBoundingClientRect = () => ({ width: label.textContent.length > 3 ? 280 : 105 });
  const song = async title => {
    coaster.update({ song: title, weatherText: '', pendingHint: null, remainingSec: 0 });
    await new Promise(resolve => setImmediate(resolve));
  };
  const check = width => {
    assert.equal(view.bar.getBoundingClientRect().width, width);
    assert.equal(coaster.getGeometry().coasterSolid.width, width);
    assert.equal(bar.bounds.width, width + 12);
  };
  await song('长标题歌曲');
  for (const [i, end] of ['pointerup', 'pointercancel', 'blur', 'lostpointercapture'].entries()) {
    view.pointer('pointerdown');
    view.pointer('pointermove', 200);
    await song('过渡曲');
    const title = i % 2 ? '长标题歌曲' : '短歌';
    await song(title);
    check(i % 2 ? 105 : 280);
    if (end === 'blur') view.host.dispatchEvent(new Event(end));
    else view.pointer(end, 200);
    check(i % 2 ? 280 : 105);
    assert.equal(label.textContent, title);
  }
});

test('负坐标混合 DPI 补偿和被动重排重置速度与抓取起点', t => {
  const { coaster, bar, start, stroke, tick, solids, drop } = desktop(t);
  coaster.resize(100);
  drop(-47, 330);
  t.mock.method(bar, 'setBounds', rect => {
    bar.bounds = rect.x === -51 ? { ...rect, x: -50 } : rect;
  });
  start();
  tick(100);
  stroke('move', -51, 330);
  assert.equal(bar.bounds.x, -100);
  const passive = () => {
    const { moved, vx, vy } = solids.at(-1);
    assert.deepEqual({ moved, vx, vy }, { moved: false, vx: 0, vy: 0 });
  };
  passive();
  tick(50);
  stroke('move', -56, 330);
  assert.deepEqual(bar.bounds, box(-105, 330));
  assert.equal(solids.at(-1).vx, -100);
  bar.bounds = box(-300, 410);
  bar.emit('move');
  passive();
  tick(50);
  stroke('move', -61, 332);
  assert.deepEqual(bar.bounds, box(-305, 412));
  assert.equal(solids.at(-1).vx, -100);
  assert.equal(solids.at(-1).vy, 40);
});

test('杯垫进程崩溃、重载和窗口关闭立即撤销实体，旧页面测量必须等新文档就绪并握手', async t => {
  const { coaster, bar, start, stroke, solids, invoke } = desktop(t);
  coaster.resize(100);
  for (const event of ['render-process-gone', 'did-start-loading']) {
    start();
    coaster.resize(280);
    bar.webContents.emit(event);
    assert.equal(solids.at(-1).solid, null);
    assert.equal(coaster.getGeometry().coasterSolid, null);
    coaster.setPaused(true);
    coaster.setPaused(false);
    assert.equal(bar.isVisible(), false);
    assert.equal((await invoke(bar, 'coaster:get-state')).error, 'loading');
    assert.equal((await invoke(bar, 'coaster:resize', 280)).ok, false);
    assert.equal(bar.isVisible(), false);
    assert.equal(coaster.getGeometry().coasterSolid, null);
    bar.webContents.emit(event === 'render-process-gone' ? 'did-finish-load' : 'dom-ready');
    assert.equal((await invoke(bar, 'coaster:resize', 280)).ok, false);
    assert.equal(bar.isVisible(), false);
    await invoke(bar, 'coaster:get-state');
    assert.ok((await invoke(bar, 'coaster:resize', 110)).ok);
    assert.equal(coaster.getGeometry().coasterSolid.width, 98);
    assert.equal(bar.isVisible(), true);
    assert.equal(solids.at(-1).moved, false);
    assert.equal(solids.at(-1).prevSolid, null);
    const count = solids.length;
    stroke('move', 610, 300);
    assert.equal(solids.length, count);
  }
  bar.destroy();
  assert.equal(solids.at(-1).solid, null);
});
