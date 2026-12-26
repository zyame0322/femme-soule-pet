'use strict';

const { resolveRuntimePaths } = require('./runtime-paths');
const { isDeepStrictEqual } = require('node:util');
const {
  isRecord, isPackId, isDrinkId, resolvePackAssetUrl, collectPackAssetUrls, existingAssetUrls,
  validateAndNormalizeManifest, listValidPacks, loadPack, loadPackAsync, samePackId, caseInsensitivePackIds,
} = require('./pack-inspection');
const {
  sanitizeConfigForRenderer, sanitizeSettingsForEditor, prepareLocalConfigPatch, loadConfigSnapshot,
} = require('./services/config-store');
const { createAiChatService, filterChatContext, DRINK_NAMES, INTERACTION_LABELS, LORE_METADATA } = require('./services/ai-chat-service');
const { AI_PROVIDERS, sameDestination } = require('./services/ai-providers');
const { EMOTIONS } = require('./services/ai-response');
const { prepareLiveServices } = require('./live-services');

const fail = error => ({ ok: false, error });
function bestEffort(fn) {
  try { return fn(); }
  catch { console.warn('[femme-soule-pet] 无法同步最新状态'); }
}
const INVALID_PACK = '角色包不存在或清单结构无效';
const MOVE_KINDS = ['roam', 'toss', 'push', 'drag', 'follow', 'wall-crawl', 'bumper-bounce'];
function validInset(value, side) {
  return Object.hasOwn(value, side) && Number.isFinite(value[side]) && value[side] >= 0;
}
function validInsets(value) {
  return isRecord(value) && Object.keys(value).length === 4
    && validInset(value, 'top') && validInset(value, 'right') && validInset(value, 'bottom') && validInset(value, 'left');
}
function validPosition(value) {
  if (!isRecord(value) || !Number.isFinite(value.x) || !Number.isFinite(value.y)
      || (value.kind !== undefined && !MOVE_KINDS.includes(value.kind))
      || (Object.hasOwn(value, 'insets') && !validInsets(value.insets))) return false;
  for (const key in value) {
    if (key !== 'x' && key !== 'y' && key !== 'kind' && key !== 'insets' && Object.hasOwn(value, key)) return false;
  }
  return true;
}

const hintKey = key => Number.isSafeInteger(key) && key > 0;
const validCoordinate = n => Number.isFinite(n) && Math.abs(n) <= 131072;
const validCoasterMove = point => isRecord(point) && Object.keys(point).length === 3
  && (point.phase === 'start' || point.phase === 'move' || point.phase === 'end')
  && validCoordinate(point.x) && validCoordinate(point.y);
const validCoasterState = state => {
  if (!isRecord(state) || Object.keys(state).length !== 4) return false;
  const { remainingSec, song, weatherText, pendingHint: hint } = state;
  return Number.isInteger(remainingSec) && remainingSec >= 0 && remainingSec <= 86400
    && typeof song === 'string' && song.length <= 512
    && typeof weatherText === 'string' && weatherText.length <= 80
    && (hint === null || (isRecord(hint) && Object.keys(hint).length === 3 && hintKey(hint.key)
      && typeof hint.label === 'string' && hint.label.length <= 80 && Number.isSafeInteger(hint.count) && hint.count > 0));
};

function validBubble(state) {
  if (!isRecord(state) || Object.keys(state).length !== 4 || !hintKey(state.id)
      || typeof state.thought !== 'boolean' || !Number.isInteger(state.durationMs)
      || state.durationMs < 0 || state.durationMs > 60_000) return false;
  const parts = state.segments;
  return Array.isArray(parts) && parts.length > 0 && parts.length <= 4
    && Object.keys(parts).length === parts.length
    && Array.from(parts).every(text => typeof text === 'string' && text.length <= 4096 && text.trim());
}

function validChatAction(value) {
  if (!isRecord(value)) return false;
  const count = Object.keys(value).length;
  switch (value.action) {
    case 'draft': case 'send':
      return count === 2 && typeof value.message === 'string' && value.message.length <= 400
        && (value.action === 'draft' || Boolean(value.message.trim()));
    case 'expand': return count === 2 && typeof value.expanded === 'boolean';
    case 'close': case 'cancel': case 'settings': return count === 1;
    default: return false;
  }
}

