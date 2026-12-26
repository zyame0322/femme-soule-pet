'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { createChatWindow } = require('../src/main/chat-window');
const { createBubbleWindow, bubbleBounds } = require('../src/main/bubble-window');
const { createDisplayBounds } = require('../src/main/display-bounds');
const { createWindowManager } = require('../src/main/window-manager');

const box = (x, y, width, height) => ({ x, y, width, height });
const insets = { left: 26, right: 42, top: 118, bottom: 21 };
const state = { ready: true, busy: false, expanded: false, focus: false, status: '', history: [] };
const repoRoot = path.resolve(__dirname, '..');

function desktop(t) {
  const windows = [], timers = new Set(), closed = [];
  const main = { id: 1, scaleFactor: 1.5, workArea: box(0, 0, 1280, 800) };
  const left = { id: 2, scaleFactor: 1.25, workArea: box(-1000, -100, 1000, 700) };
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => [main, left], getPrimaryDisplay: () => main,
    getCursorScreenPoint: () => ({ x: 596, y: 59 }),
  });
  t.mock.method(globalThis, 'setTimeout', fn => { timers.add(fn); return fn; });
  t.mock.method(globalThis, 'clearTimeout', fn => timers.delete(fn));
  function tick() {
    const [fn] = timers;
    assert.ok(timers.delete(fn));
    fn();
  }
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.calls = [];
      this.sent = [];
      this.focuses = 0;
      const { x, y, width, height } = options;
      this.bounds = box(x, y, width, height);
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, setWindowOpenHandler: handler => { this.popup = handler; },
        send: (...args) => this.sent.push(args),
      });
      this.event = { sender: this.webContents, senderFrame: this.webContents.mainFrame };
      windows.push(this);
    }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    isVisible() { return !!this.visible; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    focus() { this.focuses++; }
    hide() { this.visible = false; }
    setIgnoreMouseEvents(...args) { this.passthrough = args; }
    setAlwaysOnTop() {}
    setSkipTaskbar() {}
    getBounds() { return { ...this.bounds }; }
    setBounds(next) { this.calls.push(next); this.bounds = next; }
    loadFile(file) { this.file = file; return this.loading.promise; }
    loading = Promise.withResolvers();
    ready() { this.webContents.emit('did-finish-load'); this.loading.resolve(); }
  }
  const config = { pet: { baseWidth: 208, baseHeight: 286, scale: 1 }, physics: {} };
  const displays = createDisplayBounds(screen);
  const windowManager = createWindowManager({ repoRoot, config, displays, electron: { screen, BrowserWindow } });
  windowManager.createPetWindow();
  const move = (x, y) => windowManager.moveBounds({ x, y, insets });
  move(500, 100);
  const coaster = {};
  const chat = createChatWindow({
    repoRoot, BrowserWindow, displays, windowManager, onClose: () => closed.push(true),
    coasterWindow: { getGeometry: () => coaster },
  });
  const bubble = createBubbleWindow({
    repoRoot, BrowserWindow, displays, windowManager, chatWindow: chat, send: (...args) => closed.push(args),
    coasterWindow: {
      getBounds: () => coaster.coasterSolid,
      onBoundsChanged(fn) { coaster.changed = fn; return () => { coaster.changed = null; }; },
    },
  });
  t.after(() => { bubble.dispose(); chat.close(); windowManager.dispose(); });
  return { chat, bubble, windows, move, main, screen, windowManager, config, timers, tick, closed, coaster };
}

const speech = { id: 1, segments: ['早上好呀。'], thought: false, durationMs: 4500 };

test('轻聊输入时气泡按可见头顶居中，不抢焦点；测量、跨屏和缩放后重算尖角与悬停坐标', t => {
  const { chat, bubble, windows, move, windowManager, config, timers, coaster } = desktop(t);
  chat.show({ ...state, focus: true });
  const bar = windows[1];
  bar.ready();
  assert.equal(windows.length, 2);
  assert.equal(timers.size, 0);
  assert.ok(bubble.show(speech));
  const win = windows[2];
  assert.ok(!win.options.focusable && win.options.transparent && !win.options.frame);
  assert.deepEqual(win.options.webPreferences, {
    preload: path.join(repoRoot, 'src', 'preload', 'bubble-preload.js'),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  });
  assert.equal(win.file, path.join(repoRoot, 'src', 'bubble', 'index.html'));
  assert.deepEqual(win.popup(), { action: 'deny' });
  const event = new Event('will-navigate', { cancelable: true });
  win.webContents.emit('will-navigate', event);
  assert.ok(event.defaultPrevented);
  const inactive = t.mock.method(win, 'showInactive');
  win.ready();
  assert.deepEqual(win.sent.at(-1)[1].layout.pointer, { x: 158, y: 30 });
  bubble.measure(1, 60);
  assert.deepEqual(win.bounds, box(438, 149, 316, 60));
  assert.deepEqual(win.sent.at(-1)[1].pointer, { x: 158, y: -90 });
  assert.deepEqual(win.passthrough, [true, { forward: true }]);
  assert.equal(inactive.mock.callCount(), 1);
  assert.equal(win.focuses, 0);
  assert.equal(bar.focuses, 1);
  move(-1026, 60);
  assert.equal(bar.bounds.x, -1000);
  assert.deepEqual(win.bounds, box(-1000, 109, 316, 60));
  assert.equal(win.sent.at(-1)[1].tailX, 70);
  move(1100, 20);
  assert.equal(win.bounds.x, 964);
  assert.equal(win.sent.at(-1)[1].tailX, 232);
  move(500, 300);
  windowManager.applyConfig({ ...config, pet: { ...config.pet, scale: 1.5 } });
  assert.equal(win.bounds.x, bar.bounds.x);
  assert.equal(win.bounds.y + 60 + 9, windowManager.getWindowBounds().y + windowManager.getVisualInsets().top);
  bubble.hide();
  assert.ok(!win.isVisible());
  assert.equal(coaster.changed, null);
  assert.deepEqual(win.passthrough, [true]);
  assert.equal(timers.size, 0);
  const n = win.calls.length;
  move(550, 310);
  assert.equal(win.calls.length, n);
  assert.notEqual(bar.bounds.x, win.bounds.x);
});

