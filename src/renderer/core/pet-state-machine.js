import { createBehaviorDirector } from './behavior-director.js';
import { resolveDrinkAction } from './action-policy.js';
import { createLineFilter } from './line-permissions.js';

/** The relationship phase is independent of this short-lived, virtual score. */
export function normalizeIntoxThresholds(raw = {}) {
  const read = (key, fallback) => Number.isFinite(raw?.[key]) ? clampScore(raw[key]) : fallback;
  // Reserve a nonempty band for each stage, preserving valid fractional scores.
  const b = read('thresholdB', 35);
  const thresholdB = b === 0 ? 1 : b === 100 ? 99 : b;
  const c = read('thresholdC', 75);
  const thresholdC = c > thresholdB ? c : Math.min(100, thresholdB + 1);
  const dropThresholdB = Math.min(thresholdB, read('dropThresholdB', 25));
  const dropThresholdC = Math.max(thresholdB, Math.min(thresholdC, read('dropThresholdC', 60)));
  return { thresholdB, thresholdC, dropThresholdB, dropThresholdC };
}

export function computeStage(score, currentStage = 'A', thresholds = {}) {
  return stageForScore(score, currentStage, normalizeIntoxThresholds(thresholds));
}

function stageForScore(score, currentStage, { thresholdB, thresholdC, dropThresholdB, dropThresholdC }) {
  if (score >= thresholdC || (currentStage === 'C' && score > dropThresholdC)) return 'C';
  if (score >= thresholdB || (currentStage !== 'A' && score > dropThresholdB)) return 'B';
  return 'A';
}