function validChatWindow(state) {
  if (!isRecord(state)) return false;
  const draft = Object.hasOwn(state, 'draft');
  return Object.keys(state).length === (draft ? 7 : 6)
    && (!draft || (typeof state.draft === 'string' && state.draft.length <= 400))
    && typeof state.ready === 'boolean' && typeof state.busy === 'boolean'
    && typeof state.expanded === 'boolean' && typeof state.focus === 'boolean'
    && typeof state.status === 'string' && state.status.length <= 120
    && Array.isArray(state.history) && state.history.length <= 6
    && Object.keys(state.history).length === state.history.length
    && Array.from(state.history).every(row => isRecord(row) && Object.keys(row).length === 2
      && (row.role === 'user' || row.role === 'assistant')
      && typeof row.content === 'string' && row.content.length <= 2000);
}

// Media metadata and reminder sources can themselves contain file names or
// credentials. Never relay service objects or original reminder identifiers.
function coasterContent({ remainingSec, song, weatherText, pendingHint }, config) {
  const credential = config.ai?.apiKey, token = config.agentHook?.token;
  function label(text, fallback) {
    if (/(?:file:|[a-z]:[\\/]|\\\\|(?:^|\s)\/[^\s/]+\/|[\x00-\x1f])/i.test(text)
        || (credential && text.includes(credential)) || (token && text.includes(token))) return fallback;
    return text;
  }
  return {
    remainingSec, song: label(song, '🎵 正在播放'), weatherText: label(weatherText, ''),
    pendingHint: pendingHint && {
      key: pendingHint.key, label: label(pendingHint.label, '待处理提醒'), count: pendingHint.count,
    },
  };
}

const BUILTIN_FALLBACK_MANIFEST = Object.freeze({
  id: 'builtin-fallback', name: '角色包诊断', rendererType: 'webm-alpha',
  animations: { idle: { A: [] }, actions: {}, sleep: {} },
  drinks: [], lines: {}, sfx: {},
});

function bootResult(pack, packError = INVALID_PACK) {
  if (pack) return {
    packId: pack.packId, packManifest: pack.packManifest, fallbackPack: false,
    resolvedAssetUrls: pack.resolvedAssetUrls,
  };
  return {
    packId: BUILTIN_FALLBACK_MANIFEST.id, packManifest: BUILTIN_FALLBACK_MANIFEST,
    fallbackPack: true, packError, resolvedAssetUrls: {},
  };
}

function bootFailure(error) {
  // Never send file paths, OS messages or pieces of malformed JSON.
  return bootResult(null, error instanceof SyntaxError ? '角色包 pack.json 格式错误' : '无法读取角色包');
}

function bootstrapPack(packsRoots, id) {
  try { return bootResult(loadPack(packsRoots, id)); }
  catch (error) { return bootFailure(error); }
}

const PET_MODES = new Set(['idle', 'sleep_start', 'sleep_loop', 'sleep_end', 'edge_peek', 'focused']);
const validDrink = id => typeof id === 'string' && Object.hasOwn(DRINK_NAMES, id);

function validInteractionDetail(kind, detail) {
  if (typeof detail !== 'string' || !detail || detail.length > 32) return false;
  if (kind === 'fed_drink') return validDrink(detail);
  if (kind === 'stage_changed') return ['A', 'B', 'C'].includes(detail);
  if (kind === 'edge_peek') return detail === 'left' || detail === 'right';
  return false;
}