test('贴顶翻到脚下，打开轻聊移到侧面，拖动杯垫后换侧，收起轻聊重新贴脚', t => {
  const { chat, bubble, windows, move, coaster, timers } = desktop(t);
  move(500, -118);
  bubble.show(speech);
  const win = windows[1];
  win.ready();
  bubble.measure(1, 140);
  assert.deepEqual(win.bounds, box(438, 156, 316, 140));
  assert.equal(win.sent.at(-1)[1].edge, 'below');
  chat.show(state);
  const bar = windows[2];
  bar.ready();
  assert.equal(win.sent.at(-1)[1].edge, 'right');
  assert.ok(win.bounds.y + win.bounds.height <= bar.bounds.y);
  coaster.coasterSolid = box(win.bounds.x, 0, 280, 42);
  coaster.changed();
  assert.equal(win.sent.at(-1)[1].edge, 'left');
  chat.close();
  assert.equal(win.sent.at(-1)[1].edge, 'below');
  bubble.hide();
  assert.equal(timers.size, 0);
});

test('窄屏上三颗气泡至少各留一行，并避开展开的聊天历史', () => {
  const { rect } = bubbleBounds(box(90, 110, 140, 200), box(0, 0, 300, 600), 200, [box(0, 338, 300, 248)], 3);
  assert.equal(rect.width, 300);
  assert.ok(rect.y >= 0 && rect.height >= 156 && rect.y + rect.height <= 338);
});

test('气泡取消时即使仍在加载也清零，未响应的页面超时只回退最新一条', t => {
  const { bubble, windows, tick, timers, coaster, closed } = desktop(t);
  bubble.show(speech);
  bubble.hide();
  assert.equal(timers.size, 0);
  windows[1].ready();
  assert.equal(windows[1].sent.length, 0);
  bubble.show({ ...speech, id: 2 });
  bubble.show({ ...speech, id: 3 });
  assert.equal(timers.size, 1);
  tick();
  assert.equal(timers.size, 0);
  assert.equal(coaster.changed, null);
  assert.ok(windows[1].isDestroyed());
  assert.deepEqual(closed.at(-1), ['pet:bubble-end', { id: 3, failed: true }]);
});

test('轻聊条按需创建，拒绝弹窗、导航和子框架，首屏历史更新保留草稿与焦点', t => {
  const { windows, chat, closed, move, timers } = desktop(t);
  assert.equal(windows.length, 1);
  assert.equal(chat.isOpen(), false);
  assert.ok(chat.show({ ...state, focus: true, draft: '写了一半' }));
  const [pet, win] = windows;
  assert.equal(win.options.transparent, true);
  assert.equal(win.options.frame, false);
  assert.equal(win.file, path.join(repoRoot, 'src', 'chat', 'index.html'));
  assert.deepEqual(win.options.webPreferences, {
    preload: path.join(repoRoot, 'src', 'preload', 'chat-preload.js'),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  });
  assert.deepEqual(win.popup(), { action: 'deny' });
  const event = new Event('will-navigate', { cancelable: true });
  win.webContents.emit('will-navigate', event);
  assert.equal(event.defaultPrevented, true);
  const history = [{ role: 'user', content: '上一轮' }];
  chat.show({ ...state, history });
  assert.equal(win.sent.length, 0);
  win.ready();
  assert.deepEqual(win.sent, [['chat:state', { ...state, history, focus: true, draft: '写了一半' }]]);
  assert.ok(chat.isChatFrame(win.event));
  assert.ok(!chat.isChatFrame(pet.event) && !chat.isChatFrame({ ...win.event, senderFrame: {} }));
  chat.show({ ...state, ready: false });
  assert.equal(win.bounds.height, 52, '未配置时提示也留在单行输入条内');
  assert.equal(win.focuses, 1);
  chat.show({ ...state, focus: true });
  assert.equal(win.bounds.height, 52);
  assert.equal(win.focuses, 2);
  chat.close();
  chat.close();
  assert.ok(win.destroyed && !chat.isChatFrame(win.event));
  assert.equal(closed.length, 0);
  const count = win.calls.length;
  move(50, 60);
  assert.equal(win.calls.length, count);
  assert.equal(timers.size, 0);
});

