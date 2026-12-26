import { createChatPanel } from './chat-panel.js';
import { splitBubbleSegments } from './bubble-segments.js';
import { createLineFilter } from './line-permissions.js';

const stageNames = { A: '清醒 A', B: '微醺 B', C: '烂醉 C' };
const clockFields = Array.from({ length: 60 }, (_, n) => String(n).padStart(2, '0'));

function coasterText(value, limit) {
  const text = value.toWellFormed().replace(/\uFFFD/g, '');
  let end = Math.min(text.length, limit);
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

export function createUiOverlays({
  config, packManifest, stateMachine, motion, audio, bus, actionRegistry,
  interactionJournal = null, isDevMode = false, bridge = window.petBridge,
}) {
  let features = config.features;
  const byId = id => document.getElementById(id);
  const bubble = byId('bubble');
  const actionBadge = byId('action-debug-badge');
  const drinks = byId('drink-menu');
  const drinkList = byId('drink-list');
  const contextMenu = byId('ctx-menu');
  const menus = [drinks, contextMenu];
  let currentBubble = null;
  let bubbleId = 0;
  const floating = bridge?.showBubble && bridge?.hideBubble && bridge?.onBubbleEnd;
  let permitsLine = createLineFilter(packManifest);
  let pendingHint = null;
  let hintId = 0;
  let remainingSec = 0;
  let bubbleTimer = null;
  let bubbleHovered = false;
  let lastWeather = null;
  let lastMedia = null;
  let lastTrack = null;
  let lastCoaster = null;
  let mediaVersion = 0;
  let queryingMedia = false;
  let focusActive = false;
  let paused = false;
  let disposed = false;
  let weatherVersion = 0;
  let badgeEnabled = isDevMode && Boolean(features.actionDebugBadge);
  let lastActionEntry = null;
  let activeSidePropFile = null;
  let badgeText, meterStage, meterScore;
  const recentActions = [];
  const MAX_RECENT_ACTIONS = 20;
  const changed = () => bus.emit('ui:changed');
  const chat = createChatPanel({
    config, stateMachine, motion, bridge, interactionJournal, showBubble, hasOpenPopover, changed,
    hasBubble: () => Boolean(currentBubble),
    hideChatBubble: () => { if (currentBubble?.key === 'ai_chat') hideBubble(); },
    closeMenus: () => { for (const menu of menus) menu.classList.add('hidden'); },
  });

  function lookupActionMeta(file, fallbackLabel = '') {
    const key = typeof file === 'string' ? file.replaceAll('\\', '/') : '';
    const table = packManifest?.actionCodes;
    const hit = (key && table && (table[key] || table[key.toLowerCase()])) || null;
    if (hit && hit.code && hit.tag) return { code: hit.code, tag: hit.tag, file: key };
    const base = key ? key.slice(key.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '') : '';
    return { code: '??', tag: fallbackLabel || base || '未知', file: key };
  }

  function refreshActionBadge() {
    if (!actionBadge) return;
    let text = '';
    if (badgeEnabled && lastActionEntry) {
      text = lastActionEntry.code + ' ' + lastActionEntry.tag;
      if (activeSidePropFile) text += ' +' + lookupActionMeta(activeSidePropFile).code;
    }
    if (text === badgeText) return;
    actionBadge.textContent = text;
    if (!text) actionBadge.classList.add('hidden');
    else if (!badgeText) actionBadge.classList.remove('hidden');
    badgeText = text;
  }

  function formatTimestamp(date) {
    return clockFields[date.getHours()] + ':' + clockFields[date.getMinutes()] + ':' + clockFields[date.getSeconds()];
  }

  function onClipChanged(payload = {}) {
    if (disposed) return;
    const file = payload.file || payload.clip?.file || '';
    const meta = lookupActionMeta(file, payload.label || '');
    const state = (!payload.stage || !payload.mode) && stateMachine.getState?.();
    const stage = payload.stage || state?.stage || 'A';
    const mode = payload.mode || state?.mode || 'idle';
    const entry = {
      time: formatTimestamp(new Date()),
      stage,
      mode,
      code: meta.code,
      tag: meta.tag,
      file: meta.file,
    };
    lastActionEntry = entry;
    recentActions.push(entry);
    if (recentActions.length > MAX_RECENT_ACTIONS) recentActions.shift();
    refreshActionBadge();
  }

  function onSidePropChanged(payload = {}) {
    if (disposed) return;
    activeSidePropFile = payload.file || null;
    refreshActionBadge();
  }

  function toggleActionDebugBadge() {
    if (!isDevMode) return;
    badgeEnabled = !badgeEnabled;
    refreshActionBadge();
  }

  async function copyRecentActionLog() {
    if (!isDevMode || !recentActions.length) return;
    const text = recentActions
      .map(item => `[${item.time}] [${item.stage}] ${item.code} ${item.tag}${item.file ? '  ' + item.file : ''}`)
      .join('\n');
    let ok = false;
    try {
      if (bridge?.copyText) {
        const res = await bridge.copyText(text);
        ok = Boolean(res?.ok);
      } else if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch { ok = false; }
    const latest = recentActions.at(-1);
    showBubble({
      text: ok
        ? `已复制最近 ${recentActions.length} 条动作轨迹（最新：${latest.code} ${latest.tag}）`
        : `复制失败（最新动作：${latest.code} ${latest.tag}）`,
      durationMs: 2600,
    });
  }

  function showPopover(target) {
    chat.close();
    for (const el of menus) el.classList.toggle('hidden', el !== target);
    if (target) stateMachine.noteUser?.();
    changed();
  }

  function closePopovers() {
    showPopover(null);
  }

  function hasOpenMenu() { return !drinks.classList.contains('hidden') || !contextMenu.classList.contains('hidden'); }
  function hasOpenPopover() { return hasOpenMenu() || chat.isOpen(); }

  function pauseBubble() {
    clearTimeout(bubbleTimer);
    bubbleTimer = null;
  }

  function armBubble() {
    pauseBubble();
    if (!bubbleHovered && !currentBubble?.id && currentBubble?.durationMs > 0) {
      bubbleTimer = setTimeout(hideBubble, currentBubble.durationMs);
    }
  }
  function onBubbleEnter() { bubbleHovered = true; pauseBubble(); }
  function onBubbleLeave() { bubbleHovered = false; armBubble(); }
  bubble.addEventListener('mouseenter', onBubbleEnter);
  bubble.addEventListener('mouseleave', onBubbleLeave);

  function hideBubble() {
    if (currentBubble?.id) bridge.hideBubble(currentBubble.id).catch(() => {});
    pauseBubble();
    bubbleHovered = false;
    currentBubble = null;
    bubble.classList.add('hidden');
    changed();
  }

  function showInline(message) {
    const { text, thought } = message;
    const content = byId('bubble-text');
    content.textContent = text;
    if (message.key === 'ai_chat') content.scrollTop = bubble.scrollTop = 0;
    bubble.classList.toggle('thought', Boolean(thought));
    bubble.classList.remove('hidden');
    armBubble();
    changed();
  }

  function onBubbleEnd({ id, failed }) {
    if (currentBubble?.id !== id || disposed) return;
    currentBubble.id = null;
    if (failed) showInline(currentBubble);
    else hideBubble();
  }

  async function showFloating(message, previousId) {
    const { id, text, thought, durationMs } = message;
    const split = durationMs > 0 && !message.music
      && ((!thought && message.key === 'ai_chat') || Array.from(text).length > 20);
    const segments = split ? splitBubbleSegments(text) : [text];
    let result;
    try { result = await bridge.showBubble({ id, segments, thought: Boolean(thought), durationMs }); }
    catch { /* A missing window or preload falls back to the original DOM. */ }
    if (!result?.ok && currentBubble?.id === id) {
      if (previousId) bridge.hideBubble(previousId).catch(() => {});
      onBubbleEnd({ id, failed: result?.error !== 'inactive' });
    }
  }

  function showBubble(message) {
    const { text, thought = false, durationMs = 4500 } = message;
    if (paused || disposed || !permitsLine(text, config.persona, message.romance)) return false;
    const priority = message.priority ?? (message.music ? 4 : thought ? 5 : 1);
    if (currentBubble && currentBubble.priority < priority) return false;
    const previousId = currentBubble?.id;
    currentBubble = { ...message, priority, durationMs, id: floating ? ++bubbleId : null };
    if (!floating) showInline(currentBubble);
    else {
      pauseBubble();
      bubbleHovered = false;
      bubble.classList.add('hidden');
      showFloating(currentBubble, previousId);
      changed();
    }
    return true;
  }

  function makeButton(label, action) {
    const button = document.createElement('button');
    button.className = 'menu-btn';
    const span = document.createElement('span');
    span.textContent = label;
    button.appendChild(span);
    button.onclick = () => {
      closePopovers();
      action();
    };
    return button;
  }

  function buildDrinkMenu() {
    drinkList.replaceChildren();
    byId('intox-bar-wrap').classList.toggle('hidden', !features.intoxicationSystem);
    if (!features.drinkFeedBar || !Array.isArray(packManifest?.drinks)) return;
    for (const drink of packManifest.drinks) {
      // The state machine selects a fresh entry from lines (or line) per interaction.
      const button = makeButton(drink.name, () => stateMachine.feedDrink(drink.id));
      if (features.intoxicationSystem && Number.isFinite(drink.delta)) {
        const delta = document.createElement('span');
        delta.className = 'drink-delta';
        delta.textContent = (drink.delta >= 0 ? '+' : '') + drink.delta + ' 醉意';
        button.appendChild(delta);
      }
      drinkList.appendChild(button);
    }
  }

  function updateIntoxMeter(state) {
    if (!features.intoxicationSystem) return;
    const score = Math.round(state.intoxication);
    if (meterStage === state.stage && meterScore === score) return;
    const percent = score + '%';
    byId('intox-label').textContent = stageNames[state.stage] + ' · ' + percent;
    if (meterScore !== score) byId('intox-fill').style.width = percent;
    meterStage = state.stage;
    meterScore = score;
  }

  function setPack(nextManifest, packId) {
    if (disposed) return;
    cancelPendingRequests();
    closePopovers();
    chat.refreshHistory();
    hideBubble();
    contextMenu.replaceChildren();
    packManifest = nextManifest;
    permitsLine = createLineFilter(packManifest);
    if (packId) config = { ...config, pet: { ...config.pet, activePack: packId } };
    activeSidePropFile = null;
    if (lastActionEntry) {
      const meta = lookupActionMeta(lastActionEntry.file, lastActionEntry.tag);
      lastActionEntry = { ...lastActionEntry, code: meta.code, tag: meta.tag };
    }
    refreshActionBadge();
    buildDrinkMenu();
  }

  function openDrinkMenu() {
    if (paused || !features.drinkFeedBar) return;
    updateIntoxMeter(stateMachine.getState());
    showPopover(drinks);
  }

  function actionContext() {
    return {
      config, packManifest, state: stateMachine.getState(), paused, showBubble, audio,
      playAction: (key, opts) => stateMachine.playOneShotAction(key, opts),
      playStageAction(keys, opts) {
        const { stage } = stateMachine.getState();
        const key = (Array.isArray(keys) ? keys : [keys]).map(name => name + '_' + stage)
          .find(name => Object.hasOwn(packManifest?.animations?.actions ?? {}, name));
        return Boolean(key && stateMachine.playOneShotAction(key, opts));
      },
    };
  }

  function toggleMute() {
    showBubble({ text: audio.toggleMute() ? '已全部静音' : '已恢复声音' });
  }

  function openContextMenu(motionMenu = false) {
    if (paused) return;
    const title = document.createElement('div');
    title.className = 'popover-title';
    title.textContent = motionMenu ? '🚶 活动方式' : '万魔殿 · 吧台';
    contextMenu.replaceChildren(title);
    const add = (label, action) => contextMenu.appendChild(makeButton(label, action));
    if (motionMenu) {
      add('自由漫游', () => motion.setMotionMode('roam'));
      add('温柔跟随', () => motion.setMotionMode('follow'));
      add('原地待着', () => motion.setMotionMode('stay'));
      add('返回', () => openContextMenu());
      return showPopover(contextMenu);
    }
    if (features.drinkFeedBar) add('🍸 请她喝一杯', openDrinkMenu);
    add('💬 和她聊聊', chat.open);
    if (features.focusCoasterTimer) {
      if (focusActive) add('⏳ 结束专注', () => stateMachine.leaveFocusMode());
      else add('⏳ 收杯专注', () => stateMachine.enterFocus());
    }
    if (features.threeStageSleep) {
      const asleep = ['sleep_start', 'sleep_loop'].includes(stateMachine.getState().mode);
      add(asleep ? '🌙 叫醒她' : '🌙 睡觉', () => stateMachine.toggleSleep());
    }
    if (features.roaming) add('🚶 活动方式', () => openContextMenu(true));
    if (features.sfxAudio) add('🔈 声音开关', toggleMute);
    if (actionRegistry) {
      let previousGroup;
      for (const item of actionRegistry.listMenuItems(actionContext())) {
        const button = makeButton(item.label, () => actionRegistry.trigger(item.id, actionContext()));
        button.disabled = !item.enabled;
        if (item.group !== previousGroup) button.classList.add('menu-group');
        contextMenu.appendChild(button);
        previousGroup = item.group;
      }
    }
    if (isDevMode) {
      add(badgeEnabled ? '🏷️ 隐藏动作调试角标' : '🏷️ 显示动作调试角标', toggleActionDebugBadge);
      if (recentActions.length) add('📋 复制最近动作轨迹', copyRecentActionLog);
    }
    if (bridge?.openSettings) add('⚙️ 偏好设置', () => bridge.openSettings());
    showPopover(contextMenu);
  }

  function setWeatherSnapshot(snapshot) {
    if (!features.weatherBubble || disposed) return;
    lastWeather = snapshot;
    refreshCoaster();
  }

  function playingLabel() {
    if (!features.nowPlayingMusic || !lastMedia?.available || lastMedia.status !== 'playing') return '';
    return `🎵 ${lastMedia.title || '未知曲目'}${lastMedia.artist ? ' - ' + lastMedia.artist : ''}`;
  }

  function refreshCoaster() {
    const weather = features.weatherBubble && lastWeather?.ok
      ? `${Math.round(lastWeather.tempC)}°C ${lastWeather.label}${lastWeather.stale ? '（缓存）' : ''}` : '';
    // Only display text and a local handle cross the window boundary. Session
    // identifiers, location, service snapshots and chat history stay here.
    const song = coasterText(playingLabel(), 512);
    const weatherText = coasterText(weather, 80);
    const label = pendingHint && coasterText(pendingHint.label, 80);
    const previous = lastCoaster?.pendingHint;
    if (lastCoaster && remainingSec === lastCoaster.remainingSec && song === lastCoaster.song
        && weatherText === lastCoaster.weatherText && (pendingHint
          ? previous?.key === hintId && previous.count === pendingHint.count && previous.label === label
          : !previous)) return;
    const payload = { remainingSec, song, weatherText,
      pendingHint: pendingHint ? { key: hintId, label, count: pendingHint.count } : null };
    lastCoaster = payload;
    // A rejected send is retryable. A late error cannot invalidate a newer payload.
    const retry = () => { if (lastCoaster === payload) lastCoaster = null; };
    bridge?.updateCoaster?.(payload)?.then(result => { if (result?.ok === false) retry(); }, retry);
  }

  function dismissHint(key) {
    if (!disposed && !paused && !focusActive && pendingHint && key === hintId) {
      stateMachine.dismissPending(pendingHint.key);
    }
  }

  function quiet() {
    const { mode, chat, companion } = stateMachine.getState();
    return paused || focusActive || chat || companion?.sleep || mode === 'focused' || mode?.startsWith('sleep_');
  }

  function setMediaSnapshot(snapshot) {
    if (disposed || !features.nowPlayingMusic || !snapshot) return;
    const first = lastMedia === null;
    const { title = '', artist = '', available, status } = snapshot;
    if (lastCoaster && lastMedia && lastMedia.available === available && lastMedia.status === status
        && lastMedia.title === title && lastMedia.artist === artist) return;
    lastMedia = { available, status, title, artist };
    refreshCoaster();
    if (!available || (!title && !artist)) return;
    // Remember even a suppressed change. Resuming this track after focus,
    // sleep, a temporary loss of the session or a pause must stay silent.
    const sameTrack = lastTrack?.title === title && lastTrack.artist === artist;
    lastTrack = { title, artist };
    if (!title || snapshot.status !== 'playing') return;
    if (first || sameTrack || queryingMedia || config.music?.showBubbleOnTrackChange !== true || quiet()) return;
    showBubble({ music: true, text: `正在听「${title}」${artist ? ' · ' + artist : ''}，这一杯就配这首歌吧。` });
  }

  async function announceMedia() {
    if (!features.nowPlayingMusic || disposed || quiet() || queryingMedia) return;
    const version = ++mediaVersion;
    queryingMedia = true;
    const snapshot = await bridge.queryMedia().catch(() => null);
    if (version !== mediaVersion || disposed) return;
    setMediaSnapshot(snapshot);
    queryingMedia = false;
    if (!quiet()) {
      const text = snapshot?.available ? playingLabel() || '🎵 听歌联动 · 未在播放' : '暂时没听到音乐呢。';
      showBubble({ music: true, text });
    }
  }

  async function announceWeather() {
    if (!features.weatherBubble || paused) return;
    const version = ++weatherVersion;
    const snap = await bridge.queryWeather().catch(() => null);
    if (disposed || paused || version !== weatherVersion) return;
    setWeatherSnapshot(snap);
    if (!snap?.ok) {
      showBubble({ text: '刚才没查到天气呢，等会儿再试试吧。' });
      return;
    }
    const stale = snap.stale ? '（缓存）' : '';
    showBubble({ text: `${snap.city}${stale} ${Math.round(snap.tempC)}°C · ${snap.label}，体感 ${Math.round(snap.feelsLikeC)}°C。` });
  }

  function cancelPendingRequests() {
    weatherVersion++;
    mediaVersion++;
    queryingMedia = false;
  }

  function onFocus({ active, remainingSec: seconds }) {
    if (active && !focusActive) {
      cancelPendingRequests();
      closePopovers();
      hideBubble();
    } else if (!active && focusActive) {
      contextMenu.classList.add('hidden');
      changed();
    }
    focusActive = active;
    remainingSec = active ? Math.min(86_400, seconds) : 0;
    chat.setFocused(active);
    refreshCoaster();
  }

  function updateConfig(next) {
    if (disposed) return;
    const cityChanged = config.weather?.cityName !== next.weather?.cityName;
    const badgeConfigChanged = Boolean(config.features?.actionDebugBadge) !== Boolean(next.features?.actionDebugBadge);
    config = next;
    features = config.features;
    if (currentBubble && !permitsLine(currentBubble.text, config.persona, currentBubble.romance)) hideBubble();
    if (badgeConfigChanged) {
      badgeEnabled = isDevMode && Boolean(features.actionDebugBadge);
      refreshActionBadge();
    }
    chat.updateConfig(config);
    if (hasOpenMenu()) closePopovers();
    contextMenu.replaceChildren();
    if (!features.weatherBubble || cityChanged) {
      weatherVersion++;
      lastWeather = null;
    }
    if (!features.nowPlayingMusic) {
      mediaVersion++;
      queryingMedia = false;
      lastMedia = lastTrack = null;
      if (currentBubble?.music) hideBubble();
    }
    buildDrinkMenu();
    // The main process may need to redact different strings under the new settings.
    lastCoaster = null;
    refreshCoaster();
  }

  function setPaused(value) {
    if (disposed || paused === value) return;
    paused = value;
    chat.setPaused(paused);
    if (paused) {
      cancelPendingRequests();
      hideBubble();
      closePopovers();
    }
    refreshCoaster();
  }

  const unsubscribe = [
    ...(floating ? [bridge.onBubbleEnd(onBubbleEnd)] : []),
    bus.on('bubble:show', showBubble),
    bus.on('bubble:clear', key => { if (currentBubble?.key === key) hideBubble(); }),
    bus.on('pending:changed', item => {
      if (item && item.key !== pendingHint?.key) hintId++;
      pendingHint = item;
      refreshCoaster();
    }),
    bus.on('state:changed', updateIntoxMeter),
    bus.on('focus:tick', onFocus),
    ...(isDevMode ? [bus.on('clip:changed', onClipChanged), bus.on('sideprop:changed', onSidePropChanged)] : []),
  ];
  buildDrinkMenu();
  refreshActionBadge();
  refreshCoaster();

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelPendingRequests();
    chat.dispose();
    if (currentBubble?.id) hideBubble();
    pauseBubble();
    bubble.removeEventListener('mouseenter', onBubbleEnter);
    bubble.removeEventListener('mouseleave', onBubbleLeave);
    unsubscribe.forEach(off => off());
    contextMenu.replaceChildren();
    drinkList.replaceChildren();
  }

  return {
    actionContext, toggleMute, openDrinkMenu, openContextMenu, closePopovers, hasOpenPopover, hasOpenMenu,
    openChat: chat.open, toggleChat: chat.toggle, dismissHint,
    showBubble, announceWeather, setWeatherSnapshot, announceMedia, setMediaSnapshot, setPack, setPaused, updateConfig, dispose,
    toggleActionDebugBadge, getRecentActions: () => recentActions.slice(),
  };
}
