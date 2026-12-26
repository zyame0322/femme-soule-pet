'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  clampWindowRectToDisplays, ensureRectVisibleInDisplays, detectEdgePeekInWorkAreas, createDisplayBounds,
} = require('../src/main/display-bounds');
const { createWindowManager, resolveConfiguredWindowSize } = require('../src/main/window-manager');

const rect = (x, y, width = 320, height = 320) => ({ x, y, width, height });
const primary = { id: 1, workArea: rect(0, 0, 1920, 1040), scaleFactor: 1.5 };
const left = { id: 0, workArea: rect(-1280, 240, 1280, 800), scaleFactor: 1 };
const screens = [left, primary];
const dpiScreens = [
  { ...primary, workArea: rect(0, 0, 2560, 1392) },
  { ...left, workArea: rect(-2560, 200, 2560, 1392) },
];
const lock = { confineToCurrentDisplay: true, lockedDisplayId: left.id };

test('portrait work area constraints, contacts and peeking use only the visible pet', () => {
  const insets = { top: 181, left: 51, right: 51, bottom: 32 };
  const options = { insets };
  const target = (x, y) => rect(x, y, 320, 440);
  const top = clampWindowRectToDisplays(target(-500, -500), [primary], options);
  assert.deepEqual(top.rect, target(-51, -181));
  assert.ok(top.hitLeft && top.hitTop && !top.hitBottom && !top.hitRight);
  assert.deepEqual(ensureRectVisibleInDisplays(top.rect, [primary], primary, options), top.rect);
  assert.equal(detectEdgePeekInWorkAreas(top.rect, [primary], 0, options).side, 'left');
  assert.equal(detectEdgePeekInWorkAreas(target(-51, 300), screens, 0, options), null);
  const floor = clampWindowRectToDisplays(target(1651, 632), screens, options);
  assert.ok(floor.hitBottom && floor.hitRight && !floor.clampedX && !floor.clampedY);
  assert.equal(detectEdgePeekInWorkAreas(floor.rect, screens, 0, options).side, 'right');
  assert.deepEqual(ensureRectVisibleInDisplays(target(5000, 2000), screens, primary, options), target(1627, 632));
  const tiny = { id: 2, workArea: rect(0, 0, 218, 227) };
  assert.deepEqual(clampWindowRectToDisplays(target(0, 0), [tiny], options).rect, top.rect);
  const excessive = { top: 1000, bottom: 1000, left: Number.MAX_VALUE, right: Number.MAX_VALUE };
  const limited = clampWindowRectToDisplays(target(-5000, -5000), [primary], { insets: excessive });
  assert.deepEqual(limited.rect, target(-152, -212));
  assert.ok(limited.hitLeft && limited.hitTop);
});

test('wall crawling locks the display, retains insets on resize, rollback, reveal and reset', t => {
  const { manager, win } = createDesktop(t, false, null, { baseHeight: 440 });
  const insets = { top: 318, left: 67, right: 67, bottom: 16 };
  const moved = manager.moveBounds({ kind: 'wall-crawl', x: -700, y: 1000, insets });
  assert.deepEqual(moved.bounds, rect(-67, 616, 320, 440));
  assert.equal(moved.displayId, primary.id);
  manager.revealPet();
  assert.deepEqual(win.getBounds(), moved.bounds);
  const snapshot = manager.snapshotConfig();
  manager.applyConfig({ pet: { baseWidth: 320, baseHeight: 440, scale: 1.5 }, physics: {} });
  assert.equal(win.getBounds().y, 1040 - 660 + 24);
  assert.deepEqual(manager.getVisualInsets(), { top: 477, left: 101, right: 101, bottom: 24 });
  manager.restoreConfig(snapshot);
  assert.deepEqual(win.getBounds(), moved.bounds);
  assert.deepEqual(manager.resetPosition(), rect(1643, 616, 320, 440));
  const inverted = { top: 136, left: 67, right: 67, bottom: 198 };
  manager.moveBounds({ kind: 'wall-crawl', x: -67, y: -136, insets: inverted });
  manager.applyConfig({ pet: { baseWidth: 320, baseHeight: 440, scale: 2.5 }, physics: {} });
  assert.deepEqual(win.getBounds(), rect(-168, -340, 800, 1100));
});

