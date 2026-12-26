'use strict';

const path = require('node:path');
const { normalizeInsets, visibleRect } = require('./display-bounds');

const WIDTH = 316, COMPACT = 52, EXPANDED = 248, GAP = 9;
const right = r => r.x + r.width;
const bottom = r => r.y + r.height;
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
const overlaps = (a, b) => b && a.x < right(b) && right(a) > b.x && a.y < bottom(b) && bottom(a) > b.y;

// All measurements are in desktop DIP. The transparent speech band and the
// margins of the current clip are not part of the character's silhouette.
function chatBounds(pet, bounds, area, desiredHeight, coaster) {
  const width = Math.min(WIDTH, area.width), height = Math.min(desiredHeight, area.height);
  const x = clamp(Math.round(pet.x + (pet.width - width) / 2), area.x, right(area) - width);
  // The pet renderer moves speech into the bottom margin at the ceiling.
  const feet = bounds.y < area.y ? bottom(bounds) : bottom(pet);
  const below = { x, y: Math.max(area.y, feet + GAP), width, height };
  if (bottom(below) <= bottom(area) && !overlaps(below, coaster)) return below;

  // At the taskbar the coaster often already occupies the space beside the
  // feet. Prefer the free side, then stack above the coaster on that side.
  const y = clamp(below.y + COMPACT - height, area.y, bottom(area) - height);
  const leftEdge = pet.x - GAP, rightEdge = right(pet) + GAP;
  const sideWidth = Math.min(width, Math.max(240, leftEdge - area.x, right(area) - rightEdge));
  const sides = [leftEdge - sideWidth, rightEdge]
    .filter(left => left >= area.x && left + sideWidth <= right(area))
    .map(left => ({ x: left, y, width: sideWidth, height }));
  const free = sides.find(side => !overlaps(side, coaster));
  if (free) return free;
  if (sides.length) return { ...sides[0], y: Math.max(area.y, coaster.y - GAP - height) };

  // A narrow portrait display may have no full-width side slot. Use the
  // larger vertical gap, shortening the scrollable history if necessary.
  const head = bounds.y - GAP >= area.y + COMPACT ? bounds.y : pet.y;
  const above = Math.min(head - GAP - area.y, area.height), under = bottom(area) - below.y;
  if (Math.max(above, under) >= COMPACT) {
    if (under >= above) return { ...below, height: Math.min(under, height) };
    const h = Math.min(above, height);
    return { x, y: area.y + above - h, width, height: h };
  }
  // Oversized artwork can fill the entire work area. Keep the controls down
  // at the feet instead of expanding across the face.
  const h = Math.min(height, Math.max(COMPACT, Math.floor(pet.height / 4)));
  return { x, y: bottom(area) - h, width, height: h };
}

function createChatWindow({ repoRoot, BrowserWindow, displays, windowManager, coasterWindow, onClose }) {
  let win, pending, placed, unsubscribe, timer, boundsChanged;
  let loaded = false, topmost = false, height, targetHeight;
  const isOpen = () => Boolean(win && !win.isDestroyed());

  function placement() {
    const { bounds, visualInsets, alwaysOnTop } = windowManager.snapshotConfig();
    if (!bounds) return null;
    const area = displays.getNearestDisplay(bounds, visualInsets)?.workArea;
    if (!area) return null;
    const pet = visibleRect(bounds, normalizeInsets(bounds, visualInsets));
    // Choose a safe side for the entire animation before its first frame.
    // Side and overhead placements grow upward with the input row anchored.
    const reserve = height === targetHeight ? height : EXPANDED;
    const rect = chatBounds(pet, bounds, area, reserve, coasterWindow?.getGeometry().coasterSolid);
    if (rect.height > height) {
      if (rect.y < bottom(pet) + GAP) rect.y += rect.height - height;
      rect.height = height;
    }
    return { rect, alwaysOnTop };
  }

  function syncBounds() {
    if (!isOpen()) return;
    const next = placement();
    if (!next) return;
    const { rect, alwaysOnTop } = next;
    if (topmost !== alwaysOnTop) {
      topmost = alwaysOnTop;
      win.setAlwaysOnTop(topmost, 'screen-saver');
    }
    if (placed.x === rect.x && placed.y === rect.y && placed.width === rect.width && placed.height === rect.height) return;
    win.setBounds(rect, false);
    placed = rect;
    boundsChanged?.();
  }

  function resize(next) {
    if (next === targetHeight) return;
    targetHeight = next;
    clearTimeout(timer);
    timer = null;
    if (!loaded || height === next) {
      height = next;
      return syncBounds();
    }
    // Electron's native animated setBounds is macOS-only. Re-evaluate the
    // safe position for every intermediate height, even during a drag.
    const start = height;
    let step = 0;
    function frame() {
      const t = ++step / 8;
      height = Math.round(start + (next - start) * t * (2 - t));
      syncBounds();
      timer = t < 1 ? setTimeout(frame, 16) : null;
    }
    frame();
  }

  function close() {
    const current = win;
    win = pending = null;
    loaded = false;
    clearTimeout(timer);
    timer = null;
    unsubscribe?.();
    unsubscribe = null;
    if (current && !current.isDestroyed()) current.destroy();
    if (current) boundsChanged?.();
  }

  function publish(state) {
    win.webContents.send('chat:state', state);
    if (state.focus) {
      win.show();
      win.focus();
    } else if (!win.isVisible()) win.showInactive();
  }

  function show(state) {
    if (windowManager.isPaused()) return false;
    const desired = state.expanded ? EXPANDED : COMPACT;
    if (isOpen()) {
      resize(desired);
      if (loaded) publish(state);
      // History can arrive before the preload subscribes. Keep the first
      // focus request and any restored draft until the page is ready.
      else pending = { ...pending, ...state, focus: pending.focus || state.focus };
      return true;
    }
    height = targetHeight = desired;
    const next = placement();
    if (!next) return false;
    placed = next.rect;
    topmost = next.alwaysOnTop;
    pending = state;
    const current = win = new BrowserWindow({
      ...placed, show: false, frame: false, transparent: true, resizable: false, hasShadow: false,
      maximizable: false, minimizable: false, skipTaskbar: true, alwaysOnTop: topmost,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(repoRoot, 'src', 'preload', 'chat-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    const lost = () => {
      if (win !== current) return;
      close();
      onClose();
    };
    if (topmost) win.setAlwaysOnTop(true, 'screen-saver');
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.once('closed', lost);
    win.webContents.once('render-process-gone', lost);
    win.webContents.once('preload-error', lost);
    win.webContents.once('did-fail-load', lost);
    win.webContents.on('did-start-loading', () => { if (loaded) lost(); });
    win.webContents.once('did-finish-load', () => {
      if (win !== current) return;
      if (windowManager.isPaused()) return lost();
      loaded = true;
      publish(pending);
      pending = null;
    });
    unsubscribe = windowManager.onBoundsChanged(syncBounds);
    boundsChanged?.();
    win.loadFile(path.join(repoRoot, 'src', 'chat', 'index.html'))?.catch(lost);
    return true;
  }

  return {
    show, close, isOpen, syncBounds,
    getBounds: () => isOpen() ? placed : null,
    onBoundsChanged(listener) {
      boundsChanged = listener;
      return () => { if (boundsChanged === listener) boundsChanged = null; };
    },
    isChatFrame: event => Boolean(loaded && isOpen() && event.sender === win.webContents
      && event.senderFrame && event.senderFrame === win.webContents.mainFrame),
  };
}

module.exports = { createChatWindow };