function validRecentEvent(item, inherited) {
  if (!isRecord(item)) return false;
  let count = 0;
  for (const key in item) {
    if (inherited && !Object.hasOwn(item, key)) continue;
    if (key !== 'kind' && key !== 'count' && key !== 'agoSec' && key !== 'detail') return false;
    count++;
  }
  if (count < 3 || count > 4) return false;
  if (typeof item.kind !== 'string' || !Object.hasOwn(INTERACTION_LABELS, item.kind)) return false;
  if (!Number.isSafeInteger(item.count) || item.count < 1 || item.count > 99) return false;
  if (!Number.isSafeInteger(item.agoSec) || item.agoSec < 0 || item.agoSec > 900) return false;
  if (Object.hasOwn(item, 'detail') && !validInteractionDetail(item.kind, item.detail)) return false;
  return true;
}

function validChat(value) {
  if (!isRecord(value)) return false;
  for (const key in value) {
    if (key !== 'message' && key !== 'stage' && key !== 'context' && Object.hasOwn(value, key)) return false;
  }
  const { message, stage = 'A', context = {} } = value;
  if (typeof message !== 'string' || !message.trim() || message.length > 2000
      || !['A', 'B', 'C'].includes(stage) || !isRecord(context)) return false;
  // No arbitrary objects or local persona permissions cross this boundary.
  for (const key in context) {
    if (!Object.hasOwn(context, key)) continue;
    const v = context[key];
    switch (key) {
      case 'drinkId':
        if (!validDrink(v)) return false;
        break;
      case 'event': case 'timeOfDay': case 'systemLoad': case 'distress':
        if (typeof v !== 'string' || v.length > 32) return false;
        break;
      case 'petMode':
        if (typeof v !== 'string' || !PET_MODES.has(v)) return false;
        break;
      case 'recentEvents': {
        if (!Array.isArray(v) || v.length > 8 || Object.keys(v).length !== v.length) return false;
        if (v.length === 0) break;
        // isRecord admits only plain and null prototypes. Check once per
        // list whether enumerable inherited keys need to be filtered out.
        const inherited = Object.keys(Object.prototype).length > 0;
        for (let i = 0; i < v.length; i++) {
          if (!Object.hasOwn(v, i) || !validRecentEvent(v[i], inherited)) return false;
        }
        break;
      }
      case 'focusMode': case 'touchStopRequested':
        if (typeof v !== 'boolean') return false;
        break;
      case 'recentTouchCount':
        if (!Number.isFinite(v)) return false;
        break;
      default: return false;
    }
  }
  return true;
}

