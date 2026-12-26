import { createEventBus } from './event-bus.js';
import { createPetRenderer } from './renderer-adapter.js';
import { createHitZones } from './hit-zones.js';
import { createAudioSfx } from './audio-sfx.js';
import { createPetStateMachine } from './pet-state-machine.js';
import { createPhysicsMotion } from './physics-motion.js';
import { createPixelShatterController } from './pixel-shatter.js';
import { createUiOverlays } from './ui-overlays.js';
import { createInteractionJournal } from './interaction-journal.js';
import { createActionRegistry } from './action-registry.js';
import { registerInteractions } from '../interactions/index.js';

async function bootstrap() {
  const bridge = window.petBridge;
  // The independent window can finish measuring, move or hide while the
  // bootstrap request is in flight. Keep geometry only until physics is live.
  let snapshot = { solid: null, seq: -1 };
  let onSolid = ({ solid, seq }) => {
    if (seq > snapshot.seq) snapshot = { solid, seq };
  };
  const offSolid = bridge.onCoasterSolid?.(packet => onSolid(packet));
  try {
    const initial = await bridge.getBootstrap();
    if (initial.ok === false) throw new Error(initial.error);
    onSolid({ solid: initial.coasterSolid ?? null, seq: initial.coasterSeq ?? 0 });
    onSolid = mountPet(bridge, initial, snapshot, offSolid);
  } catch (error) {
    offSolid?.();
    throw error;
  }
}

