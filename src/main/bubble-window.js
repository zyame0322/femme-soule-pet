'use strict';

const path = require('node:path');
const { normalizeInsets, visibleRect } = require('./display-bounds');

const GAP = 9;
const right = r => r.x + r.width;
const bottom = r => r.y + r.height;
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));

// Subtract the occupied vertical intervals at a given horizontal position.
function gaps(x, width, top, end, obstacles) {
  const slots = [];
  for (const r of obstacles) {
    if (r.x >= x + width || right(r) <= x || bottom(r) <= top || r.y >= end) continue;
    if (r.y > top) slots.push([top, r.y]);
    top = Math.max(top, bottom(r));
  }
  if (end > top) slots.push([top, end]);
  return slots;
}

function bubbleBounds(pet, area, desired, obstacles, count = 1) {
  const width = Math.min(316, area.width);
  const centre = Math.round(pet.x + pet.width / 2);
  const x = clamp(centre - Math.round(width / 2), area.x, right(area) - width);
  const blocked = obstacles.filter(Boolean).sort((a, b) => a.y - b.y);
  const candidates = [];
  function consider(edge, left, start, end, anchor) {
    const slots = gaps(left, width, Math.max(start, area.y), Math.min(end, bottom(area)), blocked);
    if (edge === 'above') slots.reverse();
    for (const [top, base] of slots) {
      const height = Math.min(desired, base - top);
      const y = clamp(edge === 'above' ? anchor - height : anchor, top, base - height);
      const rect = { x: left, y, width, height };
      const adjacent = (edge === 'above' ? bottom(rect) : y) === anchor;
      candidates.push({ edge, rect, adjacent, tailX: clamp(centre - left, 0, width) });
    }
  }
  const head = pet.y - GAP, feet = bottom(pet) + GAP;
  consider('above', x, area.y, head, head);
  consider('below', x, feet, bottom(area), feet);
  for (const [edge, left] of [['right', right(pet) + GAP], ['left', pet.x - GAP - width]]) {
    if (left >= area.x && left + width <= right(area)) consider(edge, left, area.y, bottom(area), pet.y);
  }
  // Oversized artwork can fill a narrow monitor. Prefer covering a little
  // artwork to obscuring the input row or pushing text outside the work area.
  const minimum = Math.min(desired, 12 + 48 * Math.min(count, 3));
  if (!candidates.some(slot => slot.rect.height >= minimum)) {
    consider('below', x, area.y, bottom(area), feet);
  }
  return candidates.find(c => c.adjacent && c.rect.height === desired)
    ?? candidates.sort((a, b) => b.rect.height - a.rect.height)[0];
}

