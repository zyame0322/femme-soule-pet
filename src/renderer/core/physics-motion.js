import { createWallCrawl, visualPose } from './wall-crawl.js';
import { createBumperBounce } from './bumper-bounce.js';
import {
  batVelocity, bumperWalls, coasterTopImpact, floorImpact, overlaps, overlapX, paddleFling, petSolid,
  pushesWall, reflect, resolveContact, sleepBatVelocity, sleepFloorImpact, sleepTopImpact, supported,
} from './coaster-collision.js';

const BAT_LINES = [
  '哇啊——拿杯垫掀恶魔是想造反吗？！等我落稳了罚你三杯！',
  '呜哇！杯垫哪有拿来拍恶魔的呀，当我是摇酒壶里的冰块吗？！',
  '叮咚——这一拍算全垒打？那落地之后得你请客哦！',
];
const BAT_COOLDOWN_MS = 260;
const PUSH_HOLD_MS = 160;
const SLEEP_CARRY_MAX_SPEED = 420;
const SLEEP_DROP_VY = 180;
const SLEEP_WAKE_IMPACT_VY = 560;
const CURSOR_SAMPLE_MS = 120;
const browserFrame = cb => requestAnimationFrame(cb);
const isSleeping = state => typeof state?.mode === 'string' && state.mode.startsWith('sleep_');

// Exact critically damped step for a fixed target over dt. No frame-rate
// dependent damping or extra CSS easing on top of the simulated motion.
function springStep(spring, target, rate, dt) {
  const offset = spring.value - target;
  if (!offset && !spring.velocity) return;
  const speed = spring.velocity + rate * offset;
  const decay = Math.exp(-rate * dt);
  spring.value = target + (offset + speed * dt) * decay;
  spring.velocity = (spring.velocity - rate * speed * dt) * decay;
  if (Math.abs(spring.value - target) < 0.00005 && Math.abs(spring.velocity) < 0.002) {
    spring.value = target;
    spring.velocity = 0;
  }
}

const clampTilt = degrees => Math.max(-14, Math.min(14, degrees));
const configMode = mode => ['stay', 'follow'].includes(mode) ? mode : 'roam';

const DRAG_POINTS = 12;
const nextPoint = i => i + 1 === DRAG_POINTS ? 0 : i + 1;
const prevPoint = i => i === 0 ? DRAG_POINTS - 1 : i - 1;

function releaseVelocity({ samples, oldest, newest }, time) {
  let first, prev, last;
  for (let i = oldest; ; i = nextPoint(i)) {
    const point = samples[i];
    if (time - point.t <= 150) {
      first ??= point;
      prev = last;
      last = point;
    }
    if (i === newest) break;
  }
  if (!prev) return [0, 0];
  // Ignore a tiny final pointerup correction, then blend the whole stroke
  // with its last few frames so a deliberate flick survives a short pause.
  if (prev !== first && last.t - prev.t <= 32 && Math.hypot(last.x - prev.x, last.y - prev.y) <= 2) last = prev;
  let tail = first;
  for (let i = newest; i !== oldest; i = prevPoint(i)) {
    const point = samples[i];
    if (time - point.t <= 150 && last.t - point.t >= 24) {
      tail = point;
      break;
    }
  }
  const average = 1000 / Math.max(8, last.t - first.t);
  const terminal = 1000 / Math.max(8, last.t - tail.t);
  return [
    ((last.x - first.x) * average + (last.x - tail.x) * terminal) / 2,
    ((last.y - first.y) * average + (last.y - tail.y) * terminal) / 2,
  ];
}

