import { createActionPolicy } from './action-policy.js';

const MINUTE = 60_000;
const WAIT_TTL = 30 * MINUTE;
const NUDGES = [30_000, 90_000];
const CRAVE = 'crave_drink';
const URGENT = new Set(['error', 'waiting_choice', 'cpu_high', 'ram_high']);
const EFFECTS = { done: 'focusEnd', error: 'special', cpu_high: 'special', ram_high: 'special' };
const LINES = {
  error: '咦，有个步骤出错啦，快去瞧瞧别让它冒烟咯。',
  waiting_choice: '呐，那边有个选项等你拿主意呢，别让人家干等嘛～',
  thinking: '那边还在琢磨呢，趁机先陪我发会儿呆？',
  working: '那头还在忙着调这杯呢，先别急，稍等一会儿～',
  done: '叮咚，这单忙完啦！不来干一杯庆祝一下？',
  cpu_high: '后厨都摇摇晃晃快冒烟啦，我先少动点乖乖待着，别把机器累垮咯。',
  ram_high: '吧台快被内存塞满啦，快给它腾点地方喘口气吧！',
  crave_drink: '呐～杯子都空得快发霉啦，不请我喝杯虚拟酒灌醉这只恶魔吗？',
};

// Playback owns cuts and onEnded. This layer owns intent, including changes
// received while another clip is playing. No external message selects a file.
export function createBehaviorDirector({
  read, play, restore, scheduleMode, bus, now, setIntervalFn, clearIntervalFn, random = Math.random,
}) {
  const start = now();
  const clocks = { lastUserAt: start, lastDrinkAt: start, stageEnteredAt: start, lastAmbientAt: start };
  const companion = { music: false, focus: false, sleep: false, postDrink: false };
  const pending = new Map();
  const deferred = new Map();
  // Load alerts can be muted until recovery. They never run the Agent nudge timer.
  const high = new Map();
  const hintSources = [pending, high];
  let policy, timer = null, chat = false, disposed = false;
  let stage = read().stage;
  let musicRecorded = false;
  let craveCooldown = 0;
  let craveAt = start + drinkDelay();
  let ambientAt = start + ambientDelay();
  function drinkDelay() { return (12 + random() * 4) * MINUTE; }
  function ambientDelay() { return (3 + random() * 3) * MINUTE; }

  function setPack(animations, hasAsset) {
    policy = createActionPolicy({ animations, hasAsset, random });
  }

  function target() {
    if (companion.focus) return 'focused';
    if (companion.sleep) return 'sleep';
    if (chat) return 'idle';
    if (companion.music) return 'listening';
    return companion.postDrink ? 'postDrink' : 'idle';
  }

  function snapshot(base) {
    const { lastUserAt, lastDrinkAt, stageEnteredAt, lastAmbientAt } = clocks;
    return {
      ...base, lastUserAt, lastDrinkAt, stageEnteredAt, lastAmbientAt, lastInteractAt: lastUserAt,
      companion: { ...companion }, chat, pendingCount: pending.size, highLoad: high.size ? [...high.keys()] : [],
    };
  }

  // Copy only the three flags used by a physics frame. Never expose companion.
  function readMotionFlags(out) {
    out.chat = chat;
    out.companion.music = companion.music;
    out.companion.postDrink = companion.postDrink;
  }

  function quiet() {
    return disposed || read().paused || companion.focus || chat;
  }

  // L1 input and L2 quiet modes block external playback. L3 may borrow a
  // companion's stage, but a second urgent reaction must wait for onEnded.
  function busy() {
    const { mode, interacting, performance } = read();
    return interacting || mode === 'drag' || mode === 'sleep_end'
      || (mode === 'action' && (!performance || URGENT.has(performance)));
  }

  function activeIdle() {
    const { mode, performance, idleReady } = read();
    return !quiet() && !busy() && !performance && idleReady && mode === 'idle' && target() === 'idle';
  }

  function hint() {
    let item, count = 0;
    if (!quiet()) {
      for (const source of hintSources) for (const next of source.values()) {
        if (next.muted || !next.shown || (next.kind === CRAVE && target() !== 'idle')) continue;
        count++;
        if (!item || (item.kind === CRAVE && next.kind !== CRAVE)) item = next;
      }
    }
    bus.emit('pending:changed', item ? { key: item.key, label: item.label, count } : null);
  }

  function clear(key) {
    deferred.delete(key);
    if (!pending.delete(key)) return;
    bus.emit('bubble:clear', key);
    hint();
    schedule();
  }

  function touch() { clocks.lastUserAt = now(); }

  function dismiss(key) {
    const item = pending.get(key) || high.get(key);
    if (!item) return;
    touch();
    if (key === CRAVE) {
      craveCooldown = now() + 30 * MINUTE;
      clear(key);
    } else {
      item.muted = true;
      deferred.delete(key);
      bus.emit('bubble:clear', key);
      hint();
      schedule();
    }
  }

  function drink(delta) {
    clocks.lastDrinkAt = now();
    if (delta < 0) craveCooldown = now() + 30 * MINUTE;
    craveAt = now() + drinkDelay();
    clear(CRAVE);
  }

  function stageChanged() {
    if (stage === read().stage) return;
    stage = read().stage;
    clocks.stageEnteredAt = now();
    companion.postDrink = false;
    if (stage !== 'A') clear(CRAVE);
    else craveAt = Math.max(craveAt, now() + drinkDelay());
  }

  function setCompanion(name, value) {
    if (companion[name] === value) return;
    companion[name] = value;
    if (value && name !== 'postDrink') companion.postDrink = false;
    bus.emit('companion:changed');
    hint();
  }

  function setMusic(playing) {
    const next = Boolean(read().features.nowPlayingMusic && playing);
    if (disposed || companion.music === next) return;
    musicRecorded = false;
    setCompanion('music', next);
    const { mode, started, performance } = read();
    if (!started || quiet() || busy() || companion.sleep || performance === 'music_egg') return;
    if (mode === 'idle' || mode === 'edge_peek') restore({ smooth: !next });
  }

  // A single listening session can span an intro, loops and temporary cameos.
  function commitMusic() {
    if (musicRecorded || quiet() || target() !== 'listening' || read().performance !== 'listening') return;
    musicRecorded = true;
    bus.emit('interaction:recorded', { kind: 'music_companion' });
  }

  function scheduleMusic(once) {
    if (stage === 'A' || !companion.music) return;
    once(25, 40, () => {
      const egg = companion.music && policy.pick('music_egg', stage);
      if (egg) play('music_egg', egg);
      else restore({ smooth: true });
    });
  }

  function release() {
    const { mode, performance } = read();
    if (quiet() || !['idle', 'edge_peek'].includes(mode) || flush()) return;
    if (performance !== 'music_egg' && companion.music !== (performance === 'listening')) {
      restore({ smooth: !companion.music });
    }
  }

  function setChat(active, { emotion, lateNight } = {}) {
    // Whispers arrive without opening the chat box. Resolve the live stage once
    // on arrival, before resuming music, and never queue a missed reaction.
    const changed = chat !== active;
    if (disposed || (!changed && !emotion)) return;
    const { mode, performance, paused, features, stage, started, idleReady } = read();
    const interrupt = performance || companion.postDrink || mode.startsWith('sleep_');
    chat = active;
    if (emotion === 'concerned') {
      // Don't resume an earlier drink nudge or an overdue idle gag over a comfort reply.
      clear(CRAVE);
      craveAt = now() + drinkDelay();
      ambientAt = now() + ambientDelay();
    }
    if (changed && active) {
      touch();
      companion.postDrink = false;
      companion.sleep = false;
    }
    if (changed) {
      // Chat can pause or resume motion without a new animation clip.
      bus.emit('companion:changed');
      hint();
    }
    // A reply may act while the input stays open. External prompts stay quiet.
    if (typeof emotion === 'string' && features.aiChatAndWhisper && started && idleReady
        && mode === 'idle' && !paused && !companion.focus && !busy()
        && !companion.sleep && !companion.postDrink && !deferred.size) {
      const kind = 'ai_' + emotion;
      const clip = policy.pick(kind, stage, { lateNight });
      if (clip) return play(kind, clip);
    }
    if (!changed) return;
    if (active && !paused && interrupt && (performance || mode !== 'action')) restore({ direct: true });
    else if (!quiet() && !busy() && !companion.sleep && (companion.music || deferred.size)) restore();
    else scheduleMode();
  }

  function show(item, nudge = false) {
    const { kind, key, text, thought } = item;
    const priority = URGENT.has(kind) ? 3 : kind === CRAVE ? 5 : 4;
    bus.emit('bubble:show', { key, text, thought: Boolean(thought || nudge), priority, durationMs: nudge ? 3000 : 5000 });
    if (nudge || kind === 'say') return false;
    const clip = policy.pick(kind, read().stage);
    if (!clip) return false;
    play(kind, clip, EFFECTS[kind]);
    return true;
  }

  // Keep a single deadline timer even with multiple agents. Deadlines are
  // absolute: repeated events and a suspended renderer cannot restart a wait.
  function schedule() {
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
    if (disposed || read().paused) return;
    let due = Infinity;
    for (const item of pending.values()) {
      due = Math.min(due, item.expires);
      if (item.shown && !item.muted && item.index < NUDGES.length) {
        due = Math.min(due, item.since + NUDGES[item.index]);
      }
    }
    if (!Number.isFinite(due)) return;
    const id = setIntervalFn(() => { if (id === timer) reminders(); }, Math.max(1, due - now()));
    timer = id;
  }

  function reminders() {
    for (const item of pending.values()) {
      if (now() >= item.expires) {
        clear(item.key);
        continue;
      }
      if (!item.shown || item.muted || item.index >= NUDGES.length || now() < item.since + NUDGES[item.index]) continue;
      while (item.index < NUDGES.length && now() >= item.since + NUDGES[item.index]) item.index++;
      if (!quiet() && !busy() && (item.kind !== CRAVE || activeIdle())) show(item, true);
    }
    schedule();
  }

  function dispatch(item) {
    const wait = item.kind === 'waiting_choice' || item.kind === CRAVE;
    if (wait) {
      if (pending.has(item.key)) return;
      Object.assign(item, { since: now(), index: 0, expires: item.kind === CRAVE ? Infinity : now() + WAIT_TTL });
      pending.set(item.key, item);
      schedule();
    }
    if (quiet() || busy()) {
      if (wait || (item.kind === 'error' && read().paused) || (!quiet() && URGENT.has(item.kind))) {
        deferred.set(item.key, item);
      }
      return;
    }
    if (!URGENT.has(item.kind) && (companion.sleep || read().mode === 'action')) return;
    if (wait) {
      item.shown = true;
      hint();
      schedule();
    }
    if ((companion.music || companion.postDrink) && ['thinking', 'working'].includes(item.kind)) return;
    show(item);
  }

  // Only drain on real playback completion / release, never on a guessed duration.
  function flush() {
    if (quiet() || read().interacting) return false;
    for (const [key, item] of deferred) {
      if (companion.sleep && !URGENT.has(item.kind)) continue;
      deferred.delete(key);
      if (item.expires <= now()) { clear(key); continue; }
      if (pending.has(key)) {
        item.shown = true;
        item.index = NUDGES.filter(ms => item.since + ms <= now()).length;
        hint();
        schedule();
      }
      if (show(item)) return true;
    }
    return false;
  }

  function agent(event) {
    if (disposed || !event || read().features.agentHookServer === false) return;
    const { status, source = '', sessionId = '', text, endpoint, thought } = event;
    const key = JSON.stringify([source, sessionId]);
    if (endpoint === '/say' || !status) {
      if (text) dispatch({ kind: 'say', text, thought });
      return;
    }
    if (['resumed', 'cancelled', 'done', 'error'].includes(status)) clear(key);
    if (!['thinking', 'working', 'done', 'error', 'waiting_choice'].includes(status)) return;
    const label = source || 'Agent';
    dispatch({ key, kind: status, text: text || `[${label}] ${LINES[status]}`, label: `${label} 待选择` });
  }

  function system(event) {
    if (disposed || !read().features.systemMonitor || !['cpu', 'ram'].includes(event?.kind)) return;
    const kind = event.kind + '_high';
    if (event.state === 'recovered') {
      high.delete(kind);
      deferred.delete(kind);
      bus.emit('bubble:clear', kind);
      hint();
    } else if (event.state === 'raised' && !high.has(kind)) {
      const item = { kind, key: kind, text: LINES[kind], label: event.kind === 'cpu' ? 'CPU 负载高' : '内存占用高', shown: true };
      high.set(kind, item);
      hint();
      dispatch(item);
    }
  }

  function sleepDue() {
    const { sleepMs, interacting } = read();
    return !quiet() && !companion.sleep && !interacting && sleepMs > 0 && now() - clocks.lastUserAt >= sleepMs;
  }

  function tick(lateNight) {
    if (!activeIdle() || sleepDue()) return;
    for (const item of pending.values()) if (!item.muted && item.index < NUDGES.length) return;
    if (stage === 'A' && read().canDrink && !pending.has(CRAVE) && now() >= Math.max(craveAt, craveCooldown)) {
      dispatch({ kind: CRAVE, key: CRAVE, label: '想喝虚拟特调', text: LINES[CRAVE] });
    } else if (now() >= ambientAt) {
      ambientAt = now() + ambientDelay();
      const clip = policy.pick('ambient_idle', stage, { lateNight });
      if (!clip) return;
      clocks.lastAmbientAt = now();
      play('ambient_idle', clip);
    }
  }

  function update() {
    const { features } = read();
    if (features.agentHookServer === false) {
      for (const key of pending.keys()) if (key !== CRAVE) clear(key);
      for (const [key, item] of deferred) if (item.kind === 'error') deferred.delete(key);
    }
    if (!features.systemMonitor) {
      for (const key of high.keys()) {
        deferred.delete(key);
        bus.emit('bubble:clear', key);
      }
      high.clear();
    }
    if (!read().canDrink) clear(CRAVE);
    if (!features.nowPlayingMusic) setMusic(false);
    stageChanged();
    reminders();
    hint();
  }

  function dispose() {
    disposed = true;
    schedule();
    pending.clear();
    deferred.clear();
  }

  return {
    snapshot, readMotionFlags, target, touch, drink, stageChanged, setCompanion, setChat, setMusic, setPack,
    commitMusic, scheduleMusic, release, isChatting: () => chat,
    agent, system, dismiss, tick, sleepDue, flush, update, dispose,
    pick: kind => policy.pick(kind, read().stage),
  };
}
