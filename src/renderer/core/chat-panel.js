import { timeOfDay } from './pet-state-machine.js';

const MAX_INPUT = 400;
const RECENT_MESSAGES = 6;

export function createChatPanel({
  config, stateMachine, motion, bridge, interactionJournal = null,
  showBubble, hideChatBubble, hasOpenPopover, closeMenus, changed,
  hasBubble = () => !document.getElementById('bubble').classList.contains('hidden'),
}) {
  const isOpen = () => opened;
  const ready = () => config.features.aiChatAndWhisper === true
    && (config.ai?.hasApiKey === true || config.ai?.localEndpoint === true);
  let paused = false, focused = false, disposed = false;
  let opened = false, expanded = false, draft = '', status = '';
  let pending = null, whisperTimer = null, historyVersion = 0, viewVersion = 0;
  let recent = [];

  function render(changes) {
    if (!opened) return;
    const busy = Boolean(pending && !pending.whisper);
    const history = busy ? [...recent.slice(-4), { role: 'user', content: pending.message }] : recent;
    const version = ++viewVersion;
    const failed = () => { if (version === viewVersion) close(); };
    bridge.showChat({ ready: ready(), busy, expanded, status, history, focus: false, ...changes })
      .then(result => { if (!result?.ok) failed(); }, failed);
  }

  function cancel() {
    if (!pending) return;
    if (!pending.whisper && !draft) draft = pending.original;
    pending = null;
    bridge.cancelAiChat().catch(() => {});
    hideChatBubble();
  }

  function refreshHistory() {
    cancel();
    hideChatBubble();
    status = '';
    recent = [];
    render({ draft });
    return loadHistory();
  }

  async function loadHistory() {
    const version = ++historyVersion;
    if (!opened || !ready() || !bridge.getChatHistory) return;
    const result = await bridge.getChatHistory().catch(() => null);
    if (version !== historyVersion || !result?.ok || !Array.isArray(result.history)) return;
    recent = result.history.slice(-RECENT_MESSAGES);
    render();
  }

  function open() {
    if (paused || disposed) return;
    const mode = stateMachine.getState().mode;
    if (focused || mode === 'focused') return showBubble({ text: '等你结束专注，我再陪你聊。' });
    if (opened) return render({ focus: true });
    closeMenus();
    opened = true;
    expanded = false;
    if (mode === 'sleep_start' || mode === 'sleep_loop') interactionJournal?.record?.('sleep_manual_wake');
    stateMachine.setChatActive?.(true);
    render({ draft, focus: true });
    loadHistory();
    changed();
  }

  // Closing only releases the input and roaming lock. The reply still belongs
  // to the pet, even if the native window is gone when it arrives.
  function close() {
    if (!opened) return;
    opened = false;
    viewVersion++;
    historyVersion++;
    bridge.closeChat().catch(() => {});
    stateMachine.setChatActive?.(false);
    changed();
  }

  function canWhisper() {
    const state = stateMachine.getState();
    return ready() && !paused && !focused && !disposed && config.ai?.proactiveWhisper && !pending && !hasOpenPopover()
      && !motion?.isDragging?.() && state.mode === 'idle' && Date.now() >= (state.pokeCooldownUntil ?? 0)
      && !hasBubble();
  }

  async function request(original, whisper = false) {
    // The main process aborts the previous request. A late result must never
    // replace the current provider's history, bubble or acting cue.
    const message = original.trim();
    const current = pending = { message, original, whisper };
    const state = stateMachine.getState();
    const context = { event: whisper ? 'whisper' : 'chat', timeOfDay: timeOfDay() };
    if (!whisper && config.features.shortTermMemory !== false) {
      if (Number.isFinite(state.pokeCount)) {
        context.recentTouchCount = state.pokeCount;
        context.touchStopRequested = Date.now() < state.pokeCooldownUntil;
      }
      if (interactionJournal) {
        const recentEvents = interactionJournal.snapshot();
        if (recentEvents.length) context.recentEvents = recentEvents;
        const drinkId = interactionJournal.latestDrinkId();
        if (drinkId) context.drinkId = drinkId;
      }
      if (['sleep_start', 'sleep_loop', 'sleep_end', 'edge_peek'].includes(state.mode)) {
        context.petMode = state.mode;
      }
    }
    if (!whisper) {
      draft = status = '';
      showBubble({ key: 'ai_chat', text: '……', thought: true, priority: 1, durationMs: 0 });
      render({ draft });
    }
    const result = await bridge.sendAiChat({ message, stage: state.stage, context }).catch(() => null);
    if (current !== pending || disposed) return;
    pending = null;
    const text = typeof result?.text === 'string' ? result.text.trim() : '';
    const valid = result?.ok === true && Boolean(text);
    if (whisper && (!valid || !canWhisper() || state.lastUserAt !== stateMachine.getState().lastUserAt)) return;
    const blocked = motion?.isDragging?.() || (!opened && hasOpenPopover());
    stateMachine.setChatActive?.(opened, {
      emotion: valid && (!blocked || result.emotion === 'concerned') ? result.emotion : undefined,
      lateNight: timeOfDay() === 'lateNight',
    });
    if (!whisper) {
      if (!valid) {
        hideChatBubble();
        const reason = result?.reason;
        const cancelled = reason === 'cancelled';
        const errorHints = {
          cancelled: '已取消回复。',
          missing_api_key: '还没在偏好设置里配 API Key 呢。',
          empty_response: '模型没吐出正文，可换个模型或稍后再试。',
          http_error: '接口返回错误，点右侧 ⚙️ 测一下连通性吧。',
          provider_error: '接口返回错误，点右侧 ⚙️ 测一下连通性吧。',
        };
        status = errorHints[reason] || '刚才没能回话，稍后再试试吧。';
        if (!draft) draft = original;
        render({ draft });
        if (!opened && !cancelled) showBubble({ key: 'ai_chat', text: status });
        return;
      }
      historyVersion++;
      recent = [...recent, { role: 'user', content: message }, { role: 'assistant', content: text }]
        .slice(-RECENT_MESSAGES);
      render();
    }
    const shown = showBubble({
      key: 'ai_chat', text, thought: whisper,
      durationMs: Math.min(18_000, 6500 + Array.from(text).length * 120),
    });
    if (shown === false) hideChatBubble();
  }

  function onAction({ action, message, expanded: next }) {
    if (!opened || paused || focused || disposed) return;
    stateMachine.noteUser?.();
    switch (action) {
      case 'close': return close();
      case 'expand':
        expanded = next;
        return render();
      case 'draft':
        draft = message;
        if (status) { status = ''; render(); }
        break;
      case 'send':
        if (ready() && (!pending || pending.whisper) && message.trim()) {
          request(message.slice(0, MAX_INPUT).toWellFormed());
        }
        break;
      case 'cancel':
        if (pending && !pending.whisper) {
          cancel();
          status = '已取消回复。';
          render({ draft });
        }
        break;
    }
  }

  function sync() {
    clearInterval(whisperTimer);
    whisperTimer = null;
    if (disposed || paused || focused) {
      cancel();
      close();
      return;
    }
    if (!ready()) return;
    if (config.ai?.proactiveWhisper) {
      const seconds = config.ai.whisperIntervalSec;
      const delay = Number.isFinite(seconds) && seconds >= 60 && seconds <= 86_400 ? seconds : 420;
      whisperTimer = setInterval(() => {
        if (canWhisper()) request('请说一句简短的酒馆心声，无需对方回应。', true);
      }, delay * 1000);
    } else if (pending?.whisper) cancel();
  }

  const offAction = bridge?.onChatAction?.(onAction);
  const offReset = bridge?.onChatHistoryReset?.(data => {
    if (data?.historyOnly) {
      recent = [];
      render();
      return loadHistory();
    }
    if (!data?.keepDraft) {
      cancel();
      draft = '';
    }
    return refreshHistory();
  });
  sync();

  function dispose() {
    disposed = true;
    sync();
    offAction?.();
    offReset?.();
  }

  return {
    open, close, isOpen, refreshHistory, dispose,
    toggle() { if (opened) close(); else open(); },
    updateConfig(next) {
      const wasReady = ready();
      config = next;
      if (wasReady && !ready()) {
        cancel();
        hideChatBubble();
        historyVersion++;
        recent = [];
        status = '';
        if (!config.features.aiChatAndWhisper) draft = '';
        render({ draft });
      } else if (!wasReady && ready()) {
        render();
        loadHistory();
      }
      sync();
    },
    setPaused(value) { paused = value; sync(); },
    setFocused(value) { if (value !== focused) { focused = value; sync(); } },
  };
}