/** One simulation in desktop DIP coordinates. The main process owns work areas. */
export function createPhysicsMotion({
  config, stageWrap, stateMachine, bus,
  bridge = window.petBridge,
  getActiveMediaElement = () => null,
  isMediaReady = () => true,
  onGeometry = () => {},
  isHovering = () => false,
  raf = browserFrame,
  // External clocks drive one tick per call. Browser scheduling sleeps between inputs.
  continuous = raf !== browserFrame,
  cancelRaf = id => globalThis.cancelAnimationFrame?.(id),
  now = () => performance.now(),
  random = Math.random,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let { physics: phys = {}, features = {} } = config;
  const classes = stageWrap.classList;
  let motionMode = configMode(phys.motionMode);
  let roamX = 1;
  let roamY = 0;
  let roamPhase = 'walk';
  let roamUntil = 0;
  let wasNonIdle = false;
  let wasTransitioning = false;
  let walkDir = 0;
  let confirmedBounds = { x: 0, y: 0 };
  let workArea;
  let currentDisplayId;
  let visualInsets;
  let confirmedInsets;
  let drawnPose;
  let playback;
  let crawl;
  let bumper;
  let edgePin = null;
  let crawlFrozen = false;
  let crawlTeleport = null;
  let hasCrawled = false;
  // One outstanding IPC, one coalesced successor. Only these private records
  // are recycled. The bridge and onGeometry always receive fresh snapshots.
  const ticket = { x: 0, y: 0, generation: 0, insets: null, confirmingFloor: false, reconcile: false, localContact: false };
  const queued = { kind: null };
  const contact = {
    kind: null, snapOrigin: null, edgePeek: null, platformY: undefined,
    hitLeft: false, hitRight: false, hitTop: false, hitBottom: false,
  };
  let requestedPos = null;
  let simX = 0;
  let simY = 0;
  let moveTask = null;
  let pendingMove = null;
  let lastMove = null;
  let motionGeneration = 0;
  let shortTermMemoryEpoch = 0;
  let memoryEnabled = features.shortTermMemory !== false;
  const recordingEpoch = () => memoryEnabled ? shortTermMemoryEpoch : null;
  const canRecord = epoch => epoch != null && epoch === recordingEpoch();
  let flightEpoch = null;
  let pushEpoch = null;
  let gestureId = 0;
  let gesture = null;
  let coasterSolid = null;
  let coasterSeq = -1;
  const strokes = [];
  // undefined means no pending support change. null means do not record.
  let pendingSupportEpoch;
  let onCoaster = false;
  let sleepScooped = false;
  let suspendedCeilingHold = null;
  let sweptFace = null;
  let lastPush = -Infinity, lastPushSound = -Infinity, lastBat = -Infinity, lastQuip = -Infinity;
  let pushSquash = 0;
  let quip = 0;
  let vx = 0;
  let vy = 0;
  let tossing = false;
  let dragFlight = false;
  let landed = false;
  let pendingImpactVy = null;
  let floorBounces = 0;
  let coasterBounces = 0;
  let coasterFlight = false;
  let peekRevealTimer = null;
  let started = false;
  let paused = false;
  let disposed = false;
  let rafId = null;
  let lastTick = 0;
  let loopVersion = 0;
  let frame, needsFrame = false, wakeAt = Infinity, restTimer = null;
  const tilt = { value: 0, velocity: 0 };
  const squash = { value: 0, velocity: 0 };
  let drawnTilt, drawnSquash;
  let cursor = null;
  let cursorPending = false, localCursor = false;
  let cursorGeneration = 0;
  let lastCursorQuery = -Infinity;
  let following = false;

  function drawPose(pose) {
    if (drawnPose === pose) return;
    const prev = drawnPose;
    drawnPose = pose;
    const next = pose.insets;
    if (!visualInsets || next.left !== visualInsets.left || next.right !== visualInsets.right
        || next.top !== visualInsets.top || next.bottom !== visualInsets.bottom) visualInsets = next;
    const style = stageWrap.style;
    if (prev?.shiftX !== pose.shiftX) style?.setProperty?.('--crawl-x', pose.shiftX + 'px');
    if (prev?.shiftY !== pose.shiftY) style?.setProperty?.('--crawl-y', pose.shiftY + 'px');
    if (prev?.angle !== pose.angle) style?.setProperty?.('--crawl-angle', pose.angle + 'deg');
    if (!prev || (prev.dive ?? 0) !== (pose.dive ?? 0)) style?.setProperty?.('--crawl-dive', (pose.dive ?? 0) + 'px');
  }

  function isEdgePin(behavior) {
    return behavior === 'edge-pin-any' || behavior === 'edge-pin-bottom';
  }

  function edgePinPlacement(bounds, area, pose, edge, randomize) {
    const { insets } = pose;
    const left = area.x - insets.left;
    const top = area.y - insets.top;
    const right = Math.max(left, area.x + area.width - bounds.width + insets.right);
    const bottom = Math.max(top, area.y + area.height - bounds.height + insets.bottom);
    const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
    const pickSpan = (min, max) => Math.round(min + (max - min) * (0.14 + random() * 0.72));
    if (edge === 1) return { x: left, y: randomize ? pickSpan(top, bottom) : clamp(simY, top, bottom) };
    if (edge === 2) return { x: randomize ? pickSpan(left, right) : clamp(simX, left, right), y: top };
    if (edge === 3) return { x: right, y: randomize ? pickSpan(top, bottom) : clamp(simY, top, bottom) };
    return { x: randomize ? pickSpan(left, right) : clamp(simX, left, right), y: bottom };
  }

  function syncPlayback(next) {
    wake();
    const { clip, canvas } = next;
    const ratios = clip?.visualInsets ?? canvas?.visualInsets;
    const crawling = clip?.behavior === 'wall-crawl' && stateMachine.getState().mode === 'idle';
    const bumpering = clip?.behavior === 'bumper-bounce' && stateMachine.getState().mode === 'idle';
    const pinning = isEdgePin(clip?.behavior) && stateMachine.getState().mode === 'idle';
    const previous = crawl;
    const previousBumper = bumper;
    const previousPin = edgePin;
    const wasPostDrink = Boolean(playback?.clip?.postDrink);
    const isCompanion = clip?.postDrink || stateMachine.getState().companion?.music;
    playback = next;
    if (isCompanion) {
      discardPending('roam');
      setWalkDirection(0);
      restRoam(now());
    } else if (wasPostDrink) {
      restRoam(now());
    }
    if (previous || crawling || previousBumper || bumpering || previousPin || pinning) {
      // Retire the old controller, including a drag already in flight.
      crawlFrozen = false;
      resetMotion(true);
      clearPeek();
      classes.toggle('wall-crawl', crawling || pinning);
      classes.toggle('bumper-bounce', bumpering);
      if ((crawling || bumpering || pinning) && motionMode === 'follow') bus.emit('motion:follow-cancelled');
    }
    if (clip?.nativeEdge) {
      clearPeek();
      classes.add('peek-' + stateMachine.getState().edgeSide);
    }
    if (walkDir && next.moveDirection === 0 && (!next.movePhase || next.movePhase === 'none')) setWalkDirection(0);
    const oldBottom = visualInsets?.bottom ?? 0;
    const oldPet = body();
    const onFloor = workArea && oldPet.y + oldPet.height === workArea.y + workArea.height;
    const riding = ((!tossing || landed) && supported(oldPet, coasterSolid))
      || ((onCoaster || sleepScooped) && ceilingSupport(oldPet, coasterSolid));
    crawl = crawling ? createWallCrawl(confirmedBounds, ratios, clip.baselineRatio, previous?.getPose().angle) : null;
    bumper = bumpering ? createBumperBounce({ random }) : null;
    let pinMoved = false;
    if (pinning) {
      const returnPos = previousPin?.returnPos ?? { x: simX, y: simY };
      const anyEdge = clip.behavior === 'edge-pin-any';
      const edge = anyEdge ? Math.floor(random() * 4) % 4 : 0;
      const angle = edge * 90;
      const pose = visualPose(confirmedBounds, ratios, angle, clip.baselineRatio ?? 1.0);
      edgePin = { edge, angle, returnPos };
      drawPose(pose);
      if (workArea) {
        const dest = edgePinPlacement(confirmedBounds, workArea, pose, edge, anyEdge);
        simX = dest.x;
        simY = dest.y;
        pinMoved = true;
      }
    } else {
      edgePin = null;
      if (crawl) {
        drawPose(crawl.getPose());
        if (workArea) crawl.attach(simX, simY, workArea, !hasCrawled);
        hasCrawled = true;
      } else if (ratios || clip?.baselineRatio !== undefined) {
        drawPose(visualPose(confirmedBounds, ratios, 0, clip?.baselineRatio));
      } else if (visualInsets) {
        // A legacy pack uses the entire window, including any portrait band.
        drawPose({ angle: 0, shiftX: 0, shiftY: 0, insets: { top: 0, right: 0, bottom: 0, left: 0 } });
      }
      if (previousPin && !crawl && !bumper && workArea) {
        // 退出四边/底边贴壁变身时恢复到变身前的原地位置，经云团平滑回到桌面
        const ins = visualInsets ?? { top: 0, right: 0, bottom: 0, left: 0 };
        const minX = workArea.x - ins.left;
        const maxX = Math.max(minX, workArea.x + workArea.width - confirmedBounds.width + ins.right);
        const minY = workArea.y - ins.top;
        const maxY = Math.max(minY, workArea.y + workArea.height - confirmedBounds.height + ins.bottom);
        simX = Math.max(minX, Math.min(maxX, previousPin.returnPos.x));
        simY = Math.max(minY, Math.min(maxY, previousPin.returnPos.y));
        pinMoved = true;
      } else if (!crawl && !bumper && workArea && !gesture) {
        if (riding) alignOnCoaster(coasterSolid);
        else if (coasterFlight || ((!tossing || landed) && onFloor)) simY += (visualInsets?.bottom ?? 0) - oldBottom;
      }
      // A wider walk-stop or airborne clip must clear the contact face.
      // A narrower clip must never pull the window back into the paddle.
      if (coasterSolid && workArea && (coasterFlight || now() - lastPush < PUSH_HOLD_MS)) {
        const pet = body();
        if (oldPet.x === coasterSolid.x + coasterSolid.width) simX += Math.max(0, oldPet.x - pet.x);
        if (oldPet.x + oldPet.width === coasterSolid.x) simX += Math.min(0, oldPet.x + oldPet.width - pet.x - pet.width);
        const left = workArea.x - (visualInsets?.left ?? 0);
        simX = Math.max(left, Math.min(simX, left + workArea.width - pet.width));
      }
    }
    onGeometry(confirmedBounds, workArea, visualInsets);
    if (!paused && (visualInsets !== confirmedInsets || pinMoved)) requestMove(crawl ? 'wall-crawl' : 'insets');
  }

  function prealignEdge({ clip, canvas } = {}) {
    if (disposed || paused || crawl || bumper || edgePin || gesture || tossing) return;
    const ratios = clip?.visualInsets ?? canvas?.visualInsets;
    if (!ratios) return;
    wake();
    drawPose(visualPose(confirmedBounds, ratios, 0, clip?.baselineRatio));
    onGeometry(confirmedBounds, workArea, visualInsets);
    if (visualInsets !== confirmedInsets) requestMove('insets');
  }

  const unsubscribeCompanion = bus.on?.('companion:changed', wake);
  const unsubscribeClip = bus.on?.('clip:changed', syncPlayback);
  const unsubscribePrealign = bus.on?.('edge:prealign', prealignEdge);

  function drawSprings() {
    const angle = Math.round(clampTilt(tilt.value) * 1000) / 1000;
    const stretch = Math.round(squash.value * 10000);
    if (drawnTilt !== angle) {
      stageWrap.style?.setProperty?.('--pet-tilt-deg', angle + 'deg');
      drawnTilt = angle;
    }
    if (drawnSquash !== stretch) {
      stageWrap.style?.setProperty?.('--pet-scale-x', String((10000 + stretch) / 10000));
      stageWrap.style?.setProperty?.('--pet-scale-y', String((10000 - stretch) / 10000));
      drawnSquash = stretch;
    }
  }

  function resetSprings() {
    tilt.value = tilt.velocity = squash.value = squash.velocity = 0;
    drawSprings();
  }

  function discardPending(kind) {
    if (pendingMove?.kind !== kind) return;
    pendingMove = null;
    simX = requestedPos?.x ?? confirmedBounds.x;
    simY = requestedPos?.y ?? confirmedBounds.y;
  }

  function resetFollow() {
    cursorGeneration++;
    localCursor = false;
    cursor = null;
    following = false;
    lastCursorQuery = -Infinity;
    discardPending('follow');
  }

  function updateFollowPointer(x, y) {
    if (crawl || bumper || edgePin || !features.roaming || motionMode !== 'follow' || gesture || tossing || paused) return;
    wake();
    // A pointer event can arrive between native samples. Drop any queued
    // move and invalidate older IPC replies before using its coordinates,
    // while preserving the active `following` latch so minor pointer motion
    // inside the 96-130 DIP approach band does not abruptly stall and judder.
    cursorGeneration++;
    lastCursorQuery = now();
    discardPending('follow');
    cursor = { x, y };
    localCursor = true;
  }

  function setWalkDirection(dir, options) {
    if (dir === walkDir) return;
    walkDir = dir;
    if (stateMachine.setMoveDirection?.(dir, options) === false) walkDir = 0;
    classes.toggle('walk-left', walkDir < 0);
    classes.toggle('walk-right', walkDir > 0);
  }

  function roamRange(min, max, fallbackMin, fallbackSpan) {
    if (Number.isFinite(min) && min >= 0) {
      const span = Number.isFinite(max) && max >= min ? max - min : 0;
      return min + random() * span;
    }
    return fallbackMin + random() * fallbackSpan;
  }

  function restRoam(time, placed = false) {
    if (motionMode !== 'roam' || phys.roamStyle !== 'free2d') return;
    discardPending('roam');
    roamPhase = 'pause';
    roamUntil = time + (placed
      ? roamRange(phys.roamPauseMinMs, phys.roamPauseMaxMs, 4000, 4000)
      : roamRange(phys.roamPauseMinMs, phys.roamPauseMaxMs, 3000, 4500));
    setWalkDirection(0);
  }

  function startEase() {
    if (!isMediaReady()) return 0;
    const media = getActiveMediaElement?.();
    const { currentTime, duration } = media ?? {};
    if (Number.isFinite(currentTime) && Number.isFinite(duration) && duration > 0) {
      const p = Math.max(0, Math.min(1, currentTime / duration));
      // Stay planted during the opening body pivot, then accelerate smoothly into the stride.
      if (p <= 0.32) return 0;
      if (p >= 0.82) return 1;
      const t = (p - 0.32) / (0.82 - 0.32);
      return t * t * (3 - 2 * t);
    }
    return 0.45;
  }

  function stageWalkFactor(stage, free = false) {
    if (stage === 'C') return free ? 0.5 : 0.45;
    if (stage === 'B') return 0.85;
    return 1;
  }

  function stepRoam(time, dt, stage) {
    // Callers without a style retain the continuous horizontal walk.
    const free = phys.roamStyle === 'free2d';
    if (free && time >= roamUntil) {
      if (roamPhase === 'walk') restRoam(time);
      else {
        const angle = random() * 2 * Math.PI;
        roamX = Math.cos(angle);
        roamY = Math.sin(angle);
        if (Number.isFinite(phys.roamPauseMinMs) && Math.abs(roamX) < 0.45) {
          const sx = roamX < 0 ? -1 : 1;
          const sy = roamY < 0 ? -1 : 1;
          roamX = sx * 0.65;
          roamY = sy * Math.sqrt(1 - 0.65 * 0.65);
        }
        roamPhase = 'walk';
        roamUntil = time + roamRange(phys.roamWalkMinMs, phys.roamWalkMaxMs, 1800, 2700);
      }
    }
    if (free && roamPhase === 'pause') {
      setWalkDirection(0);
      return null;
    }
    const targetDir = Math.sign(roamX) || 1;
    setWalkDirection(targetDir);
    if (stateMachine.isWaitingForCut?.()) return null;
    const phase = stateMachine.getMovePhase?.() ?? 'none';
    if (phase === 'stop') return null;
    const ease = phase === 'start' ? startEase() : 1;
    if (ease <= 0) return null;
    const speed = (phys.walkSpeedPxPerSec ?? 72) * stageWalkFactor(stage, free) * ease;
    simX += roamX * speed * dt;
    simY += roamY * speed * dt;
    return roamX * speed;
  }

  function clearPeek() {
    if (peekRevealTimer !== null) clearTimeoutFn(peekRevealTimer);
    peekRevealTimer = null;
    classes.remove('peek-left', 'peek-right');
  }

  const unsubscribe = bus.on?.('state:changed', ({ mode, chat }) => {
    wake();
    if (chat || (mode !== 'idle' && mode !== 'drag' && !mode.startsWith('sleep_'))) {
      strokes.length = 0;
      // An explicit focus command can arrive during a flight. Retire
      // the throw without asking the state machine to replace the new clip.
      if (tossing) resetMotion();
    }
    const nonIdleNow = mode !== 'idle';
    if (wasNonIdle && !nonIdleNow) restRoam(now());
    wasNonIdle = nonIdleNow;
    if (mode === 'edge_peek') resetSprings();
    else clearPeek();
    if (mode !== 'idle') {
      discardPending('roam');
      discardPending('bumper-bounce');
      resetFollow();
      setWalkDirection(0);
    }
  });

  function finishGesture() {
    if (gesture && !gesture.releasing) stateMachine.setInteracting?.(false);
    gesture = null;
  }

  function resetMotion(keepPress = false) {
    motionGeneration++;
    crawlTeleport = null;
    pendingImpactVy = null;
    strokes.length = 0;
    // A pause can interrupt a fall before gravity takes over again.
    if (tossing && !landed) pendingSupportEpoch = mergeSupportEpoch(flightEpoch);
    lastPush = -Infinity;
    sweptFace = null;
    resetFollow();
    resetSprings();
    if (keepPress && gesture) gesture.clickOnly = true;
    else finishGesture();
    pendingMove = lastMove = null;
    vx = vy = 0;
    tossing = dragFlight = false;
    landed = false;
    floorBounces = coasterBounces = 0;
    coasterFlight = false;
    simX = confirmedBounds.x;
    simY = confirmedBounds.y;
    setWalkDirection(0);
  }

  function cancelDrag() {
    wake();
    if (crawl) return finishGesture();
    // A cancelled gesture can still have moved the native window. Its reply
    // may update the origin, but must never trigger docking or a throw.
    if (requestedPos && requestedPos.generation === motionGeneration) requestedPos.reconcile = true;
    resetMotion();
    stateMachine.setDragState?.('none');
  }

  function reconcilePosition(bounds, origin = confirmedBounds) {
    const dx = bounds.x - origin.x;
    const dy = bounds.y - origin.y;
    confirmedBounds = { ...bounds };
    // A new press or a queued move may already be relative to the old origin.
    simX += dx;
    simY += dy;
    if (gesture) {
      gesture.winX += dx;
      gesture.winY += dy;
    }
  }

  // Used for bootstrap and external repositioning (tray reset / display changes).
  // Display selection is always performed by the main process, even during drags.
  function initGeometry(bounds, displays = [], displayId) {
    if (!bounds || disposed) return;
    wake();
    const hold = suspendedCeilingHold
      ?? (onCoaster && workArea && Math.abs(body().y - workArea.y) <= 1 ? { top: visualInsets?.top ?? 0 } : null);
    onCoaster = sleepScooped = false;
    if (requestedPos) requestedPos.reconcile = false;
    confirmedBounds = { ...bounds };
    const cx = bounds.x + (bounds.width + (visualInsets?.left ?? 0) - (visualInsets?.right ?? 0)) / 2;
    const cy = bounds.y + (bounds.height + (visualInsets?.top ?? 0) - (visualInsets?.bottom ?? 0)) / 2;
    const display = displays.find(d => d.id === displayId)
      ?? displays.find(({ workArea: a }) => cx >= a.x && cx < a.x + a.width && cy >= a.y && cy < a.y + a.height)
      ?? displays[0];
    currentDisplayId = display?.id;
    workArea = display?.workArea;
    const preTopPinned = Boolean(workArea
      && (Math.abs(bounds.y + (visualInsets?.top ?? 0) - workArea.y) <= 1
        || (hold && Math.abs(bounds.y + hold.top - workArea.y) <= 1)));
    resetMotion();
    stateMachine.setDragState?.('none');
    restRoam(now());
    clearPeek();
    if (playback) syncPlayback(playback);
    const keepCeiling = Boolean(hold && preTopPinned);
    if (keepCeiling && workArea && Math.abs(body().y - workArea.y) > 1) {
      // 着陆中途隐藏切回待机可能改变顶部留白，先重新对齐天花板顶边。
      simY = workArea.y - (visualInsets?.top ?? 0);
    }
    const pet = body();
    if (isSleeping(eventFlags())) {
      onCoaster = sleepSupported(pet, coasterSolid);
      suspendedCeilingHold = null;
    } else if (coasterSolid && (supported(pet, coasterSolid)
        || (keepCeiling && ceilingSupport(pet, coasterSolid)))) {
      alignOnCoaster(coasterSolid);
      suspendedCeilingHold = null;
    } else {
      suspendedCeilingHold = keepCeiling && !coasterSolid ? { top: visualInsets?.top ?? 0 } : null;
    }
    if (!paused && Math.round(simY) !== confirmedBounds.y) requestMove('insets');
    if (stateMachine.getState().mode === 'edge_peek') stateMachine.setEdgePeek(null);
  }

  function applyMotionMode(mode) {
    wake();
    // Pausing or synchronizing geometry only resets the simulation sample.
    // Leaving follow mode also restores normal hit testing.
    const leavingFollow = motionMode === 'follow' && (!features.roaming || mode !== 'follow');
    motionMode = mode;
    discardPending('roam');
    resetFollow();
    restRoam(now());
    if (leavingFollow) bus.emit('motion:follow-cancelled');
  }

  function setMotionMode(mode) {
    if (!['stay', 'roam', 'follow'].includes(mode)) return;
    applyMotionMode(mode);
    setWalkDirection(0);
    bus.emit('bubble:show', {
      text: {
        roam: '那我自己在万魔殿里溜达咯，走直线不选方向那种～',
        stay: '好吧，我就乖乖坐在这儿守着吧台，哪儿也不去。',
        follow: '嘻嘻，那我就轻轻跟着你咯，可别嫌恶魔太黏人呀。',
      }[mode],
    });
  }

  function updateConfig(next) {
    if (disposed) return;
    wake();
    const previousMode = phys.motionMode;
    const styleChanged = phys.roamStyle !== next.physics?.roamStyle;
    const wasRoaming = features.roaming;
    config = next;
    ({ physics: phys = {}, features = {} } = next);
    if (memoryEnabled !== (features.shortTermMemory !== false)) {
      memoryEnabled = features.shortTermMemory !== false;
      shortTermMemoryEpoch++;
    }
    // Preserve temporary choices from the tray on unrelated saves.
    const mode = phys.motionMode === previousMode ? motionMode : configMode(phys.motionMode);
    if (styleChanged) {
      roamX = 1;
      roamY = 0;
    }
    if (wasRoaming !== features.roaming || mode !== motionMode
        || (mode === 'roam' && styleChanged)) applyMotionMode(mode);
    if (!features.dragAndToss && (gesture || dragFlight)) cancelDrag();
    if (!features.roaming || motionMode === 'stay') setWalkDirection(0);
    if (!features.edgePeek) {
      clearPeek();
      if (stateMachine.getState().mode === 'edge_peek') stateMachine.setEdgePeek(null);
    }
  }

  function floorY() {
    return workArea.y + workArea.height - confirmedBounds.height + (visualInsets?.bottom ?? 0);
  }

  function applyCollision(result, kind, reqX, reqY, sameDisplay) {
    const { bounds, clampedX, clampedY, hitLeft, hitRight, hitTop, hitBottom } = result;
    if (kind === 'push') {
      // The paddle supplies absolute contacts, including the last one before
      // a pause. Keep their DIP coordinates through an OS rounding step.
      if (Math.abs(bounds.x - reqX) > 1) simX = bounds.x;
      if (Math.abs(bounds.y - reqY) > 1) simY = bounds.y;
      return;
    }
    if (kind === 'follow') {
      // The cursor supplies a new direction each frame. Never bounce off an
      // unreachable point or turn away from a passable display seam.
      // On Windows 125%/150% DPI scaling, setBounds can round odd DIP values by ±1px;
      // only discard subpixel sim progress when actually clamped against a real screen
      // edge or shifted by >= 2 DIP, preventing low-speed 1px stall/judder.
      const realClampX = clampedX && (hitLeft || hitRight || Math.abs(bounds.x - reqX) >= 2);
      const realClampY = clampedY && (hitTop || hitBottom || Math.abs(bounds.y - reqY) >= 2);
      if (realClampX) simX = bounds.x;
      if (realClampY) simY = bounds.y;
      return;
    }
    if (kind === 'bumper-bounce') {
      if (!bumper || !(clampedX || clampedY || hitLeft || hitRight || hitTop || hitBottom)) return;
      const impact = bumper.collide(result);
      if (impact.snapX !== null) simX = impact.snapX;
      if (impact.snapY !== null) simY = impact.snapY;
      if (impact.hit) {
        if (impact.corner) {
          squash.value = 0.24;
          tilt.value = impact.hitLeft ? 12 : -12;
        } else if (impact.vertical) {
          squash.value = 0.22;
        } else if (impact.wall) {
          squash.value = -0.20;
          tilt.value = impact.hitLeft ? 11 : -11;
        }
        squash.velocity = 0;
        tilt.velocity = 0;
        drawSprings();
        bus.emit('motion:bumper-hit', impact);
      }
      return;
    }
    const dirX = kind === 'roam' ? roamX : vx;
    const dirY = kind === 'roam' ? roamY : vy;
    // Contact counts only when approaching the wall, never when moving away.
    const wall = (dirX < 0 && hitLeft) || (dirX > 0 && hitRight);
    const vertical = (dirY < 0 && hitTop) || (dirY > 0 && hitBottom);
    // The HWND may be one DIP behind the requested integer on either axis.
    // Never feed that quantization back into a newer airborne simulation step.
    const roundingX = kind === 'toss' && sameDisplay && !result.snapOrigin && !hitLeft && !hitRight;
    const roundingY = kind === 'toss' && sameDisplay && !result.snapOrigin && !hitTop && !hitBottom;
    if (wall || (clampedX && (!roundingX || Math.abs(bounds.x - reqX) > 1))) simX = bounds.x;
    if (vertical || (clampedY && (!roundingY || Math.abs(bounds.y - reqY) > 1))) simY = bounds.y;
    if (workArea && hitBottom && dirY >= 0 && !onCoaster) {
      const floor = floorY();
      if (Math.abs(bounds.y - floor) <= 1) simY = floor;
    }

    if (kind === 'roam') {
      if (wall) roamX *= -1;
      if (vertical) roamY *= -1;
      if (walkDir) setWalkDirection(Math.sign(roamX));
      return;
    }
    const sleeping = isSleeping(eventFlags());
    const damping = sleeping ? 0.35 : (phys.bounceDamping ?? 0.76);
    if (wall) {
      const impactVx = Math.abs(vx);
      vx *= -damping;
      if (impactVx >= 120) bus.emit('motion:bounce', { source: 'wall', sleeping });
      if (landed && Math.abs(vx) < 28) return settle();
    }
    if (vertical && !landed) {
      if (vy > 0) touchDown(false, sleeping);
      else {
        const impactVy = Math.abs(vy);
        vy *= -damping;
        if (impactVy >= 120) bus.emit('motion:bounce', { source: 'ceiling', sleeping });
      }
    }
  }

  function settle() {
    tossing = dragFlight = landed = false;
    pendingImpactVy = null;
    vx = vy = floorBounces = coasterBounces = 0;
    coasterFlight = false;
    if (pendingMove?.kind === 'toss') pendingMove = null;
    restRoam(now());
    bus.emit('motion:settled');
  }

  function touchDown(platform, sleeping, stroke = null) {
    const impactVy = platform ? vy : pendingImpactVy ?? vy;
    pendingImpactVy = null;
    const wokeFromDrop = sleeping && impactVy >= SLEEP_WAKE_IMPACT_VY;
    const impact = sleeping
      ? (platform ? sleepTopImpact(vx, vy, coasterBounces, phys) : sleepFloorImpact(vx, impactVy, floorBounces, phys))
      : (platform ? coasterTopImpact(vx, vy, coasterBounces, phys) : floorImpact(vx, impactVy, floorBounces, phys));
    vx = impact.vx;
    vy = impact.vy;
    // Combine both impulses before committing a bounce or a landing.
    if (stroke) {
      const limit = sleeping ? 360 : 1200;
      vx = Math.max(-limit, Math.min(limit, vx + stroke.vx * (sleeping ? 0.15 : 0.25)));
      if (stroke.vy < -280) vy = Math.max(-limit, vy + stroke.vy * (sleeping ? 0.22 : 0.45));
    }
    onCoaster = platform && vy === 0;
    if (impact.squash) {
      squash.value = impact.squash;
      squash.velocity = 0;
      drawSprings();
    }
    coasterFlight = platform && vy < 0;
    if (!platform && impactVy >= (sleeping ? 140 : 90)) {
      bus.emit(vy < 0 ? 'motion:bounce' : 'motion:land', { source: 'floor', sleeping, impactVy });
    }
    if (wokeFromDrop) stateMachine.wakeUp?.({ reason: 'sleep_drop_wake', record: canRecord(flightEpoch) });
    if (vy) {
      if (platform) coasterBounces++;
      else floorBounces++;
      return;
    }
    landed = true;
    floorBounces = coasterBounces = 0;
    if (!sleeping && platform) recordCoaster('coaster_ride', flightEpoch);
    if (!sleeping && !wokeFromDrop) stateMachine.setDragState?.('land');
    if (Math.abs(vx) < 28) settle();
  }

  // Keep a single IPC in flight. Re-read the newest floating point position
  // after each reply, so a late collision also corrects the queued frame.
  async function drainMoves() {
    // A geometry callback may already have started a successor. Leave its
    // queue and ticket to that drain, even when another sample joined it.
    while (pendingMove && !requestedPos && !disposed && !paused) {
      // Capture the ticket with this move, never with an earlier crawl frame
      // still waiting for the native window to reply.
      const { kind, teleport } = pendingMove;
      pendingMove = null;
      const x = Math.round(simX);
      const y = Math.round(simY);
      const insets = visualInsets;
      ticket.x = x;
      ticket.y = y;
      ticket.generation = motionGeneration;
      ticket.insets = insets;
      ticket.confirmingFloor = kind === 'toss' && pendingImpactVy !== null;
      ticket.reconcile = ticket.localContact = false;
      requestedPos = ticket;
      let result;
      try {
        if (kind === 'follow') bus.emit('motion:following', cursor);
        if (kind === 'insets' && bridge.setVisualInsets && x === confirmedBounds.x && y === confirmedBounds.y) {
          result = await bridge.setVisualInsets(insets);
        } else {
          const target = kind === 'insets' ? { x, y } : { x, y, kind };
          if (insets) target.insets = insets;
          result = await bridge.moveWindow(target);
        }
      } catch {
        result = null; // Window may have been destroyed while awaiting IPC.
      }
      acceptMove(kind, teleport, result);
    }
  }

  function acceptMove(kind, teleport, result) {
    const { generation, insets, confirmingFloor, reconcile, localContact, x: reqX, y: reqY } = requestedPos;
    requestedPos = null;
    const currentTeleport = teleport && teleport === crawlTeleport;
    if (currentTeleport) crawlTeleport = null;
    if (disposed) return;
    if (generation !== motionGeneration) {
      if (reconcile && result?.ok !== false && result?.bounds) {
        reconcilePosition(result.bounds);
        wake();
      }
      return;
    }
    if (result?.ok === false || !result?.bounds) {
      if (confirmingFloor) pendingImpactVy = null;
      lastMove = null;
      if (!pendingMove && !localContact) {
        simX = confirmedBounds.x;
        simY = confirmedBounds.y;
      }
      // A rejected inset change is not a stable position. Retry on the
      // next frame just as a continuously stepped simulation would.
      if (visualInsets !== confirmedInsets) wake();
      return;
    }
    contact.kind = kind;
    contact.snapOrigin = result.snapOrigin;
    contact.edgePeek = result.edgePeek;
    contact.platformY = result.platformY;
    contact.hitLeft = result.hitLeft;
    contact.hitRight = result.hitRight;
    contact.hitTop = result.hitTop;
    contact.hitBottom = result.hitBottom;
    lastMove = contact;
    confirmedInsets = insets;
    const sameDisplay = result.displayId == null || result.displayId === currentDisplayId;
    currentDisplayId = result.displayId ?? currentDisplayId;
    workArea = result.workArea ?? workArea;
    // Shift both the grab origin and any queued pointer delta by just
    // the DPI step. Ordinary edge clamps keep the original grab offset.
    if (kind === 'drag' && result.snapOrigin) reconcilePosition(result.bounds, result.snapOrigin);
    else confirmedBounds = { ...confirmedBounds, ...result.bounds };
    onGeometry(confirmedBounds, workArea, confirmedInsets);
    if (currentTeleport && !paused && crawl
        && stateMachine.getState().mode === 'idle' && teleport.epoch === shortTermMemoryEpoch) {
      teleport.onConfirmed?.();
    }
    // At 150% DPI Windows may map an odd DIP to an adjacent position.
    // Keep the logical support height while reporting the real HWND to UI.
    if (onCoaster && !result.snapOrigin && !result.hitTop && !result.hitBottom
        && Math.abs(reqY - confirmedBounds.y) === 1) {
      lastMove.platformY = reqY;
      result = { ...result, clampedY: false };
    }
    if (kind === 'drag' || kind === 'insets') {
      // Preserve newer pointer coordinates queued during this IPC.
      if (!pendingMove && !requestedPos && !localContact) {
        simX = confirmedBounds.x;
        simY = lastMove.platformY ?? confirmedBounds.y;
        if (kind === 'insets' && workArea && result.hitBottom && Math.abs(simY - floorY()) <= 1) simY = floorY();
      }
    } else {
      // Still acknowledge the native position during sustained sliding.
      // Only the collision response of a superseded step is obsolete.
      if (kind !== 'wall-crawl' && !localContact && !(kind === 'push' && pendingMove)) {
        applyCollision(result, kind, reqX, reqY, sameDisplay);
      }
      if (kind !== 'follow') bus.emit('motion:moved');
    }
    if (confirmingFloor && !result.hitBottom) pendingImpactVy = null;
    if (pendingMove && !requestedPos && pendingImpactVy === null && sameTarget(confirmedBounds)) pendingMove = null;
    // A late acknowledgement may change support or release an edge clamp.
    if (rafId === null) wake();
  }

  function sameTarget(pos) {
    const insets = pos === confirmedBounds ? confirmedInsets : pos.insets;
    const y = pos === confirmedBounds && onCoaster ? lastMove?.platformY ?? pos.y : pos.y;
    return visualInsets === insets && Math.round(simX) === pos.x && Math.round(simY) === y;
  }

  function requestMove(kind, teleport = null) {
    if (kind === 'insets' && (coasterFlight || now() - lastPush < PUSH_HOLD_MS)) kind = 'push';
    const duplicate = requestedPos
      ? requestedPos.generation === motionGeneration && sameTarget(requestedPos)
      : sameTarget(confirmedBounds);
    // Even a throw starting on the floor needs one native confirmation.
    const needFloor = kind === 'toss' && pendingImpactVy !== null && !requestedPos?.confirmingFloor;
    queued.kind = kind;
    pendingMove = duplicate && !needFloor ? null : teleport ? { kind, teleport } : queued;
    if (pendingMove && !requestedPos) moveTask = drainMoves();
    return moveTask;
  }

  function beginDrag(screenX, screenY) {
    if (paused || disposed) return false;
    wake();
    // Return from a music cameo before capturing the gesture's window origin.
    if (edgePin && stateMachine.getState().performance === 'music_egg') stateMachine.setInteracting?.(true);
    // A press on a wall must preserve the current turn and fractional position.
    if (!crawl && !edgePin) {
      const interrupted = tossing || gesture?.releasing;
      resetMotion();
      if (interrupted) stateMachine.setDragState?.('none');
    }
    gesture = {
      id: ++gestureId, x: screenX, y: screenY, winX: confirmedBounds.x, winY: confirmedBounds.y,
      clickOnly: Boolean(crawl || edgePin),
      samples: [{ x: screenX, y: screenY, t: now() }], oldest: 0, newest: 0,
      moved: false, releasing: false,
    };
    stateMachine.setInteracting?.(true);
    return true;
  }

  function updateDrag(screenX, screenY) {
    if (!gesture || gesture.clickOnly || gesture.releasing || !features.dragAndToss) return;
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) return;
    const { samples, newest } = gesture;
    const last = samples[newest];
    if (screenX === last.x && screenY === last.y) return;
    const dx = screenX - gesture.x;
    const dy = screenY - gesture.y;
    if (!gesture.moved) {
      if (Math.hypot(dx, dy) <= 4) return;
      gesture.moved = true;
      onCoaster = false;
      clearPeek();
      if (!bumper) stateMachine.setDragState?.('lift');
      if (stateMachine.getState().mode === 'edge_peek') stateMachine.setEdgePeek(null);
      bus.emit('interaction:recorded', { kind: 'drag_lift' });
    }
    const t = now();
    const dt = Math.max(8, t - last.t) / 1000;
    vx = (screenX - last.x) / dt;
    vy = (screenY - last.y) / dt;
    // Coalesce dense mouse reports without dropping the newest position.
    // The 12-point ring belongs to this press. Read the previous point
    // before reusing its slot, even for reports with the same timestamp.
    const replace = newest !== gesture.oldest && last.t - samples[prevPoint(newest)].t < 8;
    let index = newest;
    if (!replace) {
      index = nextPoint(newest);
      if (index === gesture.oldest) gesture.oldest = nextPoint(index);
      gesture.newest = index;
    }
    const point = samples[index] ??= { x: 0, y: 0, t: 0 };
    point.x = screenX;
    point.y = screenY;
    point.t = t;
    while (t - samples[gesture.oldest].t > 160) gesture.oldest = nextPoint(gesture.oldest);
    simX = gesture.winX + dx;
    simY = gesture.winY + dy;
    return requestMove('drag');
  }

  async function endDrag() {
    const drag = gesture;
    if (!drag || drag.releasing) return true;
    if (drag.clickOnly || !drag.moved) {
      finishGesture();
      return drag.moved;
    }
    drag.releasing = true;
    stateMachine.setInteracting?.(false);
    const version = stateMachine.getVersion?.();
    [vx, vy] = releaseVelocity(drag, now());
    const releaseEpoch = recordingEpoch();
    await moveTask;
    if (gesture?.id !== drag.id) return true;
    const canRelease = () => lastMove && !crawl && !drag.clickOnly
      && version === stateMachine.getVersion?.() && !protectedMode();
    const speed = Math.hypot(vx, vy);
    finishGesture();
    if (!canRelease()) {
      vx = vy = 0;
      stateMachine.setDragState?.('none');
      return true;
    }
    if (bumper) {
      bumper.fling(vx, vy);
      vx = vy = 0;
      squash.value = -0.14;
      squash.velocity = 0;
      drawSprings();
      return true;
    }
    const side = lastMove?.edgePeek?.side;
    const record = releaseEpoch === shortTermMemoryEpoch;
    if (features.edgePeek && side && speed < 350) {
      stateMachine.setEdgePeek(side, { record });
      stateMachine.setDragState?.('none');
      if (stateMachine.getState().mode === 'edge_peek' && !stateMachine.isNativeEdge?.()) classes.add('peek-' + side);
    } else if (speed >= 180) {
      if (record) bus.emit('interaction:recorded', { kind: 'tossed' });
      launch(vx, vy, 'drag', releaseEpoch);
    } else {
      const pet = body();
      const horizontal = phys.roamStyle !== 'free2d';
      const platform = horizontal && supported(pet, coasterSolid, 2)
        && (!workArea || coasterSolid.y - pet.height >= workArea.y);
      if (platform) {
        simY += coasterSolid.y - (pet.y + pet.height);
        onCoaster = true;
        if (record) bus.emit('interaction:recorded', { kind: 'coaster_ride' });
      } else if (horizontal && !lastMove.hitBottom && (motionMode === 'roam'
          || (coasterSolid && pet.y + pet.height < coasterSolid.y && overlapX(pet, coasterSolid)))) {
        launch(0, 0, 'drag', releaseEpoch);
        return true;
      }
      vx = vy = 0;
      // 原地轻放：叠一拍柔和 Q 弹压扁回弹并收敛倾角，消除拎起切回站姿的突兀感。
      squash.value = 0.095;
      squash.velocity = 0;
      tilt.value *= 0.35;
      drawSprings();
      bus.emit('motion:land', { source: platform ? 'coaster' : 'place', soft: true });
      stateMachine.setDragState?.('none');
      if (platform) requestMove('insets');
      restRoam(now(), true);
    }
    return true;
  }

  function protectedMode(mode = stateMachine.getState().mode) {
    return mode === 'focused' || mode.startsWith('sleep_');
  }

  function launch(speedX, speedY, source, epoch = recordingEpoch()) {
    // Gravity continues the interrupted flight or support loss. A new throw
    // or bat has its own input epoch, independent of the previous support.
    if (source === 'gravity') {
      flightEpoch = mergeSupportEpoch(epoch);
      pendingSupportEpoch = undefined;
    } else flightEpoch = epoch;
    onCoaster = sleepScooped = false;
    pendingImpactVy = null;
    lastPush = -Infinity;
    // Keep the latest local contact point through the synchronous drag cut.
    if (pendingMove?.kind === 'roam' || pendingMove?.kind === 'follow') pendingMove = null;
    vx = Math.max(-1800, Math.min(1800, speedX));
    vy = Math.max(-1800, Math.min(1800, speedY));
    tossing = true;
    landed = false;
    floorBounces = coasterBounces = 0;
    dragFlight = source === 'drag';
    coasterFlight = source === 'bat';
    if (!isSleeping(eventFlags())) stateMachine.setDragState?.('fall', { vx, vy });
  }

  function triggerSlingshot() {
    if (!gesture?.moved || gesture.clickOnly || gesture.releasing || !features.rightClickSlingshot || protectedMode()) return false;
    // Carry the latest simulation position and velocity into the launch.
    // No pending or in-flight drag may rewind the first airborne frame.
    motionGeneration++;
    pendingMove = lastMove = null;
    finishGesture();
    if (bumper) {
      bumper.fling((vx || 600) * -1.35, -360);
      vx = vy = 0;
      squash.value = -0.20;
      squash.velocity = 0;
      drawSprings();
    } else {
      launch((vx || 600) * -1.35, -900, 'drag');
    }
    bus.emit('motion:slingshot');
    bus.emit('interaction:recorded', { kind: 'slingshot' });
    bus.emit('bubble:show', { text: '咻——拿弹弓把恶魔往地狱发射啦！落点可不归我管哦！' });
    return true;
  }

  function revealFromEdgePeek() {
    const { mode, edgeSide } = stateMachine.getState();
    if (paused || disposed || mode !== 'edge_peek') return false;
    clearPeek();
    if (stateMachine.isNativeEdge?.() || playback?.clip?.nativeEdge) {
      stateMachine.setEdgePeek(null);
      return true;
    }
    const romance = config.persona?.romanceAllowed !== false;
    const line = romance
      ? '我只探出来一点点……至于有多想看你，那可不止一点点哦。'
      : '这里也算吧台边吧？我就坐一小会儿。';
    bus.emit('bubble:show', { text: line, romance });
    peekRevealTimer = setTimeoutFn(() => {
      peekRevealTimer = null;
      const state = stateMachine.getState();
      if (!disposed && !paused && state.mode === 'edge_peek' && state.edgeSide === edgeSide) {
        classes.add('peek-' + edgeSide);
      }
    }, phys.edgePeekRevealMs ?? 5000);
    return true;
  }

  async function sampleCursor(time) {
    const version = cursorGeneration;
    lastCursorQuery = time;
    cursorPending = true;
    try {
      const point = (await bridge.getCursorAndDisplays())?.cursor;
      if (version !== cursorGeneration) return;
      localCursor = false;
      cursor = Number.isFinite(point?.x) && Number.isFinite(point?.y) ? point : null;
    } catch {
      if (version === cursorGeneration) cursor = null;
    } finally {
      cursorPending = false;
      if (rafId === null && motionMode === 'follow' && features.roaming) wake();
    }
  }

  function stepFollow(time, dt, stage) {
    if (time - lastCursorQuery > 2 * CURSOR_SAMPLE_MS) cursor = null;
    if (!cursorPending && time - lastCursorQuery >= CURSOR_SAMPLE_MS) sampleCursor(time);
    // Keep stepping during a query that might return a usable new target.
    // Once it has aged out, only its completion can start the next query.
    if (cursorPending && time - lastCursorQuery <= 2 * CURSOR_SAMPLE_MS) needsFrame = true;
    // Do not arm and cancel a timer on every local pointer event. Wait for
    // the next native observation. At low refresh rates a timer must save
    // more than one RAF to pay for its own callback.
    const due = lastCursorQuery + CURSOR_SAMPLE_MS;
    if (!cursorPending && (due - time <= 2 * dt * 1000 || (cursor && localCursor))) needsFrame = true;
    if (!cursor) {
      following = false;
      setWalkDirection(0);
      if (!cursorPending) wakeAt = due;
      return null;
    }
    // A deliberate hit near the edge of large artwork can be more than
    // 130 DIP from the centre. Don't move it away from a pending click.
    const hovering = isHovering(cursor);
    const dx = cursor.x - (simX + confirmedBounds.width / 2);
    const dy = cursor.y - (simY + confirmedBounds.height / 2);
    const distance = Math.hypot(dx, dy);
    // Stop one DIP outside the minimum radius to account for rounding both
    // window coordinates. Resume only after crossing the outer threshold.
    const remaining = distance - 96;
    following = !hovering && (distance > 130 || (following && remaining > 0.001));
    // Inside the comfort ring, a change of alpha under the pointer cannot
    // restart a stopped walk. Outside, keep checking hover on every frame.
    if (!following && distance <= 130) wakeAt = due;
    else needsFrame = true;
    if (!following || !dt) {
      setWalkDirection(0);
      return null;
    }
    // Roam, toss and a one-off DPI snap can report a wall at a passable seam.
    const contact = lastMove?.kind === 'follow' && !lastMove.snapOrigin ? lastMove : null;
    const blockedX = dx < 0 ? contact?.hitLeft : contact?.hitRight;
    const blockedY = dy < 0 ? contact?.hitTop : contact?.hitBottom;
    // Choose walk facing with horizontal deadzone hysteresis so vertical or
    // screen-edge following never reverts to a standing idle slide.
    let targetDir = walkDir;
    if (!targetDir) {
      targetDir = Math.abs(dx) >= 1 ? Math.sign(dx) : 1;
    } else if (!blockedX && Math.abs(dx) > 28 && Math.sign(dx) === -targetDir) {
      targetDir = -targetDir;
    }
    setWalkDirection(targetDir);
    if (stateMachine.isWaitingForCut?.()) return null;
    const phase = stateMachine.getMovePhase?.() ?? 'none';
    if (phase === 'stop') return null;
    const ease = phase === 'start' ? startEase() : 1;
    if (ease <= 0) return null;
    const walk = Math.max(0, phys.walkSpeedPxPerSec ?? 72);
    const stageFactor = stageWalkFactor(stage, true);
    const maxSpeed = walk * 1.8 * stageFactor;
    // Keep approach speed above ~30 DIP/s (capped by maxSpeed) so Stage C does not drop
    // into 8-12 Hz integer-pixel stepping as it nears the cursor comfort ring.
    const minApproach = Math.min(maxSpeed, Math.max(walk * 0.42, 30));
    const speed = Math.min(maxSpeed, Math.max(minApproach, remaining * 1.4 * stageFactor)) * ease;
    const step = Math.min(remaining, speed * dt);
    const stepX = blockedX ? 0 : dx / distance * step;
    const stepY = blockedY ? 0 : dy / distance * step;
    if (!stepX && !stepY) return null;
    simX += stepX;
    simY += stepY;
    return stepX / dt;
  }

  // Private scratch is consumed before any callback or await. Playback and
  // paddle strokes retain independent bodies across a change of clip.
  const strokeBody = { x: 0, y: 0, width: 0, height: 0 };
  const stepBody = { x: 0, y: 0, width: 0, height: 0 };
  const strokeHit = { nx: 0, ny: 0, dx: 0, dy: 0, incoming: false, pinned: false };
  const stepHit = { ...strokeHit };
  const storedNormal = { nx: 0, ny: 0 };
  const crawlFrame = { x: 0, y: 0, pose: null };
  const motionState = { mode: '', stage: '', performance: null, chat: false, companion: { music: false, postDrink: false } };
  // Synchronous clip/coaster notifications can arrive inside a frame. Never
  // overwrite the frame's flags while it is still using that snapshot.
  const eventState = { ...motionState, companion: { music: false, postDrink: false } };
  function eventFlags() {
    return stateMachine.readMotionState?.(eventState) ?? stateMachine.getState();
  }
  const bumperFrame = { x: 0, y: 0, vx: 0, vy: 0 };
  function body(x = simX, y = simY, out) {
    return petSolid(x, y, confirmedBounds, visualInsets, out);
  }

  function canCollide(state) {
    return !paused && !gesture && !crawl && !edgePin && !state.chat
      && (state.mode === 'idle' || state.mode === 'drag' || isSleeping(state));
  }

  function sameSolid(a, b) {
    return a === b || (a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
  }

  function mergeSupportEpoch(epoch) {
    return pendingSupportEpoch === undefined || pendingSupportEpoch === epoch ? epoch : null;
  }

  function updateCoaster({ solid, seq, prevSolid, moved, vx, vy }) {
    if (disposed || seq <= coasterSeq) return;
    if (moved || suspendedCeilingHold || !sameSolid(coasterSolid, solid)) wake();
    const previous = seq === coasterSeq + 1 && coasterSolid ? coasterSolid : prevSolid;
    coasterSeq = seq;
    // Hiding the tray clears the stroke queue, but loss of support can still
    // launch a fall. Keep its origin across any number of suspended frames.
    const epoch = recordingEpoch();
    if (coasterSolid && !sameSolid(coasterSolid, solid)) {
      pendingSupportEpoch = mergeSupportEpoch(epoch);
    }
    if (!solid && previous && onCoaster && ceilingSupport(body(), previous) && !suspendedCeilingHold) {
      suspendedCeilingHold = { top: visualInsets?.top ?? 0 };
    }
    coasterSolid = solid;
    if (solid && !moved && !tossing && !gesture && suspendedCeilingHold) {
      const pet = body();
      if (isSleeping(eventFlags()) && sleepSupported(pet, solid)) {
        onCoaster = true;
      } else if (ceilingSupport(pet, solid) || supported(pet, solid)) {
        alignOnCoaster(solid);
      }
      if (!paused) suspendedCeilingHold = null;
    } else if (solid && moved) {
      suspendedCeilingHold = null;
    }
    if (!solid || !canCollide(eventFlags())) {
      strokes.length = 0;
      lastPush = -Infinity;
      sweptFace = null;
    } else if (moved && previous && (previous.x !== solid.x || previous.y !== solid.y)
        && Number.isFinite(vx) && Number.isFinite(vy)) {
      // Retain bends in a fast stroke between two RAFs. Never replay a
      // resize, monitor reset, or a drag received during protected playback.
      strokes.push({ solid, prevSolid: previous, vx, vy, memoryEpoch: epoch });
    }
  }

  function recordCoaster(kind, epoch) {
    if (canRecord(epoch)) bus.emit('interaction:recorded', { kind });
  }

  function markPush(time, stroke, amount, sleeping) {
    lastPush = time;
    pushEpoch = stroke.memoryEpoch;
    pushSquash = amount;
    recordCoaster(sleeping ? 'sleep_coaster_lift' : 'coaster_push', pushEpoch);
  }

  function impactFeedback(hit, strength, kind = 'bounce', sleeping = false) {
    squash.value = hit.nx ? -strength : strength;
    squash.velocity = tilt.velocity = 0;
    tilt.value = (hit.nx || hit.ny * 0.4) * strength * 52;
    bus.emit('motion:coaster-hit', { kind, sleeping });
  }

  function bounceBumper(hit, stroke) {
    const reflected = bumper.collide(bumperWalls(hit));
    if (stroke) {
      const next = paddleFling(reflected, stroke, hit);
      bumper.fling(next.vx, next.vy, next.speed);
    }
    impactFeedback(hit, 0.22);
  }

  function rememberSweep(hit, separate) {
    // A sweep can outlive many samples, never retain the scratch contact.
    if (separate || !(hit.dx || hit.dy)) {
      sweptFace = null;
      return;
    }
    storedNormal.nx = hit.nx;
    storedNormal.ny = hit.ny;
    sweptFace = storedNormal;
  }

  function moveToContact(x, y, dx, dy) {
    pendingImpactVy = null;
    simX = x + dx;
    simY = y + dy;
    if (requestedPos) requestedPos.localContact = true;
  }

  function clearTop(solid) {
    const pet = body(simX, simY, stepBody);
    if (workArea && solid.y - pet.height < workArea.y) return false;
    simY = Math.min(simY, solid.y - pet.height - (visualInsets?.top ?? 0));
    if (requestedPos) requestedPos.localContact = true;
    return true;
  }

  const clamped = { x: 0, y: 0 };
  function clampSim(x, y) {
    if (!workArea) {
      clamped.x = x;
      clamped.y = y;
      return clamped;
    }
    const minX = workArea.x - (visualInsets?.left ?? 0);
    const maxX = Math.max(minX, workArea.x + workArea.width - confirmedBounds.width + (visualInsets?.right ?? 0));
    const minY = workArea.y - (visualInsets?.top ?? 0);
    const maxY = Math.max(minY, workArea.y + workArea.height - confirmedBounds.height + (visualInsets?.bottom ?? 0));
    clamped.x = Math.max(minX, Math.min(maxX, x));
    clamped.y = Math.max(minY, Math.min(maxY, y));
    return clamped;
  }

  // Once carried to the ceiling the real tray can move above the pet's feet.
  // Limit its effective height until it slides clear or descends again.
  function ceilingSupport(pet, solid) {
    return Boolean(workArea && solid && Math.abs(pet.y - workArea.y) <= 1
      && overlapX(pet, solid) && solid.y + solid.height > pet.y && solid.y <= pet.y + pet.height + 1);
  }

  function sleepSupported(pet, solid) {
    return supported(pet, solid, 4) || ceilingSupport(pet, solid);
  }

  // For an awake pet, only extend an existing ride while the tray is
  // squeezed into the space occupied by the pet at the ceiling.
  function heldAtCeiling(pet, solid) {
    return onCoaster && ceilingSupport(pet, solid) && solid.y - pet.height < workArea.y;
  }

  // A clip change can move the head and feet independently. Keep the feet
  // on the tray unless the new body needs all the available headroom.
  function alignOnCoaster(solid) {
    simY = Math.max(workArea.y, solid.y - body().height) - (visualInsets?.top ?? 0);
    onCoaster = true;
    if (requestedPos) requestedPos.localContact = true;
  }

  function catchEnd(pet, start) {
    const { solid, prevSolid } = strokes[start];
    if (!overlapX(pet, solid) || (solid.y >= prevSolid.y && !supported(pet, solid))) return start;
    // The 120 ms velocity average can lag a reversal. Follow geometry and
    // include same-height samples only if another rise follows them.
    let end = start;
    for (let i = start + 1; i < strokes.length; i++) {
      const previous = strokes[i - 1].solid;
      const next = strokes[i];
      if (!sameSolid(next.prevSolid, previous) || next.solid.y > previous.y || !overlapX(pet, next.solid)) break;
      if (next.solid.y < previous.y) end = i;
    }
    return end;
  }

  function applyStrokes(time, sleeping = false) {
    let pushed = false, caught = false;
    for (let i = 0; i < strokes.length; i++) {
      const stroke = strokes[i];
      const { solid, prevSolid } = stroke;
      const pet = body(simX, simY, strokeBody);
      const hit = resolveContact(pet, solid, 0, 0, workArea, prevSolid, strokeHit);
      // Keep the first contact normal through a continuous upward sweep.
      // Committing each sample separately can land and immediately bat again.
      if (!bumper && tossing && !landed && vy >= 0 && hit?.incoming && hit.ny < 0
          && (sleeping || (!hit.pinned && time - lastBat >= BAT_COOLDOWN_MS))) {
        // A bounce may land many frames later. Keep both the original flight
        // and every sample in this contact in the same recording generation.
        const end = catchEnd(pet, i);
        for (let k = i; k <= end; k++) {
          if (!canRecord(strokes[k].memoryEpoch)) flightEpoch = null;
        }
        i = end;
        const last = strokes[end];
        const top = Math.max(workArea?.y ?? -Infinity, last.solid.y - pet.height);
        moveToContact(simX, simY, hit.dx, top - pet.y);
        touchDown(true, sleeping, last);
        pushed = caught = true;
        bus.emit('motion:coaster-hit', { kind: vy < 0 ? 'bounce' : 'land', sleeping });
        continue;
      }
      // A second lift can overtake the whole rising body during cooldown.
      // Keep the first impulse, even when the two rectangles no longer overlap.
      const lifting = !bumper && solid.y < prevSolid.y && overlapX(pet, solid);
      const followThrough = lifting && hit?.incoming && tossing && coasterFlight && vy < 0
        && time - lastBat < BAT_COOLDOWN_MS && pet.y + pet.height <= prevSolid.y && pet.y + pet.height >= solid.y;
      const standingLift = lifting && !sleeping && !tossing
        && (supported(pet, prevSolid) || heldAtCeiling(pet, prevSolid));
      if ((followThrough || standingLift) && workArea && solid.y - pet.height < workArea.y) {
        moveToContact(simX, simY, 0, workArea.y - pet.y);
        pushed = onCoaster = true;
        if (tossing) {
          if (!sleeping) stateMachine.setDragState?.('land');
          settle();
          alignOnCoaster(solid);
        }
        continue;
      }
      if (followThrough && clearTop(solid)) continue;
      if (sleeping) {
        const cdx = solid.x - prevSolid.x;
        const cdy = solid.y - prevSolid.y;
        const speed = Math.hypot(stroke.vx, stroke.vy);
        // 1) Already resting on top: carry her gently anywhere, or slip out on a brisk downward pull.
        if (!tossing && !sleepScooped && sleepSupported(pet, prevSolid)) {
          if (speed < SLEEP_CARRY_MAX_SPEED && stroke.vy <= SLEEP_DROP_VY) {
            const { x: nextX, y: nextY } = clampSim(simX + cdx, solid.y - pet.height - (visualInsets?.top ?? 0));
            const nextPet = body(nextX, nextY, stepBody);
            if (overlapX(nextPet, solid)) {
              simX = nextX;
              simY = nextY;
              if (requestedPos) requestedPos.localContact = true;
              onCoaster = true;
              pushed = true;
              markPush(time, stroke, cdy < -0.5 ? 0.045 : 0.02, true);
              continue;
            }
          } else if (stroke.vy > SLEEP_DROP_VY && Math.abs(stroke.vx) < SLEEP_CARRY_MAX_SPEED) {
            if (ceilingSupport(pet, solid)) {
              onCoaster = true;
              continue;
            }
            onCoaster = false;
            if (phys.roamStyle !== 'free2d' && workArea && pet.y + pet.height < workArea.y + workArea.height) {
              launch(0, 0, 'gravity', stroke.memoryEpoch);
            } else {
              squash.value = 0.05;
              squash.velocity = 0;
            }
            continue;
          } else {
            // Preserve the supporting face before launch. Cooldown suppresses
            // another impulse, never the displacement of the tray.
            const lift = cdy < 0 || overlaps(pet, solid);
            const blocked = lift && !clearTop(solid);
            if (lift) pushed = true;
            if (blocked) {
              moveToContact(simX, simY, 0, workArea.y - pet.y);
              onCoaster = true;
            }
            if (time - lastBat < BAT_COOLDOWN_MS) continue;
            const bat = sleepBatVelocity(stroke.vx, stroke.vy, body(simX, simY, stepBody), workArea);
            if (bat) {
              lastBat = time;
              // A ceiling contact still gets one soft tap without a flight.
              if (!blocked) launch(bat.vx, bat.vy, 'bat', stroke.memoryEpoch);
              impactFeedback({ nx: 0, ny: -1 }, 0.10, 'bounce', sleeping);
              recordCoaster('sleep_coaster_bump', stroke.memoryEpoch);
              continue;
            }
          }
        }
        const inside = overlaps(pet, solid);
        // 2) Slow wedge scoop: lift the sleeper gradually onto the coaster top without jarring jumps.
        const remainingLift = (pet.y + pet.height) - solid.y;
        const canScoopTop = remainingLift > 0.5 && solid.y >= pet.y + pet.height * 0.35
          && (!workArea || solid.y - pet.height >= workArea.y);
        const petCx = pet.x + pet.width / 2;
        const solidCx = solid.x + solid.width / 2;
        const approaching = cdy < 0 || (cdx !== 0 && cdx * (petCx - solidCx) > 0) || Boolean(hit?.incoming);
        if (!tossing && speed < SLEEP_CARRY_MAX_SPEED && canScoopTop && approaching && (inside || hit?.incoming)) {
          const step = Math.min(remainingLift, Math.max(Math.hypot(cdx, cdy) * 0.9, 2));
          const targetY = remainingLift - step <= 0.5
            ? solid.y - pet.height - (visualInsets?.top ?? 0)
            : simY - step;
          const { x: nextX, y: nextY } = clampSim(simX + cdx * 0.2, targetY);
          simX = nextX;
          simY = nextY;
          sleepScooped = remainingLift - step > 0.5;
          onCoaster = !sleepScooped;
          if (requestedPos) requestedPos.localContact = true;
          pushed = true;
          markPush(time, stroke, 0.045, true);
          if (time - lastPushSound >= 650) {
            lastPushSound = time;
            bus.emit('motion:coaster-hit', { kind: 'push', sleeping: true });
          }
          continue;
        }
        if (!hit?.incoming) continue;
        if (hit.pinned || time - lastBat < BAT_COOLDOWN_MS) {
          if (!inside) continue;
          if (tossing && vy < 0 && hit.ny >= 0 && clearTop(solid)) continue;
          moveToContact(simX, simY, hit.dx, hit.dy);
          pushed = true;
          continue;
        }
        const target = inside ? body(simX + hit.dx, simY + hit.dy, stepBody) : pet;
        const bat = sleepBatVelocity(stroke.vx, stroke.vy, target, workArea);
        if (inside || !bat) moveToContact(simX, simY, hit.dx, hit.dy);
        if (bat) {
          lastBat = time;
          rememberSweep(hit, inside);
          if (requestedPos) requestedPos.localContact = true;
          if ((hit.nx && bat.vx * stroke.vx < 0) || (hit.ny > 0 && bat.vy < 0)) clearTop(solid);
          launch(bat.vx, bat.vy, 'bat', stroke.memoryEpoch);
          impactFeedback(hit, 0.11, 'bounce', sleeping);
          recordCoaster('sleep_coaster_bump', stroke.memoryEpoch);
        } else {
          pushed = true;
          markPush(time, stroke, hit.nx ? -0.03 : 0.04, true);
          if (time - lastPushSound >= 650) {
            lastPushSound = time;
            bus.emit('motion:coaster-hit', { kind: 'push', sleeping: true });
          }
        }
        continue;
      }
      if (!hit?.incoming) continue;
      // Ignore the overlap caused by the ceiling as the tray slides out.
      // checkSupport releases the ride once the tray clears the pet.
      if (!bumper && !tossing && !lifting && heldAtCeiling(pet, prevSolid)) continue;
      const separate = standingLift || overlaps(pet, solid);
      // Cooldown suppresses repeated impulses, never separation. A reverse
      // stroke under the rising pet should not rewrite its launch velocity.
      if (hit.pinned || time - lastBat < BAT_COOLDOWN_MS) {
        if (!separate) continue;
        if (tossing && vy < 0 && hit.ny >= 0 && clearTop(solid)) continue;
        moveToContact(simX, simY, hit.dx, hit.dy);
        pushed = true;
        continue;
      }
      const target = separate ? body(simX + hit.dx, simY + hit.dy, stepBody) : pet;
      // Scooping a pet onto the top surface at a screen corner should keep her
      // smoothly riding on the coaster unless the user clearly slams at high speed.
      const wallScoop = hit.ny < 0 && Math.abs(stroke.vx) > Math.abs(stroke.vy)
        && pushesWall(pet, workArea, stroke.vx) && Math.hypot(stroke.vx, stroke.vy) < 650;
      const bat = wallScoop ? null : batVelocity(stroke.vx, stroke.vy, target, workArea);
      // Don't teleport to the far end of a complete sweep.
      if (separate || (!bat && !bumper)) {
        moveToContact(simX, simY, hit.dx, hit.dy);
      }
      if (bumper || bat) {
        lastBat = time;
        rememberSweep(hit, separate);
        if (requestedPos) requestedPos.localContact = true;
      }
      if (bumper) {
        bounceBumper(hit, stroke);
      } else if (bat) {
        // Leave from above when rebounding into the screen or lifting
        // against a downward stroke. Otherwise the same face hits twice.
        if ((hit.nx && bat.vx * stroke.vx < 0) || (hit.ny > 0 && bat.vy < 0)) clearTop(solid);
        launch(bat.vx, bat.vy, 'bat', stroke.memoryEpoch);
        impactFeedback(hit, 0.24);
        recordCoaster('coaster_bat', stroke.memoryEpoch);
        if (time - lastQuip >= 2500) {
          lastQuip = time;
          bus.emit('bubble:show', { text: BAT_LINES[quip++ % BAT_LINES.length] });
        }
      } else {
        pushed = true;
        markPush(time, stroke, hit.nx ? -0.04 : 0.04, false);
        if (time - lastPushSound >= 500) {
          lastPushSound = time;
          bus.emit('motion:coaster-hit', { kind: 'push' });
        }
      }
    }
    strokes.length = 0;
    return caught ? 'catch' : pushed ? 'push' : null;
  }

  function collideStep(x, y, kind, sleeping = false) {
    if (!coasterSolid) return false;
    if (sleeping && kind !== 'toss') return false;
    const pet = body(x, y, stepBody);
    if (!tossing && heldAtCeiling(pet, coasterSolid)) return false;
    const hit = resolveContact(pet, coasterSolid, simX - x, simY - y, workArea, coasterSolid, stepHit);
    if (!hit) return false;
    // A complete sweep can leave the paddle just ahead of the launched pet.
    // Its trailing face is part of the same stroke, not a second wall.
    if (sweptFace && lastTick - lastBat < BAT_COOLDOWN_MS
        && hit.nx === -sweptFace.nx && hit.ny === -sweptFace.ny
        && vy < 0 && clearTop(coasterSolid)) {
      sweptFace = null;
      return true;
    }
    moveToContact(x, y, hit.dx, hit.dy);
    if (!hit.incoming || hit.pinned) return true;
    if (kind === 'bumper-bounce') {
      bounceBumper(hit);
    } else if (kind === 'roam') {
      [roamX, roamY] = reflect(roamX, roamY, hit);
      // The state machine queues the new direction behind walkStop.
      setWalkDirection(hit.nx ? Math.sign(roamX) : 0, { brake: true });
    } else if (kind === 'toss') {
      if (hit.ny < 0 && vy > 0) {
        touchDown(true, sleeping);
        bus.emit('motion:coaster-hit', { kind: vy < 0 ? 'bounce' : 'land', sleeping });
      } else {
        [vx, vy] = reflect(vx, vy, hit, sleeping ? 0.38 : 0.84);
        impactFeedback(hit, sleeping ? 0.09 : 0.17, 'bounce', sleeping);
      }
    }
    return true;
  }

  function checkSupport(move, sleeping) {
    if (tossing && !landed) return;
    const wasSupported = onCoaster || sleepScooped;
    // All support tests require horizontal overlap, including the ceiling
    // hold. Never short-circuit a previous ride: it may need to start a fall.
    const left = simX + (visualInsets?.left ?? 0);
    if (!wasSupported && (!coasterSolid || left >= coasterSolid.x + coasterSolid.width
        || left + (confirmedBounds.width - (visualInsets?.left ?? 0) - (visualInsets?.right ?? 0)) <= coasterSolid.x)) {
      if (workArea && simY >= floorY()) pendingSupportEpoch = undefined;
      return;
    }
    const pet = body(simX, simY, stepBody);
    if (sleepScooped && sleeping && coasterSolid && overlaps(pet, coasterSolid)) {
      pendingSupportEpoch = undefined;
      return;
    }
    sleepScooped = false;
    onCoaster = sleeping ? sleepSupported(pet, coasterSolid)
      : supported(pet, coasterSolid) || heldAtCeiling(pet, coasterSolid);
    if (onCoaster || (workArea && simY >= floorY())) pendingSupportEpoch = undefined;
    if (wasSupported && !onCoaster && move !== 'follow' && (landed || phys.roamStyle !== 'free2d')
        && workArea && pet.y + pet.height < workArea.y + workArea.height) {
      launch(landed ? vx : 0, 0, 'gravity', landed ? flightEpoch : recordingEpoch());
    }
  }

  function stepPhysics(time) {
    const dt = Math.max(0, Math.min(0.05, (time - lastTick) / 1000));
    lastTick = time;
    const state = stateMachine.readMotionState?.(motionState) ?? stateMachine.getState();
    const sleeping = isSleeping(state);
    const hold = state.chat;
    const active = canCollide(state);
    if (!active) strokes.length = 0;
    const strokeResult = active && strokes.length ? applyStrokes(time, sleeping) : null;
    const pushed = strokeResult !== null;
    if (crawl && state.mode === 'idle') {
      if (hold || gesture || crawlFrozen || pendingMove?.teleport || !workArea) return;
      needsFrame = true;
      const frame = crawl.advance(simX, simY, workArea, dt, time, getActiveMediaElement(), crawlFrame);
      simX = frame.x;
      simY = frame.y;
      drawPose(frame.pose);
      return requestMove('wall-crawl');
    }
    if (bumper && state.mode === 'idle') {
      if (hold || gesture) {
        const horizontalSpeed = gesture && time - gesture.samples[gesture.newest].t <= 100 ? vx : 0;
        springStep(tilt, clampTilt(horizontalSpeed / 48), 22, dt);
        springStep(squash, 0, 30, dt);
        drawSprings();
        return;
      }
      const x = simX, y = simY;
      needsFrame = true;
      const frame = bumper.advance(x, y, dt, time, getActiveMediaElement(), bumperFrame);
      simX = frame.x;
      simY = frame.y;
      collideStep(x, y, 'bumper-bounce');
      setWalkDirection(0);
      springStep(tilt, clampTilt(bumper.getHorizontalSpeed() / 28), 18, dt);
      springStep(squash, 0, 22, dt);
      drawSprings();
      return requestMove('bumper-bounce');
    }
    if (edgePin && state.mode === 'idle') {
      setWalkDirection(0);
      if (visualInsets !== confirmedInsets) return requestMove('insets');
      return;
    }
    const listening = state.companion?.music || state.performance === 'listening';
    const accompanied = listening || state.companion?.postDrink || hold;
    const pushing = active && !tossing && time - lastPush < PUSH_HOLD_MS;
    if (pushed && !tossing) {
      // The current contact replaces any queued walk without rewinding it.
      if (pendingMove?.kind === 'roam' || pendingMove?.kind === 'follow') pendingMove = null;
      restRoam(time);
      setWalkDirection(0);
    }
    if (active) checkSupport(undefined, sleeping);
    const gravityActive = sleeping ? active && phys.roamStyle === 'horizontal'
      : state.mode === 'idle' && !accompanied && features.roaming && motionMode === 'roam' && phys.roamStyle !== 'free2d';
    if (gravityActive && !pushing && !onCoaster && !sleepScooped && !gesture && !tossing && playback && workArea
        && simY < floorY()) {
      launch(0, 0, 'gravity', Number.isFinite(lastPush) ? pushEpoch : recordingEpoch());
    }
    const transitioning = Boolean(stateMachine.isTransitioning?.());
    const waitingCut = Boolean(stateMachine.isWaitingForCut?.());
    if (transitioning || waitingCut || pushing) needsFrame = true;
    if (wasTransitioning && !transitioning) restRoam(now());
    wasTransitioning = transitioning;
    let horizontalSpeed = 0;
    let move;
    const x = simX, y = simY;
    if (gesture) {
      if (time - gesture.samples[gesture.newest].t <= 100) horizontalSpeed = vx;
    } else if (strokeResult === 'catch') {
      // Publish the contact itself before integrating the next flight frame.
      move = tossing ? 'toss' : 'push';
    } else if (tossing) {
      move = 'toss';
      if (landed) {
        // 已触地切入着陆动画：顺势贴地阻尼滑停（不叠加重力与歪身），把惯性融进着陆缓冲里。
        vx *= Math.exp(-9.5 * dt);
        simX += vx * dt;
        horizontalSpeed = 0;
      } else {
        const dv = (phys.gravityPxPerSec2 ?? 1450) * (sleeping ? 0.82 : 1) * dt;
        // Integrate the paddle arc at mean velocity so even a 20 Hz frame
        // clears 100 DIP. Keep the existing native throw and floor feel.
        simX += vx * dt;
        if (pendingImpactVy === null) {
          simY += (vy + dv * (coasterFlight ? 0.5 : 1)) * dt;
          vy += dv;
          // The native request rounds to whole DIP. Freeze vertical motion
          // on its first floor frame, even while an earlier IPC is in flight.
          if (workArea && vy > 0 && Math.round(simY) >= floorY()) pendingImpactVy = vy;
        }
        if (pendingImpactVy !== null) simY = floorY();
        horizontalSpeed = vx;
      }
    } else if (pushing) {
      if (pushed) move = 'push';
    } else if (features.roaming && motionMode === 'follow' && state.mode === 'idle' && !listening && !hold) {
      const movePhase = stateMachine.getMovePhase?.() ?? 'none';
      const blockedByTransition = waitingCut || (transitioning && movePhase === 'none');
      if (!blockedByTransition) {
        const speed = stepFollow(time, dt, state.stage);
        if (speed !== null) {
          horizontalSpeed = speed;
          move = 'follow';
        }
      }
    } else if (features.roaming && motionMode === 'roam' && state.mode === 'idle'
        && !transitioning && !accompanied
        && !(playback?.clip?.postDrink
          || (playback?.clip?.loop === false && (stateMachine.getMovePhase?.() ?? 'none') === 'none'))) {
      const speed = stepRoam(time, dt, state.stage);
      if (phys.roamStyle === 'free2d' && roamPhase === 'pause') wakeAt = roamUntil;
      else needsFrame = true;
      horizontalSpeed = speed ?? 0;
      if (speed !== null) move = 'roam';
    } else if (!transitioning) {
      setWalkDirection(0);
    }
    if (active) {
      if (suspendedCeilingHold && (coasterSolid || !workArea
          || Math.abs(simY + (visualInsets?.top ?? 0) - workArea.y) > 1)) suspendedCeilingHold = null;
      const contact = collideStep(x, y, move, sleeping);
      if ((contact || pushed) && !move) move = 'push';
      checkSupport(move, sleeping);
      if (landed && Math.abs(vx) < 28) settle();
      if (tossing) move = 'toss';
    }
    const grounded = move === 'roam' && phys.roamStyle !== 'free2d' && visualInsets;
    const tiltTarget = grounded ? 0 : clampTilt(horizontalSpeed / (sleeping ? 120 : 48));
    springStep(tilt, tiltTarget, 22, dt);
    springStep(squash, pushing ? pushSquash : 0, 30, dt);
    drawSprings();
    if (move) return requestMove(move);
    if (visualInsets !== confirmedInsets) return requestMove('insets');
  }

  function clearRestTimer() {
    if (restTimer !== null) clearTimeoutFn(restTimer);
    restTimer = null;
  }

  function wake() {
    if (!started || disposed || paused) return;
    // Keep the handle during stepPhysics. Synchronous state/clip events ask for
    // another tick without ever scheduling a second callback for the same frame.
    needsFrame = true;
    if (rafId !== null) return;
    clearRestTimer();
    lastTick = now();
    rafId = raf(frame);
  }

  function startLoop() {
    const version = ++loopVersion;
    frame = (time = now()) => {
      if (disposed || paused || version !== loopVersion) return;
      needsFrame = continuous;
      wakeAt = Infinity;
      const task = stepPhysics(time);
      if (paused || disposed || version !== loopVersion) return task;
      rafId = null;
      // Never sleep mid-spring, between platform samples or while integrating
      // a flight. Resume a timed rest one maximum integration step early so
      // the first eligible display frame still advances with its normal dt.
      // A cursor deadline is for sampling only, with no integration until
      // the response. Rejoin RAF a refresh early. A pointer event wakes now.
      const lead = motionMode === 'follow' ? 16 : 50;
      if (needsFrame || gesture || tossing || strokes.length || tilt.value || tilt.velocity
          || squash.value || squash.velocity || wakeAt <= time + lead) {
        rafId = raf(frame);
      } else if (Number.isFinite(wakeAt)) {
        const id = setTimeoutFn(() => {
          if (version !== loopVersion || id !== restTimer) return;
          restTimer = null;
          wake();
        }, Math.min(2147483647, Math.max(1, wakeAt - now() - lead)));
        restTimer = id;
      }
      return task;
    };
    wake();
  }

  function start() {
    if (started || disposed) return;
    started = true;
    if (!paused) startLoop();
  }

  function setPaused(value) {
    if (disposed || value === paused) return;
    paused = value;
    if (paused) {
      if (!suspendedCeilingHold && onCoaster && workArea && Math.abs(body().y - workArea.y) <= 1) {
        suspendedCeilingHold = { top: visualInsets?.top ?? 0 };
      }
      crawlTeleport = null;
      if (pendingMove?.teleport) pendingMove = null;
      clearRestTimer();
      if (rafId !== null) cancelRaf(rafId);
      rafId = null;
      cancelDrag();
      if (peekRevealTimer !== null) {
        clearPeek();
        const { mode, edgeSide } = stateMachine.getState();
        if (mode === 'edge_peek') classes.add('peek-' + edgeSide);
      }
    } else if (started) {
      startLoop();
    }
  }

  function dispose() {
    if (disposed) return;
    setPaused(true);
    disposed = true;
    clearPeek();
    unsubscribe?.();
    unsubscribeCompanion?.();
    unsubscribeClip?.();
    unsubscribePrealign?.();
  }

  function setCrawlFrozen(frozen) {
    wake();
    crawlFrozen = Boolean(frozen && crawl);
    if (crawlFrozen) crawlTeleport = { epoch: recordingEpoch() };
  }

  function teleportWallCrawl(onConfirmed) {
    if (!crawl || !workArea || disposed || paused || stateMachine.getState().mode !== 'idle') return false;
    wake();
    const dest = crawl.teleport(simX, simY, workArea, random);
    simX = dest.x;
    simY = dest.y;
    drawPose(dest.pose);
    crawlTeleport = { epoch: crawlFrozen ? crawlTeleport?.epoch : recordingEpoch(), onConfirmed };
    requestMove('wall-crawl', crawlTeleport);
    return true;
  }

  function kickBumperBounce() {
    if (!bumper || disposed || paused || stateMachine.getState().mode !== 'idle') return false;
    wake();
    const next = bumper.kick(random);
    squash.value = 0.20;
    squash.velocity = 0;
    tilt.value = clampTilt(next.vx / 18);
    tilt.velocity = 0;
    drawSprings();
    bus.emit('interaction:recorded', { kind: 'bumper_kick' });
    return true;
  }

  return {
    initGeometry, setMotionMode, updateConfig, updateCoaster, updateFollowPointer, beginDrag, updateDrag, endDrag, cancelDrag,
    triggerSlingshot, revealFromEdgePeek, setCrawlFrozen, teleportWallCrawl, kickBumperBounce, start, setPaused, dispose,
    isWallCrawling: () => Boolean(crawl),
    isBumperBouncing: () => Boolean(bumper),
    isTossing: () => tossing,
    isDragging: () => Boolean(gesture && !gesture.releasing),
  };
}