test('按实际可见身体居中、脚底留 9 DIP，跟随跨屏拖动、工作区变更与角色缩放', t => {
  const { chat, move, windows, main, screen, windowManager, config } = desktop(t);
  chat.show(state);
  const win = windows[1];
  win.ready();
  assert.deepEqual(win.bounds, box(438, 374, 316, 52));
  move(-1026, -150);
  assert.deepEqual(win.bounds, box(-1000, 145, 316, 52), '贴顶时气泡移到脚下，预留整个底边');
  move(1100, 20);
  assert.deepEqual(win.bounds, box(964, 294, 316, 52));
  main.workArea = box(0, 0, 1200, 800);
  screen.emit('display-metrics-changed');
  assert.deepEqual(win.bounds, box(884, 294, 316, 52));
  move(300, 160);
  windowManager.applyConfig({ ...config, pet: { ...config.pet, scale: 1.5 } });
  assert.deepEqual(win.bounds, box(234, 434, 316, 52));
});

test('贴任务栏避让到脚侧，避开杯垫，展开和收起历史每帧均在工作区内，关闭即停', t => {
  const { chat, move, windows, coaster, timers, tick } = desktop(t);
  move(1100, 535);
  coaster.coasterSolid = box(820, 758, 280, 42);
  chat.show(state);
  const win = windows[1];
  win.ready();
  assert.deepEqual(win.bounds, box(801, 697, 316, 52));
  chat.show({ ...state, expanded: true });
  assert.ok(win.bounds.height > 52 && win.bounds.height < 248);
  for (let n = 0; n < 10 && timers.size; n++) tick();
  assert.equal(timers.size, 0);
  assert.deepEqual(win.bounds, box(801, 501, 316, 248));
  chat.show(state);
  for (let n = 0; n < 10 && timers.size; n++) tick();
  assert.deepEqual(win.bounds, box(801, 697, 316, 52));
  for (const { x, y, width, height } of win.calls) {
    assert.ok(x >= 0 && x + width < 1126 && y >= 0 && y + height < 758);
  }
  move(-26, 535);
  assert.deepEqual(win.bounds, box(149, 748, 316, 52));
  chat.show({ ...state, expanded: true });
  assert.equal(timers.size, 1);
  chat.close();
  assert.equal(timers.size, 0);
});

test('脚下只够输入条时从展开首帧起选定一侧，输入行上下位置不跳变', t => {
  const { chat, move, windows, timers, tick } = desktop(t);
  move(500, 400);
  chat.show(state);
  const win = windows[1];
  win.ready();
  assert.deepEqual(win.bounds, box(438, 674, 316, 52));
  chat.show({ ...state, expanded: true });
  for (let n = 0; n < 10 && timers.size; n++) tick();
  assert.equal(win.bounds.height, 248);
  for (const { x, y, height } of win.calls) {
    assert.equal(x, 201);
    assert.equal(y + height, 726);
  }
});

test('窄屏无法左右避让时向上缩短历史区，保持在任务栏和角色气泡之外', t => {
  const { chat, move, windows, main, screen } = desktop(t);
  main.workArea = box(0, 0, 286, 360);
  screen.emit('display-metrics-changed');
  move(47, 95);
  chat.show({ ...state, expanded: true });
  assert.deepEqual(windows[1].bounds, box(0, 0, 286, 86));
  main.workArea = box(0, 0, 640, 180);
  screen.emit('display-metrics-changed');
  move(224, -85);
  assert.deepEqual(windows[1].bounds, box(0, 0, 241, 180), '高度不足时压窄至脚侧，不遮挡面部');
});

test('暂停时禁止创建，加载失败和异常关闭只通知一次，旧窗口延迟回调不影响重开', async t => {
  const { windows, chat, closed, windowManager } = desktop(t);
  windowManager.setPaused(true);
  assert.equal(chat.show(state), false);
  assert.equal(windows.length, 1);
  windowManager.setPaused(false);
  chat.show(state);
  windows[1].loading.reject(new Error('load failed'));
  await Promise.resolve();
  assert.equal(closed.length, 1);
  chat.show(state);
  windows[2].webContents.emit('render-process-gone');
  assert.equal(closed.length, 2);
  chat.show(state);
  windows[2].ready();
  windows[2].webContents.emit('preload-error');
  assert.equal(closed.length, 2);
  assert.ok(chat.isOpen());
  windows[3].destroy();
  assert.equal(closed.length, 3);
  chat.show(state);
  windows[4].webContents.emit('did-start-loading');
  windows[4].ready();
  windows[4].webContents.emit('did-start-loading');
  assert.equal(closed.length, 4);
  assert.equal(chat.isOpen(), false);
});