test('display lock survives target movement to another work area and falls back only after removal', () => {
  const target = rect(700, 0);
  assert.deepEqual(clampWindowRectToDisplays(target, screens, lock), {
    rect: rect(-320, 240), displayId: left.id, workArea: left.workArea,
    clampedX: true, clampedY: true, hitLeft: false, hitRight: true, hitTop: true, hitBottom: false,
  });
  assert.deepEqual(clampWindowRectToDisplays(target, [primary], lock).rect, target);
  assert.equal(clampWindowRectToDisplays(target, [], lock), null);
});

test('combined desktop gaps choose the nearest real work area and keep the whole window inside', () => {
  // Both centers are in the gap above the left screen, but far apart horizontally.
  const aboveLeft = clampWindowRectToDisplays(rect(-1160, -100), screens);
  assert.deepEqual(aboveLeft.rect, rect(-1160, 240));
  assert.equal(aboveLeft.displayId, left.id);
  const nearPrimary = clampWindowRectToDisplays(rect(-170, -100), screens);
  assert.deepEqual(nearPrimary.rect, rect(0, 0));
  assert.equal(nearPrimary.displayId, primary.id);
  assert.deepEqual(clampWindowRectToDisplays(rect(8000, 6000), screens).rect, rect(1600, 720));
  assert.deepEqual(clampWindowRectToDisplays(rect(-1000, 0, 2000, 1800), screens, lock).rect, left.workArea);
});

test('the center decides seam ownership and a flush edge signals contact without clamping', () => {
  assert.equal(clampWindowRectToDisplays(rect(-161, 300), screens).displayId, left.id);
  assert.equal(clampWindowRectToDisplays(rect(-160, 300), screens).displayId, primary.id);
  assert.deepEqual(clampWindowRectToDisplays(rect(-1280, 720), screens), {
    rect: rect(-1280, 720), displayId: left.id, workArea: left.workArea,
    clampedX: false, clampedY: false, hitLeft: true, hitRight: false, hitTop: false, hitBottom: true,
  });
});

test('visibility recovery preserves valid positions, fixes partial overhang and anchors an invalid center', () => {
  const ensure = bounds => ensureRectVisibleInDisplays(bounds, screens, primary);
  assert.deepEqual(ensure(rect(-900, 400)), rect(-900, 400));
  assert.deepEqual(ensure(rect(-900, 120)), rect(-900, 240));
  assert.deepEqual(ensure(rect(320, 800)), rect(320, 720));
  assert.deepEqual(ensure(rect(-900, 0)), rect(1576, 720));
  assert.deepEqual(ensure(rect(1905, 990)), rect(1576, 720));
});

test('P2-05 edge peek respects exact thresholds at outer and locked edges only', () => {
  assert.deepEqual(detectEdgePeekInWorkAreas(rect(-1254, 340), screens), { side: 'left', workArea: left.workArea });
  assert.equal(detectEdgePeekInWorkAreas(rect(-1253, 340), screens), null);
  assert.deepEqual(detectEdgePeekInWorkAreas(rect(1574, 340), screens), { side: 'right', workArea: primary.workArea });
  assert.equal(detectEdgePeekInWorkAreas(rect(1573, 340), screens), null);
  for (const x of [-346, -320, -319, -1, 0, 1, 26]) {
    assert.equal(detectEdgePeekInWorkAreas(rect(x, 340), screens), null, String(x));
  }
  const displays = createDisplayBounds({ getAllDisplays: () => screens });
  assert.deepEqual(displays.detectEdgePeek(rect(-346, 340), 26, lock), { side: 'right', workArea: left.workArea });
  assert.equal(displays.detectEdgePeek(rect(-347, 340), 26, lock), null);
  assert.deepEqual(displays.detectEdgePeek(rect(0, 340), 0, { ...lock, lockedDisplayId: primary.id }),
    { side: 'left', workArea: primary.workArea });
  assert.equal(detectEdgePeekInWorkAreas(rect(1, 0), screens, 0), null);
  assert.equal(detectEdgePeekInWorkAreas(rect(0, 0), screens, 0).side, 'left');
  assert.equal(detectEdgePeekInWorkAreas(rect(0, 239), screens, 0).side, 'left');
  assert.equal(detectEdgePeekInWorkAreas(rect(0, 240), screens, 0), null);
  assert.equal(detectEdgePeekInWorkAreas(rect(-1280, -100), screens), null);
});

