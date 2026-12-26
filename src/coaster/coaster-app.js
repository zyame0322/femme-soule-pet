const GAP = 6;
const TAP_LIMIT = 600;
const DRAG_DISTANCE = 4;
const MARQUEE_GAP = 32;
const MARQUEE_SPEED = 28;
const MARQUEE_PAUSE_RATIO = 0.14;

export function mountCoaster(host, now = () => performance.now()) {
  const bridge = host.coasterBridge;
  const byId = id => host.document.getElementById(id);
  const bar = byId('hud-pill');
  const subWrap = byId('hud-sub-wrap');
  const label = byId('hud-sub');
  const weather = byId('coaster-weather');
  const hint = byId('pending-hint');
  const focus = byId('coaster-focus');
  const chat = byId('coaster-chat');
  const toggle = byId('coaster-toggle');
  const listeners = new AbortController();
  const listen = (node, type, fn) => node.addEventListener(type, fn, { signal: listeners.signal });
  let state, press, pressedKey, focusPress, exitPress;
  let folded = false;
  let lastWidth = 0;
  const painted = {};
  let hasPaint = false, marqueeActive = false;
  let measuredText, textWidth = 0, wrapWidth = 0;
  let measureAfterRelease = false;

  let marqueeWidth = 0, marqueeText = '';
  function clearMarquee(measuring = false) {
    // Removing the class suppresses the duplicate while the new label
    // is measured. Equal widths can keep both CSS values across tracks.
    if (marqueeActive) {
      marqueeActive = false;
      label.classList.remove('marquee');
      subWrap?.classList.remove('scrolling');
    }
    if (measuring || !marqueeWidth) return;
    marqueeWidth = 0;
    marqueeText = '';
    label.removeAttribute?.('data-marquee');
    label.style?.removeProperty('--marquee-shift');
    label.style?.removeProperty('--marquee-duration');
  }

  function horizontalPadding(node) {
    const computed = host.getComputedStyle?.(node);
    if (!computed) return 0;
    return (Number.parseFloat(computed.paddingLeft) || 0) + (Number.parseFloat(computed.paddingRight) || 0);
  }

  function applyMarquee(text) {
    if (!text || !subWrap) return clearMarquee();
    wrapWidth = subWrap.clientWidth || 0;
    const viewport = wrapWidth - horizontalPadding(subWrap);
    if (viewport <= 0) return clearMarquee();
    if (text !== measuredText || !textWidth) {
      // Read without the CSS duplicate that supplies the second scrolling copy.
      textWidth = label.getBoundingClientRect?.().width || label.scrollWidth || 0;
      measuredText = text;
    }
    if (textWidth <= viewport + 1) return clearMarquee();
    if (marqueeText !== text) {
      label.setAttribute('data-marquee', text);
      marqueeText = text;
    }
    if (marqueeWidth !== textWidth) {
      const shift = textWidth + MARQUEE_GAP;
      const duration = Math.max(4, shift / (MARQUEE_SPEED * (1 - MARQUEE_PAUSE_RATIO)));
      label.style?.setProperty('--marquee-shift', '-' + shift.toFixed(2) + 'px');
      label.style?.setProperty('--marquee-duration', duration.toFixed(2) + 's');
      marqueeWidth = textWidth;
    }
    label.classList.add('marquee');
    subWrap.classList.add('scrolling');
    marqueeActive = true;
  }

  function measure(fromObserver = false, force = false) {
    if (!state || state.paused) return;
    if (press) { measureAfterRelease = true; return; }
    const width = Math.ceil(bar.getBoundingClientRect().width) + 2 * GAP;
    const changed = width !== lastWidth;
    if (changed) {
      lastWidth = width;
      bridge.resize(width);
    }
    if (fromObserver && !state.focusActive && !folded && state.song
        && (force || changed || wrapWidth !== (subWrap?.clientWidth || 0))) {
      clearMarquee(true);
      measuredText = undefined;
      applyMarquee(label.textContent);
    }
  }

  const showFocus = () => state.canFocus && !folded && !state.focusActive;

  function render() {
    // A grab defers painting. Keep only the last *painted* scalar values:
    // incoming state and reminder objects may themselves be updated in place.
    if (press) return;
    const { paused, focusActive, remainingSec, pendingHint, song, weatherText } = state;
    if (hasPaint && !measureAfterRelease && painted.folded === folded
        && painted.paused === paused && painted.focusActive === focusActive && painted.canFocus === state.canFocus
        && painted.song === song && painted.weatherText === weatherText && (!focusActive || painted.remainingSec === remainingSec)
        && painted.hintLabel === pendingHint?.label && painted.hintCount === pendingHint?.count) return;
    const first = !hasPaint;
    const collapsed = folded && !focusActive;
    const showFocusBtn = showFocus();
    const showHint = Boolean(pendingHint && !focusActive);
    const modeChanged = first || painted.focusActive !== focusActive || painted.collapsed !== collapsed;
    const contentChanged = modeChanged || (focusActive ? painted.remainingSec !== remainingSec
      : painted.song !== song || painted.weatherText !== weatherText);
    const hintChanged = first || painted.hintLabel !== pendingHint?.label || painted.hintCount !== pendingHint?.count;
    const layoutChanged = contentChanged || painted.paused !== paused
      || painted.showHint !== showHint || painted.showFocusBtn !== showFocusBtn;
    if (!layoutChanged && !hintChanged && !measureAfterRelease) return;

    const canScroll = !paused && !focusActive && !collapsed && Boolean(song);
    if (layoutChanged || measureAfterRelease) clearMarquee(canScroll);
    if (contentChanged) {
      const subText = focusActive
        ? '⏳ ' + String(Math.floor(remainingSec / 60)).padStart(2, '0') + ':' + String(remainingSec % 60).padStart(2, '0')
        : song || weatherText;
      const weatherDisplay = !focusActive && song ? weatherText : '';
      const subHidden = collapsed || !subText;
      const weatherHidden = collapsed || !weatherDisplay;
      if (first || subText !== painted.subText) label.textContent = subText;
      if (first || focusActive !== painted.focusActive || (!focusActive && subText !== painted.subText)) {
        label.title = focusActive ? '点击结束专注' : subText;
      }
      if (first || weatherDisplay !== painted.weatherDisplay) {
        weather.textContent = weatherDisplay;
        weather.title = weatherDisplay;
      }
      if (first || subHidden !== painted.subHidden) {
        subWrap?.classList.toggle('hidden', subHidden);
        label.classList.toggle('hidden', subHidden);
      }
      if (first || weatherHidden !== painted.weatherHidden) weather.classList.toggle('hidden', weatherHidden);
      painted.subText = subText;
      painted.weatherDisplay = weatherDisplay;
      painted.subHidden = subHidden;
      painted.weatherHidden = weatherHidden;
    }
    if (hintChanged) {
      const title = pendingHint
        ? pendingHint.label + (pendingHint.count > 1 ? ' +' + (pendingHint.count - 1) : '') + '，点击静默这条提醒' : '';
      hint.title = title;
      hint.setAttribute('aria-label', title);
      painted.hintLabel = pendingHint?.label;
      painted.hintCount = pendingHint?.count;
    }
    if (modeChanged) {
      toggle.textContent = focusActive ? '×' : folded ? '›' : '‹';
      toggle.title = focusActive ? '结束专注' : folded ? '展开杯垫' : '收起杯垫';
      toggle.setAttribute('aria-label', toggle.title);
      bar.classList.toggle('focused', focusActive);
      chat.classList.toggle('hidden', collapsed || focusActive);
    }
    if (first || painted.paused !== paused) bar.classList.toggle('hidden', paused);
    if (first || painted.showFocusBtn !== showFocusBtn) focus.classList.toggle('hidden', !showFocusBtn);
    if (first || painted.showHint !== showHint) hint.classList.toggle('hidden', !showHint);
    painted.folded = folded;
    painted.canFocus = state.canFocus;
    painted.paused = paused;
    painted.focusActive = focusActive;
    painted.collapsed = collapsed;
    painted.remainingSec = remainingSec;
    painted.song = song;
    painted.weatherText = weatherText;
    painted.showFocusBtn = showFocusBtn;
    painted.showHint = showHint;
    hasPaint = true;
    if (layoutChanged || measureAfterRelease) {
      if (measureAfterRelease) measuredText = undefined;
      measureAfterRelease = false;
      measure();
      if (canScroll) applyMarquee(painted.subText);
    }
  }

  const enabled = () => state && !state.paused && !state.locked;
  function begin(event) {
    if (!enabled() || press || event.button !== 0 || event.isPrimary === false || event.target.closest('button')) return;
    try { bar.setPointerCapture(event.pointerId); } catch { return; }
    press = { id: event.pointerId, x: event.screenX, y: event.screenY, since: now(), moved: false };
    // Sample the actual press time so a slow first movement has a duration.
    bridge.move({ phase: 'start', x: press.x, y: press.y });
  }

  function release() {
    const { id } = press;
    press = null;
    bar.classList.remove('dragging');
    try { bar.releasePointerCapture(id); } catch { /* Capture may already be lost. */ }
    render();
  }

  function cancel() {
    pressedKey = focusPress = exitPress = null;
    if (!press) return;
    bridge.cancel();
    release();
  }

  function track(event, end) {
    if (!press || press.id !== event.pointerId) return;
    if (!end && !(event.buttons & 1)) return cancel();
    if (end && event.button !== 0) return;
    // Client coordinates move with the native window. Screen coordinates
    // are already DIP and stay in the same space throughout the gesture.
    const { screenX: x, screenY: y } = event;
    if (!press.moved && Math.hypot(x - press.x, y - press.y) >= DRAG_DISTANCE) {
      press.moved = true;
      bar.classList.add('dragging');
    }
    if (end || press.moved) bridge.move({ phase: end ? 'end' : 'move', x, y });
    if (!end) return;
    const tap = !press.moved && now() - press.since <= TAP_LIMIT;
    release();
    if (tap && state.focusActive) bridge.leaveFocus();
  }

  listen(bar, 'pointerdown', begin);
  listen(bar, 'pointermove', event => track(event, false));
  listen(bar, 'pointerup', event => track(event, true));
  for (const type of ['lostpointercapture', 'pointercancel']) {
    listen(bar, type, event => { if (event.pointerId === press?.id) cancel(); });
  }
  listen(host, 'blur', cancel);
  // A grab starting on the hourglass can end on the same button. Accept
  // keyboard activation and short, stationary pointer clicks only.
  listen(focus, 'pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false) return;
    focusPress = { x: event.screenX, y: event.screenY, since: now() };
  });
  listen(focus, 'pointermove', event => {
    if (focusPress && Math.hypot(event.screenX - focusPress.x, event.screenY - focusPress.y) >= DRAG_DISTANCE) {
      focusPress = null;
    }
  });
  listen(focus, 'pointercancel', () => { focusPress = null; });
  listen(focus, 'click', event => {
    const tap = !event.detail || (focusPress && now() - focusPress.since <= TAP_LIMIT
      && Math.hypot(event.screenX - focusPress.x, event.screenY - focusPress.y) < DRAG_DISTANCE);
    focusPress = null;
    if (tap && enabled() && !press && showFocus()) bridge.enterFocus();
  });
  listen(chat, 'click', () => { if (enabled() && !state.focusActive) bridge.chat(); });

  // A fresh reminder or the focus timer can take the same button between
  // press and click. Only act on the item the user actually pressed.
  function onPress(button, fn) {
    listen(button, 'pointerdown', fn);
    listen(button, 'keydown', event => {
      if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) fn();
    });
  }
  onPress(hint, () => { pressedKey = state.pendingHint?.key; });
  listen(hint, 'click', () => {
    const key = pressedKey;
    pressedKey = null;
    if (enabled() && !state.focusActive && key && key === state.pendingHint?.key) bridge.dismiss(key);
  });
  onPress(toggle, () => { exitPress = state.focusActive ? now() : null; });
  listen(toggle, 'click', () => {
    if (!enabled() || press) return;
    if (state.focusActive) {
      if (exitPress != null && now() - exitPress <= TAP_LIMIT) bridge.leaveFocus();
      exitPress = null;
      return;
    }
    folded = !folded;
    render();
  });

  function update(next) {
    const interrupted = next.paused || next.locked || next.focusActive !== painted.focusActive;
    state = next;
    if (interrupted) cancel();
    if (!next.canFocus) focusPress = null;
    render();
  }
  const observer = new host.ResizeObserver(() => measure(true));
  observer.observe(bar);
  // A font can change text metrics without changing the pill's capped width.
  if (host.document.fonts?.addEventListener) listen(host.document.fonts, 'loadingdone', () => {
    measuredText = undefined;
    measure(true, true);
  });
  let pixelRatio = host.devicePixelRatio;
  listen(host, 'resize', () => {
    if (pixelRatio === host.devicePixelRatio) return;
    pixelRatio = host.devicePixelRatio;
    measuredText = undefined;
    measure(true, true);
  });
  const unsubscribe = bridge.onState(update);
  async function connect() {
    const initial = await bridge.getState();
    if (listeners.signal.aborted) return;
    // Module execution may precede Electron's dom-ready notification.
    if (initial?.error === 'loading') {
      host.setTimeout(() => { if (!listeners.signal.aborted) connect(); }, 50);
      return;
    }
    // A newer push may already have arrived while the initial IPC was in flight.
    if (!state && initial?.ok !== false) update(initial);
  }
  connect();
  listen(host, 'pagehide', () => {
    cancel();
    listeners.abort();
    observer.disconnect();
    unsubscribe();
  });
}

if (typeof window !== 'undefined') mountCoaster(window);