function mountPet(bridge, initial, coaster, offSolid) {
  const { resolvedAssetUrls, bounds, displays, isDevMode = false } = initial;
  let { config, packManifest } = initial;
  const root = document.getElementById('pet-root');
  const stageWrap = document.getElementById('stage-wrap');
  const container = document.getElementById('stage-container');
  const bus = createEventBus();
  const makeRenderer = (pack, target) => createPetRenderer({
    container: target, resolvedAssetUrls: pack.resolvedAssetUrls, packManifest: pack.packManifest, fallbackPack: pack.fallbackPack,
    onMediaChanged: () => bus.emit('media:changed'),
  });
  let renderer = makeRenderer(initial, container);
  const audio = createAudioSfx({ resolvedAssetUrls, config });
  const hitZones = createHitZones({ stageWrap, renderer, packManifest });
  // Click portals are cancelled by clip changes. Scene dissolves must survive
  // the clip change they trigger themselves at the hidden midpoint.
  const sceneShatter = createPixelShatterController({
    container, getActiveMediaElement: () => renderer.getActiveMediaElement(),
  });
  const stateMachine = createPetStateMachine({
    config, packManifest, renderer, audio, bus,
    shatter: {
      ...sceneShatter,
      start(options) {
        cancelTeleport();
        return sceneShatter.start(options);
      },
    },
  });
  // Hit testing and follow mode share a single native cursor query.
  let cursorSample = null;
  function readCursor() {
    return cursorSample ??= bridge.getCursorAndDisplays().finally(() => { cursorSample = null; });
  }
  // Window movement rarely changes the visible crop. Cache only values owned
  // by this renderer, never consult computed CSS or skip origin compensation.
  const pixels = Object.create(null);
  function setPixels(key, value) {
    if (pixels[key] === value) return;
    pixels[key] = value;
    root.style?.setProperty?.(key, value + 'px');
  }
  let wasBelow, wasCompact;
  let lastBoundsX = bounds?.x;
  let lastBoundsY = bounds?.y;
  const motion = createPhysicsMotion({
    config, stageWrap, stateMachine, bus, isHovering,
    getActiveMediaElement: () => renderer.getActiveMediaElement(),
    isMediaReady: () => renderer.isMediaReady?.() ?? true,
    onGeometry(bounds, area, insets) {
      if (Number.isFinite(bounds?.x) && Number.isFinite(bounds?.y)) {
        if (Number.isFinite(lastBoundsX) && Number.isFinite(lastBoundsY)) {
          const dx = bounds.x - lastBoundsX;
          const dy = bounds.y - lastBoundsY;
          if (dx || dy) renderer.compensatePrealignShift?.(dx, dy);
        }
        lastBoundsX = bounds.x;
        lastBoundsY = bounds.y;
      }
      const below = Boolean(area && bounds.y < area.y);
      const bottomSpace = insets?.bottom ?? 0;
      const leftClip = area ? Math.max(0, area.x - bounds.x) : 0;
      const topClip = area ? Math.max(0, area.y - bounds.y) : 0;
      const rightClip = area ? Math.max(0, bounds.x + bounds.width - area.x - area.width) : 0;
      const bottomClip = area ? Math.max(0, bounds.y + bounds.height - area.y - area.height) : 0;
      const { width } = bounds;
      setPixels('--debug-badge-top', topClip);
      setPixels('--debug-badge-right', rightClip);
      setPixels('--side-prop-bottom', bottomClip);
      setPixels('--bubble-center', (width + leftClip - rightClip) / 2);
      setPixels('--bubble-width', width - leftClip - rightClip - 8);
      setPixels('--pet-clipped-top', topClip);
      const compact = below && bottomSpace < 30;
      if (wasBelow !== below) root.classList.toggle('bubble-below', below);
      if (wasCompact !== compact) root.classList.toggle('bubble-below-compact', compact);
      wasBelow = below;
      wasCompact = compact;
      if (below) setPixels('--pet-bottom-space', bottomSpace);
    },
    bridge: {
      getCursorAndDisplays: readCursor, moveWindow: pos => bridge.moveWindow(pos),
      setVisualInsets: bridge.setVisualInsets,
    },
  });
  const actionRegistry = createActionRegistry();
  const interactionJournal = createInteractionJournal({ bus, enabled: config.features?.shortTermMemory !== false });
  const ui = createUiOverlays({
    config, packManifest, stateMachine, motion, audio, bus, bridge, actionRegistry, interactionJournal, isDevMode,
  });
  const shatter = createPixelShatterController({
    container,
    getActiveMediaElement: () => renderer.getActiveMediaElement(),
  });
  const TELEPORT_CHANCE = 0.35;
  const TELEPORT_PITY_STEP = 0.15;
  let crawlTeleportMisses = 0;
  const TELEPORT_LINES = [
    '嘻嘻——抓不到这只恶魔哦～',
    '欸嘿嘿，从地狱缝隙溜到这边来啦！',
    '酒气传送门启动！再找找我在哪儿呀～',
    '地板坏掉啦——换条边继续爬咯！',
  ];
  const CORNER_HIT_LINES = [
    '正中角落！！啊哈哈哈哈——今晚这杯算我的！',
    '叮咚——完美撞角！恶魔连翻车都这么准，再来一杯！',
    '欸嘿嘿，弹进屏幕死角啦！这算中头奖了吧？',
  ];
  let lastCornerHitAt = -Infinity;
  const cancelTeleport = () => {
    if (!shatter.isActive()) return;
    shatter.cancel();
    motion.setCrawlFrozen(false);
  };
  motion.initGeometry(bounds, displays);
  motion.updateCoaster(coaster);

  const controller = new AbortController();
  const listen = (target, type, fn) => target.addEventListener(type, fn, { signal: controller.signal });
  let paused = false;
  let disposed = false;
  let squishTimer = null;
  let refreshTimer = null;
  let lastInteractive = null, interactiveVersion = 0;
  let confirmedInteractive = false;
  const lastPointer = { x: 0, y: 0, inside: false };
  let nativeEdge;
  let followTarget = null;
  let pointerVersion = 0;
  let press = null;
  let pressVersion = 0;
  let slingshotSuppressUntil = 0;
  let slingshotPointerId = null;
  let lastCursorQuery = -Infinity;
  let cursorRequest = false;
  let queryAgain = false;
  let trailingTimer = null;
  let reportedFocus = null;
  const welcome = initial.returningAfterHours >= 12
    ? '欢迎回来。……嗯，又见得到你真好。万魔殿给你留着位子呢，今天想喝点什么？' : '';
  let packNotice = initial.fallbackPack ? {
    text: `${welcome}${initial.packError || '角色包加载失败'}。已启用占位画布，请检查配置 pet.activePack 和 pack.json。`,
    durationMs: 10000,
  } : welcome ? { text: welcome, durationMs: 6500 } : null;
  let switchQueue = Promise.resolve();
  let queuedPack = null;
  let pendingRenderer = null;
  let windowX = window.screenX;
  let windowY = window.screenY;

  function stopHitTimer() {
    if (refreshTimer !== null) clearInterval(refreshTimer);
    refreshTimer = null;
  }

  function setInteractive(value) {
    if (value === lastInteractive || disposed) return;
    lastInteractive = value;
    confirmedInteractive = false;
    const version = ++interactiveVersion;
    bridge.setInteractive(value).then(result => {
      if (disposed || version !== interactiveVersion) return;
      if (result?.ok === false) {
        lastInteractive = null;
        return;
      }
      confirmedInteractive = value;
      // A menu owns the entire window. No changing alpha can affect the
      // result, but don't park a pending request that may still need a retry.
      if (value && ui.hasOpenMenu()) stopHitTimer();
    }, () => {
      if (version === interactiveVersion) lastInteractive = null;
    });
  }

  function isHovering(cursor) {
    return lastInteractive && lastPointer.inside
      && Math.hypot(cursor.x - (windowX + lastPointer.x), cursor.y - (windowY + lastPointer.y)) < 2;
  }

  function refreshHit() {
    if (disposed || paused || motion.isDragging()) return;
    if (ui.hasOpenMenu()) return setInteractive(true);
    // A follower moving under a stationary cursor must not capture its click.
    if (!lastPointer.inside || (followTarget && !ui.hasOpenPopover())) return setInteractive(false);
    // The window may roam under a stationary pointer without a new pointermove.
    const x = lastPointer.x + windowX - window.screenX;
    const y = lastPointer.y + windowY - window.screenY;
    if (!(x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight)) return setInteractive(false);
    const overUi = document.elementFromPoint(x, y)?.closest('.popover, .bubble');
    setInteractive(Boolean(overUi) || hitZones.isOpaqueAt(x, y));
  }

  function syncRefreshTimer() {
    const needed = lastPointer.inside && !paused && !motion.isDragging()
      && !(confirmedInteractive && ui.hasOpenMenu());
    if (!needed) stopHitTimer();
    else if (refreshTimer === null) {
      refreshTimer = setInterval(refreshHit, 180);
    }
    refreshHit();
  }

  function reconcileFollow(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (followTarget && Math.hypot(x - followTarget.x, y - followTarget.y) < 2) return;
    followTarget = null;
    motion.updateFollowPointer(x, y);
  }

  function rememberCursor(cursor, bounds) {
    const x = cursor.x - bounds.x;
    const y = cursor.y - bounds.y;
    lastPointer.x = x;
    lastPointer.y = y;
    lastPointer.inside = x >= 0 && y >= 0 && x < bounds.width && y < bounds.height;
    windowX = bounds.x;
    windowY = bounds.y;
  }

  // Also handle an unmoving cursor when the window itself moves underneath it.
  async function locateCursor() {
    if (paused || disposed || motion.isDragging()) return;
    clearTimeout(trailingTimer);
    trailingTimer = null;
    if (cursorRequest) {
      queryAgain = true;
      return;
    }
    const version = pointerVersion;
    cursorRequest = true;
    lastCursorQuery = performance.now();
    try {
      const { cursor, bounds } = await readCursor().catch(() => ({}));
      if (paused || disposed || motion.isDragging() || version !== pointerVersion || !cursor || !bounds) return;
      if (followTarget) reconcileFollow(cursor.x, cursor.y);
      rememberCursor(cursor, bounds);
      syncRefreshTimer();
    } finally {
      cursorRequest = false;
      if (queryAgain) {
        queryAgain = false;
        locateCursor();
      }
    }
  }

  function locateAfterMove() {
    if (paused || disposed || motion.isDragging()) return;
    followTarget = null;
    const delay = 180 - (performance.now() - lastCursorQuery);
    if (delay <= 0) locateCursor();
    else if (trailingTimer === null) {
      trailingTimer = setTimeout(() => {
        trailingTimer = null;
        locateCursor();
      }, delay);
    }
  }

  function trackPointer(event) {
    pointerVersion++;
    reconcileFollow(event.screenX, event.screenY);
    lastPointer.x = event.clientX;
    lastPointer.y = event.clientY;
    lastPointer.inside = true;
    windowX = window.screenX;
    windowY = window.screenY;
  }

  function clearSuppression() {
    slingshotSuppressUntil = 0;
    slingshotPointerId = null;
  }

  function releasePointer() {
    if (!press) return;
    const { pointerId } = press;
    // A normal pointerup also generates lostpointercapture. Retire the ID
    // before releasing so that event cannot cancel a valid, pending release.
    press = null;
    try { stageWrap.releasePointerCapture?.(pointerId); } catch { /* Already released. */ }
  }

  function cancelPointer() {
    pressVersion++;
    pointerVersion++;
    clearSuppression();
    releasePointer();
    motion.cancelDrag();
    syncRefreshTimer();
    locateCursor();
  }

  function onPointerLost(event) {
    if (press && event.pointerId === press.pointerId) cancelPointer();
  }

  function slingshot(event, suppressMenu) {
    if (!motion.triggerSlingshot()) return;
    event.preventDefault();
    if (suppressMenu) {
      slingshotSuppressUntil = performance.now() + 400;
      slingshotPointerId = press?.pointerId;
    }
    releasePointer();
    syncRefreshTimer();
    locateCursor();
  }

  // Clicking the independent coaster can blur this window during a throw.
  listen(window, 'blur', () => press ? cancelPointer() : clearSuppression());
  listen(window, 'pointercancel', onPointerLost);
  listen(stageWrap, 'lostpointercapture', onPointerLost);
  listen(window, 'lostpointercapture', onPointerLost);
  listen(window, 'pointermove', event => {
    if (paused || (press && event.pointerId !== press.pointerId)) return;
    trackPointer(event);
    if (!motion.isDragging()) return syncRefreshTimer();
    if ((event.buttons & 1) === 0) return cancelPointer();
    motion.updateDrag(event.screenX, event.screenY);
    // A mouse button chord generates pointermove instead of another pointerdown.
    if (event.buttons & 2) slingshot(event, true);
  });
  function leave() {
    pointerVersion++;
    lastPointer.inside = false;
    syncRefreshTimer();
  }
  listen(window, 'pointerleave', leave);
  listen(document.documentElement, 'pointerleave', leave);
  listen(window, 'keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) ui.closePopovers();
  });

  listen(window, 'pointerdown', event => {
    if (paused || event.target.closest?.('.popover, .bubble') || event.isPrimary === false) return;
    if (press && event.pointerId !== press.pointerId) return;
    trackPointer(event);
    if (event.button === 2 && motion.isDragging() && !motion.isWallCrawling()) {
      return slingshot(event, true);
    }
    clearSuppression();
    if (event.button !== 0) return;
    if (ui.hasOpenPopover()) {
      ui.closePopovers();
      return;
    }
    if (!stageWrap.contains(event.target)) return;
    // Use the same pixel and inverse transform before beginDrag resets the springs.
    const pressZone = hitZones.opaqueZoneAt(event.clientX, event.clientY);
    if (!pressZone || !motion.beginDrag(event.screenX, event.screenY)) return;
    press = { pointerId: event.pointerId, version: ++pressVersion, pressZone };
    try { stageWrap.setPointerCapture?.(event.pointerId); } catch { /* Use buttons and blur as fallbacks. */ }
    setInteractive(true);
    syncRefreshTimer();
  });

  function triggerCrawlTeleport() {
    if (!motion.isWallCrawling() || shatter.isActive() || sceneShatter.isActive() || paused || disposed
        || stateMachine.getState().mode !== 'idle') return false;
    let cancelled = false;
    motion.setCrawlFrozen(true);
    const started = shatter.start({
      onTeleport() {
        const requested = motion.teleportWallCrawl(() => {
          if (!cancelled) bus.emit('interaction:recorded', { kind: 'crawl_teleport' });
        });
        if (!requested) shatter.cancel();
      },
      onComplete() {
        motion.setCrawlFrozen(false);
        syncRefreshTimer();
        locateCursor();
      },
      onCancel() {
        cancelled = true;
        motion.setCrawlFrozen(false);
      },
    });
    if (!started) {
      motion.setCrawlFrozen(false);
      return false;
    }
    audio.play('special', { file: packManifest?.sfx?.special });
    const line = TELEPORT_LINES[Math.floor(Math.random() * TELEPORT_LINES.length)];
    bus.emit('bubble:show', { text: line, durationMs: 3200 });
    return true;
  }

  function squish() {
    stageWrap.classList.add('squish');
    clearTimeout(squishTimer);
    squishTimer = setTimeout(() => stageWrap.classList.remove('squish'), 160);
  }

  listen(window, 'pointerup', async event => {
    if (paused || !press || event.pointerId !== press.pointerId || event.button !== 0 || !motion.isDragging()) return;
    trackPointer(event);
    const { version, pressZone } = press;
    motion.updateDrag(event.screenX, event.screenY);
    releasePointer();
    const release = motion.endDrag();
    syncRefreshTimer();
    const wasDrag = await release;
    if (disposed || paused || version !== pressVersion) return;
    syncRefreshTimer();
    locateCursor();
    if (wasDrag || motion.revealFromEdgePeek()) return;
    if (pressZone && motion.isWallCrawling() && stateMachine.getState().mode === 'idle') {
      if (shatter.isActive()) return;
      const chance = crawlTeleportMisses >= 4 ? 1 : Math.min(1, TELEPORT_CHANCE + crawlTeleportMisses * TELEPORT_PITY_STEP);
      if (Math.random() < chance) {
        crawlTeleportMisses = 0;
        triggerCrawlTeleport();
        return;
      }
      crawlTeleportMisses += 1;
      stateMachine.handlePoke(pressZone);
      return;
    }
    if (pressZone && stateMachine.handlePoke(pressZone) !== false) {
      if (motion.isBumperBouncing()) motion.kickBumperBounce();
      squish();
    }
  });

  listen(stageWrap, 'dblclick', event => {
    cancelTeleport();
    if (!paused && hitZones.isOpaqueAt(event.clientX, event.clientY)
        && (motion.isWallCrawling() || stateMachine.getState().pokeCooldownUntil <= Date.now())) ui.openDrinkMenu();
  });
  listen(window, 'contextmenu', event => {
    event.preventDefault();
    const suppress = performance.now() < slingshotSuppressUntil &&
      (event.pointerId == null || event.pointerId === slingshotPointerId);
    clearSuppression();
    if (paused || suppress) return;
    if (motion.isDragging() && !motion.isWallCrawling()) {
      slingshot(event, false);
    } else if (hitZones.isOpaqueAt(event.clientX, event.clientY) || ui.hasOpenPopover()) {
      ui.openContextMenu();
    }
  });

  function showPackNotice() {
    if (!packNotice || paused) return;
    ui.showBubble(packNotice);
    packNotice = null;
  }

  function reportFocus(active) {
    if (active === reportedFocus) return;
    reportedFocus = active;
    bridge.setFocusState(active).catch(() => { reportedFocus = null; });
  }

  function onPause({ paused: next }) {
    if (disposed || paused === next) return;
    paused = next;
    pointerVersion++;
    if (paused) {
      if (queuedPack) {
        queuedPack = null;
        switchFailed('paused');
      }
      clearTimeout(trailingTimer);
      trailingTimer = null;
      queryAgain = false;
      cancelTeleport();
      cancelPointer();
      renderer.pause();
      clearTimeout(squishTimer);
      stageWrap.classList.remove('squish');
      setInteractive(false);
    }
    audio.setPaused(paused || stateMachine.getState().mode === 'focused');
    motion.setPaused(paused || ui.hasOpenMenu());
    if (!paused) ui.setPaused(false);
    stateMachine.setPaused(paused);
    if (paused) ui.setPaused(true);
    actionRegistry.notifyPauseChanged(paused);
    if (!paused) {
      renderer.resume();
      locateCursor();
      showPackNotice();
    }
    syncRefreshTimer();
  }

  function onConfigUpdated(next) {
    if (disposed) return;
    if (!next.features.dragAndToss && motion.isDragging()) cancelPointer();
    config = next;
    interactionJournal.setEnabled(config.features?.shortTermMemory !== false);
    audio.updateConfig(config);
    stateMachine.updateConfig(config);
    motion.updateConfig(config);
    ui.updateConfig(config);
    actionRegistry.notifyConfigUpdated(config);
    syncRefreshTimer();
    locateCursor();
  }

  function bindPack(pack, detached) {
    cancelTeleport();
    if (motion.isDragging()) cancelPointer();
    const previous = renderer;
    container.replaceChildren(...detached.children);
    renderer = pendingRenderer;
    pendingRenderer = null;
    previous.dispose();
    if (paused) renderer.pause();
    audio.setAssets(pack.resolvedAssetUrls);
    packManifest = pack.packManifest;
    hitZones.setPack(renderer, packManifest);
    stateMachine.setPack(pack.packManifest, renderer);
    ui.setPack(pack.packManifest, pack.packId);
    syncRefreshTimer();
    locateCursor();
  }

  function switchFailed(error) {
    const text = error === 'paused' ? '桌宠暂停期间无法切换角色包。'
      : !error || error === 'operation_failed' || error === 'invalid_arguments'
        ? '角色包切换失败，请检查角色包。' : error;
    packNotice = { text };
    showPackNotice();
  }

  function switchPack(packId) {
    if (disposed) return;
    if (paused) return switchFailed('paused');
    if (typeof packId !== 'string' || !packId.trim()) return switchFailed();
    const request = { packId };
    queuedPack = request;
    cancelPointer();
    // Supersede queued or preparing choices. Once a commit is in flight, its
    // result must be reflected on screen before the next request can run.
    switchQueue = switchQueue.then(async () => {
      if (queuedPack !== request) return;
      try {
        const pack = await bridge.preparePack(packId);
        if (queuedPack !== request) return;
        if (pack?.ok !== true || pack.packId !== packId || !pack.packManifest || pack.fallbackPack) {
          return switchFailed(pack?.error);
        }
        const detached = document.createElement('div');
        pendingRenderer = makeRenderer(pack, detached);
        queuedPack = null;
        const result = await bridge.switchPack(packId);
        if (disposed) return;
        if (result?.ok !== true || result.fallbackPack || (result.packId !== undefined && result.packId !== packId)) {
          return switchFailed(result?.error);
        }
        bindPack(pack, detached);
        packNotice = { text: `已切换角色包 · ${pack.packManifest.name || packId}` };
        showPackNotice();
      } catch {
        if (!disposed && (queuedPack === request || pendingRenderer)) switchFailed();
      } finally {
        if (queuedPack === request) queuedPack = null;
        pendingRenderer?.dispose();
        pendingRenderer = null;
      }
    });
    return switchQueue;
  }

  function onCommand({ action, payload }) {
    if (disposed || (paused && action.startsWith('coaster'))) return;
    if (!paused && action !== 'syncGeometry') stateMachine.noteUser();
    switch (action) {
      case 'coasterFocus':
        if (!motion.isDragging()) stateMachine.enterFocus();
        break;
      case 'coasterLeaveFocus': stateMachine.leaveFocusMode(); break;
      case 'coasterDismiss': ui.dismissHint(payload); break;
      case 'coasterChat': ui.openChat(); break;
      case 'toggleChat': ui.toggleChat(); break;
      case 'switchPack': return isDevMode && switchPack(payload);
      case 'syncGeometry':
        // Keep the screen-space target until a fresh sample confirms movement.
        cancelTeleport();
        pointerVersion++;
        pressVersion++;
        clearSuppression();
        releasePointer();
        motion.initGeometry(payload.bounds, payload.displays, payload.displayId);
        locateCursor();
        syncRefreshTimer();
        break;
      case 'setMotionMode': motion.setMotionMode(payload); break;
      case 'openDrinkMenu': ui.openDrinkMenu(); break;
      case 'toggleFocusMode': stateMachine.toggleFocusMode(); break;
      case 'toggleSleep': stateMachine.toggleSleep(); break;
      case 'queryWeather': ui.announceWeather(); break;
      case 'queryMedia': ui.announceMedia(); break;
      case 'forceStage': if (isDevMode) stateMachine.forceStage(payload); break;
      case 'toggleMute': ui.toggleMute(); break;
    }
  }

  function onMedia(snapshot) {
    if (disposed || !config.features.nowPlayingMusic || !snapshot) return;
    stateMachine.setMusic(snapshot.listening === true);
    ui.setMediaSnapshot(snapshot);
  }

  const unsubscribe = [
    bus.on('clip:changed', ({ clip }) => {
      const next = Boolean(clip?.nativeEdge);
      if (next !== nativeEdge) stageWrap.classList.toggle('native-edge-peek', next);
      nativeEdge = next;
      crawlTeleportMisses = 0;
      cancelTeleport();
    }),
    bus.on('state:changed', state => {
      if (state.mode !== 'idle') cancelTeleport();
      if (root.dataset.stage !== state.stage) root.dataset.stage = state.stage;
      if (root.dataset.mode !== state.mode) root.dataset.mode = state.mode;
      refreshHit();
      locateCursor();
    }),
    bus.on('ui:changed', () => {
      if (ui.hasOpenPopover()) {
        cancelTeleport();
        if (motion.isDragging()) cancelPointer();
        // Menus pause physics below. Chat keeps the animation loop running,
        // but its input must stay put even when opened during a paddle shot.
        else if (!ui.hasOpenMenu() && motion.isTossing()) motion.cancelDrag();
      }
      motion.setPaused(paused || ui.hasOpenMenu());
      syncRefreshTimer();
    }),
    bus.on('focus:tick', ({ active }) => {
      audio.setPaused(paused || active);
      reportFocus(active);
    }),
    bus.on('drink:served', id => bridge.recordDrink?.(id).catch(() => {})),
    bus.on('motion:following', cursor => {
      followTarget = cursor;
      setInteractive(false);
    }),
    bus.on('motion:follow-cancelled', () => {
      if (!followTarget) return;
      // The window may have moved under the target without a pointer event.
      rememberCursor(followTarget, {
        x: window.screenX, y: window.screenY, width: window.innerWidth, height: window.innerHeight,
      });
      followTarget = null;
      syncRefreshTimer();
      locateCursor();
    }),
    bus.on('motion:coaster-hit', ({ kind = 'push', sleeping = false } = {}) => {
      const key = kind === 'bounce' ? 'bounce' : kind === 'land' ? 'land' : 'click';
      const base = config.audio?.sfxVolume ?? 0.20;
      audio.play(key, {
        file: packManifest?.sfx?.[key],
        ...(sleeping ? { volume: base * 0.65 } : {}),
      });
    }),
    bus.on('motion:bounce', ({ sleeping = false } = {}) => {
      const base = config.audio?.sfxVolume ?? 0.20;
      audio.play('bounce', {
        file: packManifest?.sfx?.bounce,
        ...(sleeping ? { volume: base * 0.65 } : {}),
      });
    }),
    bus.on('motion:land', ({ sleeping = false, soft = false } = {}) => {
      const base = config.audio?.sfxVolume ?? 0.20;
      const factor = sleeping ? 0.65 : soft ? 0.78 : 1;
      audio.play('land', {
        file: packManifest?.sfx?.land,
        ...(factor < 1 ? { volume: base * factor } : {}),
      });
    }),
    bus.on('motion:slingshot', () => audio.play('slingshot', { file: packManifest?.sfx?.slingshot })),
    bus.on('motion:bumper-hit', ({ corner }) => {
      if (paused || disposed || stateMachine.getState().mode !== 'idle') return;
      if (!corner) {
        audio.play('bounce', { file: packManifest?.sfx?.bounce });
        return;
      }
      const nowMs = performance.now();
      if (nowMs - lastCornerHitAt < 3000) return;
      lastCornerHitAt = nowMs;
      audio.play('special', { file: packManifest?.sfx?.special });
      const line = CORNER_HIT_LINES[Math.floor(Math.random() * CORNER_HIT_LINES.length)];
      bus.emit('bubble:show', { text: line, durationMs: 3200 });
    }),
    bus.on('motion:moved', locateAfterMove),
    bus.on('motion:settled', locateCursor),
    bus.on('media:changed', locateCursor),
    bridge.onPauseState(onPause),
    bridge.onCommand(onCommand),
    bridge.onWeather(ui.setWeatherSnapshot),
    bridge.onSysmonAlert(stateMachine.handleSystemEvent),
    bridge.onAgentEvent(stateMachine.handleAgentEvent),
  ];
  if (offSolid) unsubscribe.push(offSolid);
  if (bridge.onMedia) unsubscribe.push(bridge.onMedia(onMedia));
  if (bridge.onConfigUpdated) unsubscribe.push(bridge.onConfigUpdated(onConfigUpdated));

  listen(window, 'beforeunload', () => {
    disposed = true;
    queuedPack = null;
    pendingRenderer?.dispose();
    pendingRenderer = null;
    controller.abort();
    cancelTeleport();
    releasePointer();
    clearInterval(refreshTimer);
    clearTimeout(trailingTimer);
    clearTimeout(squishTimer);
    unsubscribe.forEach(off => off());
    actionRegistry.disposeAll();
    interactionJournal.dispose();
    motion.dispose();
    stateMachine.dispose();
    ui.dispose();
    audio.dispose();
    renderer.dispose();
  });
  // Wire teardown before running any optional extension code.
  try {
    registerInteractions(actionRegistry, {
      config, getState: stateMachine.getState, showBubble: ui.showBubble, getContext: ui.actionContext,
    });
  } catch (error) {
    actionRegistry.disposeAll();
    console.warn('[femme-soule-pet] 无法初始化互动菜单', error);
  }
  reportFocus(false);
  if (initial.weather) ui.setWeatherSnapshot(initial.weather);
  if (initial.media) onMedia(initial.media);
  if (initial.paused) onPause({ paused: true });
  else locateCursor();
  stateMachine.start();
  motion.start();
  showPackNotice();
  return motion.updateCoaster;
}

bootstrap().catch(error => console.error('[femme-soule-pet] bootstrap failed', error));
