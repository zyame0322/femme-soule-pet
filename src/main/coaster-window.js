'use strict';

const path = require('node:path');
const { visibleRect, needsDpiStep } = require('./display-bounds');

const HEIGHT = 42;
const GLOW = 6;
const PADDING = { left: GLOW, top: GLOW, right: GLOW, bottom: GLOW };
const GAP = 12;
const VELOCITY_WINDOW_MS = 120;
const bottom = rect => rect.y + rect.height;

// The native window has already been clamped in desktop DIP. Sampling its
// position avoids a false fling when the pointer slides past a screen edge.
function sampleDrag(samples, { x, y }, t, out) {
  let start = 0;
  while (start < samples.length && t - samples[start]?.t > VELOCITY_WINDOW_MS) start++;
  // Only native dragging owns the samples exclusively. Public calls keep
  // returning an independent array without changing old points.
  const recent = out ? samples : new Array(samples.length - start + 1);
  const point = out && start ? samples[0] : { x, y, t };
  let count = 0;
  for (let i = start; i < samples.length; i++) {
    const prior = samples[i];
    if (prior === undefined && !(i in samples)) continue;
    // Don't assume a supplied clock or list is strictly monotonic.
    if (t - prior.t <= VELOCITY_WINDOW_MS) recent[count++] = prior;
  }
  const first = count ? recent[0] : samples.at(-1);
  const result = out ?? { samples: recent, vx: 0, vy: 0 };
  // Mouse events queued together can share a timestamp.
  if (first) {
    const dt = t > first.t ? Math.max(1, t - first.t) : 1000 / 60;
    result.vx = (x - first.x) * 1000 / dt;
    result.vy = (y - first.y) * 1000 / dt;
  } else result.vx = result.vy = 0;
  if (out && start) {
    point.x = x;
    point.y = y;
    point.t = t;
  }
  recent[count++] = point;
  if (count < recent.length) recent.length = count;
  return result;
}

// A drag owns its monotonic history. Recycle expired points in a ring.
// The retained set never exceeds this drag's busiest 120 ms interval.
function startStroke(drag, x, y, t) {
  const point = { x, y, t, next: null };
  point.next = point;
  drag.first = drag.last = point;
  drag.samples = null;
}

function sampleStroke(drag, solid, t) {
  let { first, last } = drag;
  if (drag.samples || !(t >= last.t)) {
    // A replacement clock can go backwards. Use the unsorted public
    // algorithm from this point on without losing the existing window.
    if (!drag.samples) {
      const list = drag.samples = [];
      for (let p = first; ; p = p.next) {
        list.push({ x: p.x, y: p.y, t: p.t });
        if (p === last) break;
      }
      drag.first = drag.last = null;
    }
    sampleDrag(drag.samples, solid, t, drag);
    return;
  }
  while (first !== last && t - first.t > VELOCITY_WINDOW_MS) first = first.next;
  const dt = t > first.t ? Math.max(1, t - first.t) : 1000 / 60;
  drag.vx = (solid.x - first.x) * 1000 / dt;
  drag.vy = (solid.y - first.y) * 1000 / dt;
  if (t - first.t > VELOCITY_WINDOW_MS) {
    // An empty window still uses its last point once, for the velocity.
    drag.first = drag.last = first;
  } else {
    drag.first = first;
    if (last.next === first) last.next = { x: 0, y: 0, t: 0, next: first };
    drag.last = last.next;
  }
  drag.last.x = solid.x;
  drag.last.y = solid.y;
  drag.last.t = t;
}

function defaultDock(width, pet, area) {
  const y = bottom(area) - HEIGHT;
  const right = area.x + area.width;
  const leftOfPet = pet.x - GAP - width;
  if (leftOfPet >= area.x && leftOfPet + width <= right) return { x: leftOfPet, y };
  const rightOfPet = pet.x + pet.width + GAP;
  if (rightOfPet >= area.x && rightOfPet + width <= right) return { x: rightOfPet, y };
  // Custom initial positions and unusually small screens can lack a side gap.
  return { x: right - width, y: bottom(pet) <= y ? y : Math.max(area.y, pet.y - GAP - HEIGHT) };
}