function registerIpcBridge({ repoRoot, runtimePaths = resolveRuntimePaths({ repoRoot }), win32Bridge,
  config, displays, windowManager, settingsWindow, coasterWindow, chatWindow, bubbleWindow, syncHotkey, syncAutoLaunch, tray, services = {},
  send = () => {}, memoryStore, returningAfterHours = 0,
  rebuildMenu = () => tray?.rebuildMenu(), onPackChanged = rebuildMenu,
  writeClipboard = null, isDevMode = false,
  ipcMain = require('electron').ipcMain }) {
  const { packsRoots } = runtimePaths;
  const channels = [];
  let focusActive = false;
  let editorSnapshot;
  let activeDrinks;
  let preparedPack;
  let saving = false;
  let closed = false;
  let probe;
  const unsubscribePause = windowManager.onPauseChanged?.(() => {
    if (windowManager.isPaused()) {
      bubbleWindow?.hide();
      chatWindow?.close();
    }
    notifyEditor();
  });
  function unregister() {
    closed = true;
    unsubscribePause?.();
    probe?.stop();
    for (const channel of channels.splice(0)) ipcMain.removeHandler(channel);
  }
  function handle(channel, fn, validate) {
    const settings = channel.startsWith('settings:');
    const coaster = channel.startsWith('coaster:');
    const chat = channel === 'chat:action';
    const bubble = channel.startsWith('bubble:');
    const needsSender = channel === 'pet:get-bootstrap';
    // Every command has exactly zero or one payload. Check arity before
    // dispatch, without collecting and spreading a new array on each move.
    async function listener(event, value) {
      try {
        const authorized = bubble ? bubbleWindow?.isBubbleFrame(event)
          : chat ? chatWindow?.isChatFrame(event)
          : coaster ? coasterWindow?.isCoasterFrame(event)
          : settings ? settingsWindow?.isSettingsFrame(event) : windowManager.isPetFrame(event);
        if (closed || !authorized) return fail('forbidden');
        if (validate ? arguments.length !== 2 || !validate(value) : arguments.length > 1) {
          return fail('invalid_arguments');
        }
        const result = validate ? fn(value) : needsSender ? fn(event) : fn();
        // Avoid a second promise for a synchronous local operation. Still
        // await asynchronous handlers inside the IPC error boundary.
        if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
          return await result;
        }
        return result;
      } catch {
        return fail('operation_failed');
      }
    }
    try {
      ipcMain.handle(channel, listener);
      channels.push(channel);
    } catch (error) {
      unregister();
      throw error;
    }
  }

  let pendingBoot = null, packVersion = 0;
  async function bootstrap(event) {
    if (closed || !windowManager.isPetFrame(event)) return fail('forbidden');
    const id = config.pet.activePack;
    const version = packVersion;
    let pack = await loadPackAsync(packsRoots, id).then(bootResult, bootFailure);
    if (closed || !windowManager.isPetFrame(event)) return fail('forbidden');
    // A hot switch (even to another pack of the same name) takes priority.
    if (version !== packVersion || id !== config.pet.activePack) pack = bootstrapPack(packsRoots, config.pet.activePack);
    if (!pack.fallbackPack) config.pet.activePack = pack.packId;
    activeDrinks = pack.packManifest.drinks;
    return {
      isDevMode, config: sanitizeConfigForRenderer(config), ...pack, returningAfterHours,
      weather: services.weather?.getSnapshot() ?? null,
      media: services.media?.getSnapshot() ?? null,
      bounds: windowManager.getWindowBounds(), displays: displays.getAllWorkAreas(),
      ...(coasterWindow?.getGeometry() ?? { coasterSolid: null, coasterSeq: 0 }),
      paused: windowManager.isPaused(),
    };
  }
  handle('pet:get-bootstrap', event => {
    // Queue one successor per caller. Never share results across reloads.
    const start = () => bootstrap(event);
    const request = pendingBoot ? pendingBoot.then(start, start) : start();
    pendingBoot = request;
    const release = () => { if (pendingBoot === request) pendingBoot = null; };
    request.then(release, release);
    return request;
  });
  handle('pet:open-settings', () => {
    settingsWindow.open();
    return { ok: true };
  });
  function openAiSettings() {
    settingsWindow.open({ tab: 'ai' });
    return { ok: true };
  }
  handle('pet:open-ai-settings', openAiSettings);
  handle('pet:show-bubble', state => {
    if (windowManager.isPaused()) return fail('inactive');
    return bubbleWindow?.show(state) ? { ok: true } : fail('window_unavailable');
  }, validBubble);
  handle('pet:hide-bubble', id => {
    bubbleWindow?.hide(id);
    return { ok: true };
  }, hintKey);
  handle('bubble:measure', ({ id, height }) => {
    bubbleWindow.measure(id, height);
    return { ok: true };
  }, data => isRecord(data) && Object.keys(data).length === 2 && hintKey(data.id)
    && Number.isInteger(data.height) && data.height > 0 && data.height <= 600);
  handle('bubble:hover', ({ id, hovered }) => {
    bubbleWindow.setHovered(id, hovered);
    return { ok: true };
  }, data => isRecord(data) && Object.keys(data).length === 2 && hintKey(data.id) && typeof data.hovered === 'boolean');
  handle('bubble:done', id => {
    bubbleWindow.hide(id);
    return { ok: true };
  }, hintKey);
  handle('pet:show-chat', state => {
    if (focusActive || windowManager.isPaused()) return fail('inactive');
    // A delayed history or reply update cannot resurrect a natively closed bar.
    if (!state.focus && !chatWindow?.isOpen()) return fail('inactive');
    return chatWindow?.show(state) ? { ok: true } : fail('window_unavailable');
  }, validChatWindow);
  handle('pet:close-chat', () => {
    chatWindow?.close();
    return { ok: true };
  });
  handle('chat:action', payload => {
    if (focusActive || windowManager.isPaused()) return fail('inactive');
    if (payload.action === 'settings') return openAiSettings();
    send('pet:chat-action', payload);
    return { ok: true };
  }, validChatAction);

  handle('pet:update-coaster', state => {
    coasterWindow?.update(coasterContent(state, config));
    return { ok: true };
  }, validCoasterState);
  handle('coaster:get-state', () => coasterWindow.connect());
  handle('coaster:resize', width => {
    if (coasterWindow.resize(width) === false) return fail('loading');
    return { ok: true };
  }, width => Number.isInteger(width) && width >= 48 && width <= 480);
  handle('coaster:cancel', () => {
    coasterWindow.cancel();
    return { ok: true };
  });
  handle('coaster:move', point => {
    coasterWindow.move(point);
    return { ok: true };
  }, validCoasterMove);

  function coasterCommand(action, payload) {
    const { paused, locked, pendingHint, canFocus } = coasterWindow.getState();
    if (paused || locked || (action !== 'coasterChat' && focusActive !== (action === 'coasterLeaveFocus'))) return fail('inactive');
    if (action === 'coasterFocus' && !canFocus) return fail('disabled');
    if (action === 'coasterDismiss' && pendingHint?.key !== payload) return fail('stale_hint');
    send('pet:command', { action, payload });
    return { ok: true };
  }
  handle('coaster:chat', () => coasterCommand('coasterChat'));
  handle('coaster:enter-focus', () => coasterCommand('coasterFocus'));
  handle('coaster:leave-focus', () => coasterCommand('coasterLeaveFocus'));
  handle('coaster:dismiss', key => coasterCommand('coasterDismiss', key), hintKey);

  function drinks() {
    return activeDrinks ??= bootstrapPack(packsRoots, config.pet.activePack).packManifest.drinks;
  }
  function memorySummary() {
    const summary = memoryStore?.getSummary();
    if (!summary) return null;
    const favorite = summary.favoriteDrink && drinks().find(drink => drink.id === summary.favoriteDrink);
    return { ...summary, notes: memoryStore.getNotes(), favoriteDrinkName: favorite?.name ?? null,
      writable: memoryStore.writable !== false };
  }
  const availablePacks = () => isDevMode ? listValidPacks(packsRoots) : [];
  function settingsState() {
    // The revision describes the exact preferences displayed by the editor.
    // A tray pack switch only changes the running selection.
    const { config: saved, revision } = editorSnapshot ??= loadConfigSnapshot(runtimePaths);
    const settings = sanitizeSettingsForEditor(saved);
    const packs = availablePacks();
    const canonical = id => packs.find(pack => samePackId(pack.id, id))?.id ?? id;
    settings.pet.activePack = canonical(config.pet.activePack);
    return {
      isDevMode, config: settings, revision, defaultPack: canonical(saved.pet?.activePack), packs, caseInsensitivePackIds,
      aiProviders: AI_PROVIDERS,
      loreMetadata: LORE_METADATA, memorySummary: memorySummary(), paused: windowManager.isPaused(),
      agentHookUnavailable: Boolean(config.features.agentHookServer && !services.agentHook),
    };
  }
  function refreshSettingsState() {
    const fresh = loadConfigSnapshot(runtimePaths);
    // OS credential access can change without changing the file revision.
    if (fresh.revision !== editorSnapshot?.revision
        || fresh.config.ai?.apiKeyLocked !== editorSnapshot?.config.ai?.apiKeyLocked) {
      probe?.stop();
      probe = null;
    }
    editorSnapshot = fresh;
    return settingsState();
  }
  function notifyEditor() {
    bestEffort(() => {
      if (settingsWindow?.isOpen()) settingsWindow.send('settings:state-updated', settingsState());
    });
  }
  handle('pet:record-drink', drinkId => {
    if (windowManager.isPaused()) return fail('paused');
    if (!config.features.drinkFeedBar || !drinks().some(drink => drink.id === drinkId)) return fail('invalid_drink');
    if (!memoryStore?.recordDrink(drinkId)) return fail('memory_unavailable');
    notifyEditor();
    return { ok: true };
  }, isDrinkId);

  handle('pet:list-packs', availablePacks);
  function preparePack(packId) {
    if (!isDevMode) return fail('forbidden');
    if (windowManager.isPaused()) return fail('paused');
    const pack = bootstrapPack(packsRoots, packId);
    return pack.fallbackPack ? fail(INVALID_PACK) : { ok: true, ...pack };
  }
  handle('pet:prepare-pack', packId => {
    preparedPack = preparePack(packId);
    return preparedPack;
  }, isPackId);
  handle('pet:switch-pack', packId => {
    // The pack may have disappeared or become invalid during renderer setup.
    const result = preparePack(packId);
    const prepared = preparedPack;
    preparedPack = null;
    if (!result.ok) return result;
    // A bundled fallback can have the same id as the external pack whose
    // detached player is ready. Do not commit a different manifest or URL map.
    if (samePackId(prepared?.packId, result.packId) && !isDeepStrictEqual(prepared, result)) {
      return fail('角色包已更改，请重新切换');
    }
    const previous = config.pet.activePack;
    config.pet.activePack = result.packId;
    try {
      onPackChanged?.(result.packId);
    } catch {
      // No successful response will reach the renderer if native menu setup fails.
      config.pet.activePack = previous;
      rebuildMenu();
      return fail('operation_failed');
    }
    packVersion++;
    activeDrinks = result.packManifest.drinks;
    notifyEditor();
    return result;
  }, isPackId);

  handle('settings:get-state', refreshSettingsState);
  handle('settings:get', refreshSettingsState);
  handle('settings:list-packs', availablePacks);
  handle('settings:switch-pack', packId => {
    const pack = preparePack(packId);
    if (!pack.ok) return pack;
    send('pet:command', { action: 'switchPack', payload: pack.packId });
    return { ok: true };
  }, isPackId);
  handle('settings:get-memory-summary', memorySummary);
  handle('settings:save-notes', notes => {
    if (!memoryStore?.writable) return fail('memory_unavailable');
    if (!memoryStore.saveNotes(notes)) return fail('invalid_arguments');
    notifyEditor();
    return { ok: true };
  }, Array.isArray);
  handle('settings:clear-stats', () => {
    if (!memoryStore?.writable) return fail('memory_unavailable');
    memoryStore.clearStats();
    returningAfterHours = 0;
    notifyEditor();
    return { ok: true };
  });
  handle('settings:clear-memory', () => {
    if (memoryStore?.writable === false) return fail('memory_unavailable');
    if (services.ai) services.ai.clearHistory();
    else if (memoryStore) memoryStore.clearHistory();
    else return fail('memory_unavailable');
    bestEffort(() => send('service:chat-history-reset'));
    notifyEditor();
    return { ok: true };
  });
  handle('settings:test-ai-connection', overrides => {
    // Test the editor's saved credential, which can differ from the running
    // service after an external edit. This probe never receives a memory store.
    probe ??= createAiChatService(editorSnapshot?.config ?? config);
    return probe.testConnection(overrides);
  }, value => isRecord(value) && Object.keys(value).every(key => ['provider', 'baseUrl', 'model', 'apiKey'].includes(key)));

  handle('settings:save', async payload => {
    if (saving) return fail('busy');
    // Preserve descriptors for the patch validator, including non-enumerable
    // fields. Reading a spread of the original input could invoke accessors.
    const { expectedRevision: revision, ...sections } = Object.getOwnPropertyDescriptors(payload);
    if (revision && (!revision.enumerable || typeof revision.value !== 'string')) return fail('invalid_arguments');
    const patch = Object.defineProperties({}, sections);
    saving = true;
    let changes;
    try {
      let pending;
      try {
        pending = prepareLocalConfigPatch(runtimePaths, patch, {
          expectedRevision: revision?.value, allowedLoreIds: LORE_METADATA.map(item => item.id),
        });
      } catch (error) {
        if (error instanceof TypeError) return fail(error.code ?? 'invalid_arguments');
        throw error;
      }
      if (!isDevMode && (patch.pet?.activePack !== undefined || patch.features?.actionDebugBadge !== undefined)) {
        return fail('forbidden');
      }
      const next = pending.config;
      // Never forward a saved credential implicitly to a newly selected endpoint.
      if (config.ai?.apiKey && next.ai?.apiKey && !patch.ai?.apiKey && !sameDestination(config.ai, next.ai)) {
        return fail('api_key_required');
      }
      let requestedPack = patch.pet?.activePack;
      if (requestedPack && !samePackId(requestedPack, config.pet.activePack)) {
        const pack = preparePack(requestedPack);
        if (!pack.ok) return pack;
        requestedPack = pack.packId;
      }
      changes = await prepareLiveServices({
        previous: config, next, services, memoryStore, win32Bridge, windowManager, rebuildMenu,
        send: (channel, value) => bestEffort(() => send(channel, value)),
      });
      if (closed) return fail('operation_failed');
      const switchPack = requestedPack && !samePackId(requestedPack, config.pet.activePack);
      if (switchPack && windowManager.isPaused()) return fail('paused');

      // A tray switch is session-only. The renderer commits the active pack after
      // preparing its replacement, independently of the saved startup default.
      const runtime = { ...next, pet: { ...next.pet, activePack: config.pet.activePack } };
      const previous = windowManager.snapshotConfig();
      let geometry;
      try {
        geometry = windowManager.applyConfig(runtime, { deferSync: true });
        editorSnapshot = pending.commit();
      } catch (error) {
        bestEffort(() => windowManager.restoreConfig(previous));
        throw error;
      }

      // The file has been replaced. Never roll back or report a failed save
      // because a tray item, service or renderer is no longer available.
      const committed = changes;
      changes = null;
      const resetChat = config.features.aiChatAndWhisper !== runtime.features.aiChatAndWhisper
        || !sameDestination(config.ai, runtime.ai);
      const enablingChat = !config.features.aiChatAndWhisper && runtime.features.aiChatAndWhisper;
      const hotkeyChanged = config.features.chatHotkey !== runtime.features.chatHotkey;
      const autoLaunchChanged = config.pet.autoLaunch !== runtime.pet.autoLaunch;
      const roundsChanged = config.ai?.memoryRounds !== runtime.ai?.memoryRounds;
      const focusChanged = config.features.focusCoasterTimer !== runtime.features.focusCoasterTimer;
      Object.assign(config, runtime);
      if (hotkeyChanged) bestEffort(() => syncHotkey?.(config.features.chatHotkey));
      if (autoLaunchChanged) bestEffort(() => syncAutoLaunch?.(config.pet.autoLaunch));
      if (focusChanged) bestEffort(() => coasterWindow?.publish());
      bestEffort(() => probe?.stop());
      probe = null;
      bestEffort(committed.commit);
      if (resetChat) bestEffort(() => send('service:chat-history-reset', enablingChat ? { keepDraft: true } : undefined));
      else if (roundsChanged) bestEffort(() => send('service:chat-history-reset', { historyOnly: true }));
      bestEffort(rebuildMenu);
      if (geometry) bestEffort(() => send('pet:command', geometry));
      bestEffort(() => send('pet:config-updated', sanitizeConfigForRenderer(config)));
      if (switchPack) bestEffort(() => send('pet:command', { action: 'switchPack', payload: requestedPack }));
      const state = bestEffort(settingsState);
      if (state) bestEffort(() => settingsWindow?.send('settings:state-updated', state));
      return { ok: true, state };
    } catch (error) {
      if (error.code === 'conflict') return { ...fail('conflict'), state: bestEffort(refreshSettingsState) };
      if (error.code === 'api_key_required') return fail('api_key_required');
      return fail(error.message === 'agent_hook_unavailable' ? error.message : 'operation_failed');
    } finally {
      changes?.rollback();
      saving = false;
    }
  }, isRecord);

  const boolean = value => typeof value === 'boolean';
  handle('pet:set-interactive', value => {
    windowManager.setPointerInteractive(value);
    return { ok: true };
  }, boolean);
  handle('pet:set-visual-insets', insets => {
    const bounds = windowManager.getWindowBounds();
    if (!bounds) return fail('window_unavailable');
    return windowManager.moveBounds({ x: bounds.x, y: bounds.y, insets }) ?? fail('window_unavailable');
  }, validInsets);
  handle('pet:move-window', position => {
    const moved = windowManager.moveBounds(position);
    if (!moved) return fail('window_unavailable');
    const insets = windowManager.getVisualInsets?.() ?? position.insets;
    const edgePeek = position.kind === 'push' || position.kind === 'wall-crawl' || position.kind === 'bumper-bounce'
      ? null : displays.detectEdgePeek(moved.bounds, config.physics.edgePeekSnapPx, {
      ...(insets && { insets }),
      confineToCurrentDisplay: config.pet.confineToCurrentDisplay === true,
      lockedDisplayId: moved.displayId ?? null,
    });
    return { ...moved, edgePeek };
  }, validPosition);
  handle('pet:get-cursor', () => ({
    cursor: windowManager.getCursorScreenPoint(),
    bounds: windowManager.getWindowBounds(), displays: displays.getAllWorkAreas(),
  }));
  handle('pet:set-click-through', locked => {
    windowManager.setClickThroughLock(locked);
    rebuildMenu();
    return { ok: true, locked: windowManager.isClickThroughLocked() };
  }, boolean);
  handle('pet:copy-text', text => {
    if (!isDevMode) return fail('forbidden');
    if (typeof writeClipboard !== 'function') return fail('clipboard_unavailable');
    writeClipboard(text);
    return { ok: true };
  }, value => typeof value === 'string' && value.length > 0 && value.length <= 8192);
  handle('pet:set-game-pause', paused => {
    windowManager.setPaused(paused);
    rebuildMenu();
    return { ok: true, paused: windowManager.isPaused() };
  }, boolean);
  handle('pet:reset-position', () => {
    const bounds = windowManager.resetPosition();
    rebuildMenu();
    return bounds ? { ok: true, bounds } : fail('window_unavailable');
  });

  handle('service:query-weather', () => services.weather?.fetchNow() ?? fail('disabled'));
  handle('service:query-media', () => services.media?.queryNow() ?? fail('disabled'));
  // Only the pet frame may read the current destination's last three turns.
  handle('service:chat-history', () => ({ ok: true, history: services.ai?.getChatHistory() ?? [] }));
  handle('pet:set-focus-state', active => {
    const entering = active && !focusActive;
    focusActive = active;
    coasterWindow?.setFocused(active);
    if (entering) {
      bubbleWindow?.hide();
      chatWindow?.close();
      services.ai?.cancel();
    }
    return { ok: true };
  }, boolean);
  handle('service:ai-chat', async ({ message, stage = 'A', context = {} }) => {
    if (focusActive || context.focusMode) {
      if (context.focusMode && !focusActive) services.ai?.cancel();
      return { ok: false, reason: 'focused' };
    }
    if (windowManager.isPaused()) return fail('paused');
    if (config.features.intoxicationSystem === false) stage = 'A';
    if (!services.ai) return fail('disabled');
    const result = await services.ai.reply({ message, stage, context: filterChatContext(context, config.features) });
    if (!result.ok) return { ok: false, reason: result.reason, text: result.text ?? '' };
    if (typeof result.text !== 'string' || !result.text.trim()) return fail('empty_response');
    if (context.event !== 'whisper') notifyEditor();
    return { ok: true, text: result.text, emotion: EMOTIONS.includes(result.emotion) ? result.emotion : 'neutral' };
  }, validChat);
  handle('service:cancel-chat', () => {
    services.ai?.cancel();
    return { ok: true };
  });
  return unregister;
}

module.exports = {
  registerIpcBridge, resolvePackAssetUrl, collectPackAssetUrls, existingAssetUrls,
  validateAndNormalizeManifest, listValidPacks, loadPack, BUILTIN_FALLBACK_MANIFEST,
};