function clampScore(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

function pickWeighted(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const total = list.reduce((sum, item) => sum + (item.weight || 1), 0);
  let r = Math.random() * total;
  for (const item of list) {
    r -= item.weight || 1;
    if (r <= 0) return item;
  }
  return list[0];
}

function pickRandom(list, fallback = '') {
  return Array.isArray(list) && list.length ? list[Math.floor(Math.random() * list.length)] : fallback;
}

function isEdgePinBehavior(behavior) {
  return behavior === 'edge-pin-any' || behavior === 'edge-pin-bottom';
}

function ownEntry(group, key) {
  return group && typeof key === 'string' && Object.hasOwn(group, key) ? group[key] : undefined;
}

export function timeOfDay(timestamp = Date.now()) {
  const hour = new Date(timestamp).getHours();
  return hour < 5 || hour >= 22 ? 'lateNight' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
}

export function createPetStateMachine({
  config, packManifest = {}, renderer, audio, bus, shatter,
  now = () => Date.now(), setIntervalFn = setInterval, clearIntervalFn = clearInterval,
}) {
  let { features = {}, intoxication: intoxCfg = {} } = config;
  let thresholds = normalizeIntoxThresholds(intoxCfg);
  let { lines = {}, animations: anims = {}, sfx = {} } = packManifest;
  let permitsLine = createLineFilter(packManifest);
  const initialScore = features.intoxicationSystem === false ? 0 : clampScore(intoxCfg.initialScore);
  const state = {
    mode: 'idle',
    stage: stageForScore(initialScore, 'A', thresholds),
    intoxication: initialScore,
    pokeCount: 0,
    lastPokeAt: 0,
    pokeCooldownUntil: 0,
    focusRemainingSec: 0,
    edgeSide: null,
  };

  let transitionToken = 0;
  let currentAction = null;
  let currentDrink = null;
  let currentClip = null;
  let playingRole = null;
  let clipPresented = false;
  let performance = null;
  let waitingForCut = false;
  let overlayActive = false;
  let lastIdleFile = null;
  let interacting = false;
  let started = false;
  let paused = false;
  let disposed = false;
  let decayTimer = null;
  let idleBehaviorTimer = null;
  let focusTimer = null;
  const pokeTimes = [];

  function expirePokes(time) {
    if (state.pokeCooldownUntil && time >= state.pokeCooldownUntil) {
      state.pokeCooldownUntil = 0;
      pokeTimes.length = 0;
    }
    while (pokeTimes.length && time - pokeTimes[0] >= 30_000) pokeTimes.shift();
    state.pokeCount = pokeTimes.length;
  }

  function getState() {
    if (pokeTimes.length) expirePokes(now());
    const snapshot = director.snapshot(state);
    snapshot.performance = performance;
    return snapshot;
  }

  function readMotionState(out) {
    if (pokeTimes.length) expirePokes(now());
    out.mode = state.mode;
    out.stage = state.stage;
    out.performance = performance;
    director.readMotionFlags(out);
    return out;
  }

  function setInteracting(active) {
    if (disposed || interacting === active) return;
    interacting = active;
    director.touch();
    if (active && performance === 'music_egg' && isEdgePinBehavior(currentClip?.behavior)) {
      playCurrentIdle({ direct: true });
    }
    if (!active) director.release();
  }

  function notify() {
    bus.emit('state:changed', getState());
  }

  function say(text, thought = false) {
    if (text) bus.emit('bubble:show', { text, thought });
  }

  function playEffect(event, file = sfx[event]) {
    if (!disposed && !paused && state.mode !== 'focused' && features.sfxAudio !== false) {
      audio?.play?.(event, { file });
    }
  }

  function pickLine(options, fallback = '') {
    const persona = config.persona;
    if (!Array.isArray(options)) return permitsLine(options, persona) ? options : fallback;
    // Preserve pool order, duplicates, and exactly one random draw for a
    // nonempty result. Do not keep a filtered pool across permission changes.
    let count = 0;
    for (const line of options) if (permitsLine(line, persona)) count++;
    if (!count) return fallback;
    if (count === options.length) return pickRandom(options, fallback);
    let index = Math.floor(Math.random() * count);
    for (const line of options) if (permitsLine(line, persona) && index-- === 0) return line;
    return fallback;
  }

  function ambientLine(pool, fallback) {
    // Half the ambient lines can come from the current local time slot.
    const slot = intoxCfg.circadianMoodBias && lines[timeOfDay(now())];
    const timedLine = slot && Math.random() < 0.5 && pickLine(slot);
    return timedLine || pickLine(pool, fallback);
  }

  const clipKey = clip => (typeof clip === 'string' ? clip : clip?.file || clip?.frames?.[0] || '');

  const lastPicks = new Map();
  const recentPicks = new Map();
  let displayedStage = null;
  let edgeVariant = null;
  let moveDirection = 0;
  let movePhase = 'none';
  let pendingMoveDir = 0;
  let dragPhase = 'none';
  let liftCyclesLeft = 0;
  let pendingLandClip = null;
  let playingExtra = false;
  let modeTimer = null;
  let propTimer = null;
  const director = createBehaviorDirector({
    bus, now, setIntervalFn, clearIntervalFn,
    read: () => ({
      mode: state.mode, stage: state.stage, features, started, paused, interacting, performance,
      sleepMs: features.threeStageSleep === false ? 0 : intoxCfg.sleepIdleMinutes * 60_000,
      idleReady: !waitingForCut && !overlayActive && !shatter?.isActive?.() && !playingExtra
        && !currentClip?.behavior && currentClip?.loop !== false && movePhase === 'none',
      canDrink: features.drinkFeedBar !== false && packManifest.drinks?.length > 0,
    }),
    play: playPerformance, restore: playCurrentIdle, scheduleMode,
  });
  director.setPack(anims, renderer.hasAsset);

  function playPerformance(kind, clip, effect) {
    if (effect) playEffect(effect);
    const mode = isEdgePinBehavior(clip.behavior) ? 'idle' : 'action';
    transition(mode, clip.actionKey, null, { clip, performance: kind });
  }

  function resolveClip(group, key, predicate, pickScope = '') {
    const entry = ownEntry(anims[group], key);
    if (!Array.isArray(entry)) return entry;
    const id = pickScope ? `${group}.${key}.${pickScope}` : `${group}.${key}`;
    const pool = predicate ? entry.filter(predicate) : entry;
    const equalWeights = pool.length > 2 && pool.every(clip => (clip.weight || 1) === (pool[0].weight || 1));
    let alternatives;
    if (equalWeights) {
      let seen = recentPicks.get(id);
      if (!seen) {
        seen = new Set();
        recentPicks.set(id, seen);
      }
      alternatives = pool.filter(clip => !seen.has(clipKey(clip)));
      if (!alternatives.length) {
        seen.clear();
        alternatives = pool.filter(clip => clipKey(clip) !== lastPicks.get(id));
      }
    } else {
      alternatives = pool.filter(clip => clipKey(clip) !== lastPicks.get(id));
    }
    const clip = pickWeighted(alternatives.length ? alternatives : pool);
    const pickedKey = clipKey(clip);
    lastPicks.set(id, pickedKey);
    if (equalWeights) recentPicks.get(id)?.add(pickedKey);
    return clip;
  }

  function idleClip({ cycleIdle, anchor, initial, postDrink } = {}) {
    const key = ownEntry(anims.idle, state.stage) ? state.stage : 'A';
    const pool = ownEntry(anims.idle, key);
    if (postDrink && pool?.some(item => item.postDrink)) {
      return resolveClip('idle', key, item => item.postDrink, 'postDrink');
    }
    const regular = pool?.filter(item => !item.postDrink);
    if (cycleIdle && regular?.length > 1 && lastIdleFile) {
      const index = regular.findIndex(item => clipKey(item) === lastIdleFile);
      if (index >= 0) {
        const next = regular[(index + 1) % regular.length];
        lastPicks.set('idle.' + key, clipKey(next));
        return next;
      }
    }
    const predicate = anchor && regular?.some(item => item.anchor) ? item => !item.postDrink && item.anchor
      : initial && regular?.some(item => !item.intro && !item.returnToAnchor) ? item => !item.postDrink && !item.intro && !item.returnToAnchor
      : item => !item.postDrink;
    return resolveClip('idle', key, predicate);
  }

  function puffFile() {
    return (resolveClip('vfx', 'stagePuff') || resolveClip('actions', 'vfx_stage_puff'))?.file;
  }

  function chooseEdge(side) {
    const variants = ['v1', 'v4'].filter(v => ownEntry(anims.edgePeek, side + '_' + v + '_idle'));
    return pickRandom(variants, null);
  }

  function clearModeTimers() {
    if (modeTimer !== null) clearIntervalFn(modeTimer);
    if (propTimer !== null) clearIntervalFn(propTimer);
    modeTimer = propTimer = null;
  }

  function scheduleMode() {
    clearModeTimers();
    if (!started || paused || disposed || waitingForCut || moveDirection || movePhase !== 'none' || director.isChatting()) return;
    const loopingFocusExtra = state.mode === 'focused' && playingExtra && currentClip?.loop === true;
    if (playingExtra && !loopingFocusExtra) return;
    const token = transitionToken;
    const valid = () => !paused && !disposed && token === transitionToken;
    const delay = (from, to) => Math.round(1000 * (from + Math.random() * (to - from)));
    function once(from, to, callback) {
      const id = setIntervalFn(() => {
        if (!valid() || modeTimer !== id) return;
        clearIntervalFn(id);
        modeTimer = null;
        if (interacting) scheduleMode();
        else callback();
      }, delay(from, to));
      modeTimer = id;
    }
    const { stage, mode, edgeSide } = state;
    if (performance === 'listening') {
      if (currentClip?.loop) director.scheduleMusic(once);
    } else if (mode === 'focused' && ownEntry(anims.actions, 'focusExtras')) {
      if (loopingFocusExtra) {
        once(24, 40, () => {
          if (typeof renderer.finishCurrentLoop === 'function'
              && renderer.finishCurrentLoop(() => { if (valid()) transition('focused', null, null, { direct: true }); })) {
            return;
          }
          transition('focused', null, null, { direct: true });
        });
      } else {
        once(18, 35, () => {
          const nextExtra = resolveClip('actions', 'focusExtras');
          if (typeof renderer.finishCurrentLoop === 'function') {
            renderer.prepare?.(clipKey(nextExtra));
            const deferred = renderer.finishCurrentLoop(() => {
              if (valid()) transition(mode, 'focusExtras', null, { extra: true, clip: nextExtra, direct: true });
            });
            if (deferred) return;
          }
          transition(mode, 'focusExtras', null, { extra: true, clip: nextExtra, direct: true });
        });
      }
    } else if (mode === 'edge_peek' && edgeVariant) {
      const key = edgeSide + '_' + edgeVariant;
      if (ownEntry(anims.edgePeek, key)) once(6, 11, () => transition(mode, key, edgeSide, { extra: true }));
    } else if (mode === 'idle' && (!currentClip?.behavior || isEdgePinBehavior(currentClip.behavior))
        && !currentClip?.postDrink && currentClip?.loop !== false) {
      const pool = ownEntry(anims.idle, stage)?.filter(clip => !clip.postDrink);
      const extras = currentClip?.anchor && ownEntry(anims.idleExtras, stage);
      const returnRange = Array.isArray(currentClip?.returnToAnchor) ? currentClip.returnToAnchor : null;
      if (returnRange) {
        const [minSec, maxSec] = returnRange;
        once(minSec, maxSec, () => {
          const nextIdle = idleClip({ anchor: true });
          const restore = direct => playCurrentIdle(director.target() === 'idle' ? { clip: nextIdle, direct } : {});
          const leavingOutro = Boolean(currentClip?.outro && ownEntry(anims.actions, currentClip.outro));
          const seamless = Boolean(!leavingOutro && !currentClip?.transition && !nextIdle?.transition
            && !currentClip?.behavior && !nextIdle?.behavior);
          if ((leavingOutro || seamless) && typeof renderer.finishCurrentLoop === 'function') {
            const preloadTarget = leavingOutro ? clipKey(ownEntry(anims.actions, currentClip.outro))
              : clipKey(nextIdle);
            if (preloadTarget) renderer.prepare?.(preloadTarget);
            const deferred = renderer.finishCurrentLoop(() => {
              if (valid()) restore(!leavingOutro);
            });
            if (deferred) return;
          }
          restore(false);
        });
      } else if (extras || (pool?.length > 1 && pool.some(clip => clip.anchor))) {
        once(26, 48, () => {
          if (extras && Math.random() < (stage === 'A' ? 0.045 : 0.28)) {
            transition('idle', stage, null, { extra: true });
          } else {
            const nextIdle = idleClip();
            const leavingOutro = Boolean(currentClip?.outro && ownEntry(anims.actions, currentClip.outro));
            const enteringIntro = Boolean(!leavingOutro && nextIdle?.intro && ownEntry(anims.actions, nextIdle.intro));
            const seamlessIdleSwap = Boolean(!leavingOutro && !enteringIntro
              && (currentClip?.anchor || currentClip?.returnToAnchor)
              && (nextIdle?.anchor || nextIdle?.returnToAnchor)
              && !currentClip?.transition && !nextIdle?.transition
              && !currentClip?.behavior && !nextIdle?.behavior);
            if ((leavingOutro || enteringIntro || seamlessIdleSwap) && typeof renderer.finishCurrentLoop === 'function') {
              const preloadTarget = enteringIntro ? clipKey(ownEntry(anims.actions, nextIdle.intro))
                : seamlessIdleSwap ? clipKey(nextIdle) : null;
              if (preloadTarget) renderer.prepare?.(preloadTarget);
              const deferred = renderer.finishCurrentLoop(() => {
                if (valid()) transition('idle', null, null, { clip: nextIdle });
              });
              if (deferred) return;
            }
            transition('idle', null, null, { clip: nextIdle });
          }
        });
      }
      if (stage === 'C' && ownEntry(anims.vfx, 'sideProps_C') && renderer.showSideProp) {
        const id = setIntervalFn(() => {
          if (!valid() || propTimer !== id || interacting) return;
          clearIntervalFn(id);
          propTimer = null;
          const prop = resolveClip('vfx', 'sideProps_C');
          const shown = renderer.showSideProp({
            ...prop, side: Math.random() < 0.5 ? 'left' : 'right', puffFile: puffFile(), loops: 3,
            onEnded: () => bus.emit('sideprop:changed', { file: null }),
          });
          if (shown !== false && prop?.file) bus.emit('sideprop:changed', { file: prop.file });
        }, delay(16, 36));
        propTimer = id;
      }
    }
  }

  function playbackFor(mode, action, options) {
    const { extra, direction, drag } = options;
    const sleepClip = packManifest.rendererType === 'sprite-sheet' ? pickWeighted : pickRandom;
    switch (mode) {
      case 'action': {
        const actionClip = options.clip || resolveClip('actions', action);
        const drink = options.drink;
        const expectedStage = state.stage;
        const expectedPack = packManifest;
        if (drink) director.setCompanion('postDrink', Boolean(
          drink.delta > 0 && action !== 'puke' && actionClip?.skipPostDrink !== true
          && ownEntry(anims.idle, expectedStage)?.some(item => item.postDrink)
          && director.target() !== 'listening'
        ));
        const expectedTarget = director.target();
        // 提前选定播完后的目标待机（含 intro 过渡如 T26 点头B入）并在播放期预热，消除无缝接力时的冷加载卡顿
        const preselectNext = !actionClip?.loop && actionClip?.sequence !== 'puke-teleport';
        const nextIdle = preselectNext ? restClip(expectedTarget) : null;
        const nextIntro = nextIdle?.intro && ownEntry(anims.actions, nextIdle.intro)
          ? resolveClip('actions', nextIdle.intro) : null;
        const preload = clipKey(nextIntro || nextIdle) || undefined;
        return {
          clip: actionClip, label: action, preload,
          onEnded: () => {
            const reuse = state.stage === expectedStage && packManifest === expectedPack && director.target() === expectedTarget;
            playCurrentIdle({ clip: reuse ? nextIdle : null, exitTransition: actionClip?.exitTransition });
          },
        };
      }
      case 'focused':
        if (extra) {
          const clip = options.clip || resolveClip('actions', action);
          return {
            clip, label: action,
            preload: clipKey(ownEntry(anims.actions, 'focusIdle')),
            onEnded: clip?.loop ? null : () => transition('focused', null, null, { direct: true }),
          };
        }
        return { clip: resolveClip('actions', 'focusIdle') || resolveClip('idle', 'A'), label: '收杯专注中' };
      case 'edge_peek': {
        const side = state.edgeSide;
        if (!edgeVariant) return { clip: resolveClip('actions', 'edgePeek') || idleClip(), label: '边缘偷看中' };
        const key = extra ? action : side + '_' + edgeVariant + '_idle';
        return { clip: resolveClip('edgePeek', key), label: key,
          onEnded: extra ? () => transition('edge_peek', null, side) : null };
      }
      case 'sleep_start':
        return { clip: sleepClip(ownEntry(anims.sleep, 'start')), label: '入睡过渡', onEnded: () => transition('sleep_loop') };
      case 'sleep_loop':
        return { clip: sleepClip(ownEntry(anims.sleep, 'loop')), label: '睡觉循环' };
      case 'sleep_end':
        return { clip: sleepClip(ownEntry(anims.sleep, 'end')), label: '醒来过渡', onEnded: playCurrentIdle };
      case 'drag': {
        // 拎起 D01/D02/D03 共享同一套 24fps 完整钟摆周期（首尾过零点位置 IoU 96%~98% 且速度同向）：
        // 严禁在摆动半途定时硬 cut，改为严格在整周期末帧 onEnded 相位边界无缝接力并提前预解码下一段。
        if (extra && drag === 'lift') {
          const baseKey = action.replace(/^liftExtras_/, 'lift_');
          const chosen = options.clip || resolveClip('drag', action);
          return {
            clip: chosen, label: baseKey,
            preload: clipKey(ownEntry(anims.drag, baseKey)),
            onEnded: () => {
              liftCyclesLeft = Math.random() < 0.5 ? 1 : 2;
              transition('drag', baseKey, null, { drag: 'lift', direct: true });
            },
          };
        }
        const extrasKey = drag === 'lift' && typeof action === 'string' && action.startsWith('lift_')
          ? action.replace(/^lift_/, 'liftExtras_')
          : null;
        if (extrasKey && ownEntry(anims.drag, extrasKey)) {
          const baseClip = resolveClip('drag', action);
          const remaining = Math.max(1, liftCyclesLeft || 1);
          const nextExtra = remaining <= 1 ? resolveClip('drag', extrasKey) : null;
          return {
            clip: baseClip, label: action,
            preload: nextExtra ? clipKey(nextExtra) : clipKey(baseClip),
            onEnded: () => {
              if (remaining > 1) {
                liftCyclesLeft = remaining - 1;
                transition('drag', action, null, { drag: 'lift', direct: true });
              } else {
                liftCyclesLeft = 0;
                transition('drag', extrasKey, null, { drag: 'lift', extra: true, clip: nextExtra, direct: true });
              }
            },
          };
        }
        if (drag === 'fall') {
          const landKey = 'throwLand_' + state.stage;
          const nextLand = ownEntry(anims.drag, landKey) ? resolveClip('drag', landKey) : null;
          pendingLandClip = nextLand || null;
          return {
            clip: resolveClip('drag', action),
            label: action,
            preload: clipKey(nextLand),
            onEnded: null,
          };
        }
        if (drag === 'land') {
          const landEntry = ownEntry(anims.drag, action);
          const matchesPending = pendingLandClip && (
            Array.isArray(landEntry) ? landEntry.includes(pendingLandClip) : landEntry === pendingLandClip
          );
          const chosenLand = matchesPending ? pendingLandClip : resolveClip('drag', action);
          pendingLandClip = null;
          const nextIdle = idleClip({ anchor: true });
          return {
            clip: chosenLand,
            label: action,
            preload: clipKey(nextIdle),
            onEnded: () => {
              if (displayedStage === state.stage && director.target() === 'idle') {
                playCurrentIdle({ clip: nextIdle, direct: true });
              } else {
                playCurrentIdle();
              }
            },
          };
        }
        return {
          clip: resolveClip('drag', action), label: action,
          onEnded: null,
        };
      }
      case 'idle':
        if (options.movePhase === 'start') {
          const walkKey = resolveMoveKey(direction < 0 ? 'walkLeft' : 'walkRight');
          return {
            clip: resolveClip('move', action), label: action,
            preload: clipKey(ownEntry(anims.move, walkKey)),
            onEnded: () => transition('idle', walkKey, null, { direction, movePhase: 'loop', direct: true }),
          };
        }
        if (options.movePhase === 'stop') {
          const nextDir = options.pendingMoveDir || 0;
          const nextStartKey = nextDir ? resolveMoveKey(nextDir < 0 ? 'walkStartLeft' : 'walkStartRight') : null;
          const nextWalkKey = nextDir ? resolveMoveKey(nextDir < 0 ? 'walkLeft' : 'walkRight') : null;
          const nextKey = nextDir ? (ownEntry(anims.move, nextStartKey) ? nextStartKey : nextWalkKey) : null;
          const nextIdle = nextKey ? null : idleClip({ anchor: true });
          const nextPreload = nextKey ? clipKey(ownEntry(anims.move, nextKey)) : clipKey(nextIdle);
          return {
            clip: resolveClip('move', action), label: action,
            preload: nextPreload,
            onEnded: () => {
              const target = pendingMoveDir;
              if (target) startWalk(target, true);
              else transition('idle', null, null, { clip: nextIdle, anchor: true, direct: true });
            },
          };
        }
        if (direction) {
          const stopKey = resolveMoveKey(direction < 0 ? 'walkStopLeft' : 'walkStopRight');
          return {
            clip: resolveClip('move', action), label: action,
            preload: clipKey(ownEntry(anims.move, stopKey)),
          };
        }
        if (extra) return { clip: resolveClip('idleExtras', action), label: 'idleExtras.' + action, onEnded: playCurrentIdle };
        if (options.performance && isEdgePinBehavior(options.clip?.behavior)) {
          return { clip: options.clip, label: action, onEnded: playCurrentIdle };
        }
        const chosenIdle = options.clip || idleClip(options);
        if (!options.skipOutro && !options.direct && currentClip?.outro
            && displayedStage === state.stage && ownEntry(anims.actions, currentClip.outro)) {
          const outroKey = currentClip.outro;
          const outroClip = resolveClip('actions', outroKey);
          const listening = performance === 'listening';
          const nextAnchor = chosenIdle?.anchor || listening ? chosenIdle : idleClip({ anchor: true });
          return {
            clip: outroClip,
            role: 'exit',
            label: outroKey,
            preload: clipKey(nextAnchor),
            onEnded: () => transition('idle', null, null, {
              clip: nextAnchor, skipOutro: true, direct: !listening, performance,
            }),
          };
        }
        if (!options.skipIntro && chosenIdle?.intro && ownEntry(anims.actions, chosenIdle.intro)) {
          const introKey = chosenIdle.intro;
          const introClip = resolveClip('actions', introKey);
          return {
            clip: introClip,
            role: 'intro',
            label: introKey,
            preload: clipKey(chosenIdle),
            onEnded: () => transition('idle', null, null, { clip: chosenIdle, skipIntro: true, direct: true, performance }),
          };
        }
        return {
          clip: chosenIdle,
          label: `待机 ${state.stage}`,
          ...(chosenIdle?.outro && ownEntry(anims.actions, chosenIdle.outro)
            ? { preload: clipKey(ownEntry(anims.actions, chosenIdle.outro)) }
            : {}),
        };
    }
  }

  // A mode change owns its playback, pending cover frame and scheduled extras.
  // Publish logical state first, and commit geometry together with the actual cut.
  function transition(mode, action = null, edgeSide = null, options = {}) {
    const token = ++transitionToken;
    const valid = () => !disposed && token === transitionToken;
    if (waitingForCut || overlayActive) {
      renderer.cancelOverlay?.();
      renderer.clearPrealignHold?.();
      renderer.clearEdgeSlide?.();
    }
    clearModeTimers();
    shatter?.cancel?.();
    waitingForCut = false;
    overlayActive = false;
    currentAction = action;
    performance = options.performance || null;
    currentDrink = options.drink ?? null;
    playingExtra = Boolean(options.extra);
    moveDirection = options.direction || 0;
    movePhase = options.movePhase || (moveDirection ? 'loop' : 'none');
    pendingMoveDir = options.pendingMoveDir || 0;
    dragPhase = options.drag || 'none';
    if (mode !== 'drag' || dragPhase !== 'lift') liftCyclesLeft = 0;
    if (mode !== 'drag' || (dragPhase !== 'fall' && dragPhase !== 'land')) pendingLandClip = null;
    const previousEdgeSide = state.edgeSide;
    if (mode !== 'edge_peek') edgeVariant = null;
    state.mode = mode;
    state.edgeSide = edgeSide;
    if (state.stage !== 'C' || mode !== 'idle' || moveDirection || movePhase !== 'none' || playingExtra) {
      renderer.hideSideProp?.({ immediate: mode === 'drag' });
      bus.emit('sideprop:changed', { file: null });
    }
    notify();
    if (!valid()) return;
    const { clip, label, onEnded, preload, role = 'main' } = playbackFor(mode, action, options);
    const spec = typeof clip === 'string' ? { file: clip } : clip;
    const file = clipKey(spec);
    const stage = currentDrink?.previousStage ?? state.stage;
    const previous = currentClip;
    const teleport = options.teleport;
    const edgeSwap = Boolean(previous?.nativeEdge) !== Boolean(spec?.nativeEdge)
      || Boolean(spec?.nativeEdge && options.enterEdge);
    const dissolve = teleport || previous?.transition === 'shatter' || spec?.transition === 'shatter'
      || options.exitTransition === 'shatter';
    const puff = options.stageChange || displayedStage !== stage || previous?.transition === 'puff'
      || spec?.transition === 'puff' || options.exitTransition === 'puff' || edgeSwap;
    let committed = false;
    function commit() {
      if (!valid() || committed) return;
      committed = true;
      waitingForCut = false;
      currentClip = spec;
      playingRole = role;
      clipPresented = false;
      if (displayedStage !== null && !teleport && (displayedStage !== stage || spec?.transition === 'shatter'
          || isEdgePinBehavior(spec?.behavior))) playEffect('stageChange');
      displayedStage = stage;
      if (mode === 'idle' && !moveDirection && movePhase === 'none' && !playingExtra) lastIdleFile = file;
      if (spec?.behavior) {
        renderer.hideSideProp?.();
        bus.emit('sideprop:changed', { file: null });
      }
      bus.emit('clip:changed', {
        file, label, stage, mode,
        clip: spec, canvas: packManifest.canvas,
        moveDirection: pendingMoveDir || moveDirection, movePhase,
      });
      if (!valid()) return;
      function onPresented() {
        if (!valid() || clipPresented) return;
        clipPresented = true;
        // performance names the destination while the previous loop exits.
        if (playingRole !== 'exit' && performance === 'listening') director.commitMusic();
      }
      renderer.play({
        onPresented,
        file, clip: spec, label, stage: state.stage, preload,
        loop: !onEnded && (packManifest.rendererType !== 'sprite-sheet' || spec?.loop !== false),
        onEnded: onEnded ? () => {
          if (!valid()) return;
          if (spec?.sequence === 'puke-teleport') {
            if (state.stage === 'C' && ownEntry(anims.actions, 'puke_return_C')) {
              transition('action', 'puke_return_C', null, { teleport: true });
            } else {
              playCurrentIdle({ teleport: true });
            }
          } else onEnded();
        } : null,
      });
      if (!renderer.reportsPresentation) onPresented();
      if (valid()) scheduleMode();
    }

    if (!previous || paused || options.direct || !(dissolve || puff)) return commit();
    waitingForCut = true;
    renderer.prepare?.(file);
    function pukeSound() {
      if (valid() && teleport) playEffect('special');
    }
    if (dissolve && renderer.canShatter?.(file) !== false && shatter?.start({
      mode: 'dissolve', holdMs: teleport ? 900 : undefined,
      onTeleport: teleport ? pukeSound : commit,
      onReassemble: commit,
      onComplete: commit,
    })) return;
    const enteringEdge = Boolean(spec?.nativeEdge && (!previous?.nativeEdge || options.enterEdge));
    const leavingEdge = Boolean(previous?.nativeEdge && !spec?.nativeEdge);
    // 进入贴边：先静默归位窗口并在原地用圆润粉云把旧角色变没，云散开瞬间贴边小人从边缘 Q 弹探头滑出；
    // 退出贴边：贴边小人先俏皮缩回屏幕外，同时粉云居中炸开，云散开时稳稳站回桌面。
    if (enteringEdge && !previous?.nativeEdge) {
      renderer.beginPrealignHold?.();
      bus.emit('edge:prealign', { clip: spec, canvas: packManifest.canvas });
    } else if (leavingEdge && previousEdgeSide) {
      renderer.playEdgeRetreat?.(previousEdgeSide);
    }
    const cover = puffFile();
    const peak = () => {
      if (!valid() || committed) return;
      pukeSound();
      commit();
      if (enteringEdge && edgeSide) renderer.armEdgeSlideIn?.(edgeSide, 520);
    };
    if (cover && renderer.playOverlay) {
      overlayActive = true;
      renderer.playOverlay(cover, {
        peakMs: 245,
        onPeak: peak,
        onEnded: () => { if (valid()) overlayActive = false; },
      });
    } else peak();
  }

  function restClip(target) {
    if (target === 'listening') return director.pick('listening');
    return idleClip(target === 'postDrink' ? { postDrink: true } : { anchor: true });
  }

  function playCurrentIdle({ smooth = false, clip, ...options } = {}) {
    if (disposed) return;
    if (smooth && renderer.finishCurrentLoop) {
      clearModeTimers();
      const token = transitionToken;
      if (renderer.finishCurrentLoop(() => { if (transitionToken === token) playCurrentIdle(); })) return;
    }
    if (director.flush()) return;
    if (director.sleepDue()) return startSleep(true);
    const target = director.target();
    if (target === 'sleep') return transition('sleep_loop');
    if (target === 'focused') return transition('focused');
    const next = clip || restClip(target);
    if (target === 'listening' && next && playingRole === 'main' && !playingExtra
        && currentClip?.loop !== false && clipKey(currentClip) === clipKey(next)
        && !performance && state.mode === 'idle' && !waitingForCut && displayedStage === state.stage) {
      performance = 'listening';
      currentClip = next;
      if (clipPresented && renderer.isMediaReady?.() !== false) director.commitMusic();
      notify();
      scheduleMode();
      return;
    }
    transition('idle', null, null, {
      anchor: true, ...options, clip: next,
      performance: target === 'listening' && next ? 'listening' : null,
    });
  }

  function transitionIdleWithStagePuff() {
    if (director.target() === 'listening') return playCurrentIdle({ stageChange: true });
    transition('idle', null, null, { stageChange: true, initial: true });
  }

  function resolveMoveKey(baseKey) {
    const staged = `${baseKey}_${state.stage}`;
    return ownEntry(anims.move, staged) ? staged : baseKey;
  }

  function startWalk(direction, direct = false) {
    const walkKey = resolveMoveKey(direction < 0 ? 'walkLeft' : 'walkRight');
    if (!ownEntry(anims.move, walkKey)) return false;
    const startKey = resolveMoveKey(direction < 0 ? 'walkStartLeft' : 'walkStartRight');
    if (ownEntry(anims.move, startKey)) {
      transition('idle', startKey, null, { direction, movePhase: 'start', direct });
    } else {
      transition('idle', walkKey, null, { direction, movePhase: 'loop', direct });
    }
    return true;
  }

  function setMoveDirection(dir, { brake = false } = {}) {
    const direction = Math.sign(dir);
    if (disposed || paused || state.mode !== 'idle' || currentClip?.behavior) return;
    if (direction && (performance || director.target() === 'listening' || director.isChatting())) return false;
    if (movePhase === 'stop') {
      if (direction === pendingMoveDir) return;
      pendingMoveDir = direction;
      return;
    }
    if (direction === moveDirection) return;
    if ((waitingForCut || overlayActive || shatter?.isActive?.()) && !moveDirection) return false;
    const canBrake = movePhase === 'loop' || (brake && movePhase === 'start');
    if (!direction) {
      const stopKey = resolveMoveKey(moveDirection < 0 ? 'walkStopLeft' : 'walkStopRight');
      if (canBrake && ownEntry(anims.move, stopKey)) {
        transition('idle', stopKey, null, { direction: 0, movePhase: 'stop', pendingMoveDir: 0, direct: true });
      } else if (moveDirection) {
        playCurrentIdle();
      }
      return;
    }
    const walkKey = resolveMoveKey(direction < 0 ? 'walkLeft' : 'walkRight');
    if (!ownEntry(anims.move, walkKey)) {
      if (moveDirection) playCurrentIdle();
      return;
    }
    if (canBrake && moveDirection && direction === -moveDirection) {
      const stopKey = resolveMoveKey(moveDirection < 0 ? 'walkStopLeft' : 'walkStopRight');
      if (ownEntry(anims.move, stopKey)) {
        transition('idle', stopKey, null, { direction: 0, movePhase: 'stop', pendingMoveDir: direction, direct: true });
        return;
      }
    }
    if (direction) director.setCompanion('postDrink', false);
    if (movePhase === 'none') startWalk(direction);
    else if (movePhase === 'start') startWalk(direction, true);
    else transition('idle', walkKey, null, { direction, movePhase: 'loop' });
  }

  function setDragState(phase, { vx = 0 } = {}) {
    if (disposed || phase === dragPhase) return false;
    if (phase === 'none') {
      if (dragPhase !== 'none') playCurrentIdle();
      return true;
    }
    if (paused || currentClip?.behavior || state.mode === 'focused' || state.mode.startsWith('sleep_')) return false;
    if (phase === 'land' && dragPhase !== 'fall') return false;
    const prefix = ownEntry({ lift: 'lift', fall: 'airFall', land: 'throwLand' }, phase);
    if (!prefix) return false;
    let key = prefix + '_' + state.stage;
    if (key === 'airFall_C' && Math.abs(vx) >= 420 && ownEntry(anims.drag, key + '_fast')) key += '_fast';
    if (key === 'lift_B' && !ownEntry(anims.drag, key)) key = 'lift_A';
    if (!ownEntry(anims.drag, key)) {
      if (dragPhase !== 'none') playCurrentIdle();
      return false;
    }
    if (phase === 'lift') {
      director.touch();
      director.setCompanion('postDrink', false);
      director.setCompanion('sleep', false);
      liftCyclesLeft = 1;
    }
    transition('drag', key, null, { drag: phase, direct: phase === 'lift' && (state.mode === 'edge_peek' || Boolean(performance)) });
    return true;
  }

  function playOneShotAction(actionKey, {
    bubbleText = '', effect, sfxPath, interruptSleep = false, drink = null, automatic = false,
  } = {}) {
    if (paused || disposed || state.mode === 'focused') return false;
    if (state.mode.startsWith('sleep_') && !interruptSleep) return false;
    if ((actionKey === 'puke' || actionKey === 'puke_return_C') && state.stage !== 'C') return false;
    if (!automatic) director.touch();
    director.setCompanion('postDrink', false);
    if (interruptSleep) director.setCompanion('sleep', false);
    const clip = resolveClip('actions', actionKey);
    if (clip?.sequence !== 'puke-teleport' && (effect || sfxPath)) playEffect(effect || 'special', sfxPath);
    say(bubbleText);
    if (!clip) {
      playCurrentIdle();
      return false;
    }
    if (!drink && clip.loop === true && Array.isArray(clip.returnToAnchor)) {
      transition('idle', null, null, { clip });
      return true;
    }
    transition('action', actionKey, null, { drink, clip, direct: Boolean(performance) });
    return true;
  }

  function feedDrink(drinkId) {
    if (paused || disposed || features.drinkFeedBar === false) return;
    const drink = packManifest.drinks?.find((item) => item.id === drinkId);
    if (!drink) return;
    leaveFocusMode({ silent: true });
    const delta = Number.isFinite(drink.delta) ? drink.delta : 0;
    const previousStage = state.stage;
    director.drink(delta);
    if (features.intoxicationSystem !== false) {
      state.intoxication = clampScore(state.intoxication + delta);
      state.stage = stageForScore(state.intoxication, state.stage, thresholds);
      director.stageChanged();
    }
    const selection = { explicitAction: drink.action, delta, previousStage, nextStage: state.stage };
    const action = resolveDrinkAction(anims.actions, selection);
    const options = drink.lines?.length ? drink.lines : drink.line;
    playOneShotAction(action, {
      bubbleText: pickLine(options, '杯子拿稳哦——我是说我自己。'),
      effect: action === 'puke' ? 'special' : 'drink', sfxPath: drink.sfx,
      interruptSleep: true,
      drink: selection,
    });
    bus.emit('drink:served', drink.id);
    bus.emit('interaction:recorded', { kind: 'fed_drink', detail: drink.id });
    if (action === 'puke') bus.emit('interaction:recorded', { kind: 'puked' });
    if (previousStage !== state.stage) bus.emit('interaction:recorded', { kind: 'stage_changed', detail: state.stage });
  }

  function handlePoke(zone) {
    const time = now();
    if (paused || disposed || time < state.pokeCooldownUntil || state.mode === 'focused') return false;
    director.touch();
    if (state.mode.startsWith('sleep_')) {
      wakeUp({ reason: 'poke' });
      return false;
    }

    const memory = lines.pokeMemory || [];
    const canReact = Boolean(performance) || (state.mode === 'idle' && (!currentClip?.behavior || isEdgePinBehavior(currentClip.behavior)))
      || (state.mode === 'action' && /^(poke($|_[ABC]$)|pokeWarn_|headpat_|fluster_)/.test(currentAction));
    const react = key => {
      director.setCompanion('postDrink', false);
      director.setCompanion('sleep', false);
      transition('action', key, null, { direct: Boolean(performance) });
    };
    const part = features.bodyHitZones === false ? null : zone;
    // 摸头与戳耳属于正面亲昵互动，不计入连戳抗议与冷却计数；已有冷却时仍保持静音。
    const affectionate = part === 'head' || part === 'ears';
    if (features.shortTermMemory !== false && !affectionate) {
      expirePokes(time);
      pokeTimes.push(time);
      state.pokeCount = pokeTimes.length;
      state.lastPokeAt = time;
      if (state.pokeCount >= 3) {
        const stop = state.pokeCount >= 5;
        if (stop) state.pokeCooldownUntil = time + 20_000;
        const fallback = stop ? '先停一下。我也要喘口气。' : '再敲我要收“诡计税”咯！';
        say(pickLine(memory[state.pokeCount - 1], fallback));
        bus.emit('interaction:recorded', { kind: 'poke_protest' });
        const warning = 'pokeWarn_' + state.stage;
        if (canReact && ownEntry(anims.actions, warning)) react(warning);
        return !stop;
      }
    }

    const zoneKind = {
      head: 'headpat',
      ears: 'ear_touch',
      face: 'face_poke',
      horns: 'horn_touch',
      tail: 'tail_touch',
    }[part] || 'body_poke';
    bus.emit('interaction:recorded', { kind: zoneKind });

    const zoneHint = features.bodyHitZones !== false && {
      horns: '欸——这是角，可不是给你当开瓶器用的哦！恶魔的角很敏感的啦！',
      head: '这样摸，恶魔也会得意忘形的哦。',
      ears: '欸、别顺着侧发往里乱摸真耳朵啦！……才、才不是怕痒，那是恶魔在蓄力！',
      face: '……欸？脸、脸红了吗？那肯定是万魔殿的灯光太红了啦！',
      tail: '连尾巴都不放过呀？嘻嘻，再缠上来我可要收你双倍酒钱咯～',
    }[zone];
    const reply = !affectionate && state.pokeCount === 2 ? memory[1]
      : zoneHint || (!affectionate && state.pokeCount && memory[0]);
    playEffect('click');
    const fallback = '嗯？想点杯什么？';
    const sensitive = part === 'horns' || part === 'tail'
      || (part === 'face' && ownEntry(anims.actions, 'fluster_' + state.stage + '_face'));
    const category = affectionate ? 'headpat' : sensitive ? 'fluster' : 'poke';
    say(reply ? pickLine(reply, fallback) : ambientLine(lines[`idle_${state.stage}`], fallback));
    if (canReact) {
      const stagePoke = 'poke_' + state.stage;
      const fallbackPoke = ownEntry(anims.actions, stagePoke) ? stagePoke : 'poke';
      let key = category === 'poke' ? fallbackPoke : `${category}_${state.stage}_${part}`;
      if (!ownEntry(anims.actions, key)) key = fallbackPoke;
      if (ownEntry(anims.actions, key)) react(key);
    }
    return true;
  }

  const SLEEP_DROP_WAKE_LINES = [
    '呜哇——谁趁我睡着把我往地上摔呀？！吓得酒都醒一半了啦！',
    '唔呀！恶魔摔扁了怎么办……罚你立刻赔我一杯带劲的！',
    '嘶——这下彻底给颠醒了……梦里的那局酒全洒光啦！',
  ];

  function startSleep(automatic = false) {
    if (paused || disposed || features.threeStageSleep === false || state.mode.startsWith('sleep_')) return;
    leaveFocusMode({ silent: true });
    if (!automatic) director.touch();
    director.setCompanion('sleep', true);
    bus.emit('interaction:recorded', { kind: automatic ? 'sleep_auto_start' : 'sleep_manual_start' });
    say(pickLine(lines.sleepStart, '先趴一会儿……'));
    transition(ownEntry(anims.sleep, 'start')?.length ? 'sleep_start' : 'sleep_loop');
  }

  function wakeUp(options = {}) {
    if (paused || disposed || !['sleep_start', 'sleep_loop'].includes(state.mode)) return;
    const reason = options?.reason || 'manual';
    director.touch();
    director.setCompanion('sleep', false);
    if (reason === 'sleep_drop_wake') {
      say(pickRandom(SLEEP_DROP_WAKE_LINES, '呜哇——摔醒了啦！'));
      if (options.record !== false) bus.emit('interaction:recorded', { kind: 'sleep_drop_wake' });
    } else {
      say(pickLine(lines.sleepEnd, '唔……我醒了。'));
      bus.emit('interaction:recorded', { kind: reason === 'poke' ? 'sleep_poked_wake' : 'sleep_manual_wake' });
    }
    if (ownEntry(anims.sleep, 'end')?.length) transition('sleep_end');
    else playCurrentIdle();
  }

  function toggleSleep() {
    if (state.mode.startsWith('sleep_')) wakeUp();
    else startSleep();
  }

  function stopFocusTimer() {
    if (focusTimer !== null) clearIntervalFn(focusTimer);
    focusTimer = null;
  }

  function sayFocusDone() {
    playEffect('focusEnd');
    say('回来啦。今天的满分，不按做了多少算哦。');
  }

  function leaveFocusMode({ silent = false } = {}) {
    if (disposed || state.mode !== 'focused') return;
    stopFocusTimer();
    ++transitionToken;
    state.mode = 'idle';
    state.focusRemainingSec = 0;
    director.setCompanion('focus', false);
    if (!silent) director.touch();
    bus.emit('focus:tick', { active: false, remainingSec: 0 });
    // Silent exits are immediately followed by a replacement animation.
    if (!silent) {
      bus.emit('interaction:recorded', { kind: 'focus_cancelled' });
      sayFocusDone();
      playCurrentIdle();
    }
  }

  function runFocusTimer() {
    if (focusTimer !== null || paused || disposed || state.mode !== 'focused') return;
    // Pack switches replace playback but preserve the running focus interval.
    const timer = setIntervalFn(() => {
      if (disposed || paused || timer !== focusTimer) return;
      state.focusRemainingSec -= 1;
      if (state.focusRemainingSec > 0) {
        bus.emit('focus:tick', { active: true, remainingSec: state.focusRemainingSec });
      } else {
        leaveFocusMode({ silent: true });
        bus.emit('interaction:recorded', { kind: 'focus_completed' });
        sayFocusDone();
        const choices = ['cheers_' + state.stage, 'cheer_nod_' + state.stage];
        if (state.stage === 'B') choices.push('victory_B_claw');
        const reward = pickRandom(choices.filter(key => {
          const clips = [ownEntry(anims.actions, key)].flat();
          return clips.length && clips.every(clip => clip && !clip.loop && !clip.returnToAnchor);
        }));
        if (reward) playOneShotAction(reward, { automatic: true });
        else playCurrentIdle();
      }
    }, 1000);
    focusTimer = timer;
  }

  function enterFocus(minutes = config.focusTimer?.defaultMinutes || 25) {
    if (paused || disposed || features.focusCoasterTimer === false || state.mode === 'focused') return false;
    director.touch();
    director.setCompanion('sleep', false);
    director.setCompanion('focus', true);
    state.focusRemainingSec = Number.isFinite(minutes) ? Math.max(1, Math.round(minutes * 60)) : 1500;
    transition('focused');
    bus.emit('interaction:recorded', { kind: 'focus_started' });
    bus.emit('focus:tick', { active: true, remainingSec: state.focusRemainingSec });
    say(pickLine('好，收杯。你忙你的，我把“亲爱的”留到休息时再叫。', '好，收杯。你忙你的，我就在这里等你。'));
    runFocusTimer();
    return true;
  }

  function toggleFocusMode(minutes) {
    if (paused || disposed || features.focusCoasterTimer === false) return;
    if (state.mode === 'focused') leaveFocusMode();
    else enterFocus(minutes);
  }

  function setEdgePeek(side, { record = true } = {}) {
    if (disposed) return;
    if (side === null && state.mode === 'edge_peek') {
      playCurrentIdle();
      return;
    }
    if (paused || features.edgePeek === false || !['left', 'right'].includes(side)) return;
    leaveFocusMode({ silent: true });
    director.touch();
    director.setCompanion('sleep', false);
    director.setCompanion('postDrink', false);
    if (director.flush()) return;
    if (director.target() === 'listening') return playCurrentIdle();
    edgeVariant = chooseEdge(side);
    if (record) bus.emit('interaction:recorded', { kind: 'edge_peek', detail: side });
    transition('edge_peek', null, side, { enterEdge: true });
  }

  function forceStage(stage) {
    if (disposed || features.intoxicationSystem === false || !['A', 'B', 'C'].includes(stage)) return;
    const { thresholdB, thresholdC, dropThresholdC } = thresholds;
    const middle = Math.round((thresholdB + Math.min(thresholdC - 1, dropThresholdC)) / 2);
    const sameStage = state.stage === stage;
    director.setCompanion('postDrink', false);
    state.stage = stage;
    director.stageChanged();
    state.intoxication = {
      A: 0,
      B: middle >= thresholdB && middle < thresholdC ? middle : thresholdB,
      C: Math.min(100, Math.max(thresholdC, Math.round((thresholdC + 100) / 2))),
    }[stage];
    if (state.mode === 'idle') {
      if (sameStage && director.target() === 'idle') transition('idle', null, null, { cycleIdle: true });
      else transitionIdleWithStagePuff();
    } else {
      renderer.setStageLabel?.(stage);
      notify();
    }
  }

  const decayRate = () => features.intoxicationSystem === false ? 0 : intoxCfg.soberDecayPerMinute;
  const sleepDelay = () => features.threeStageSleep === false ? 0 : intoxCfg.sleepIdleMinutes;
  function checkIdle() {
    if (paused || disposed) return;
    const decay = decayRate();
    if (decay > 0 && state.intoxication > 0) {
      state.intoxication = clampScore(state.intoxication - decay);
      const next = stageForScore(state.intoxication, state.stage, thresholds);
      const changed = next !== state.stage;
      state.stage = next;
      if (changed) director.stageChanged();
      if (changed && state.mode === 'idle') transitionIdleWithStagePuff();
      else {
        if (changed) renderer.setStageLabel?.(next);
        notify();
      }
    }
    if (director.sleepDue() && ['idle', 'edge_peek'].includes(state.mode)) return startSleep(true);
    director.tick(timeOfDay(now()) === 'lateNight');
  }

  function whisper() {
    if (paused || disposed || interacting || director.isChatting() || now() < state.pokeCooldownUntil) return;
    if (state.mode === 'sleep_loop' && Math.random() < 0.35) {
      say(pickLine(lines.sleepRefuse), true);
    } else if (state.mode === 'idle' && features.innerThoughtBubble && Math.random() < 0.4) {
      say(ambientLine(lines.innerThoughts), true);
    }
  }

  function syncWhisperTimer() {
    const needed = started && !paused && (features.innerThoughtBubble || (features.threeStageSleep && lines.sleepRefuse?.length));
    if (needed && idleBehaviorTimer === null) idleBehaviorTimer = setIntervalFn(whisper, 45_000);
    if (!needed && idleBehaviorTimer !== null) {
      clearIntervalFn(idleBehaviorTimer);
      idleBehaviorTimer = null;
    }
  }

  function runTimers() {
    const needsIdleCheck = started && (decayRate() > 0 || sleepDelay() > 0 || features.drinkFeedBar === true);
    if (needsIdleCheck && decayTimer === null) decayTimer = setIntervalFn(checkIdle, 60_000);
    if (!needsIdleCheck && decayTimer !== null) {
      clearIntervalFn(decayTimer);
      decayTimer = null;
    }
    syncWhisperTimer();
    runFocusTimer();
  }

  function updateConfig(next) {
    if (disposed) return;
    config = next;
    ({ features = {}, intoxication: intoxCfg = {} } = config);
    thresholds = normalizeIntoxThresholds(intoxCfg);
    if (features.shortTermMemory === false) {
      pokeTimes.length = 0;
      state.pokeCount = state.lastPokeAt = state.pokeCooldownUntil = 0;
    }
    const previous = state.stage;
    if (features.intoxicationSystem === false) state.intoxication = 0;
    state.stage = stageForScore(state.intoxication, previous, thresholds);
    if (features.threeStageSleep === false) director.setCompanion('sleep', false);
    director.update();
    // End modes whose controls have disappeared, preserving all other timers.
    if (state.mode === 'focused' && features.focusCoasterTimer === false) {
      leaveFocusMode({ silent: true });
      playCurrentIdle();
    } else if ((state.mode.startsWith('sleep_') && features.threeStageSleep === false)
        || (state.mode === 'edge_peek' && features.edgePeek === false)
        || (state.mode === 'idle' && started && previous !== state.stage)) {
      playCurrentIdle();
    } else {
      if (previous !== state.stage) renderer.setStageLabel?.(state.stage);
      notify();
    }
    if (!paused) runTimers();
  }

  function setPack(nextManifest, nextRenderer) {
    if (disposed) return;
    renderer.hideSideProp?.({ immediate: true });
    bus.emit('sideprop:changed', { file: null });
    renderer.cancelOverlay?.();
    overlayActive = false;
    lastPicks.clear();
    recentPicks.clear();
    lastIdleFile = currentClip = displayedStage = null;
    packManifest = nextManifest;
    renderer = nextRenderer;
    ({ lines = {}, animations: anims = {}, sfx = {} } = packManifest);
    permitsLine = createLineFilter(packManifest);
    director.setPack(anims, renderer.hasAsset);
    director.update();
    syncWhisperTimer();
    // 切包只重新选片，不重复加醉意、播音效或重放已经结束的动作。
    if (state.mode === 'edge_peek') edgeVariant = chooseEdge(state.edgeSide);
    if (performance || director.target() === 'postDrink' && state.mode === 'idle'
        || state.mode === 'drag' || moveDirection || movePhase !== 'none' || currentAction === 'puke_return_C' || (waitingForCut && state.mode === 'idle')
        || (currentAction && /^(poke($|_[ABC]$)|pokeWarn_|headpat_|fluster_)/.test(currentAction)
          && !ownEntry(anims.actions, currentAction))) return playCurrentIdle();
    if (currentDrink) currentAction = resolveDrinkAction(anims.actions, currentDrink);
    if (started || state.mode !== 'idle') transition(state.mode, currentAction, state.edgeSide, { drink: currentDrink, initial: state.mode === 'idle' });
  }

  function stopTimers() {
    clearModeTimers();
    if (decayTimer !== null) clearIntervalFn(decayTimer);
    if (idleBehaviorTimer !== null) clearIntervalFn(idleBehaviorTimer);
    decayTimer = idleBehaviorTimer = null;
    stopFocusTimer();
  }

  function start() {
    if (started || disposed) return;
    started = true;
    if (state.mode === 'idle') {
      if (!paused && director.target() === 'listening') playCurrentIdle();
      else transition('idle', null, null, { initial: true });
    }
    if (!paused) runTimers();
  }

  function setPaused(value) {
    if (disposed || paused === value) return;
    paused = value;
    director.update();
    if (paused) {
      stopTimers();
      if (moveDirection || movePhase !== 'none' || dragPhase !== 'none') playCurrentIdle();
      shatter?.pause?.();
    } else {
      shatter?.resume?.();
      if (state.mode === 'idle' && (performance === 'listening' || director.target() === 'listening')) playCurrentIdle();
      else if (!['idle', 'sleep_start', 'sleep_loop'].includes(state.mode) || !director.flush()) scheduleMode();
      runTimers();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    director.dispose();
    ++transitionToken;
    shatter?.cancel?.();
    renderer.cancelOverlay?.();
    overlayActive = false;
    renderer.hideSideProp?.({ immediate: true });
    bus.emit('sideprop:changed', { file: null });
    stopTimers();
  }

  return {
    getState, readMotionState, getVersion: () => transitionToken, isNativeEdge: () => Boolean(edgeVariant),
    isTransitioning: () => waitingForCut || overlayActive || Boolean(shatter?.isActive?.()),
    isWaitingForCut: () => waitingForCut || Boolean(shatter?.isActive?.()),
    getMovePhase: () => movePhase, start, dispose, setPaused, setPack, setInteracting, updateConfig,
    computeStage: (score, stage = state.stage) => stageForScore(score, stage, thresholds),
    setMoveDirection, setDragState, feedDrink, handlePoke, toggleSleep, startSleep, wakeUp,
    enterFocus, toggleFocusMode, leaveFocusMode, setEdgePeek, forceStage, playOneShotAction,
    handleAgentEvent: director.agent, handleSystemEvent: director.system,
    setMusic: director.setMusic,
    setChatActive: director.setChat, dismissPending: director.dismiss, noteUser: director.touch,
  };
}
