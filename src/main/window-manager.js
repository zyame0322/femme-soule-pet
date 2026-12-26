'use strict';

const path = require('node:path');
const { normalizeInsets, needsDpiStep } = require('./display-bounds');
const { loadOptionalIcon } = require('./tray-manager');

// Keep the portrait speech band outside the scaled square artwork.
function resizeInsets(insets, before, after) {
  if (!insets || !Object.values(insets).some(Boolean)) return insets;
  const headroom = size => size.width <= size.height * 0.9 ? size.height - size.width : 0;
  const scale = after.width / before.width;
  return normalizeInsets(after, {
    top: headroom(after) + (insets.top - headroom(before)) * scale,
    bottom: insets.bottom * scale, left: insets.left * scale, right: insets.right * scale,
  });
}

function resolveConfiguredWindowSize(pet) {
  const { baseWidth, baseHeight, scale } = pet ?? {};
  if (![baseWidth, baseHeight, scale].every(n => Number.isFinite(n) && n > 0)) {
    return { width: 320, height: 320 };
  }
  const factor = Math.max(0.25, Math.min(4, scale));
  const size = base => Math.max(64, Math.min(1600, Math.round(base * factor)));
  return { width: size(baseWidth), height: size(baseHeight) };
}

function createWindowManager({
  repoRoot, assetsDir = path.join(repoRoot, 'assets'), config, displays, coasterWindow,
  isDevMode = false, electron = require('electron'),
}) {
  const { BrowserWindow, screen } = electron;
  let { pet, physics } = config;
  let configuredSize = resolveConfiguredWindowSize(pet);
  let visualInsets;
  let confineToCurrentDisplay = pet.confineToCurrentDisplay === true;
  let win = null;
  let placedRect = null;
  let lockedDisplayId = null;
  let clickThroughLocked = Boolean(pet.clickThrough);
  let interactive = false;
  let topmostTimer = null;
  let taskbarTimer = null;
  // System resume must not override an explicit hide or game pause.
  const pauseReasons = new Set();
  const pauseListeners = new Set();
  const boundsListeners = new Set();
  function boundsChanged() {
    if (boundsListeners.size) for (const listener of boundsListeners) listener();
  }
  const isPaused = () => pauseReasons.size > 0;
  const isGamePaused = () => pauseReasons.has('game');
  const isAutoGamePaused = () => pauseReasons.has('auto-game');
  const alive = () => win && !win.isDestroyed();

  // Only the position comes back from Windows. Keep the logical size of the
  // last placement, including any reduction needed on a small work area.
  function getWindowBounds() {
    if (!alive()) return null;
    const { x, y } = win.getBounds();
    const { width, height } = placedRect;
    return { x, y, width, height };
  }

  function setWindowBounds(rect) {
    win.setBounds(rect, false);
    placedRect = rect;
    return getWindowBounds();
  }

  function stopWatchdogs() {
    clearInterval(topmostTimer);
    clearInterval(taskbarTimer);
    topmostTimer = taskbarTimer = null;
  }

  function refreshTopmost() {
    if (!alive() || !pet.alwaysOnTop || isPaused()) return;
    win.setAlwaysOnTop(true, 'screen-saver');
    coasterWindow?.refreshTopmost();
  }

  function startWatchdogs() {
    if (process.platform !== 'win32' || isPaused()) return;
    if (pet.alwaysOnTop && !topmostTimer) {
      topmostTimer = setInterval(refreshTopmost, physics.topmostWatchdogMs || 3000);
    }
    if (pet.skipTaskbar && !taskbarTimer) {
      taskbarTimer = setInterval(() => {
        if (!alive()) return;
        win.setSkipTaskbar(true);
        coasterWindow?.refreshTaskbar();
      }, physics.taskbarWatchdogMs || 5000);
    }
  }

  function updatePause(reason) {
    if (!alive()) return;
    if (isPaused()) stopWatchdogs();
    else startWatchdogs();
    coasterWindow?.setPaused(isPaused());
    win.webContents.send('pet:pause-state', { paused: isPaused(), reason });
    for (const listener of pauseListeners) listener();
  }

  function onPauseChanged(listener) {
    pauseListeners.add(listener);
    return () => pauseListeners.delete(listener);
  }

  function setPointerInteractive(value) {
    interactive = value;
    if (!alive()) return;
    if (clickThroughLocked || !interactive) win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(false);
  }

  function setClickThroughLock(locked) {
    clickThroughLocked = locked;
    setPointerInteractive(interactive);
    coasterWindow?.setLocked(locked);
  }

  function moveBounds({ x, y, kind, insets }) {
    if (!alive() || isPaused() || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    const target = { x: Math.round(x), y: Math.round(y), width: configuredSize.width, height: configuredSize.height };
    const confined = confineToCurrentDisplay || kind === 'roam' || kind === 'toss' || kind === 'push'
      || kind === 'wall-crawl' || kind === 'bumper-bounce';
    const margins = insets ? normalizeInsets(target, insets) : visualInsets;
    const options = { confineToCurrentDisplay: confined, lockedDisplayId, insets: margins };
    const result = displays.clampWindowRect(target, options);
    if (!result) return null;
    visualInsets = margins;
    let actual = setWindowBounds(result.rect);
    // Windows can map a straddling window back to its old monitor. Skip
    // that band once, only if the requested DPI transition failed.
    let snapped;
    if (!confined && needsDpiStep(displays, lockedDisplayId, result, actual, visualInsets)) {
      snapped = displays.clampWindowRect(result.rect, {
        confineToCurrentDisplay: true, lockedDisplayId: result.displayId, insets: visualInsets,
      });
      if (snapped) actual = setWindowBounds(snapped.rect);
    }
    const placement = snapped ?? result;
    const contact = sameBounds(actual, placement.rect) ? placement
      : displays.clampWindowRect(actual, options) ?? placement;
    // Project only the geometry sent to the renderer, in the original field
    // order. Keep the placement private when correcting one-DIP rounding.
    const edges = {
      bounds: actual, displayId: contact.displayId, workArea: contact.workArea,
      clampedX: actual.x !== target.x, clampedY: actual.y !== target.y,
      hitLeft: contact.hitLeft, hitRight: contact.hitRight, hitTop: contact.hitTop, hitBottom: contact.hitBottom,
    };
    // A one-DIP inward round trip on the same monitor is still a real edge hit.
    if (!snapped && lockedDisplayId === placement.displayId && contact.displayId === placement.displayId) {
      if (Math.abs(actual.x - placement.rect.x) <= 1) {
        edges.hitLeft ||= placement.hitLeft;
        edges.hitRight ||= placement.hitRight;
      }
      if (Math.abs(actual.y - placement.rect.y) <= 1) {
        edges.hitTop ||= placement.hitTop;
        edges.hitBottom ||= placement.hitBottom;
      }
    }
    // The drag origin only shifts by the step after the ordinary edge clamp.
    if (snapped) edges.snapOrigin = { x: result.rect.x, y: result.rect.y };
    lockedDisplayId = contact.displayId;
    boundsChanged();
    return edges;
  }

  function sameBounds(a, b) {
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  }

  // Window moves initiated outside the RAF loop must also reset its floating-point position.
  function placeWindow(rect, forceSync, deferSync = false) {
    if (!rect || !alive()) return;
    const current = getWindowBounds();
    const changed = !sameBounds(current, rect);
    const actual = changed ? setWindowBounds(rect) : current;
    lockedDisplayId = displays.getNearestDisplay(actual, visualInsets)?.id ?? null;
    if (changed || forceSync) {
      boundsChanged();
      const payload = { bounds: actual, displays: displays.getAllWorkAreas() };
      if (visualInsets) payload.displayId = lockedDisplayId;
      const command = { action: 'syncGeometry', payload };
      if (deferSync) return command;
      win.webContents.send('pet:command', command);
    }
  }

  function ensureVisible(forceSync = false) {
    if (!alive()) return;
    const rect = { ...getWindowBounds(), ...configuredSize };
    const locked = confineToCurrentDisplay && displays.getAllWorkAreas().some(d => d.id === lockedDisplayId);
    const visible = locked
      ? displays.clampWindowRect(rect, { confineToCurrentDisplay, lockedDisplayId, insets: visualInsets })?.rect
      : displays.ensureVisible(rect, { confineToCurrentDisplay, insets: visualInsets });
    placeWindow(visible, forceSync);
    coasterWindow?.ensureVisible();
  }

  function onDisplaysChanged() {
    ensureVisible(true);
  }

  function snapshotConfig() {
    return {
      bounds: getWindowBounds(), displayId: lockedDisplayId, scale: pet.scale, visualInsets,
      alwaysOnTop: alive() && (win.isAlwaysOnTop?.() ?? Boolean(pet.alwaysOnTop)),
      skipTaskbar: Boolean(pet.skipTaskbar), confineToCurrentDisplay,
    };
  }

  function applyWindowFlags() {
    stopWatchdogs();
    if (pet.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver');
    else win.setAlwaysOnTop(false);
    win.setSkipTaskbar(Boolean(pet.skipTaskbar));
    coasterWindow?.applyFlags(pet);
    startWatchdogs();
  }

  function restoreConfig({ bounds, displayId, visualInsets: savedInsets, ...flags }) {
    // The shared config stays unchanged until the file has been replaced.
    pet = { ...config.pet, ...flags };
    physics = config.physics;
    configuredSize = resolveConfiguredWindowSize(pet);
    confineToCurrentDisplay = flags.confineToCurrentDisplay;
    lockedDisplayId = displayId;
    visualInsets = savedInsets;
    if (!alive()) return;
    const rect = bounds && displays.clampWindowRect({ ...bounds, ...configuredSize },
      { confineToCurrentDisplay, lockedDisplayId, insets: visualInsets })?.rect;
    if (rect && !sameBounds(getWindowBounds(), rect)) setWindowBounds(rect);
    applyWindowFlags();
    boundsChanged();
  }

  function applyConfig(nextConfig, { deferSync = false } = {}) {
    const size = resolveConfiguredWindowSize(nextConfig.pet);
    const resize = size.width !== configuredSize.width || size.height !== configuredSize.height;
    const wasConfined = confineToCurrentDisplay;
    const previousInsets = visualInsets;
    if (resize) visualInsets = resizeInsets(visualInsets, configuredSize, size);
    ({ pet, physics } = nextConfig);
    configuredSize = size;
    confineToCurrentDisplay = pet.confineToCurrentDisplay === true;
    if (!alive()) return;
    applyWindowFlags();

    if (resize || wasConfined !== confineToCurrentDisplay) {
      const current = getWindowBounds();
      const display = displays.getNearestDisplay(current, previousInsets);
      // Anchor the feet, but allow a larger display to fit an unconfined resize.
      const target = resize ? {
        x: current.x + Math.round((current.width - size.width) / 2),
        y: current.y + current.height - size.height + (visualInsets?.bottom ?? 0) - (previousInsets?.bottom ?? 0),
        ...size,
      } : { ...current, ...size };
      // Enlarging a pet on a wall must not move its centre across a seam.
      if (resize && display && previousInsets) {
        const area = display.workArea;
        if (current.x + previousInsets.left === area.x) target.x = area.x - visualInsets.left;
        if (current.x + current.width - previousInsets.right === area.x + area.width) {
          target.x = area.x + area.width - size.width + visualInsets.right;
        }
        if (current.y + previousInsets.top === area.y) target.y = area.y - visualInsets.top;
      }
      const placement = confineToCurrentDisplay
        ? displays.clampWindowRect(target, {
          confineToCurrentDisplay, insets: visualInsets, lockedDisplayId: display?.id ?? lockedDisplayId,
        })?.rect
        : displays.ensureVisible(target, { confineToCurrentDisplay: false, insets: visualInsets });
      return placeWindow(placement, true, deferSync);
    }
    boundsChanged();
  }

  function revealPet() {
    if (!alive()) return;
    ensureVisible(true);
    showPet();
  }

  function showPet() {
    pauseReasons.delete('game');
    pauseReasons.delete('hidden');
    pauseReasons.delete('auto-game');
    if (!isPaused() && !win.isVisible()) win.showInactive();
    updatePause('reveal');
    refreshTopmost();
  }

  function setPaused(paused, reason = 'game') {
    if (!alive()) return;
    if (!paused && reason === 'suspend') ensureVisible(true);
    if (pauseReasons.has(reason) === paused) return;
    if (paused) {
      pauseReasons.add(reason);
      win.hide();
    } else {
      pauseReasons.delete(reason);
      if (reason !== 'suspend') ensureVisible(true);
      if (!isPaused() && !win.isVisible()) win.showInactive();
      refreshTopmost();
    }
    updatePause(reason);
  }

  function toggleVisible() {
    if (!alive()) return false;
    if (win.isVisible()) setPaused(true, 'hidden');
    else revealPet();
    return win.isVisible();
  }

  function resetPosition() {
    if (!alive()) return null;
    placeWindow(defaultPosition(), true);
    coasterWindow?.resetPosition();
    showPet();
    return getWindowBounds();
  }

  function defaultPosition() {
    return displays.getDefaultAnchor(configuredSize.width, configuredSize.height, { confineToCurrentDisplay, insets: visualInsets });
  }

  function createPetWindow(onLoadError) {
    const { width, height } = configuredSize;
    const start = pet.initialPosition;
    const rect = start && Number.isFinite(start.x) && Number.isFinite(start.y)
      ? displays.ensureVisible({ x: Math.round(start.x), y: Math.round(start.y), width, height }, { confineToCurrentDisplay })
      : defaultPosition();
    lockedDisplayId = displays.getNearestDisplay(rect)?.id ?? null;
    placedRect = rect;
    const icon = loadOptionalIcon(assetsDir, electron.nativeImage);
    win = new BrowserWindow({
      ...rect,
      ...(icon && { icon }),
      frame: false,
      transparent: true,
      resizable: false,
      hasShadow: false,
      skipTaskbar: Boolean(pet.skipTaskbar),
      alwaysOnTop: Boolean(pet.alwaysOnTop),
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(repoRoot, 'src', 'preload', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    refreshTopmost();
    setPointerInteractive(false);
    screen.on('display-removed', onDisplaysChanged);
    screen.on('display-metrics-changed', onDisplaysChanged);
    screen.on('display-added', onDisplaysChanged);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    const loading = win.loadFile(path.join(repoRoot, 'src', 'renderer', 'index.html'));
    if (onLoadError) loading?.catch(onLoadError);
    coasterWindow?.create(() => ({ bounds: getWindowBounds(), insets: visualInsets }), onLoadError);
    if (isDevMode) win.webContents.openDevTools({ mode: 'detach' });
    startWatchdogs();
    return win;
  }

  function dispose() {
    stopWatchdogs();
    pauseListeners.clear();
    boundsListeners.clear();
    screen.removeListener('display-removed', onDisplaysChanged);
    screen.removeListener('display-metrics-changed', onDisplaysChanged);
    screen.removeListener('display-added', onDisplaysChanged);
    if (alive()) {
      const closing = win;
      win = null;
      try {
        closing.setIgnoreMouseEvents(false);
      } finally {
        if (closing.destroy) closing.destroy();
        else closing.close?.();
      }
    }
  }

  return {
    createPetWindow, setPointerInteractive, setClickThroughLock, snapshotConfig, applyConfig, restoreConfig,
    isClickThroughLocked: () => clickThroughLocked,
    onBoundsChanged(listener) {
      boundsListeners.add(listener);
      return () => boundsListeners.delete(listener);
    },
    isPetFrame: event => Boolean(alive() && event.sender === win.webContents && event.senderFrame
      && event.senderFrame === win.webContents.mainFrame),
    moveBounds, getWindowBounds, getVisualInsets: () => visualInsets, getCursorScreenPoint: () => screen.getCursorScreenPoint(),
    ensureVisible, revealPet, resetPosition, toggleVisible, setPaused, onPauseChanged,
    isPaused, isGamePaused, isAutoGamePaused, dispose,
  };
}

module.exports = { createWindowManager, resolveConfiguredWindowSize };