test('P1-05 a 1 DIP move near an uneven seam never jumps 159 DIP sideways', () => {
  const right = { id: 2, workArea: rect(1920, 0, 1920, 800) };
  for (const [x, y, display] of [[1759, 480, primary], [1759, 481, primary], [1760, 481, right]]) {
    for (const pair of [[primary, right], [right, primary]]) {
      assert.deepEqual(clampWindowRectToDisplays(rect(x, y), pair), {
        rect: rect(x, 480), displayId: display.id, workArea: display.workArea,
        clampedX: false, clampedY: y !== 480,
        hitLeft: false, hitRight: false, hitTop: false, hitBottom: true,
      });
    }
  }
  // The shared floor is passable downwards only when the window is wholly on the taller display.
  assert.equal(clampWindowRectToDisplays(rect(1600, 480), [primary, right]).hitBottom, false);
  assert.equal(clampWindowRectToDisplays(rect(1601, 480), [primary, right]).hitBottom, true);
  assert.equal(clampWindowRectToDisplays(rect(1600, 481), [primary, right]).hitRight, true);
  const narrowTop = { id: 3, workArea: rect(0, -1920, 800, 1920) };
  assert.deepEqual(clampWindowRectToDisplays(rect(481, -159), [primary, narrowTop]), {
    rect: rect(480, -159), displayId: primary.id, workArea: primary.workArea,
    clampedX: true, clampedY: false,
    hitLeft: false, hitRight: true, hitTop: false, hitBottom: false,
  });
});

test('P1-05 and P2-02 the nearest full-size placement wins over a closer undersized display', () => {
  const narrow = { id: 1, workArea: rect(0, 0, 1280, 1040) };
  const adjacent = { id: 2, workArea: rect(1280, 0, 1920, 1040) };
  for (const x of [1, 0]) {
    for (const pair of [[narrow, adjacent], [adjacent, narrow]]) {
      assert.deepEqual(clampWindowRectToDisplays(rect(x, 0, 1500), pair), {
        rect: rect(x, 0, 1500), displayId: narrow.id, workArea: narrow.workArea,
        clampedX: false, clampedY: false, hitLeft: x === 0, hitRight: false, hitTop: true, hitBottom: false,
      });
    }
  }
  const short = { id: 2, workArea: rect(1920, 0, 1920, 800) };
  for (const x of [1759, 1760, 1761, 1920, 3000]) {
    assert.deepEqual(clampWindowRectToDisplays(rect(x, 0, 320, 960), [primary, short]), {
      rect: rect(1600, 0, 320, 960), displayId: primary.id, workArea: primary.workArea,
      clampedX: true, clampedY: false, hitLeft: false, hitRight: true, hitTop: true, hitBottom: false,
    });
  }
  assert.deepEqual(clampWindowRectToDisplays(rect(1760, 0, 320, 960), [primary, short],
    { confineToCurrentDisplay: true, lockedDisplayId: short.id }).rect, rect(1920, 0, 320, 800));
});

test('P1-05 nearest position and contacts match an exhaustive two-screen grid', () => {
  const origin = rect(0, 0, 7, 7);
  // Unequal screens, a 1 DIP gap, insufficient overlap and a corner.
  for (const other of [rect(-6, 2, 6, 7), rect(2, -6, 6, 6), rect(8, 0, 5, 5),
    rect(7, 6, 5, 5), rect(7, 7, 6, 6), rect(-2, 2, 2, 7), rect(2, -1, 6, 1)]) {
    const pair = [origin, other].map((workArea, id) => ({ workArea, id }));
    const points = [];
    const legal = (x, y) => {
      for (let px = x; px < x + 3; px++) {
        for (let py = y; py < y + 2; py++) {
          if (!pair.some(({ workArea: a }) => px >= a.x && px < a.x + a.width
            && py >= a.y && py < a.y + a.height)) return false;
        }
      }
      return true;
    };
    for (let x = -6; x < 14; x++) {
      for (let y = -6; y < 14; y++) if (legal(x, y)) points.push([x, y]);
    }
    for (let tx = -7; tx <= 14; tx++) {
      for (let ty = -7; ty <= 14; ty++) {
        const moved = clampWindowRectToDisplays(rect(tx, ty, 3, 2), pair);
        const { x, y } = moved.rect;
        assert.deepEqual(moved.rect, rect(x, y, 3, 2));
        assert.ok(legal(x, y));
        const distance = (a, b) => (tx - a) ** 2 + (ty - b) ** 2;
        assert.equal(distance(x, y), Math.min(...points.map(([a, b]) => distance(a, b))));
        assert.deepEqual([moved.clampedX, moved.clampedY, moved.hitLeft, moved.hitRight, moved.hitTop, moved.hitBottom],
          [tx !== x, ty !== y, !legal(x - 1, y), !legal(x + 1, y), !legal(x, y - 1), !legal(x, y + 1)]);
      }
    }
  }
});