function createCoasterWindow({ repoRoot, config, displays, send, electron = require('electron'),
  now = () => performance.now() }) {
  let win, getPet, rect, displayId, boundsChanged;
  let paused = false, locked = Boolean(config.pet.clickThrough), focusActive = false;
  let content = { remainingSec: 0, song: '', weatherText: '', pendingHint: null };
  let width = 100, pendingWidth = null, measured = false;
  let loading = true, connected = false;
  let published = null;
  let home, anchor, drag, placing = false;
  let solid = null, seq = 0;
  const alive = () => win && !win.isDestroyed();
  const interactive = () => alive() && measured && !paused && !locked && win.isVisible();
  const getState = () => ({
    ...content, pendingHint: content.pendingHint && { ...content.pendingHint },
    paused, locked, focusActive, canFocus: config.features.focusCoasterTimer !== false,
  });
  function publish() {
    if (!alive() || !connected) return;
    const hint = content.pendingHint;
    if (published && published.paused === paused && published.locked === locked && published.focusActive === focusActive
        && published.canFocus === (config.features.focusCoasterTimer !== false)
        && published.remainingSec === content.remainingSec && published.song === content.song
        && published.weatherText === content.weatherText && published.pendingHint?.key === hint?.key
        && published.pendingHint?.label === hint?.label && published.pendingHint?.count === hint?.count) return;
    const next = getState();
    win.webContents.send('coaster:state', next);
    published = next;
  }

  function connect() {
    if (loading) return { ok: false, error: 'loading' };
    connected = true;
    published = getState();
    return published;
  }

  function readSolid(actual) {
    if (!interactive()) return null;
    const pill = visibleRect(actual ?? win.getBounds(), PADDING);
    return pill.width > 0 && pill.height > 0 && Number.isFinite(pill.x) && Number.isFinite(pill.y)
      && Number.isFinite(pill.width) && Number.isFinite(pill.height) ? pill : null;
  }

  // Publish once per actual movement, including both ends of fast strokes.
  // The pet renderer owns collision response and all writes to pet position.
  function syncSolid(stroke = false, actual) {
    const next = readSolid(actual);
    let vx = 0, vy = 0;
    if (stroke && drag && next) {
      sampleStroke(drag, next, now());
      ({ vx, vy } = drag);
    }
    if (next === solid || (next && solid && next.x === solid.x && next.y === solid.y
        && next.width === solid.width && next.height === solid.height)) return;
    const prevSolid = solid;
    solid = next;
    const moved = Boolean(stroke && prevSolid && solid);
    if (!moved && drag && solid) startStroke(drag, solid.x, solid.y, now());
    send('pet:coaster-solid', { solid, prevSolid, vx, vy, moved, seq: ++seq });
    boundsChanged?.();
  }

  function writePlacement(next) {
    // Native move/resize can arrive synchronously. Publish only the final
    // readback, including any 125/150% rounding in the solid's actual size.
    placing = true;
    try { win.setBounds(next, false); }
    finally { placing = false; }
    const actual = win.getBounds();
    // Keep the requested size for future layouts and grab offsets.
    rect = { x: actual.x, y: actual.y, width: next.width, height: next.height };
    return actual;
  }

  function place({ x, y }, options) {
    const target = { x: Math.round(x), y: Math.round(y), width, height: HEIGHT };
    const result = displays.clampWindowRect(target, options ?? { lockedDisplayId: displayId });
    if (!result) return;
    let compensated = false, actual;
    const next = result.rect;
    if (rect.x !== next.x || rect.y !== next.y || rect.width !== next.width || rect.height !== next.height) {
      actual = writePlacement(next);
    }
    if (needsDpiStep(displays, displayId, result, rect)) {
      const retry = displays.clampWindowRect(result.rect, {
        confineToCurrentDisplay: true, lockedDisplayId: result.displayId,
      });
      if (retry) {
        actual = writePlacement(retry.rect);
        compensated = true;
        if (drag) {
          drag.originX += rect.x - result.rect.x;
          drag.originY += rect.y - result.rect.y;
          startStroke(drag, rect.x + GLOW, rect.y + GLOW, now());
        }
      }
    }
    displayId = result.displayId;
    return { hitRight: result.hitRight, hitLeft: result.hitLeft, compensated, actual };
  }

  function dock() {
    const primary = electron.screen.getPrimaryDisplay();
    place(defaultDock(width, home, primary.workArea), {
      confineToCurrentDisplay: true, lockedDisplayId: primary.id,
    });
  }

  // Retain an edge or a centre in desktop coordinates across text changes.
  // The home position is a snapshot, never a live link to pet movement.
  function rememberAnchor(edges) {
    const fraction = edges?.hitRight ? 1 : edges?.hitLeft ? 0 : 0.5;
    anchor = { x: rect.x + rect.width * fraction, fraction };
    home = null;
  }

  function resize(nextWidth) {
    if (!alive() || loading || !connected) return false;
    if (drag) {
      pendingWidth = nextWidth;
      return;
    }
    width = nextWidth;
    if (home) dock();
    else place({ x: anchor.x - anchor.fraction * width, y: rect.y });
    if (!measured && !paused) win.showInactive();
    measured = true;
    syncSolid();
  }

  function finishDrag() {
    drag = null;
    if (pendingWidth === null) return;
    const next = pendingWidth;
    pendingWidth = null;
    resize(next);
  }

  function ensureVisible() {
    if (!alive()) return;
    // When a monitor disappears, the generic default anchor would put
    // both windows on top of one another at the lower right.
    const screens = displays.getAllWorkAreas();
    if (screens.length && !screens.some(display => display.id === displayId)) return resetPosition();
    finishDrag();
    const { x, y } = win.getBounds();
    rect = { ...rect, x, y };
    const visible = displays.ensureVisible({ ...rect, width, height: HEIGHT });
    const edges = visible && place(visible);
    if (!home || visible?.x !== x || visible?.y !== y) rememberAnchor(edges);
    syncSolid();
  }

  function resetPosition() {
    if (!alive()) return;
    finishDrag();
    home = getPet().bounds;
    dock();
    syncSolid();
  }

  function setFocused(value) {
    if (focusActive === value) return;
    focusActive = value;
    finishDrag();
    publish();
  }

  function move({ phase, x, y }) {
    if (!interactive()) return;
    if (phase === 'start') {
      const start = readSolid();
      if (!start) return;
      drag = {
        x, y, originX: rect.x, originY: rect.y, moved: false,
        samples: null, first: null, last: null, vx: 0, vy: 0,
      };
      startStroke(drag, start.x, start.y, now());
      return;
    }
    if (!drag) return;
    const dx = x - drag.x, dy = y - drag.y;
    if (drag.moved || Math.hypot(dx, dy) >= 4) {
      drag.moved = true;
      const edges = place({ x: drag.originX + dx, y: drag.originY + dy });
      rememberAnchor(edges);
      // A DPI retry moves the HWND independently of the pointer. Publish
      // geometry only and start the next velocity sample at the new origin.
      syncSolid(!edges?.compensated, edges?.actual);
    }
    if (phase === 'end') finishDrag();
  }

  function setPaused(value) {
    if (!alive() || paused === value) return;
    paused = value;
    finishDrag();
    if (paused) win.hide();
    else if (measured) win.showInactive();
    syncSolid();
    publish();
  }

  function setLocked(value) {
    locked = value;
    finishDrag();
    if (alive()) win.setIgnoreMouseEvents(locked);
    syncSolid();
    publish();
  }

  // The pet's two existing watchdogs call these in the same tick. This also
  // restores the capsule above the pet when their transparent windows overlap.
  function refreshTopmost() { if (alive()) win.setAlwaysOnTop(true, 'screen-saver'); }
  function refreshTaskbar() { if (alive()) win.setSkipTaskbar(true); }
  function applyFlags(pet) {
    if (!alive()) return;
    if (pet.alwaysOnTop) refreshTopmost();
    else win.setAlwaysOnTop(false);
    win.setSkipTaskbar(Boolean(pet.skipTaskbar));
  }

  function create(readPet, onLoadError) {
    getPet = readPet;
    home = getPet().bounds;
    const primary = electron.screen.getPrimaryDisplay();
    displayId = primary.id;
    const initial = { ...defaultDock(width, home, primary.workArea), width, height: HEIGHT };
    rect = displays.clampWindowRect(initial, { confineToCurrentDisplay: true, lockedDisplayId: displayId }).rect;
    const { pet } = config;
    win = new electron.BrowserWindow({
      ...rect, show: false, frame: false, transparent: true, resizable: false, hasShadow: false,
      maximizable: false, minimizable: false, closable: false,
      skipTaskbar: Boolean(pet.skipTaskbar), alwaysOnTop: Boolean(pet.alwaysOnTop),
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(repoRoot, 'src', 'preload', 'coaster-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    if (pet.alwaysOnTop) refreshTopmost();
    if (locked) win.setIgnoreMouseEvents(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    const nativeChange = () => {
      if (placing || !alive()) return;
      const actual = win.getBounds();
      if (drag) {
        drag.originX += actual.x - rect.x;
        drag.originY += actual.y - rect.y;
      }
      rect = { ...rect, x: actual.x, y: actual.y };
      syncSolid(false, actual);
    };
    win.on('move', nativeChange);
    win.on('resize', nativeChange);
    win.on('show', nativeChange);
    win.on('hide', () => { finishDrag(); syncSolid(); });
    function invalidateRenderer() {
      loading = true;
      published = null;
      connected = false;
      drag = null;
      pendingWidth = null;
      measured = false;
      if (alive() && win.isVisible()) win.hide();
      syncSolid();
    }
    win.webContents.on('render-process-gone', invalidateRenderer);
    win.webContents.on('did-start-loading', invalidateRenderer);
    const ready = () => { loading = false; };
    win.webContents.on('dom-ready', ready);
    win.webContents.on('did-finish-load', ready);
    win.once('closed', invalidateRenderer);
    const loadTask = win.loadFile(path.join(repoRoot, 'src', 'coaster', 'index.html'));
    if (onLoadError) loadTask?.catch(onLoadError);
    return win;
  }

  function dispose() {
    drag = null;
    if (alive()) win.destroy();
    win = null;
  }

  return {
    create, dispose, ensureVisible, resetPosition, refreshTopmost, refreshTaskbar, applyFlags,
    setPaused, setLocked, setFocused, getState, connect, publish, resize, move,
    getGeometry: () => ({ coasterSolid: readSolid(), coasterSeq: seq }),
    getBounds: () => alive() && measured && !paused ? win.getBounds() : null,
    onBoundsChanged(listener) {
      boundsChanged = listener;
      return () => { if (boundsChanged === listener) boundsChanged = null; };
    },
    update(state) { content = state; publish(); },
    cancel: finishDrag,
    isCoasterFrame: event => Boolean(alive() && event.sender === win.webContents && event.senderFrame
      && event.senderFrame === win.webContents.mainFrame),
  };
}

module.exports = { createCoasterWindow, sampleDrag };