function createBubbleWindow({ repoRoot, BrowserWindow, displays, windowManager, chatWindow, coasterWindow, send }) {
  let win, active, placed, startupTimer;
  let loaded = false, hovered = false, desired = 0;
  const subscriptions = [];
  const alive = () => win && !win.isDestroyed();

  function placement() {
    const { bounds, visualInsets, alwaysOnTop } = windowManager.snapshotConfig();
    const area = bounds && displays.getNearestDisplay(bounds, visualInsets)?.workArea;
    if (!area) return;
    const pet = visibleRect(bounds, normalizeInsets(bounds, visualInsets));
    const next = bubbleBounds(pet, area, desired, [chatWindow.getBounds(), coasterWindow.getBounds()], active.segments.length);
    if (next) return { ...next, alwaysOnTop };
  }

  function setHovered(id, value) {
    if (!active || active.id !== id || hovered === value || !alive()) return;
    hovered = value;
    if (value) win.setIgnoreMouseEvents(false);
    else win.setIgnoreMouseEvents(true, { forward: true });
  }

  function release() {
    clearTimeout(startupTimer);
    startupTimer = null;
    for (const off of subscriptions.splice(0)) off();
    active = null;
    hovered = false;
  }

  function dispose() {
    release();
    const old = win;
    win = placed = null;
    loaded = false;
    if (old && !old.isDestroyed()) old.destroy();
  }

  function lost() {
    const id = active?.id;
    dispose();
    if (id) send('pet:bubble-end', { id, failed: true });
  }

  function hide(id = active?.id) {
    if (!active || id !== active.id) return;
    release();
    if (alive()) {
      win.hide();
      win.setIgnoreMouseEvents(true);
      if (loaded) win.webContents.send('bubble:state', null);
    }
    send('pet:bubble-end', { id, failed: false });
  }

  function layout() {
    const { edge, tailX, rect } = placed;
    const cursor = windowManager.getCursorScreenPoint?.();
    return { id: active.id, edge, tailX,
      pointer: cursor && { x: cursor.x - rect.x, y: cursor.y - rect.y } };
  }

  function syncBounds() {
    if (!active || !alive()) return;
    if (windowManager.isPaused()) return hide();
    const next = placement();
    if (!next) return lost();
    const { rect, alwaysOnTop } = next, prev = placed.rect;
    if (alwaysOnTop !== placed.alwaysOnTop) win.setAlwaysOnTop(alwaysOnTop, 'screen-saver');
    const moved = rect.x !== prev.x || rect.y !== prev.y || rect.width !== prev.width || rect.height !== prev.height;
    const update = placed.edge !== next.edge || placed.tailX !== next.tailX || moved;
    placed = next;
    if (moved) win.setBounds(rect, false);
    if (loaded && update) win.webContents.send('bubble:layout', layout());
  }

  function measure(id, height) {
    if (!active || id !== active.id) return;
    clearTimeout(startupTimer);
    startupTimer = null;
    desired = height;
    syncBounds();
    if (active && !win.isVisible()) win.showInactive();
  }

  function publish() {
    win.webContents.send('bubble:state', { ...active, layout: layout() });
  }

  function create() {
    const current = win = new BrowserWindow({
      ...placed.rect, show: false, frame: false, transparent: true, resizable: false, hasShadow: false,
      focusable: false, maximizable: false, minimizable: false, skipTaskbar: true, alwaysOnTop: placed.alwaysOnTop,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(repoRoot, 'src', 'preload', 'bubble-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    if (placed.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(true, { forward: true });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    const failed = () => { if (current === win) lost(); };
    win.once('closed', failed);
    for (const event of ['render-process-gone', 'preload-error', 'did-fail-load']) win.webContents.once(event, failed);
    win.webContents.on('did-start-loading', () => { if (loaded) failed(); });
    win.webContents.once('did-finish-load', () => {
      if (current !== win) return;
      loaded = true;
      if (active) publish();
    });
    win.loadFile(path.join(repoRoot, 'src', 'bubble', 'index.html'))?.catch(failed);
  }

  function show(state) {
    if (windowManager.isPaused()) return false;
    if (active) setHovered(active.id, false);
    else if (alive()) win.setIgnoreMouseEvents(true, { forward: true });
    active = state;
    // The renderer measures the tallest three cards before the first show.
    // A broken module may never acknowledge a successful HTML load.
    clearTimeout(startupTimer);
    startupTimer = setTimeout(lost, 4000);
    try {
      if (!alive()) {
        desired = 180;
        placed = placement();
        if (!placed) { release(); return false; }
        create();
      } else if (loaded) {
        syncBounds();
        if (active) publish();
      }
      if (active && !subscriptions.length) {
        for (const source of [windowManager, chatWindow, coasterWindow]) {
          subscriptions.push(source.onBoundsChanged(syncBounds));
        }
      }
      return Boolean(active);
    } catch {
      dispose();
      return false;
    }
  }

  return {
    show, hide, measure, setHovered, dispose,
    isBubbleFrame: event => Boolean(loaded && alive() && event.sender === win.webContents
      && event.senderFrame && event.senderFrame === win.webContents.mainFrame),
  };
}

module.exports = { createBubbleWindow, bubbleBounds };