function createDesktop(t, confineToCurrentDisplay = true, initialPosition = { x: -960, y: 300 },
  petOptions = {}, displays = screens) {
  const screen = new EventEmitter();
  screen.displays = displays;
  screen.getAllDisplays = () => screen.displays;
  screen.getPrimaryDisplay = () => screen.displays.find(d => d.id === primary.id);
  const messages = [];
  const watchdogs = new Set();
  t.mock.method(globalThis, 'setInterval', (fn, period) => {
    const timer = { fn, period };
    watchdogs.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', timer => watchdogs.delete(timer));
  class BrowserWindow {
    constructor({ x, y, width, height }) {
      this.bounds = rect(x, y, width, height);
      this.visible = true;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = (channel, payload) => messages.push({ channel, payload });
    }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    isVisible() { return this.visible; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    isDestroyed() { return Boolean(this.destroyCount); }
    destroy() { this.destroyCount = (this.destroyCount ?? 0) + 1; }
    setAlwaysOnTop(value) { this.topmost = value; }
    setSkipTaskbar(value) { this.skipTaskbar = value; }
    setIgnoreMouseEvents(value) { this.ignoreMouse = value; }
    loadFile() {}
  }
  const manager = createWindowManager({
    repoRoot: __dirname,
    config: {
      pet: {
        baseWidth: 320, baseHeight: 320, scale: 1, initialPosition,
        alwaysOnTop: true, skipTaskbar: true, confineToCurrentDisplay, ...petOptions,
      },
      physics: {},
    },
    displays: createDisplayBounds(screen),
    electron: { screen, BrowserWindow },
  });
  const win = manager.createPetWindow();
  t.after(() => manager.dispose());
  return { manager, win, messages, screen, watchdogs };
}

test('unplug and metrics changes resynchronize renderer geometry and lock to the surviving screen', t => {
  const { screen, manager, messages, win } = createDesktop(t);
  assert.deepEqual(win.getBounds(), rect(-960, 300));
  const first = manager.moveBounds({ x: 700.5, y: 555.8 });
  assert.deepEqual(first.bounds, rect(-320, 556));
  assert.equal(first.displayId, left.id);
  assert.ok(first.clampedX && first.hitRight);
  screen.displays = [primary];
  screen.emit('display-removed', {}, left);
  assert.deepEqual(win.getBounds(), rect(1576, 720));
  const smaller = { ...primary, workArea: rect(0, 0, 1280, 760) };
  screen.displays = [smaller];
  screen.emit('display-metrics-changed', {}, smaller, ['workArea']);
  assert.deepEqual(win.getBounds(), rect(960, 440));
  assert.equal(messages.at(-1).channel, 'pet:command');
  assert.equal(messages.at(-1).payload.action, 'syncGeometry');
  assert.deepEqual(messages.at(-1).payload.payload.bounds, win.getBounds());
  screen.displays = [smaller, left];
  screen.emit('display-added', {}, left);
  assert.equal(manager.moveBounds(rect(-960, 300)).displayId, primary.id);
});

test('unconfined window moves cross the seam in desktop coordinates and preserve current size', t => {
  const { manager, win } = createDesktop(t, false);
  const moved = manager.moveBounds({ x: -32, y: 860 });
  assert.deepEqual(moved, {
    bounds: rect(-32, 720), displayId: primary.id, workArea: primary.workArea,
    clampedX: false, clampedY: true, hitLeft: false, hitRight: false, hitTop: false, hitBottom: true,
  });
  assert.deepEqual(win.getBounds(), moved.bounds);
  assert.equal(manager.moveBounds({ x: -500, y: 500 }).displayId, left.id);
  win.setBounds(rect(-1200, -800));
  manager.revealPet();
  assert.deepEqual(win.getBounds(), rect(1576, 720));
});

test('150% DPI rounding never feeds back into size, wall contact or config geometry', t => {
  const { manager, win, messages } = createDesktop(t, false, { x: 2179, y: 401 }, {}, dpiScreens);
  const write = t.mock.method(win, 'setBounds');
  win.getBounds = () => {
    const { x, y, width, height } = win.bounds;
    return rect(x, y, width + (x & 1), height + (y & 1));
  };
  for (let i = 0; i < 30; i++) {
    const x = 2181 + 2 * i;
    const moved = manager.moveBounds({ x, y: 401, kind: 'roam' });
    assert.deepEqual(win.bounds, rect(x, 401));
    assert.deepEqual(moved.bounds, rect(x, 401));
    assert.equal(moved.hitRight, false);
  }
  assert.deepEqual(win.getBounds(), rect(2239, 401, 321, 321));
  manager.ensureVisible(true);
  assert.equal(write.mock.callCount(), 30);
  assert.deepEqual(messages.at(-1).payload.payload.bounds, rect(2239, 401));
  assert.equal(manager.moveBounds({ x: 2240, y: 401, kind: 'roam' }).hitRight, true);

  manager.moveBounds({ x: 801, y: 501, kind: 'drag' });
  const previous = manager.snapshotConfig();
  assert.deepEqual(previous.bounds, rect(801, 501));
  manager.applyConfig({ pet: { baseWidth: 320, baseHeight: 320, scale: 1.5 }, physics: {} });
  assert.deepEqual(win.bounds, rect(721, 341, 480, 480));
  assert.deepEqual(manager.getWindowBounds(), win.bounds);
  manager.restoreConfig(previous);
  assert.deepEqual(win.bounds, rect(801, 501));
  assert.deepEqual(manager.getWindowBounds(), win.bounds);
});

test('logical bounds retain a small-screen clamp and recover configured size when space returns', t => {
  const small = { ...primary, workArea: rect(0, 0, 319, 240) };
  const { manager, screen, win } = createDesktop(t, true, null, {}, [small]);
  win.getBounds = () => ({ ...win.bounds, width: win.bounds.width + 1, height: win.bounds.height + 2 });
  assert.deepEqual(manager.getWindowBounds(), small.workArea);
  assert.deepEqual(manager.moveBounds({ x: 5, y: 5, kind: 'roam' }).bounds, small.workArea);
  screen.displays = [primary];
  screen.emit('display-metrics-changed');
  assert.deepEqual(win.bounds, rect(0, 0));
  assert.deepEqual(manager.getWindowBounds(), win.bounds);
});

test('roam and toss stop at the seam, drag and follow recover both directions of a mixed-DPI recoil', t => {
  const { manager, win } = createDesktop(t, false, { x: 10, y: 400 }, {}, dpiScreens);
  const writes = [];
  win.setBounds = (target, animate) => {
    assert.equal(animate, false);
    writes.push(target);
    if (target.x === -161) win.bounds = rect(-107, 333);
    else if (target.x === -160) win.bounds = rect(-240, 500);
    else win.bounds = { ...target };
  };
  for (const kind of ['roam', 'toss']) {
    const moved = manager.moveBounds({ x: -161, y: 400, kind });
    assert.deepEqual(moved.bounds, rect(0, 400));
    assert.ok(moved.hitLeft && moved.clampedX);
    assert.equal(moved.displayId, primary.id);
  }
  for (const kind of ['drag', 'follow', undefined]) {
    writes.length = 0;
    const across = manager.moveBounds({ x: -161, y: 400, kind });
    assert.deepEqual(writes, [rect(-161, 400), rect(-320, 400)]);
    assert.deepEqual(across.bounds, rect(-320, 400));
    assert.deepEqual(across.snapOrigin, { x: -161, y: 400 });
    assert.ok(across.clampedX && !across.clampedY);
    assert.equal(across.displayId, left.id);
    assert.equal(manager.snapshotConfig().displayId, left.id);
    for (const [x, y, edge, expected] of [
      [-3000, 400, 'hitLeft', rect(-2560, 400)], [0, 400, 'hitRight', rect(-320, 400)],
      [-500, 0, 'hitTop', rect(-500, 200)], [-500, 1500, 'hitBottom', rect(-500, 1272)],
    ]) {
      const moved = manager.moveBounds({ x, y, kind: 'roam' });
      assert.equal(moved.displayId, left.id);
      assert.deepEqual(moved.bounds, expected);
      assert.ok(moved[edge]);
    }
    assert.ok(manager.moveBounds({ x: 200, y: 400, kind: 'toss' }).hitRight);
    writes.length = 0;
    const back = manager.moveBounds({ x: -160, y: 400, kind });
    assert.deepEqual(writes, [rect(-160, 400), rect(0, 400)]);
    assert.deepEqual(back.bounds, rect(0, 400));
    assert.deepEqual(back.snapOrigin, { x: -160, y: 400 });
    assert.equal(back.displayId, primary.id);
    assert.equal(manager.snapshotConfig().displayId, primary.id);
  }
});

test('display confinement also keeps drag, follow and legacy moves on the current screen', t => {
  const { manager } = createDesktop(t, true, { x: 10, y: 400 }, {}, dpiScreens);
  for (const kind of ['drag', 'follow', undefined]) {
    const moved = manager.moveBounds({ x: -800, y: 400, kind });
    assert.deepEqual(moved.bounds, rect(0, 400));
    assert.ok(moved.hitLeft);
    assert.equal(moved.displayId, primary.id);
  }
});

test('a one-DIP recoil across the center line triggers a step only between different DPIs', t => {
  const { manager, win, screen } = createDesktop(t, false, { x: 10, y: 400 }, {}, dpiScreens);
  const write = t.mock.method(win, 'setBounds', target => {
    win.bounds = target.x === -161 ? { ...target, x: -160 } : target;
  });
  const request = { x: -161, y: 190, kind: 'drag' };
  const across = manager.moveBounds(request);
  assert.deepEqual(across.snapOrigin, { x: -161, y: 200 });
  assert.deepEqual(across.bounds, rect(-320, 200));
  assert.equal(write.mock.callCount(), 2);

  manager.moveBounds({ x: 10, y: 400, kind: 'drag' });
  screen.displays = dpiScreens.map(d => ({ ...d, scaleFactor: 1 }));
  const sameDpi = manager.moveBounds(request);
  assert.deepEqual(sameDpi.bounds, rect(-160, 200));
  assert.equal(sameDpi.snapOrigin, undefined);
  assert.equal(write.mock.callCount(), 4);
});

test('suspend/resume never releases explicit hide or game pause, watchdogs restart only once', t => {
  const { manager, win, watchdogs, messages, screen } = createDesktop(t);
  const activeTimers = process.platform === 'win32' ? 2 : 0;
  assert.equal(watchdogs.size, activeTimers);
  manager.toggleVisible();
  assert.equal(win.isVisible(), false);
  assert.equal(watchdogs.size, 0);
  assert.deepEqual(messages.at(-1), { channel: 'pet:pause-state', payload: { paused: true, reason: 'hidden' } });
  manager.setPaused(true, 'suspend');
  manager.setPaused(false, 'suspend');
  assert.equal(manager.isPaused(), true);
  assert.equal(win.isVisible(), false);
  manager.toggleVisible();
  assert.equal(watchdogs.size, activeTimers);
  manager.setPaused(true);
  assert.equal(manager.moveBounds(rect(20, 20)), null);
  manager.setPaused(true, 'suspend');
  manager.setPaused(false, 'suspend');
  assert.equal(manager.isGamePaused(), true);
  assert.equal(win.isVisible(), false);
  assert.equal(watchdogs.size, 0);
  manager.revealPet();
  manager.revealPet();
  assert.equal(manager.isPaused(), false);
  assert.equal(win.isVisible(), true);
  assert.equal(win.topmost, true);
  assert.deepEqual(messages.at(-1), { channel: 'pet:pause-state', payload: { paused: false, reason: 'reveal' } });
  assert.equal(watchdogs.size, activeTimers);
  manager.setPaused(true, 'suspend');
  assert.equal(watchdogs.size, 0);
  manager.setPaused(false, 'suspend');
  assert.equal(watchdogs.size, activeTimers);
  manager.dispose();
  assert.equal(watchdogs.size, 0);
  assert.equal(screen.listenerCount('display-removed'), 0);
  assert.equal(screen.listenerCount('display-metrics-changed'), 0);
  assert.equal(screen.listenerCount('display-added'), 0);
  manager.dispose();
  assert.equal(win.ignoreMouse, false);
  assert.equal(win.destroyCount, 1);
});

test('P1-06 reveal and resume sync valid OS-moved geometry before renderer restarts', t => {
  const { manager, messages, win, screen } = createDesktop(t, false);
  const checkResume = (position, reason) => {
    win.setBounds(position);
    messages.length = 0;
    if (reason === 'reveal') manager.revealPet();
    else manager.setPaused(false, reason);
    assert.deepEqual(messages, [
      { channel: 'pet:command', payload: { action: 'syncGeometry', payload: {
        bounds: position, displays: createDisplayBounds(screen).getAllWorkAreas(),
      } } },
      { channel: 'pet:pause-state', payload: { paused: false, reason } },
    ]);
  };
  manager.toggleVisible();
  checkResume(rect(-980, 505), 'reveal');
  manager.setPaused(true, 'suspend');
  checkResume(rect(128, 500), 'suspend');
  manager.setPaused(true);
  checkResume(rect(600, 560), 'game');
});

test('P1-06 Windows position adjustments update contacts while rounded sizes are ignored', t => {
  const { manager, win, messages } = createDesktop(t, false);
  const setBounds = win.setBounds.bind(win);
  win.setBounds = (value, animate) => {
    assert.equal(animate, false);
    setBounds({ ...value, x: value.x - 1, y: value.y + 1, width: value.width - 1 });
  };
  assert.deepEqual(manager.moveBounds({ x: 1600, y: 719 }), {
    bounds: rect(1599, 720), displayId: primary.id, workArea: primary.workArea,
    clampedX: true, clampedY: true, hitLeft: false, hitRight: false, hitTop: false, hitBottom: true,
  });
  win.setBounds = value => setBounds({ ...value, x: value.x - 1 });
  assert.deepEqual(manager.moveBounds({ x: -159, y: 305 }), {
    bounds: rect(-160, 305), displayId: primary.id, workArea: primary.workArea,
    clampedX: true, clampedY: false, hitLeft: false, hitRight: false, hitTop: false, hitBottom: false,
  });
  assert.deepEqual(manager.resetPosition(), rect(1575, 720));
  assert.deepEqual(messages.at(-2).payload.payload.bounds, rect(1575, 720));
});

test('P2-02 invalid sizes fall back, scale and dimensions clamp, reset restores trusted dimensions', t => {
  const pet = { baseWidth: 250, baseHeight: 400, scale: 1.5 };
  for (const key of Object.keys(pet)) {
    for (const value of [undefined, null, false, '2', 0, -1, NaN, Infinity]) {
      assert.deepEqual(resolveConfiguredWindowSize({ ...pet, [key]: value }), { width: 320, height: 320 });
    }
  }
  assert.deepEqual(resolveConfiguredWindowSize({ ...pet, scale: 0.01 }), { width: 64, height: 100 });
  assert.deepEqual(resolveConfiguredWindowSize({ ...pet, scale: 12 }), { width: 1000, height: 1600 });
  assert.deepEqual(resolveConfiguredWindowSize({ ...pet, baseWidth: Number.MAX_VALUE, baseHeight: 1 }),
    { width: 1600, height: 64 });
  const { manager, win } = createDesktop(t, false, null, pet);
  assert.deepEqual(win.getBounds(), rect(1521, 440, 375, 600));
  assert.equal(manager.moveBounds({ x: '1', y: 2 }), null);
  assert.deepEqual(manager.moveBounds(rect(10, 20, 1, 1)).bounds, rect(10, 20, 375, 600));
  win.setBounds(rect(10, 20, 1, 1));
  assert.deepEqual(manager.resetPosition(), rect(1521, 440, 375, 600));
});

test('P2-02 startup, moves, reset and recovery keep size when only the shared band fits', t => {
  const pair = [{ id: 1, workArea: rect(0, 0, 1280, 1040) }, { id: 2, workArea: rect(1280, 0, 1280, 1040) }];
  const { win, manager, screen } = createDesktop(t, false, null, { baseWidth: 1500 }, pair);
  assert.deepEqual(win.getBounds(), rect(0, 720, 1500));
  for (const x of [1, 0, 1]) assert.deepEqual(manager.moveBounds({ x, y: 250 }).bounds, rect(x, 250, 1500));
  win.setBounds(rect(6400, 700, 1500));
  manager.revealPet();
  assert.deepEqual(win.getBounds(), rect(0, 720, 1500));
  win.setBounds(rect(10, 20, 1, 1));
  assert.deepEqual(manager.resetPosition(), rect(0, 720, 1500));
  const displays = createDisplayBounds(screen);
  assert.deepEqual(displays.getDefaultAnchor(1500, 320, { confineToCurrentDisplay: true }), rect(0, 720, 1280));
  screen.displays = [pair[0]];
  screen.emit('display-removed', {}, pair[1]);
  assert.deepEqual(win.getBounds(), rect(0, 720, 1280));
});

test('reset changes the lock to primary, while reveal recovers an off-screen window', t => {
  const { manager, win } = createDesktop(t);
  manager.setPaused(true);
  assert.deepEqual(manager.resetPosition(), rect(1576, 720));
  assert.equal(manager.isGamePaused(), false);
  assert.equal(win.isVisible(), true);
  assert.equal(manager.moveBounds(rect(-960, 300)).displayId, primary.id);
  win.setBounds(rect(6400, -400));
  manager.revealPet();
  assert.deepEqual(win.getBounds(), rect(1600, 0));
});

test('a 320 DIP window can travel one pixel per frame across a shared seam but never over a gap', () => {
  for (let x = -322; x < 4; x++) {
    const moved = clampWindowRectToDisplays(rect(x, 300), screens);
    assert.equal(moved.rect.x, x);
    assert.ok(!moved.clampedX && !moved.hitLeft && !moved.hitRight);
  }
  const blocked = clampWindowRectToDisplays(rect(-30, 210), screens);
  assert.equal(blocked.rect.x, 0);
  assert.ok(blocked.hitLeft);
  const gap = { ...left, workArea: { ...left.workArea, width: 1279 } };
  assert.equal(clampWindowRectToDisplays(rect(-30, 300), [gap, primary]).rect.x, 0);
  assert.equal(clampWindowRectToDisplays(rect(-319, 300), screens, lock).rect.x, -320);
  const top = { id: 2, workArea: rect(0, -900, 1440, 900) };
  assert.equal(clampWindowRectToDisplays(rect(50, -90), [top, primary]).rect.y, -90);
  assert.ok(!clampWindowRectToDisplays(rect(50, -320), [top, primary]).hitBottom);
});

test('a locked stay-mode window starts entirely on its center display even at a passable seam', t => {
  const { win } = createDesktop(t, true, { x: -161, y: 300 });
  assert.deepEqual(win.getBounds(), rect(-320, 300));
});

test('同屏 DPI 回读向内偏差 1 DIP 保留四边命中，较大偏差按实际坐标判断', t => {
  const { manager, win } = createDesktop(t, true, { x: 300, y: 300 }, {}, [primary]);
  const setBounds = win.setBounds.bind(win);
  for (const delta of [1, 2]) {
    win.setBounds = r => setBounds({ ...r, x: r.x ? r.x - delta : delta, y: r.y ? r.y - delta : delta });
    const top = manager.moveBounds({ x: -5, y: 0, kind: 'toss' });
    const bottom = manager.moveBounds({ x: 1600, y: 730, kind: 'toss' });
    assert.deepEqual(top.bounds, rect(delta, delta));
    assert.deepEqual(bottom.bounds, rect(1600 - delta, 720 - delta));
    for (const flag of [top.hitTop, top.hitLeft, bottom.hitBottom, bottom.hitRight]) assert.equal(flag, delta === 1);
  }
});
