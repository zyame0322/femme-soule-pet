'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { clampWindowRectToDisplays, detectEdgePeekInWorkAreas } = require('../src/main/display-bounds');
const { sampleDrag } = require('../src/main/coaster-window');

let createPhysicsMotion, createEventBus, createPetStateMachine, visualPose;
before(async () => {
  ({ createPhysicsMotion } = await import('../src/renderer/core/physics-motion.js'));
  ({ createEventBus } = await import('../src/renderer/core/event-bus.js'));
  ({ createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js'));
  ({ visualPose } = await import('../src/renderer/core/wall-crawl.js'));
});

const displays = [{ id: 1, workArea: { x: 0, y: 0, width: 200, height: 200 } }];
const bounds = (x, y) => ({ x, y, width: 20, height: 20 });
function move({ x, y }, screens = displays) {
  const { rect, ...info } = clampWindowRectToDisplays(bounds(x, y), screens);
  return { ...info, bounds: rect, edgePeek: detectEdgePeekInWorkAreas(rect, screens, 5) };
}

function setup({
  x = 50, y = 50, stage = 'A', physics, features, send = move, machine, random, media, style,
} = {}) {
  let time = 0;
  let id = 0;
  const frames = new Map();
  const timers = new Map();
  const calls = [];
  const classes = new Set();
  const classList = {
    remove: (...names) => names.forEach(name => classes.delete(name)),
    add: name => classes.add(name),
    toggle: (name, value) => value ? classes.add(name) : classes.delete(name),
  };
  const bus = createEventBus();
  const bubbles = [];
  bus.on('bubble:show', ({ text }) => bubbles.push(text));
  const state = { mode: 'idle', stage, edgeSide: null };
  const interactions = [];
  const stateMachine = machine?.(bus) ?? {
    getState: () => state,
    setInteracting: active => interactions.push(active),
    setEdgePeek(side) {
      state.edgeSide = side;
      state.mode = side ? 'edge_peek' : 'idle';
      bus.emit('state:changed', state);
    },
  };
  const motion = createPhysicsMotion({
    config: {
      physics,
      features: { roaming: true, dragAndToss: true, edgePeek: true, rightClickSlingshot: true, ...features },
    },
    stageWrap: { classList, style }, stateMachine, bus, random, getActiveMediaElement: () => media,
    bridge: { moveWindow(rect) { calls.push(rect); return send(rect); } },
    raf(cb) { frames.set(id, cb); return id++; },
    cancelRaf: key => frames.delete(key),
    now: () => time,
    setTimeoutFn(cb, ms) { timers.set(id, { cb, ms }); return id++; },
    clearTimeoutFn: key => timers.delete(key),
  });
  motion.initGeometry(bounds(x, y), displays);
  motion.start();
  function tick(ms) {
    assert.equal(frames.size, 1);
    const [key, cb] = frames.entries().next().value;
    frames.delete(key);
    time += ms;
    return cb(time);
  }
  return {
    motion, state, stateMachine, classes, calls, bubbles, frames, timers, tick, interactions, bus,
    advance(ms) { time += ms; },
  };
}

for (const hz of [60, 120, 240]) {
  test('stage C retains subpixel progress without duplicate moves at ' + hz + ' Hz', async () => {
    const { tick, calls, motion } = setup({ stage: 'C' });
    for (let frame = 0; frame < hz; frame++) await tick(1000 / hz);
    assert.deepEqual(calls, Array.from({ length: 32 }, (_, i) => ({ x: 51 + i, y: 50, kind: 'roam' })));
    motion.dispose();
  });
  test('exact contact and overshoot both turn the walk at ' + hz + ' Hz', async () => {
    const { tick, calls, motion, classes } = setup({ x: 178, stage: 'C' });
    for (let frame = 0; frame < hz / 4; frame++) await tick(1000 / hz);
    assert.deepEqual(calls.slice(0, 3).map(p => p.x), [179, 180, 179]);
    assert.deepEqual([...classes], ['walk-left']);
    motion.initGeometry(bounds(0, 50), displays);
    calls.length = 0;
    for (let frame = 0; frame < hz / 4; frame++) await tick(1000 / hz);
    assert.deepEqual(calls.slice(0, 2).map(p => p.x), [-1, 1]);
    assert.deepEqual([...classes], ['walk-right']);
    motion.dispose();
  });
}

test('slow IPC coalesces frames and discards queued overshoot when the clamp arrives', async () => {
  const pending = [];
  const { tick, calls, motion } = setup({
    x: 170, physics: { walkSpeedPxPerSec: 200 },
    send: rect => new Promise(resolve => pending.push(() => resolve(move(rect)))),
  });
  const first = tick(50);
  tick(50);
  tick(50);
  assert.deepEqual(calls, [{ x: 180, y: 50, kind: 'roam' }]);
  pending.shift()();
  await first;
  const next = tick(50);
  assert.deepEqual(calls[1], { x: 170, y: 50, kind: 'roam' });
  tick(50);
  tick(50);
  pending.shift()();
  await Promise.resolve();
  assert.deepEqual(calls[2], { x: 150, y: 50, kind: 'roam' });
  pending.shift()();
  await next;
  motion.dispose();
});

test('free2d alternates timed rests and diagonal walks, with half speed at stage C', async () => {
  for (const [stage, step] of [['A', 4], ['C', 2]]) {
    const choices = [0, 0.125, 0, 0.5, 0.625, 0];
    const { tick, calls, classes, motion } = setup({
      stage, random: () => choices.shift(), physics: { roamStyle: 'free2d', walkSpeedPxPerSec: 80 * Math.SQRT2 },
    });
    await tick(2950);
    assert.equal(calls.length, 0);
    assert.equal(classes.size, 0);
    await tick(50);
    assert.deepEqual(calls[0], { x: 50 + step, y: 50 + step, kind: 'roam' });
    assert.ok(classes.has('walk-right'));
    await tick(1750);
    assert.equal(calls.length, 2);
    await tick(50);
    assert.equal(classes.size, 0);
    await tick(5200);
    assert.equal(calls.length, 2);
    await tick(50);
    assert.deepEqual(calls[2], calls[0]);
    assert.ok(classes.has('walk-left'));
    assert.equal(choices.length, 0);
    motion.dispose();
  }
});

test('free2d reflects only the incoming axes at all four walls and corners', async () => {
  for (const [x, y, angle, expectedX, expectedY] of [
    [179, 50, 0.125, 175, 60], [1, 50, 0.375, 5, 60],
    [50, 179, 0.125, 60, 175], [50, 1, 0.875, 60, 5],
    [1, 1, 0.625, 5, 5], [179, 179, 0.125, 175, 175],
  ]) {
    const { tick, calls, motion } = setup({
      x, y, random: () => angle, physics: { roamStyle: 'free2d', walkSpeedPxPerSec: 100 * Math.SQRT2 },
    });
    await tick(7500);
    await tick(50);
    assert.deepEqual(calls[1], { x: expectedX, y: expectedY, kind: 'roam' });
    motion.dispose();
  }
});

test('free2d pauses again on leaving focus or sleep even after a long interruption', async () => {
  const { tick, state, bus, calls, motion } = setup({ physics: { roamStyle: 'free2d' }, random: () => 0 });
  await tick(3000);
  for (const mode of ['focused', 'sleep_loop']) {
    const count = calls.length;
    state.mode = mode;
    bus.emit('state:changed', state);
    await tick(10000);
    state.mode = 'idle';
    bus.emit('state:changed', state);
    await tick(2950);
    assert.equal(calls.length, count);
    await tick(50);
    assert.equal(calls.length, count + 1);
  }
  motion.dispose();
});

test('switching to free2d during slow IPC discards the queued walk and rests at the confirmed position', async () => {
  const pending = Promise.withResolvers();
  const physics = { motionMode: 'roam', roamStyle: 'horizontal', walkSpeedPxPerSec: 100 };
  const { motion, tick, calls, classes } = setup({
    physics, random: () => 0, send: pos => pos.x === 55 ? pending.promise : move(pos),
  });
  const first = tick(50);
  tick(50);
  motion.updateConfig({ physics: { ...physics, roamStyle: 'free2d' }, features: { roaming: true } });
  pending.resolve(move(calls[0]));
  await first;
  await tick(2950);
  assert.equal(calls.length, 1);
  assert.equal(classes.size, 0);
  await tick(50);
  assert.deepEqual(calls[1], { x: 60, y: 50, kind: 'roam' });
  motion.dispose();
});

test('slow drag release docks, a 4px click reveals for 5s, real dragging cancels the timer', async () => {
  const { motion, advance, state, calls, classes, timers } = setup({ x: 15 });
  motion.beginDrag(20, 70);
  advance(200);
  await motion.updateDrag(5, 70);
  assert.equal(await motion.endDrag(), true);
  assert.equal(state.mode, 'edge_peek');
  assert.deepEqual([...classes], ['peek-left']);
  motion.beginDrag(5, 70);
  motion.updateDrag(9, 70);
  assert.deepEqual([...classes], ['peek-left']);
  assert.equal(state.mode, 'edge_peek');
  assert.equal(calls.length, 1);
  assert.equal(await motion.endDrag(), false);
  assert.equal(motion.revealFromEdgePeek(), true);
  assert.equal(classes.size, 0);
  const [key, timer] = timers.entries().next().value;
  assert.equal(timer.ms, 5000);
  timers.delete(key);
  timer.cb();
  assert.deepEqual([...classes], ['peek-left']);
  motion.revealFromEdgePeek();
  motion.beginDrag(5, 70);
  motion.updateDrag(8, 72);
  assert.equal(timers.size, 1);
  await motion.updateDrag(8, 73);
  assert.equal(timers.size, 0);
  assert.equal(state.mode, 'idle');
  assert.equal(classes.size, 0);
  motion.dispose();
});

test('external state changes and repositioning invalidate old peek state and motion replies', async () => {
  let resolve;
  const delay = new Promise(done => { resolve = done; });
  const { motion, stateMachine, calls, timers, tick } = setup({ x: 179, send: () => delay });
  const frame = tick(20);
  stateMachine.setEdgePeek('right');
  motion.revealFromEdgePeek();
  stateMachine.setEdgePeek(null);
  assert.equal(timers.size, 0);
  motion.initGeometry(bounds(30, 80), displays);
  resolve(move({ x: 180, y: 50 }));
  await frame;
  await tick(20);
  assert.deepEqual(calls[1], { x: 31, y: 80, kind: 'roam' });
  motion.dispose();
});

test('drag retains its origin across a monitor seam and waits for the final IPC on release', async () => {
  const screens = [...displays, { id: 2, workArea: { x: 200, y: 0, width: 200, height: 200 } }];
  const pending = [];
  const { motion, state, advance, calls } = setup({
    x: 160, send: rect => new Promise(resolve => pending.push(() => resolve(move(rect, screens)))),
  });
  motion.beginDrag(170, 50);
  advance(200);
  motion.updateDrag(195, 50);
  advance(200);
  // The window may straddle the seam. Move its left edge to the second display.
  motion.updateDrag(210, 50);
  const released = motion.endDrag();
  assert.equal(calls.length, 1);
  pending.shift()();
  await Promise.resolve();
  assert.deepEqual(calls, [{ x: 185, y: 50, kind: 'drag' }, { x: 200, y: 50, kind: 'drag' }]);
  pending.shift()();
  assert.equal(await released, true);
  assert.equal(state.edgeSide, null, 'a passable internal seam must not dock');
  assert.equal(state.mode, 'idle');
  motion.dispose();
});

test('松手后延迟回执不让抛掷、轻放杯垫、贴边探头跨越记忆开关，动作照常执行', async t => {
  for (const outcome of ['tossed', 'coaster_ride', 'edge_peek']) {
    for (const switches of [[false, true], [true, false, true], [true, true]]) {
      const pending = Promise.withResolvers();
      const features = { dragAndToss: true, edgePeek: true, shortTermMemory: switches[0] };
      const physics = { motionMode: 'stay' };
      const { motion, stateMachine, bus, advance, tick, calls } = setup({
        features, physics, send: rect => rect.kind === 'drag' ? pending.promise : move(rect),
        machine: bus => createPetStateMachine({
          config: { features }, bus, packManifest: { animations: {} },
          renderer: { play() {} }, audio: { play() {} }, setIntervalFn: () => 1, clearIntervalFn() {},
        }),
      });
      t.after(() => { motion.dispose(); stateMachine.dispose(); });
      const events = [];
      bus.on('interaction:recorded', e => events.push(e.kind));
      if (outcome === 'coaster_ride') coasterDriver(motion, capsule(70, 70));
      motion.beginDrag(50, 50);
      advance(outcome === 'tossed' ? 50 : 200);
      motion.updateDrag(outcome === 'edge_peek' ? 0 : 80, 50);
      events.length = 0;
      const release = motion.endDrag();
      for (const shortTermMemory of switches.slice(1)) {
        const config = { features: { ...features, shortTermMemory }, physics };
        stateMachine.updateConfig(config);
        motion.updateConfig(config);
      }
      pending.resolve(move(calls[0]));
      await release;
      assert.deepEqual(events, switches.every(Boolean) ? [outcome] : [], outcome);
      if (outcome === 'edge_peek') assert.equal(stateMachine.getState().mode, 'edge_peek');
      if (outcome === 'tossed') {
        await tick(16);
        assert.equal(calls.at(-1).kind, 'toss');
      }
    }
  }
});

test('a mixed-DPI drag step rebases queued movement, later pointer events and the next grab', async () => {
  const first = Promise.withResolvers();
  const rect = (x, y) => ({ x, y, width: 320, height: 320 });
  const { motion, calls, advance, tick } = setup({
    physics: { motionMode: 'stay' },
    send: ({ x, y }) => x === -161 ? first.promise : { bounds: rect(x, Math.max(200, y)) },
  });
  motion.initGeometry(rect(0, 400));
  motion.beginDrag(160, 560);
  advance(3000);
  const moving = motion.updateDrag(-1, 350); // y = 190 is clamped to 200 before the horizontal step.
  advance(100);
  motion.updateDrag(0, 351); // Without rebasing this would switch back at x = -160.
  first.resolve({ bounds: rect(-320, 200), snapOrigin: { x: -161, y: 200 }, clampedX: true, clampedY: true });
  await moving;
  advance(100);
  await motion.updateDrag(-2, 352);
  await motion.endDrag();
  await tick(50);
  assert.deepEqual(calls.map(c => [c.x, c.y]), [[-161, 190], [-319, 191], [-321, 192]]);
  motion.beginDrag(-162, 360);
  advance(200);
  await motion.updateDrag(-172, 360);
  assert.deepEqual(calls.at(-1), { x: -331, y: 200, kind: 'drag' });
  motion.dispose();
});

test('a held mid-air release rests where placed in free2d, stays put in stay and resumes follow', async () => {
  for (const motionMode of ['roam', 'stay', 'follow']) {
    const { motion, calls, advance, tick, classes } = setup({
      x: 80, y: 180, physics: { motionMode, roamStyle: 'free2d' }, random: () => 0,
    });
    motion.beginDrag(90, 190);
    advance(50);
    await motion.updateDrag(100, 40);
    advance(151);
    await motion.endDrag();
    assert.deepEqual(calls, [{ x: 90, y: 30, kind: 'drag' }]);
    if (motionMode === 'follow') {
      motion.updateFollowPointer(600, 40);
      await tick(50);
      assert.deepEqual(calls[1], { x: 96, y: 30, kind: 'follow' });
    } else {
      await tick(3950);
      assert.equal(calls.length, 1);
      assert.equal(classes.size, 0);
      await tick(50);
      if (motionMode === 'stay') {
        await tick(60000);
        assert.equal(calls.length, 1);
      } else assert.deepEqual(calls[1], { x: 94, y: 30, kind: 'roam' });
    }
    motion.dispose();
  }
});

test('a short flick survives a final jitter and uses the live damping on the very next wall', async () => {
  const physics = { motionMode: 'stay', gravityPxPerSec2: 0 };
  const { motion, calls, advance, tick } = setup({ x: 145, physics });
  motion.beginDrag(145, 50);
  for (const [ms, x] of [[40, 157], [40, 169], [5, 168]]) {
    advance(ms);
    await motion.updateDrag(x, 50);
  }
  advance(20);
  await motion.endDrag();
  motion.updateConfig({ physics: { ...physics, bounceDamping: 0.4 }, features: { dragAndToss: true } });
  await tick(50);
  await tick(50);
  assert.deepEqual(calls.slice(3), [
    { x: 183, y: 50, kind: 'toss' }, // 300 DIP/s before the wall
    { x: 174, y: 50, kind: 'toss' }, // 120 DIP/s after the wall
  ]);
  motion.dispose();
});

test('slow motion stays placed below 180 DIP/s and a flick at the threshold launches', async () => {
  for (const distance of [17, 18]) {
    const { motion, calls, advance, tick } = setup({ physics: { roamStyle: 'free2d' }, random: () => 0 });
    motion.beginDrag(50, 50);
    advance(100);
    await motion.updateDrag(50 + distance, 50);
    await motion.endDrag();
    await tick(50);
    if (distance === 17) assert.equal(calls.length, 1);
    else assert.deepEqual(calls[1], { x: 77, y: 54, kind: 'toss' });
    motion.dispose();
  }
});

test('free2d rests after settling before setting off from the floor', async () => {
  const { motion, calls, tick, advance, bus } = setup({ y: 155, physics: { roamStyle: 'free2d' }, random: () => 0 });
  let settled = false;
  bus.on('motion:settled', () => { settled = true; });
  motion.beginDrag(50, 155);
  advance(100);
  await motion.updateDrag(50, 175);
  await motion.endDrag();
  for (let i = 0; i < 120 && !settled; i++) await tick(20);
  assert.ok(settled);
  const count = calls.length;
  await tick(2950);
  assert.equal(calls.length, count);
  await tick(50);
  assert.deepEqual(calls.at(-1), { x: 54, y: 180, kind: 'roam' });
  motion.dispose();
});

test('gravity reverses at floor contact and eventually settles without more movement', async () => {
  const { tick, motion, calls, advance, bus } = setup({ x: 100, y: 120, physics: { motionMode: 'stay' } });
  let settled = 0;
  bus.on('motion:settled', () => settled++);
  motion.beginDrag(100, 120);
  advance(100);
  await motion.updateDrag(100, 170);
  await motion.endDrag();
  for (let i = 0; i < 240; i++) await tick(1000 / 120);
  const floor = calls.findIndex(rect => rect.y >= 180);
  assert.ok(floor >= 0);
  assert.ok(calls[floor + 1].y < 180);
  assert.equal(move(calls.at(-1)).bounds.y, 180);
  const count = calls.length;
  for (let i = 0; i < 30; i++) await tick(1000 / 60);
  assert.equal(calls.length, count);
  assert.equal(settled, 1, 'the stationary cursor gets one final probe after a throw');
  motion.dispose();
});

test('soft floor landing permits one bounce and absorbs micro-shivers while preserving side-wall bounce', async () => {
  const { tick, motion, calls, advance, bus } = setup({
    x: 100, y: 10, physics: { motionMode: 'stay', bounceDamping: 0.62 },
  });
  let settled = 0;
  bus.on('motion:settled', () => settled++);
  motion.beginDrag(100, 10);
  advance(50);
  await motion.updateDrag(100, 90); // 1600 DIP/s hard downward fling
  await motion.endDrag();
  for (let i = 0; i < 300 && !settled; i++) await tick(1000 / 60);
  assert.equal(settled, 1, 'settles crisply after hard drop');
  // Count distinct lift-offs after floor contact (y >= 180 followed by y < 180).
  const tossYs = calls.filter(c => c.kind === 'toss').map(c => c.y);
  let bounces = 0;
  for (let i = 1; i < tossYs.length; i++) {
    if (tossYs[i - 1] >= 180 && tossYs[i] < 180) bounces++;
  }
  assert.equal(bounces, 1);
  motion.dispose();
});

test('slingshot needs a drag and bounces back from the clamped side and ceiling', async () => {
  const { tick, motion, calls } = setup({ x: 5, y: 5 });
  motion.beginDrag(10, 10);
  assert.equal(motion.triggerSlingshot(), false);
  await tick(10);
  await motion.updateDrag(30, 10);
  assert.equal(motion.triggerSlingshot(), true);
  assert.equal(motion.isDragging(), false);
  await tick(20);
  assert.ok(calls[1].x < 0 && calls[1].y < 0);
  await tick(20);
  assert.deepEqual(calls[2], { x: 27, y: 14, kind: 'toss' });
  motion.dispose();
});

test('pause, resume, stay, switching between follow and roam, and disabled dragging', async () => {
  const { motion, advance, calls, frames, tick, bubbles } = setup({
    features: { dragAndToss: false }, physics: { motionMode: 'stay' },
  });
  motion.setPaused(true);
  assert.equal(frames.size, 0);
  advance(60000);
  motion.setPaused(false);
  await tick(10);
  assert.equal(calls.length, 0);
  motion.setMotionMode('follow');
  assert.match(bubbles.at(-1), /轻轻跟着/);
  motion.setMotionMode('roam');
  motion.setPaused(true);
  advance(60000);
  motion.setPaused(false);
  await tick(10);
  assert.deepEqual(calls, [{ x: 51, y: 50, kind: 'roam' }]);
  motion.beginDrag(80, 50);
  motion.updateDrag(40, 50);
  assert.equal(await motion.endDrag(), false);
  assert.equal(calls.length, 1);
  motion.dispose();
  assert.equal(frames.size, 0);
});

test('roam turns at the current screen seam and follow can immediately cross it in either direction', async () => {
  const screens = [...displays, { id: 2, workArea: { x: 200, y: 0, width: 200, height: 200 } }];
  const { tick, motion, calls, classes, state } = setup({
    x: 175, physics: { walkSpeedPxPerSec: 100 },
    send: pos => {
      if (pos.kind === 'roam') return move(pos);
      if (pos.x === 198) return { ...move(pos, [screens[1]]), snapOrigin: { x: pos.x, y: pos.y } };
      return move(pos, screens);
    },
  });
  await tick(50);
  assert.deepEqual(calls[0], { x: 180, y: 50, kind: 'roam' });
  assert.ok(classes.has('walk-left'));
  motion.setMotionMode('follow');
  motion.updateFollowPointer(500, 60);
  await tick(50);
  await tick(50);
  motion.updateFollowPointer(-500, 60);
  await tick(50);
  await tick(50);
  assert.deepEqual(calls.slice(1), [189, 198, 191, 182].map(x => ({ x, y: 50, kind: 'follow' })));
  assert.equal(state.edgeSide, null);
  motion.dispose();
});

function delayedMoves() {
  const replies = [];
  return {
    send: rect => new Promise(resolve => replies.push(() => resolve(move(rect)))),
    async reply() {
      assert.equal(replies.length, 1, 'at most one IPC may be in flight');
      replies.shift()();
      await Promise.resolve();
    },
  };
}

test('P1-01 cancel clears pending drag and release without docking, launching or clicking', async () => {
  for (const releasing of [false, true]) {
    const { send, reply } = delayedMoves();
    const { motion, tick, calls, advance, state, interactions } = setup({ send, physics: { motionMode: 'stay' } });
    motion.beginDrag(100, 100);
    advance(400);
    motion.updateDrag(50, 100);
    motion.updateDrag(40, 100);
    const released = releasing && motion.endDrag();
    motion.cancelDrag();
    assert.equal(motion.isDragging(), false);
    assert.deepEqual(interactions, [true, false]);
    await reply();
    if (releasing) assert.equal(await released, true, 'a cancelled drag cannot be interpreted as a click');
    assert.equal(motion.triggerSlingshot(), false);
    await motion.updateDrag(130, 100);
    await tick(50);
    assert.deepEqual(calls, [{ x: 0, y: 50, kind: 'drag' }]);
    assert.equal(state.mode, 'idle');
    motion.dispose();
  }
});

test('cancelled window moves rebase even a new drag queued before the reply, unless externally repositioned', async () => {
  for (const repositioned of [false, true]) {
    const { send, reply } = delayedMoves();
    const { motion, calls, state } = setup({ send, physics: { motionMode: 'stay' } });
    motion.beginDrag(100, 100);
    motion.updateDrag(400, 20); // Native clamp moves (50,50) to (180,0).
    motion.cancelDrag();
    if (repositioned) motion.initGeometry(bounds(75, 100));
    motion.beginDrag(120, 80);
    motion.updateDrag(110, 92);
    assert.equal(calls.length, 1);
    await reply();
    assert.deepEqual(calls[1], repositioned ? { x: 65, y: 112, kind: 'drag' } : { x: 170, y: 12, kind: 'drag' });
    await reply();
    motion.updateDrag(105, 95);
    assert.deepEqual(calls[2], repositioned ? { x: 60, y: 115, kind: 'drag' } : { x: 165, y: 15, kind: 'drag' });
    await reply();
    assert.equal(state.mode, 'idle');
    motion.dispose();
  }
});

test('P1-02 re-grab uses the last confirmed bounds, even with an unclamped release pending', async () => {
  const { send, reply } = delayedMoves();
  const { motion, calls, advance, tick, interactions } = setup({ send, physics: { motionMode: 'stay' } });
  motion.beginDrag(0, 0);
  motion.updateDrag(25, 5);
  await reply();
  motion.updateDrag(900, -900);
  const first = motion.endDrag();
  assert.deepEqual(interactions, [true, false]);
  motion.beginDrag(90, 90);
  advance(200);
  motion.updateDrag(100, 85);
  await reply();
  assert.deepEqual(calls, [
    { x: 75, y: 55, kind: 'drag' }, { x: 950, y: -850, kind: 'drag' }, { x: 85, y: 50, kind: 'drag' },
  ]);
  await reply();
  assert.equal(await first, true);
  assert.equal(motion.isDragging(), true);
  await motion.endDrag();
  await tick(50);
  assert.equal(calls.length, 3, 'old velocity must not launch the re-grabbed pet');
  assert.deepEqual(interactions, [true, false, true, false]);
  motion.dispose();
});

test('P1-03 late drag reply cannot rewind the latest slingshot frame or change its velocity', async () => {
  const { send, reply } = delayedMoves();
  const { motion, calls, tick, interactions } = setup({
    send, x: 100, y: 120, physics: { motionMode: 'stay', gravityPxPerSec2: 0 },
  });
  motion.beginDrag(100, 120);
  await tick(20);
  motion.updateDrag(110, 120);
  await tick(20);
  motion.updateDrag(120, 120);
  assert.equal(motion.triggerSlingshot(), true);
  assert.deepEqual(interactions, [true, false]);
  const launched = tick(20);
  assert.deepEqual(calls, [{ x: 110, y: 120, kind: 'drag' }]);
  await reply();
  assert.deepEqual(calls[1], { x: 107, y: 102, kind: 'toss' }); // 120 - 675 * 0.02, 120 - 900 * 0.02
  await reply();
  await launched;
  const next = tick(20);
  assert.deepEqual(calls[2], { x: 93, y: 84, kind: 'toss' });
  await reply();
  await next;
  motion.dispose();
});

test('P1-04 a delayed release never supersedes focus, sleep or a newer idle generation', async () => {
  for (const mode of ['focused', 'sleep_loop', 'idle']) {
    for (const duration of [20, 500]) { // fast toss and slow edge docking
      const { send, reply } = delayedMoves();
      const { motion, stateMachine, calls, tick, advance, classes } = setup({
        send, physics: { motionMode: 'stay' },
        machine: bus => createPetStateMachine({
          config: {}, bus, renderer: { play() {} }, audio: {},
          setIntervalFn: () => 1, clearIntervalFn() {},
        }),
      });
      stateMachine.start();
      motion.beginDrag(100, 100);
      advance(duration);
      motion.updateDrag(50, 100);
      const release = motion.endDrag();
      const previous = stateMachine.getVersion();
      if (mode === 'sleep_loop') stateMachine.startSleep();
      else stateMachine.toggleFocusMode();
      if (mode === 'idle') stateMachine.leaveFocusMode();
      assert.ok(stateMachine.getVersion() > previous);
      const before = stateMachine.getState();
      assert.equal(before.mode, mode);
      await reply();
      assert.equal(await release, true);
      await tick(50);
      assert.deepEqual(stateMachine.getState(), before);
      assert.equal(classes.size, 0);
      assert.deepEqual(calls, [{ x: 0, y: 50, kind: 'drag' }]);
      motion.dispose();
      stateMachine.dispose();
    }
  }
});

test('OS rounding away from a wall corrects the simulated position without reversing a walk', async () => {
  const { motion, calls, tick, classes } = setup({
    physics: { walkSpeedPxPerSec: 100 },
    send: ({ x, y }) => ({ ...move({ x: x + 1, y }), clampedX: true }),
  });
  await tick(50);
  await tick(50);
  assert.deepEqual(calls, [{ x: 55, y: 50, kind: 'roam' }, { x: 61, y: 50, kind: 'roam' }]);
  assert.deepEqual([...classes], ['walk-right']);
  motion.dispose();
});

test('horizontal roaming drops a gentle release straight down and walks only after settling', async () => {
  const { motion, calls, advance, tick, bus } = setup({
    x: 80, y: 180, physics: { motionMode: 'roam', roamStyle: 'horizontal' },
  });
  let settled = false;
  bus.on('motion:settled', () => { settled = true; });
  motion.beginDrag(90, 190);
  advance(50);
  await motion.updateDrag(100, 40);
  advance(200);
  assert.equal(await motion.endDrag(), true);
  for (let i = 0; i < 600 && !settled; i++) await tick(1000 / 120);
  assert.ok(settled);
  const tossCalls = calls.filter(c => c.kind === 'toss');
  assert.ok(tossCalls.length > 0, 'mid-air release must start gravity fall');
  assert.ok(calls.slice(1).every(c => c.kind === 'toss' && c.x === 90));
  assert.equal(move(tossCalls.at(-1)).bounds.y, 180, 'gentle mid-air release settles on the floor');
  await tick(50);
  assert.deepEqual(calls.at(-1), { x: 94, y: 180, kind: 'roam' });
  motion.dispose();
});

const chibi = require('../pet-packs/femme-chibi-webm/pack.json');
const screen = { id: 2, workArea: { x: 700, y: 40, width: 640, height: 540 } };
const standing = { top: 181, bottom: 32, left: 51, right: 51 };
const portrait = { width: 320, height: 440 };

test('a late crawl reply cannot restore wall insets after a clip change at the same position', async t => {
  const pending = Promise.withResolvers();
  const origin = { x: 900, y: 120, ...portrait };
  const result = { bounds: origin, workArea: screen.workArea };
  const { motion, bus, calls, tick, classes } = setup({
    physics: { motionMode: 'stay' }, send: pos => pos.kind === 'wall-crawl' ? pending.promise : result,
  });
  t.after(motion.dispose);
  motion.initGeometry(origin, [screen]);
  const play = stage => bus.emit('clip:changed', { clip: chibi.animations.idle[stage][0], canvas: chibi.canvas });
  play('C');
  const task = tick(50);
  play('B');
  assert.ok(!classes.has('wall-crawl'));
  assert.equal(calls.length, 1);
  pending.resolve(result);
  await task;
  assert.deepEqual(calls.at(-1), { x: 900, y: 120, insets: standing });
  await tick(50);
  assert.equal(calls.length, 2);
});

async function setupChibi(t, {
  score = 100, motionMode = 'follow', roamStyle = 'horizontal', x = 900, y = -100, media, cVariant = 0, random,
} = {}) {
  const css = new Map();
  const placements = [];
  const plays = [];
  const manifest = cVariant === null ? chibi : {
    ...chibi,
    animations: { ...chibi.animations, idle: { ...chibi.animations.idle, C: [chibi.animations.idle.C[cVariant]] } },
  };
  const runner = setup({
    physics: { motionMode, roamStyle }, media, random,
    style: { setProperty: (name, value) => css.set(name, value) },
    machine: bus => createPetStateMachine({
      config: { intoxication: { initialScore: score } }, bus, packManifest: manifest,
      renderer: { play(spec) { plays.push(spec); } }, audio: { play() {} }, setIntervalFn: () => 1, clearIntervalFn() {},
    }),
    send({ x, y, kind, insets }) {
      const { rect, ...contact } = clampWindowRectToDisplays({ x, y, ...portrait }, [screen], { insets });
      placements.push({
        ...rect, kind, insets,
        angle: parseFloat(css.get('--crawl-angle')),
        dive: parseFloat(css.get('--crawl-dive') || '0'),
      });
      return { ...contact, bounds: rect, edgePeek: detectEdgePeekInWorkAreas(rect, [screen], 26, { insets }) };
    },
  });
  t.after(() => { runner.motion.dispose(); runner.stateMachine.dispose(); });
  runner.motion.initGeometry({ x, y, ...portrait }, [screen]);
  runner.stateMachine.start();
  await Promise.resolve();
  async function frames(n, ms = 30) {
    for (let i = 0; i < n; i++) await runner.tick(ms);
    return placements.at(-1);
  }
  return { ...runner, css, placements, frames, plays };
}

const desktop = [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
const chibiSize = { width: 208, height: 286 };
function moveChibi({ x, y, insets }) {
  const { rect, ...contact } = clampWindowRectToDisplays({ x, y, ...chibiSize }, desktop, { insets });
  return { ...contact, bounds: rect };
}

function capsule(x, y, width = 40, height = 12) {
  return { x, y, width, height };
}

function coasterDriver(motion, initial) {
  let seq = 0, prevSolid = initial;
  motion.updateCoaster({ solid: initial, seq });
  return (solid, vx = 0, vy = 0) => {
    motion.updateCoaster({ solid, prevSolid, vx, vy, moved: true, seq: ++seq });
    prevSolid = solid;
  };
}

function sampledCoaster(motion, initial) {
  const drive = coasterDriver(motion, initial);
  let { samples } = sampleDrag([], initial, 0);
  return (solid, time) => {
    const point = sampleDrag(samples, solid, time);
    samples = point.samples;
    drive(solid, point.vx, point.vy);
    return point;
  };
}

function mockChatInteractions(t) {
  const { createAiChatService } = require('../src/main/services/ai-chat-service');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    requests.push(JSON.parse(JSON.parse(body).messages[0].content.split('\n').at(-1)));
    return Response.json({ choices: [{ message: { content: '好' } }] });
  });
  return async (recentEvents, shortTermMemory = true) => {
    const chat = createAiChatService({
      features: { aiChatAndWhisper: true, shortTermMemory },
      ai: { baseUrl: 'http://localhost:11434/v1', systemPrompt: 'base' },
    });
    try {
      assert.ok((await chat.reply({ message: '刚刚发生了什么', context: { recentEvents } })).ok);
      return requests.pop().recentInteractions;
    } finally {
      chat.stop();
    }
  };
}

test('杯垫慢推和拍飞只在采样至下一帧持续开启记忆时写入日志和聊天请求', async t => {
  const { createInteractionJournal } = await import('../src/renderer/core/interaction-journal.js');
  const chatInteractions = mockChatInteractions(t);
  for (const [speed, kind, summary] of [[150, 'coaster_push', '被杯垫推着挪动'], [900, 'coaster_bat', '被拿杯垫拍飞了']]) {
    for (const switches of [[false, false], [false, true], [true, false, true], [true, true]]) {
      const physics = { motionMode: 'stay' };
      const features = { dragAndToss: true, shortTermMemory: switches[0] };
      const { motion, bus, tick, calls } = setup({ physics, features, send: moveChibi });
      const journal = createInteractionJournal({ bus, enabled: switches[0], now: () => 0 });
      t.after(() => { motion.dispose(); journal.dispose(); });
      const events = [];
      bus.on('interaction:recorded', e => events.push(e.kind));
      motion.initGeometry({ x: 700, y: 200, ...chibiSize }, desktop);
      bus.emit('clip:changed', { clip: {}, canvas: chibi.canvas });
      await Promise.resolve();
      const drive = coasterDriver(motion, capsule(461, 350, 268, 30));
      drive(capsule(467, 350, 268, 30), speed);
      for (const shortTermMemory of switches.slice(1)) {
        journal.setEnabled(shortTermMemory);
        motion.updateConfig({ physics, features: { ...features, shortTermMemory } });
      }
      await tick(16);
      assert.ok(calls.at(-1).x > 700);
      assert.equal(motion.isTossing(), speed === 900);
      const allowed = switches.every(Boolean);
      const recentEvents = journal.snapshot();
      assert.deepEqual(await chatInteractions(recentEvents, switches.at(-1)), allowed ? ['刚刚：' + summary] : undefined);
      assert.deepEqual(recentEvents.map(e => e.kind), allowed ? [kind] : []);
      assert.deepEqual(events, allowed ? [kind] : [], [speed, ...switches].join('/'));
    }
  }
});

async function supportedChibi(t, { shortTermMemory, sleeping = false, dragAndToss = true }) {
  const { createInteractionJournal } = await import('../src/renderer/core/interaction-journal.js');
  const physics = { motionMode: 'stay', roamStyle: 'horizontal' };
  const features = { aiChatAndWhisper: true, dragAndToss, shortTermMemory };
  const plays = [];
  const { motion, bus, stateMachine, tick, calls } = setup({
    physics, features, send: moveChibi,
    machine: bus => createPetStateMachine({
      config: { features, physics }, bus, packManifest: chibi,
      renderer: { play: spec => plays.push(spec) }, audio: { play() {} },
      setIntervalFn: () => 1, clearIntervalFn() {},
    }),
  });
  const journal = createInteractionJournal({ bus, enabled: shortTermMemory, now: () => 0 });
  t.after(() => { journal.dispose(); motion.dispose(); stateMachine.dispose(); });
  const tray = y => capsule(650, y, 268, 30);
  const drive = sampledCoaster(motion, tray(465));
  motion.initGeometry({ x: 700, y: 200, ...chibiSize }, desktop);
  stateMachine.start();
  if (sleeping) {
    stateMachine.startSleep();
    plays.at(-1).onEnded();
    assert.equal(stateMachine.getState().mode, 'sleep_loop');
    journal.clear();
  }
  async function frames(n) {
    for (let i = 0; i < n; i++) await tick(16);
  }
  await frames(3);
  assert.equal(motion.isTossing(), false);
  function memory(enabled) {
    const config = { physics, features: { ...features, shortTermMemory: enabled } };
    journal.setEnabled(enabled);
    stateMachine.updateConfig(config);
    motion.updateConfig(config);
  }
  return { motion, stateMachine, journal, plays, calls, frames, memory, sample: (y, time) => drive(tray(y), time) };
}

test('聊天时下撤杯垫 5 DIP，恢复碰撞后正常落稳，仅全程开启记忆才写入日志与聊天请求', async t => {
  const chatInteractions = mockChatInteractions(t);
  for (const mode of ['off', 'toggle', 'multiple', 'supported', 'on']) {
    const { stateMachine, motion, journal, sample, frames, memory, plays, calls } = await supportedChibi(t, {
      shortTermMemory: mode === 'toggle' || mode === 'on',
    });
    stateMachine.setChatActive(true);
    sample(470, 120);
    await frames(1);
    if (mode === 'toggle') memory(false);
    if (mode !== 'on') memory(true);
    if (mode === 'multiple' || mode === 'supported') {
      sample(mode === 'multiple' ? 471 : 465, 160);
      await frames(8);
    }
    assert.equal(motion.isTossing(), false);
    stateMachine.setChatActive(false);
    if (mode === 'supported') {
      await frames(1);
      assert.equal(motion.isTossing(), false);
      sample(470, 280); // A new, independent withdrawal after support was confirmed.
    }
    await frames(10);
    assert.equal(plays.at(-1).label, 'throwLand_A');
    assert.equal(calls.at(-1).y, mode === 'multiple' ? 206 : 205);
    assert.equal(motion.isTossing(), false);
    const allowed = mode === 'on' || mode === 'supported';
    const events = journal.snapshot();
    assert.deepEqual(await chatInteractions(events), allowed ? ['刚刚：站到了杯垫上面'] : undefined, mode);
    assert.deepEqual(events, allowed ? [{ kind: 'coaster_ride', count: 1, agoSec: 0 }] : [], mode);
  }
});

test('禁用拖拽时熟睡撤垫，热更新不中止下落，暂停后重力续接也不跨代补记摔醒', async t => {
  const chatInteractions = mockChatInteractions(t);
  for (const mode of ['off', 'on', 'paused', 'pausedOn', 'toggle', 'split']) {
    const allowed = mode === 'on' || mode === 'pausedOn';
    const { motion, stateMachine, journal, sample, frames, memory, plays } = await supportedChibi(t, {
      shortTermMemory: allowed || mode === 'toggle', sleeping: true, dragAndToss: false,
    });
    if (mode === 'split') {
      motion.setPaused(true);
      sample(468, 60); // Still within the sleeper's support tolerance.
      memory(true);
      motion.setPaused(false);
    }
    sample(665, 120);
    await frames(1);
    assert.ok(motion.isTossing());
    const paused = mode === 'paused' || mode === 'pausedOn';
    if (paused) motion.setPaused(true);
    if (mode === 'toggle') memory(false);
    memory(true);
    if (paused) motion.setPaused(false);
    else assert.ok(motion.isTossing(), '只更新短期记忆不得取消杯垫下落');
    await frames(60);
    assert.equal(stateMachine.getState().mode, 'sleep_end');
    assert.equal(plays.at(-1).label, '醒来过渡');
    const events = journal.snapshot();
    assert.deepEqual(await chatInteractions(events), allowed ? ['刚刚：睡觉时摔落幅度太大被直接惊醒'] : undefined, mode);
    assert.deepEqual(events, allowed ? [{ kind: 'sleep_drop_wake', count: 1, agoSec: 0 }] : [], mode);
  }
});

test('关闭拖拽仍中止鼠标拎起、抛出、轻放下落和弹弓，杯垫拍飞继续', async t => {
  const physics = { motionMode: 'stay', roamStyle: 'horizontal' };
  for (const mode of ['drag', 'toss', 'release', 'slingshot', 'bat']) {
    const { motion, advance, tick } = setup({ physics });
    t.after(motion.dispose);
    if (mode === 'bat') {
      coasterDriver(motion, capsule(40, 70))(capsule(40, 68), 0, -900);
      await tick(16);
    } else {
      coasterDriver(motion, capsule(40, 100));
      motion.beginDrag(50, 50);
      advance(mode === 'release' ? 200 : 20);
      await motion.updateDrag(60, 50);
      if (mode === 'slingshot') assert.ok(motion.triggerSlingshot());
      else if (mode !== 'drag') await motion.endDrag();
    }
    assert.equal(motion.isTossing(), mode !== 'drag', mode);
    motion.updateConfig({ physics, features: { dragAndToss: false } });
    assert.equal(motion.isDragging(), false);
    assert.equal(motion.isTossing(), mode === 'bat', mode);
  }
});

test('熟睡托举、轻颠及撤走杯垫后的摔醒保留演出，过期采样不记账', async t => {
  const physics = { motionMode: 'stay', roamStyle: 'horizontal' };
  for (const [kind, y, vy] of [
    ['sleep_coaster_lift', 35, -100], ['sleep_coaster_bump', 35, -600], ['sleep_drop_wake', 260, 320],
  ]) {
    const toggles = kind === 'sleep_drop_wake' ? ['before', 'during', 'hide', 'never'] : ['before', 'never'];
    for (const toggle of toggles) {
      const { motion, tick, bus, calls, stateMachine } = setup({
        y: 20, physics, machine: bus => createPetStateMachine({
          config: {}, bus, renderer: { play() {} }, audio: { play() {} },
          setIntervalFn: () => 1, clearIntervalFn() {},
        }),
      });
      t.after(() => { motion.dispose(); stateMachine.dispose(); });
      stateMachine.startSleep();
      const events = [];
      bus.on('interaction:recorded', e => events.push(e.kind));
      const drive = coasterDriver(motion, capsule(40, 40));
      const change = shortTermMemory => motion.updateConfig({ physics, features: { dragAndToss: true, shortTermMemory } });
      if (toggle === 'hide') await tick(16);
      if (toggle === 'before' || toggle === 'hide') change(false);
      drive(capsule(40, y), 0, vy);
      if (toggle === 'hide') motion.updateCoaster({ solid: null, seq: 2 });
      change(true);
      await tick(16);
      if (kind === 'sleep_drop_wake') {
        if (toggle === 'during') { change(false); change(true); }
        for (let i = 0; i < 45 && stateMachine.getState().mode === 'sleep_loop'; i++) await tick(16);
        assert.notEqual(stateMachine.getState().mode, 'sleep_loop');
      } else {
        assert.ok(calls.at(-1).y < 20);
        assert.equal(motion.isTossing(), kind === 'sleep_coaster_bump');
      }
      assert.deepEqual(events, toggle === 'never' ? [kind] : [], kind + '/' + toggle);
    }
  }
});

test('杯垫从脚下向上拍飞到再次落稳沿用采样代次，下一次独立拍飞正常记账', async t => {
  const physics = { motionMode: 'stay', roamStyle: 'horizontal' };
  const { motion, tick, bus, calls } = setup({ physics });
  t.after(motion.dispose);
  const events = [];
  bus.on('interaction:recorded', e => events.push(e.kind));
  const drive = coasterDriver(motion, capsule(40, 70));
  const change = shortTermMemory => motion.updateConfig({ physics, features: { dragAndToss: true, shortTermMemory } });
  await tick(16);
  for (const y of [69, 68]) {
    if (y === 69) change(false);
    drive(capsule(40, y), 0, -900);
    change(true);
    await tick(16);
    assert.ok(motion.isTossing());
    for (let i = 0; i < 180 && motion.isTossing(); i++) await tick(16);
    assert.equal(motion.isTossing(), false);
    assert.equal(calls.at(-1).y + 20, y);
    assert.deepEqual(events, y === 69 ? [] : ['coaster_bat', 'coaster_ride']);
  }
});

test('跨代撤垫或合并接球后仍正常落稳，迟到的杯垫站立不写入新日志', async t => {
  for (const toggle of ['withdraw', 'catch', 'horizontal', 'never', 'horizontalOn']) {
    const physics = { motionMode: 'stay', roamStyle: 'horizontal' };
    const { motion, tick, bus, calls } = setup({ physics });
    t.after(motion.dispose);
    const events = [];
    bus.on('interaction:recorded', e => events.push(e.kind));
    const drive = coasterDriver(motion, capsule(40, 70));
    const change = shortTermMemory => motion.updateConfig({ physics, features: { dragAndToss: true, shortTermMemory } });
    await tick(16);
    if (toggle === 'withdraw') change(false);
    drive(capsule(40, 85), 0, 300);
    change(true);
    for (let i = 0; i < 4; i++) await tick(16);
    drive(capsule(40, 72), 0, -260);
    if (toggle === 'catch') { change(false); change(true); }
    if (toggle === 'horizontal') change(false);
    if (toggle === 'horizontal' || toggle === 'horizontalOn') drive(capsule(41, 72), 10);
    if (toggle === 'horizontal') change(true);
    drive(capsule(40, 56), 0, -500);
    for (let i = 0; i < 125; i++) await tick(16);
    assert.equal(calls.at(-1).y, 36);
    assert.deepEqual(events, toggle === 'never' || toggle === 'horizontalOn' ? ['coaster_ride'] : [], toggle);
  }
});

test('轻放到独立杯垫上只对齐鞋底，不吸到中心、不收杯，换片后仍踩实顶面', async t => {
  const { motion, stateMachine, placements, plays, advance, frames, bus } = await setupChibi(t, {
    score: 0, motionMode: 'stay', y: 172,
  });
  const shift = coasterDriver(motion, capsule(990, 529, 135));
  motion.beginDrag(1000, 300);
  motion.updateDrag(1040, 250);
  advance(200);
  await motion.endDrag();
  assert.equal(stateMachine.getState().mode, 'idle');
  assert.equal(stateMachine.getState().focusRemainingSec, 0);
  assert.ok(plays.every(p => p.label !== '收杯专注中'));
  const first = await frames(1);
  assert.deepEqual([first.x, first.y + first.height - first.insets.bottom], [940, 529]);
  bus.emit('clip:changed', { clip: { visualInsets: { top: 0.14, left: 0.2, right: 0.1, bottom: 0.15 } } });
  const last = await frames(8);
  assert.equal(last.y + last.height - last.insets.bottom, 529);
  const count = placements.length;
  await frames(10);
  assert.equal(placements.length, count);
  shift(capsule(750, 529, 135), -1250, 0);
  await frames(1);
  assert.equal(motion.isTossing(), true, '平抽走支撑只会掉下去');
  await frames(34);
  assert.equal(plays.at(-1).label, 'throwLand_A');
  assert.equal(placements.at(-1).y, 172);
});

test('在杯垫正上方轻放，自由落下后播放着陆起身，再横走到边缘踩空', async t => {
  const { motion, stateMachine, placements, plays, advance, frames } = await setupChibi(t, {
    score: 0, motionMode: 'roam', y: 172,
  });
  coasterDriver(motion, capsule(956, 490, 60));
  motion.beginDrag(1000, 300);
  await motion.updateDrag(1000, 125);
  advance(200);
  await motion.endDrag();
  assert.ok(motion.isTossing());
  const land = await frames(55);
  assert.equal(plays.at(-1).label, 'throwLand_A');
  assert.equal(land.y + land.height - land.insets.bottom, 490);
  assert.ok(placements.some(p => p.kind === 'toss' && p.y < land.y));
  assert.ok(!motion.isTossing());
  plays.at(-1).onEnded();
  await frames(1);
  assert.equal(stateMachine.getMovePhase(), 'start');
  plays.at(-1).onEnded();
  await frames(20);
  assert.equal(placements.at(-1).y, land.y);
  for (let i = 0; i < 60 && !motion.isTossing(); i++) await frames(1);
  assert.ok(motion.isTossing());
  assert.ok(placements.at(-1).x + placements.at(-1).insets.left >= 1016);
  await frames(35);
  assert.equal(placements.at(-1).y, 172);
});

test('向下重甩在杯垫顶连弹两次，三次触顶都有轻响，最终原地起身', async t => {
  const { motion, tick, calls, advance, bus, stateMachine } = setup({
    x: 50, y: 5, physics: { motionMode: 'stay', bounceDamping: 0.62 },
  });
  t.after(motion.dispose);
  const phases = [], contacts = [];
  stateMachine.setDragState = phase => phases.push(phase);
  bus.on('motion:coaster-hit', () => contacts.push(calls.length));
  coasterDriver(motion, capsule(30, 120, 90, 3));
  motion.beginDrag(50, 5);
  advance(50);
  await motion.updateDrag(50, 65);
  await motion.endDrag();
  for (let i = 0; i < 160; i++) await tick(16);
  const ys = calls.map(p => p.y);
  assert.equal(contacts.length, 3);
  assert.ok(ys.every(y => y <= 100));
  assert.equal(ys.filter((y, i) => y === 100 && ys[i + 1] < 100).length, 2);
  assert.equal(ys.at(-1), 100);
  assert.deepEqual(phases, ['lift', 'fall', 'land']);
  assert.equal(motion.isTossing(), false);
});

test('斜抛落到杯垫上贴面减速滑行，滑过边缘当帧恢复下落', async t => {
  const { motion, tick, calls, advance, stateMachine } = setup({
    x: 10, y: 50, physics: { motionMode: 'stay', roamStyle: 'free2d' },
  });
  t.after(motion.dispose);
  const phases = [];
  stateMachine.setDragState = phase => phases.push(phase);
  coasterDriver(motion, capsule(40, 82, 44));
  motion.beginDrag(10, 50);
  advance(50);
  await motion.updateDrag(40, 55);
  await motion.endDrag();
  for (let i = 0; i < 20 && phases.length < 4; i++) await tick(16);
  assert.deepEqual(phases, ['lift', 'fall', 'land', 'fall']);
  const slide = calls.filter(p => p.y === 62);
  assert.ok(slide.length >= 3);
  assert.ok(slide.at(-1).x >= 84);
  await tick(40);
  assert.ok(calls.at(-1).y > 62 && calls.at(-1).x > slide.at(-1).x);
});

test('高速抛掷撞左右侧或底面，单帧跨过薄杯垫时仍以独立的 0.84 系数反弹', async t => {
  for (const [axis, sign, start, release, solid, face] of [
    ['x', 1, 5, 65, capsule(95, 56, 3), 75],
    ['x', -1, 175, 115, capsule(102, 56, 3), 105],
    ['y', -1, 175, 115, capsule(50, 102, 40, 3), 105],
  ]) {
    const css = new Map();
    const { motion, tick, calls, advance, bus } = setup({
      [axis]: start, physics: { motionMode: 'stay', gravityPxPerSec2: 0, bounceDamping: 0.5 },
      style: { setProperty: (k, v) => css.set(k, v) },
    });
    t.after(motion.dispose);
    let clicks = 0;
    bus.on('motion:coaster-hit', () => clicks++);
    coasterDriver(motion, solid);
    motion.beginDrag(0, 0);
    advance(50);
    await motion.updateDrag(axis === 'x' ? release - start : 0, axis === 'y' ? release - start : 0);
    await motion.endDrag();
    await tick(50);
    assert.equal(calls.at(-1)[axis], face);
    assert.notEqual(css.get('--pet-scale-x'), '1');
    await tick(20);
    assert.equal(calls.at(-1)[axis], face - sign * Math.round(1200 * 0.84 * 0.02));
    assert.equal(clicks, 1);
  }
});

test('拖杯垫慢推保留每一段位移，500ms 内只响一次，顶住右墙后上托一次并站稳', async t => {
  const { motion, calls, tick, bus } = setup({ physics: { motionMode: 'stay' } });
  t.after(motion.dispose);
  let clicks = 0;
  bus.on('motion:coaster-hit', () => clicks++);
  const push = coasterDriver(motion, capsule(0, 52));
  push(capsule(15, 52), 150);
  push(capsule(20, 52), 150);
  await tick(16);
  assert.deepEqual(calls.at(-1), { x: 60, y: 50, kind: 'push' });
  assert.equal(clicks, 1);
  push(capsule(25, 52), 200);
  await tick(500);
  assert.equal(clicks, 2);
  for (let x = 30; x <= 160; x += 5) {
    push(capsule(x, 52), 200);
    await tick(20);
    assert.deepEqual(calls.at(-1), { x: Math.min(180, x + 40), y: x > 140 ? 32 : 50, kind: 'push' });
  }
  const count = calls.length;
  assert.equal(calls.at(-1).x, 180);
  assert.equal(calls.filter(p => p.y === 32).length, 1);
  for (let i = 0; i < 30; i++) await tick(16);
  assert.equal(calls.length, count);
  assert.ok(!motion.isTossing());
});

test('从鞋底慢抬能当电梯，150% DPI 原生回包差 1 DIP 不反复下落或重发', async t => {
  const { motion, calls, tick, stateMachine } = setup({
    x: 55, y: 60, physics: { motionMode: 'stay', roamStyle: 'horizontal' },
    send: ({ x, y }) => ({ ...move({ x, y: y - y % 2 }), clampedY: Boolean(y % 2) }),
  });
  t.after(motion.dispose);
  const phases = [];
  stateMachine.setDragState = phase => phases.push(phase);
  const lift = coasterDriver(motion, capsule(45, 80));
  for (const y of [75, 70, 65]) {
    lift(capsule(45, y), 0, -100);
    await tick(50);
    assert.equal(calls.at(-1).y, y - 20);
  }
  for (let i = 0; i < 45; i++) await tick(16);
  assert.equal(calls.length, 3);
  assert.deepEqual(phases, []);
  lift(null);
  await tick(32);
  assert.deepEqual(phases, ['fall']);
});

test('水平挥拍刚到 380 DIP/s 门槛时，即使只有 20 Hz 也能自然跃过 30 DIP 杯垫无阶跃突刺', async t => {
  for (const hz of [20, 30, 60, 144]) {
    const { motion, calls, tick, stateMachine } = setup({
      x: 50, y: 180, physics: { motionMode: 'stay', gravityPxPerSec2: 1450, bounceDamping: 0.62 },
    });
    t.after(motion.dispose);
    const launches = [];
    stateMachine.setDragState = (phase, velocity) => { if (phase === 'fall') launches.push(velocity); };
    const swipe = coasterDriver(motion, capsule(10, 170, 40, 30));
    swipe(capsule(12, 170, 40, 30), 380);
    for (let i = 0; i < hz / 2; i++) await tick(1000 / hz);
    assert.deepEqual(launches, [{ vx: 437, vy: -360 }]);
    const height = 180 - Math.min(...calls.map(p => p.y));
    assert.ok(height > 40 && Math.abs(height - 360 ** 2 / (2 * 1450)) < 1, `${hz} Hz: ${height} DIP`);
    assert.ok(calls.at(-1).y > 180 - height, '越过最高点后开始下落');
  }
});

test('从头顶往下拍只有大力扣杀才向下飞，同一拍不会再撞一次底面', async t => {
  for (const speed of [390, 420, 421]) {
    const { motion, tick, calls, bus } = setup({ y: 100, physics: { motionMode: 'stay' } });
    t.after(motion.dispose);
    let hits = 0;
    bus.on('motion:coaster-hit', () => hits++);
    const push = coasterDriver(motion, capsule(40, 70, 40, 30));
    push(capsule(40, 74, 40, 30), 0, speed);
    for (let frame = 0; frame < 4; frame++) await tick(16);
    assert.equal(hits, 1);
    assert.equal(calls.length, 4);
    const dir = speed > 420 ? 1 : -1;
    assert.ok(calls.every((p, i) => dir * (p.y - (calls[i - 1]?.y ?? 100)) > 0));
    assert.ok(calls.every(p => p.y + 20 <= 74 || p.y >= 104));
  }
});

test('左右墙角动态铲起稳定站上杯垫不弹飞，只有极速猛拍墙角才向屏内高抛', async t => {
  for (const dir of [-1, 1]) {
    for (const action of ['lift', 'dynamic_scoop', 'slam', 'near']) {
      const wall = dir < 0 ? 0 : 180;
      const x = action === 'near' ? wall - dir * 6 : wall;
      const { motion, tick, calls, stateMachine } = setup({
        x, y: 180, physics: { motionMode: 'stay', roamStyle: 'horizontal' },
      });
      t.after(motion.dispose);
      const launches = [];
      stateMachine.setDragState = (phase, velocity) => { if (phase === 'fall') launches.push(velocity); };
      const at = step => capsule((dir < 0 ? x + 20 : x - 40) + dir * step, 170, 40, 30);
      const push = coasterDriver(motion, at(0));
      if (action === 'lift' || action === 'dynamic_scoop') {
        const speed = action === 'dynamic_scoop' ? 480 : 125;
        push(at(2), dir * speed);
        push(at(6), dir * speed);
        await tick(16);
        assert.deepEqual(calls, [{ x: wall, y: 150, kind: 'push' }]);
        await tick(500);
        assert.ok(!motion.isTossing(), `${action}: 墙角铲起后应稳稳站上杯垫而非爆射弹飞`);
        assert.equal(calls.length, 1);
        push(null);
        await tick(32);
        assert.deepEqual(launches, [{ vx: 0, vy: 0 }]);
        continue;
      }
      push(at(action === 'near' ? 2 : 8), dir * 700);
      for (let i = 0; i < 8; i++) await tick(16);
      assert.deepEqual(launches, [{ vx: -dir * 805, vy: -460 }]);
      const airborne = calls.filter(p => p.kind === 'toss');
      assert.equal(airborne.length, 8);
      assert.ok(airborne.every((p, i) => p.y + 20 < 170 && dir * (p.x - (airborne[i - 1]?.x ?? x)) < 0));
    }
  }
});

test('空中下落时水平挪动杯垫接住她只做蹦床弹跳，不触发暴力全垒打加速', async t => {
  const { motion, tick, calls, stateMachine } = setup({
    x: 90, y: 50, physics: { motionMode: 'stay', gravityPxPerSec2: 1450 },
  });
  t.after(motion.dispose);
  const launches = [];
  stateMachine.setDragState = (phase, velocity) => { if (phase === 'fall') launches.push(velocity); };
  // 轻拖松手让她垂直下落（先放好静止杯垫再挪动接球）
  const driver = coasterDriver(motion, capsule(20, 120, 80, 30));
  motion.beginDrag(100, 60);
  motion.updateDrag(100, 65);
  await tick(16);
  motion.updateDrag(100, 66);
  await motion.endDrag();
  // 先水平把杯垫滑到她脚下同时继续以 450 DIP/s 横向挪动，确保触发顶面接住而非暴力横拍
  const { motion: m2, tick: t2, calls: c2, stateMachine: sm2, bus: b2 } = setup({
    x: 80, y: 95, physics: { motionMode: 'stay', gravityPxPerSec2: 1450 },
  });
  t.after(m2.dispose);
  const l2 = [];
  let hits = 0;
  b2.on('motion:coaster-hit', () => hits++);
  sm2.setDragState = (phase, velocity) => { if (phase === 'fall') l2.push(velocity); };
  // 主动让角色在空中自由下落
  const d2 = coasterDriver(m2, capsule(20, 125, 80, 30));
  m2.beginDrag(90, 100);
  m2.updateDrag(90, 106);
  await t2(16);
  m2.updateDrag(90, 107);
  await m2.endDrag();
  // 在空中下落接近杯垫顶面时，以 450 DIP/s 水平挪动杯垫迎上去接住她
  for (let i = 0; i < 6; i++) {
    d2(capsule(30 + i * 8, 125, 80, 30), 450, 0);
    await t2(16);
  }
  // 全程未触发二次暴力 launch（只有最初落地/下落，没有 500+ 突然横飙）
  assert.ok(l2.length <= 1, `moving tray catch must not re-launch as a homerun bat (launches=${JSON.stringify(l2)})`);
  assert.ok(c2.every(p => p.x < 135), 'moving tray catch must not blast pet horizontally across the screen');
  assert.ok(hits >= 1, 'tray catch still plays gentle contact feedback');
  void driver;
  void launches;
  void calls;
});

test('连续慢推含深重叠、空帧、每帧多笔和 150% DPI 滞后回包，始终单调横移且只柔和压缩', async t => {
  for (const dir of [-1, 1]) {
    const pending = [], scales = [], tilts = [];
    const { motion, tick, calls, classes } = setup({
      x: 100, y: 170, physics: { motionMode: 'roam', roamStyle: 'horizontal' },
      style: { setProperty(name, value) {
        if (name === '--pet-scale-x') scales.push(Number(value));
        if (name === '--pet-tilt-deg') tilts.push(parseFloat(value));
      } },
      send: rect => new Promise(resolve => pending.push(round => {
        const result = move({ x: rect.x + round, y: rect.y - round });
        resolve({ ...result, clampedX: true, clampedY: true });
      })),
    });
    t.after(motion.dispose);
    const at = n => capsule((dir < 0 ? 105 : 75) + dir * n, 188);
    const push = coasterDriver(motion, at(0));
    for (let i = 0; i < 16; i++) {
      for (let j = 1; j <= 4; j++) {
        push(at(i * 4 + j), dir * 125);
        if (j % 2 === 0) {
          tick(8);
          tick(8);
        }
      }
      for (const round of [-1, 1]) {
        assert.equal(pending.length, 1);
        pending.shift()(round);
        await Promise.resolve();
        tick(8);
      }
      assert.equal(pending.length, 0, '不补发被舍入的旧位置');
    }
    assert.deepEqual(calls, Array.from({ length: 32 }, (_, i) => ({
      x: 100 + dir * (17 + 2 * i), y: 170, kind: 'push',
    })));
    assert.ok(tilts.every(angle => angle === 0));
    assert.ok(scales.length > 3 && scales.every((s, i) => s >= 0.96 && s <= (scales[i - 1] ?? 1)));
    assert.equal(scales.at(-1), 0.96);
    assert.equal(classes.size, 0);
  }
});

test('烂醉贴右墙时横拍切到更宽的腾空动作，首帧就朝屏内飞且鞋底始终在杯垫上方', async t => {
  const { motion, frames, placements, plays } = await setupChibi(t, {
    motionMode: 'stay', x: 1097, y: 172, cVariant: 1,
  });
  const start = placements.at(-1);
  assert.equal(start.x + start.width - start.insets.right, 1340);
  const left = start.x + start.insets.left;
  const swipe = coasterDriver(motion, capsule(left - 100, 544, 100, 30));
  swipe(capsule(left - 96, 544, 100, 30), 700);
  await frames(6, 16);
  assert.equal(plays.at(-1).file, chibi.animations.drag.airFall_C_fast.file);
  const airborne = placements.filter(p => p.kind === 'toss');
  assert.equal(airborne.length, 6);
  let prev = 1340;
  for (const p of airborne) {
    const right = p.x + p.width - p.insets.right;
    assert.ok(right < prev);
    assert.ok(p.y + p.height - p.insets.bottom < 544);
    prev = right;
  }
});

test('迎面慢推替换在途散步并延长休息，旧回包即使报撞墙也不丢失最新接触点', async t => {
  const pending = [];
  const { motion, classes, calls, tick } = setup({
    physics: { roamStyle: 'free2d', roamPauseMinMs: 500, walkSpeedPxPerSec: 100 },
    random: () => 0, send: rect => new Promise(resolve => pending.push((result = move(rect)) => resolve(result))),
  });
  t.after(motion.dispose);
  const task = tick(500);
  tick(50);
  assert.ok(classes.has('walk-right'));
  const push = coasterDriver(motion, capsule(80, 50));
  push(capsule(65, 50), -100);
  tick(16);
  assert.equal(classes.size, 0);
  pending.shift()(move({ x: 180, y: 50 }));
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), { x: 45, y: 50, kind: 'push' });
  pending.shift()();
  await task;
  await tick(490);
  assert.equal(calls.length, 2);
});

test('一拍穿过全身也会从原位发射，反向连拍和乱序事件不会改写飞行速度', async t => {
  const { motion, calls, tick, stateMachine, bubbles, bus } = setup({
    physics: { motionMode: 'stay', gravityPxPerSec2: 0 },
  });
  t.after(motion.dispose);
  const launches = [];
  let clicks = 0;
  bus.on('motion:coaster-hit', () => clicks++);
  stateMachine.setDragState = (phase, velocity) => { if (phase === 'fall') launches.push(velocity); };
  const swipe = coasterDriver(motion, capsule(0, 50));
  swipe(capsule(160, 50), 800);
  await tick(10);
  assert.deepEqual(calls.at(-1), { x: 59, y: 45, kind: 'toss' });
  swipe(capsule(55, 50), -1500);
  motion.updateCoaster({ seq: 1, solid: capsule(55, 47), moved: true, prevSolid: capsule(0, 47), vx: 900, vy: 0 });
  await tick(10);
  assert.deepEqual(calls.at(-1), { x: 68, y: 25, kind: 'toss' });
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0], { vx: 920, vy: -480 });
  assert.equal(clicks, 1);
  assert.match(bubbles[0], /杯垫/);
  for (const elapsed of [300, 2300]) {
    motion.initGeometry(bounds(50, 50), displays);
    motion.updateCoaster({ seq: elapsed, solid: capsule(0, 50) });
    motion.updateCoaster({ seq: elapsed + 1, solid: capsule(145, 50), prevSolid: capsule(0, 50),
      moved: true, vx: 800, vy: 0 });
    await tick(elapsed);
    assert.equal(bubbles.length, elapsed === 300 ? 1 : 2);
  }
  assert.notEqual(bubbles[0], bubbles[1]);
  assert.equal(launches.length, 3);
});

test('杯垫一帧越过全身后停在前方，刚拍飞的角色不会撞到同一拍的背面弹回', async t => {
  const { motion, calls, tick, bus } = setup({ physics: { motionMode: 'stay', gravityPxPerSec2: 0 } });
  t.after(motion.dispose);
  let clicks = 0;
  bus.on('motion:coaster-hit', () => clicks++);
  const swipe = coasterDriver(motion, capsule(0, 40));
  swipe(capsule(74, 40), 800);
  for (let frame = 0; frame < 5; frame++) await tick(16);
  assert.equal(clicks, 1);
  assert.ok(calls.at(-1).x > 114);
  assert.ok(calls.every((p, i) => !i || p.x > calls[i - 1].x));
});

test('沿底边起步或持续横走时撞到杯垫，先原地刹停再向反方向迈步', async t => {
  for (const start of [true, false]) {
    const { motion, stateMachine, plays, frames, placements } = await setupChibi(t, {
      score: 0, motionMode: 'roam', x: 800, y: 172, media: { currentTime: 0.9, duration: 1 },
    });
    const left = start ? 1096 : 1110;
    coasterDriver(motion, capsule(left, 545, 110, 30));
    await frames(1);
    if (!start) {
      assert.equal(stateMachine.getMovePhase(), 'start');
      plays.at(-1).onEnded();
    }
    const stop = await frames(12);
    assert.equal(stop.x + stop.width - stop.insets.right, left);
    assert.equal(stateMachine.getMovePhase(), 'stop');
    assert.equal(plays.at(-1).file, chibi.animations.move.walkStopRight.file);
    const count = placements.length;
    await frames(3);
    assert.equal(placements.length, count);
    plays.at(-1).onEnded();
    assert.equal(plays.at(-1).file, chibi.animations.move.walkStartLeft.file);
    assert.ok((await frames(2)).x < stop.x);
  }
});

test('全屏散步撞到杯垫顶边只反转纵轴，沿着斜向走开', async t => {
  const { motion, tick, calls } = setup({
    physics: { roamStyle: 'free2d', walkSpeedPxPerSec: 100 * Math.SQRT2 },
    random: () => 0.125,
  });
  t.after(motion.dispose);
  coasterDriver(motion, capsule(40, 72, 90));
  await tick(5000);
  assert.deepEqual(calls.at(-1), { x: 55, y: 52, kind: 'roam' });
  await tick(50);
  assert.deepEqual(calls.at(-1), { x: 60, y: 47, kind: 'roam' });
});

test('跟随鼠标沿杯垫侧面滑动，绕过下边缘后可以继续靠近鼠标', async t => {
  const { motion, tick, calls } = setup({ physics: { motionMode: 'follow', walkSpeedPxPerSec: 150 } });
  t.after(motion.dispose);
  coasterDriver(motion, capsule(74, 30, 40, 60));
  for (let i = 0; i < 16; i++) {
    motion.updateFollowPointer(450, 350);
    await tick(30);
  }
  const side = calls.filter(p => p.y < 90);
  assert.ok(side.length >= 5);
  assert.ok(side.every(p => p.x === 54));
  assert.ok(side.every((p, i) => !i || p.y > side[i - 1].y));
  assert.ok(calls.at(-1).x > 54 && calls.at(-1).y > 90);
});

test('贴杯垫跟随时即使移窗回包慢两帧，重新抓取仍从已确认的实际位置开始', async t => {
  const { send, reply } = delayedMoves();
  const { motion, tick, calls } = setup({ send, physics: { motionMode: 'follow', walkSpeedPxPerSec: 160 } });
  t.after(motion.dispose);
  coasterDriver(motion, capsule(70, 0, 40, 170));
  motion.updateFollowPointer(450, 420);
  for (let i = 0; i < 3; i++) {
    tick(16);
    tick(16);
    await reply();
  }
  const confirmed = calls.at(-2);
  assert.ok(confirmed.y > 50 && confirmed.x === 50);
  motion.beginDrag(60, 60);
  const drag = motion.updateDrag(50, 60);
  await reply();
  assert.deepEqual(calls.at(-1), { x: 40, y: confirmed.y, kind: 'drag' });
  await reply();
  await drag;
});

test('碰碰车撞静止挡板反射，主动迎球挥拍加速，全程留在碰碰车动画', async t => {
  const distances = [];
  for (const moving of [false, true]) {
    const { motion, calls, tick, bus } = setup({ physics: { motionMode: 'stay' }, random: () => 0.1 });
    t.after(motion.dispose);
    let clicks = 0;
    bus.on('motion:coaster-hit', () => clicks++);
    bus.emit('clip:changed', { clip: { behavior: 'bumper-bounce' } });
    const swipe = coasterDriver(motion, capsule(moving ? 95 : 72, 30, 65, 40));
    if (moving) swipe(capsule(70, 30, 65, 40), -600);
    await tick(30);
    const hit = calls.at(-1);
    if (!moving) assert.equal(hit.x, 52);
    await tick(30);
    const after = calls.at(-1);
    assert.ok(after.x < hit.x && after.y < hit.y);
    assert.equal(after.kind, 'bumper-bounce');
    assert.ok(motion.isBumperBouncing() && !motion.isTossing());
    assert.equal(clicks, 1);
    distances.push(Math.hypot(after.x - hit.x, after.y - hit.y));
  }
  assert.ok(distances[1] > distances[0] * 1.5);
});

test('专注、贴边、互动、聊天、按住角色或暂停期间，不受推挤也不积攒挥拍', async t => {
  for (const mode of ['focused', 'edge_peek', 'action', 'chat', 'held', 'paused']) {
    const { motion, tick, calls, bubbles, state } = setup({ physics: { motionMode: 'stay' } });
    t.after(motion.dispose);
    const swipe = coasterDriver(motion, capsule(0, 50));
    if (mode === 'held') motion.beginDrag(0, 0);
    else if (mode === 'paused') motion.setPaused(true);
    else if (mode === 'chat') state.chat = true;
    else state.mode = mode;
    swipe(capsule(40, 50), 200);
    if (mode !== 'paused') await tick(16);
    swipe(capsule(130, 50), 1200);
    if (mode === 'paused') motion.setPaused(false);
    if (mode === 'held') await motion.endDrag();
    state.chat = false;
    state.mode = 'idle';
    await tick(16);
    assert.equal(calls.length, 0, mode);
    assert.equal(bubbles.length, 0, mode);
    assert.ok(!motion.isTossing(), mode);
  }
});

test('睡眠时杯垫慢推会渐进顶起上托，平稳抬着到处放，向下快撤留在新位，快颠仅微弱弹起不吵醒', async t => {
  const { motion, tick, calls, bubbles, state, stateMachine } = setup({
    physics: { motionMode: 'stay', roamStyle: 'free2d' },
  });
  t.after(motion.dispose);
  state.mode = 'sleep_loop';
  const dragCalls = [];
  stateMachine.setDragState = (phase, vel) => dragCalls.push([phase, vel]);

  // 初始角色位于 (50, 50)，尺寸 20x20（底边 y=70）；杯垫从左侧贴底 y=60..90 慢慢推入
  const drive = coasterDriver(motion, capsule(10, 60, 40, 30));
  drive(capsule(15, 60, 40, 30), 120);
  await tick(16);
  const step1 = calls.at(-1);
  assert.ok(step1.y < 50 && step1.y > 40, '第一段慢推应渐进抬升而非一步瞬移');
  assert.equal(step1.kind, 'push');
  assert.ok(!motion.isTossing());

  // 继续慢推完全铲上杯垫顶面（y=40）
  for (let x = 20; x <= 40; x += 5) {
    drive(capsule(x, 60, 40, 30), 120);
    await tick(16);
  }
  assert.equal(calls.at(-1).y, 40, '慢推完成后稳稳趴在杯垫顶面');
  const carriedX = calls.at(-1).x;

  // 向上抬起并向右平移（抬着到处放）
  drive(capsule(55, 45, 40, 30), 120, -100);
  await tick(16);
  assert.deepEqual(calls.at(-1), { x: carriedX + 15, y: 25, kind: 'push' });
  drive(capsule(70, 50, 40, 30), 120, 40);
  await tick(16);
  assert.deepEqual(calls.at(-1), { x: carriedX + 30, y: 30, kind: 'push' });

  // 向下轻撤杯垫（vy > 180）：free2d 下稳稳留在新位置继续熟睡
  const placed = calls.at(-1);
  drive(capsule(70, 95, 40, 30), 0, 320);
  await tick(16);
  assert.equal(calls.at(-1).x, placed.x);
  assert.equal(calls.at(-1).y, placed.y);
  assert.ok(!motion.isTossing());

  // 快速轻颠：触发微弱弹力轻起，不切坠落动画、不弹清醒台词、绝不唤醒
  drive(capsule(70, 50, 40, 30), 0, -600);
  await tick(16);
  assert.ok(motion.isTossing());
  assert.equal(state.mode, 'sleep_loop');
  assert.equal(dragCalls.length, 0);
  assert.equal(bubbles.length, 0);
});

test('睡眠时轻落保持熟睡，超过落地冲击阈值则自动惊醒并记录互动事件', async t => {
  // 1) 低矮轻落（约 30 DIP）：不触发惊醒
  {
    const { motion, tick, state, stateMachine, bus } = setup({
      physics: { motionMode: 'stay', roamStyle: 'horizontal', gravityPxPerSec2: 1450 },
    });
    t.after(motion.dispose);
    state.mode = 'sleep_loop';
    let woke = null;
    stateMachine.wakeUp = opts => { woke = opts; state.mode = 'sleep_end'; };
    const events = [];
    bus.on('interaction:recorded', e => events.push(e));
    // 将角色先放到靠近地面（bottom=160，地板 200，净落差 40 DIP）的杯垫上，再抽走杯垫
    motion.initGeometry(bounds(50, 140), displays);
    const drive = coasterDriver(motion, capsule(40, 160, 40, 30));
    drive(capsule(40, 195, 40, 30), 0, 300);
    for (let i = 0; i < 30; i++) await tick(16);
    assert.equal(woke, null, '40 DIP 低落不应惊醒熟睡角色');
    assert.equal(state.mode, 'sleep_loop');
  }

  // 2) 高处重摔（净落差 ~150 DIP，触地速度 >= 560 DIP/s）：自动惊醒
  {
    const { motion, tick, state, stateMachine } = setup({
      physics: { motionMode: 'stay', roamStyle: 'horizontal', gravityPxPerSec2: 1450 },
    });
    t.after(motion.dispose);
    state.mode = 'sleep_loop';
    let woke = null;
    stateMachine.wakeUp = opts => { woke = opts; state.mode = 'sleep_end'; };
    motion.initGeometry(bounds(50, 20), displays);
    const drive = coasterDriver(motion, capsule(40, 40, 40, 30));
    drive(capsule(40, 260, 40, 30), 0, 320);
    for (let i = 0; i < 45 && !woke; i++) await tick(16);
    assert.deepEqual(woke, { reason: 'sleep_drop_wake', record: true });
    assert.equal(state.mode, 'sleep_end');
  }
});

test('熟睡托到屏幕顶部后继续慢抬、平移和停留，保持支撑直至杯垫撤离', async t => {
  for (const [left, top, offset] of [[0, 0, 50], [0, 0, 0], [0, 0, 180], [-320, -120, 50]]) {
    const screens = [{ id: 1, workArea: { x: left, y: top, width: 200, height: 200 } }];
    const x = left + offset;
    const { motion, tick, calls, state, stateMachine, bus } = setup({
      physics: { motionMode: 'roam', roamStyle: 'horizontal' }, send: rect => move(rect, screens),
    });
    t.after(motion.dispose);
    motion.initGeometry(bounds(x, top + 1), screens);
    state.mode = 'sleep_loop';
    stateMachine.wakeUp = () => assert.fail('贴顶托举不应摔醒');
    bus.emit('clip:changed', { clip: {} });
    const trayX = left + Math.max(0, Math.min(160, offset - 10));
    const drive = coasterDriver(motion, capsule(trayX, top + 21));
    for (const y of [16, 11, 6]) {
      drive(capsule(trayX, top + y), 0, -100);
      await tick(50);
      assert.equal(motion.isTossing(), false);
      assert.deepEqual([calls.at(-1).x, calls.at(-1).y], [x, top]);
    }
    const dx = offset === 180 ? -5 : 5;
    drive(capsule(trayX + dx, top + 6), dx * 20);
    for (let i = 0; i < 125; i++) await tick(16);
    assert.deepEqual([calls.at(-1).x, calls.at(-1).y], [x + dx, top]);
    assert.equal(motion.isTossing(), false);
    drive(null);
    await tick(16);
    assert.equal(motion.isTossing(), true);
  }
});

test('正式体型熟睡托顶，快撤 5 DIP 或隐藏恢复含 1 DIP 偏差都能继续平移，不横跳摔醒', async t => {
  const screens = [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  const size = { width: 208, height: 286 };
  for (const restoreY of [null, -118, -117]) {
    const { motion, tick, calls, state, stateMachine, bus } = setup({
      physics: { motionMode: 'stay', roamStyle: 'horizontal' },
      send({ x, y, insets }) {
        const { rect, ...contact } = clampWindowRectToDisplays({ x, y, ...size }, screens, { insets });
        return { ...contact, bounds: rect };
      },
    });
    t.after(motion.dispose);
    motion.initGeometry({ x: 700, y: -117, ...size }, screens);
    state.mode = 'sleep_loop';
    stateMachine.wakeUp = () => assert.fail('贴顶仍有支撑');
    bus.emit('clip:changed', { clip: {}, canvas: chibi.canvas });
    await Promise.resolve();
    const tray = (y, x = 670) => capsule(x, y, 268, 30);
    const drive = coasterDriver(motion, tray(148));
    for (let y = 143; y >= 113; y -= 5) {
      drive(tray(y), 0, -100);
      await tick(50);
    }
    for (let i = 0; i < 30; i++) await tick(16);
    assert.equal(calls.at(-1).y, -118);
    if (restoreY === null) drive(tray(118), 0, 312.5);
    else {
      motion.setPaused(true);
      motion.initGeometry({ x: 700, y: restoreY, ...size }, screens);
      motion.setPaused(false);
    }
    for (let i = 0; i < 125; i++) {
      await tick(16);
      assert.equal(motion.isTossing(), false);
    }
    assert.ok(calls.every(({ x }) => x === 700));
    drive(tray(restoreY === null ? 118 : 113, 675), 100);
    await tick(50);
    assert.deepEqual([calls.at(-1).x, calls.at(-1).y], [705, -118]);
    drive(tray(165, 675), 0, 320);
    await tick(16);
    assert.ok(motion.isTossing(), '撤出脚底后才允许下落');
  }
});

for (const [stage, initialScore] of [['A', 0], ['B', 50], ['C', 100]]) {
  const variants = chibi.animations.drag['throwLand_' + stage];
  for (const top of [146, 147, 148]) {
    test(`正式角色包 ${stage} 连续上托至 y=${top}，各款着陆回待机不横跳、不重复落地，撤垫才下落`, async t => {
      let roll = 0.5;
      t.mock.method(Math, 'random', () => roll);
      async function replay(index, start, step, gravity) {
        const physics = gravity ? { motionMode: 'stay', roamStyle: 'horizontal' }
          : { motionMode: 'roam', roamStyle: 'free2d' };
        const plays = [], events = [];
        const { motion, stateMachine, tick, calls, bus } = setup({
          physics, send: moveChibi,
          machine: bus => createPetStateMachine({
            config: { physics, intoxication: { initialScore } }, bus, packManifest: chibi,
            renderer: { play: spec => plays.push(spec) }, audio: { play() {} },
            setIntervalFn: () => 1, clearIntervalFn() {},
          }),
        });
        t.after(() => { motion.dispose(); stateMachine.dispose(); });
        bus.on('motion:coaster-hit', e => events.push(e.kind));
        bus.on('motion:bounce', e => events.push(e.source));
        bus.on('motion:land', e => events.push(e.source));
        bus.on('motion:settled', () => events.push('settled'));
        const tray = (y, x = 670) => capsule(x, y, 268, 30);
        motion.initGeometry({ x: 700, y: start - 265, ...chibiSize }, desktop);
        roll = 0.5; // 烂醉也从普通站姿开始，避开爬墙、碰碰车。
        stateMachine.start();
        await Promise.resolve();
        const sample = sampledCoaster(motion, tray(start));
        roll = (index + 0.5) / variants.length; // 起跳时状态机会预选着陆片。
        sample(tray(start - 14), 16);
        await tick(step);
        assert.equal(plays.at(-1).label, 'airFall_' + stage);
        sample(tray(top), 32);
        await tick(step);
        if (top === 146) assert.deepEqual(events, ['bounce', 'settled']);
        // 恰好放得下腾空碰撞体时，允许原有顶面双弹先结束。
        for (let i = 0; i < 30 && motion.isTossing(); i++) await tick(step);
        const land = plays.at(-1);
        assert.equal(land.file, variants[index].file);
        assert.equal(events.filter(e => e === 'settled').length, 1);
        const count = events.length;
        // 保持到着陆片结束，用播放器的结束回调切回待机，再观察 120 帧。
        for (let frame = 0; frame < 420; frame++) {
          if (frame === 300) land.onEnded();
          await tick(step);
          const { y, insets } = calls.at(-1);
          const height = chibiSize.height - insets.top - insets.bottom;
          assert.equal(y + insets.top, Math.max(0, top - height), land.file);
          assert.equal(motion.isTossing(), false);
        }
        assert.equal(stateMachine.getState().mode, 'idle');
        assert.equal(plays.length, 4, '待机 → 腾空 → 着陆 → 待机');
        assert.equal(events.length, count, '着陆后不再反弹或重复落地');
        assert.ok(calls.every(p => p.x === 700), land.file);
        if (!gravity) return;

        const idleY = calls.at(-1).y;
        sample(tray(top), 8000);
        if (start === 380) {
          sample(tray(240), 8016);
        } else {
          sample(tray(top, 671), 8016);
          await tick(step);
          assert.equal(motion.isTossing(), false, '仍有水平重叠时保持支撑');
          sample(tray(top, 1020), 8032);
        }
        await tick(step);
        assert.ok(motion.isTossing());
        await tick(step);
        assert.ok(calls.at(-1).y > idleY);
        assert.ok(calls.every(p => p.x === 700), '横撤也应垂直落下');
        assert.equal(events.length, count, '撤垫不能变成拍飞');
      }
      for (const index of variants.keys()) {
        for (const start of [380, 196]) {
          for (const step of [16, 1000 / 60]) {
            await replay(index, start, step, false);
            await replay(index, start, step, true);
          }
        }
      }
    });
  }
}

test('正式角色包三态贴顶后隐藏再恢复（含着陆中途隐藏与双时序），不横跳且撤垫后正常下落', async t => {
  let roll = 0.5;
  t.mock.method(Math, 'random', () => roll);
  for (const [stage, initialScore] of [['A', 0], ['B', 50], ['C', 100]]) {
    const variants = chibi.animations.drag['throwLand_' + stage];
    for (const top of [146, 147, 148]) {
      for (const midLanding of [false, true]) {
        for (const coasterAfterGeometry of [false, true]) {
          for (const gravity of [false, true]) {
            const physics = gravity ? { motionMode: 'stay', roamStyle: 'horizontal' }
              : { motionMode: 'roam', roamStyle: 'free2d' };
            const plays = [], events = [];
            let currentBounds = { x: 700, y: 380 - 265, ...chibiSize };
            const { motion, stateMachine, tick, calls, bus } = setup({
              physics,
              send(rect) {
                const res = moveChibi(rect);
                currentBounds = { ...res.bounds };
                return res;
              },
              machine: bus => createPetStateMachine({
                config: { physics, intoxication: { initialScore } }, bus, packManifest: chibi,
                renderer: { play: spec => plays.push(spec) }, audio: { play() {} },
                setIntervalFn: () => 1, clearIntervalFn() {},
              }),
            });
            t.after(() => { motion.dispose(); stateMachine.dispose(); });
            bus.on('motion:coaster-hit', e => events.push(e.kind));
            const tray = (y, x = 670) => capsule(x, y, 268, 30);
            motion.initGeometry(currentBounds, desktop);
            roll = 0.5;
            stateMachine.start();
            await Promise.resolve();
            let seq = 1;
            const pushSolid = (solid, prevSolid, moved = false, vx = 0, vy = 0) => {
              motion.updateCoaster({ seq: ++seq, solid, prevSolid, moved, vx, vy });
            };
            const sample = sampledCoaster(motion, tray(380));
            roll = 0.5 / variants.length; // 选 v1（top=111 与 idle top=118 存在 7 DIP 差异）
            sample(tray(366), 16);
            await tick(16);
            sample(tray(top), 32);
            await tick(16);
            for (let i = 0; i < 30 && motion.isTossing(); i++) await tick(16);
            if (!midLanding) {
              plays.at(-1).onEnded();
              await tick(16);
            }
            const beforeHide = { ...currentBounds };
            const beforeEvents = events.length;
            // 模拟真实托盘隐藏：覆盖生产顺序（先清杯垫 → cancelDrag → 暂停）及反向顺序
            seq = 100;
            if (midLanding) {
              pushSolid(null, tray(top), false);
              motion.cancelDrag();
              motion.setPaused(true);
            } else {
              motion.setPaused(true);
              pushSolid(null, tray(top), false);
            }
            // 模拟真实托盘显示：两种主进程恢复时序
            if (coasterAfterGeometry) {
              motion.initGeometry(beforeHide, desktop);
              pushSolid(tray(top), null, false);
            } else {
              pushSolid(tray(top), null, false);
              motion.initGeometry(beforeHide, desktop);
            }
            motion.setPaused(false);
            for (let f = 0; f < 30; f++) {
              await tick(16);
              assert.equal(currentBounds.x, 700, JSON.stringify({ stage, top, midLanding, coasterAfterGeometry, gravity, f, currentBounds }));
              assert.equal(motion.isTossing(), false);
            }
            assert.equal(events.length, beforeEvents);
            // 恢复后真正水平撤走杯垫：底边模式应垂直下落
            if (gravity) {
              pushSolid(tray(top, 1020), tray(top), true, 600, 0);
              await tick(16);
              assert.ok(motion.isTossing(), '恢复后撤走杯垫应正常下落');
              await tick(16);
              assert.equal(currentBounds.x, 700);
            }
            // 托盘「复位位置」将窗口移离天花板时，不得把角色重新吸回天花板
            motion.setPaused(true);
            pushSolid(null, tray(top, 1020), false);
            currentBounds = { x: 700, y: 400, ...chibiSize };
            motion.initGeometry(currentBounds, desktop);
            pushSolid(tray(top), null, false);
            motion.setPaused(false);
            await tick(16);
            assert.ok(currentBounds.y >= 400, '复位位置后不得被旧贴顶标记吸回天花板');
          }
        }
      }
    }
  }
});

async function supportedLift(t, sleeping, fullSize = true, start = fullSize ? 465 : 70) {
  let pos;
  const { motion, tick, state, stateMachine, bus } = setup({
    physics: { motionMode: 'stay', roamStyle: 'horizontal' },
    send(rect) {
      const result = fullSize ? moveChibi(rect) : move(rect);
      pos = result.bounds;
      return result;
    },
  });
  t.after(motion.dispose);
  if (sleeping) state.mode = 'sleep_loop';
  stateMachine.wakeUp = () => assert.fail('上托后不应坠地摔醒');
  if (fullSize) {
    motion.initGeometry({ x: 700, y: start - 265, ...chibiSize }, desktop);
    bus.emit('clip:changed', { clip: {}, canvas: chibi.canvas });
    await Promise.resolve();
  }
  const hits = [];
  bus.on('motion:coaster-hit', e => hits.push(e.kind));
  const tray = (y, dx = 0) => fullSize ? capsule(670 + dx, y, 268, 30) : capsule(40 + dx, y);
  const drag = sampledCoaster(motion, tray(start));
  const sample = (y, ms, dx) => drag(tray(y, dx), ms);
  async function checkLift(y, { step = 16, bounce = true, flight = bounce } = {}) {
    const top = fullSize ? Math.max(-118, y - 265) : y - 20;
    hits.length = 0;
    for (let frame = 0; frame < 160; frame++) {
      await tick(step);
      assert.ok(pos.y <= top, `第 ${frame} 帧穿底，窗口 y=${pos.y}，应 ≤ ${top}`);
      if (!flight) assert.equal(pos.y, top);
      if (!frame || !flight) {
        assert.deepEqual(hits, bounce ? ['bounce'] : []);
        assert.equal(motion.isTossing(), flight);
      }
    }
    assert.equal(motion.isTossing(), false);
    assert.equal(pos.y, top);
    if (sleeping) assert.equal(state.mode, 'sleep_loop');
  }
  return { motion, tick, sample, checkLift };
}

test('熟睡轻颠后落回杯垫，冷却内再次猛托仍随顶面移动，贴顶时也不再弹', async t => {
  for (const y of [316, 315, 302, 254, 184, 146]) {
    const { motion, tick, sample, checkLift } = await supportedLift(t, true);
    sample(444, 50);
    for (let i = 0; i < 5; i++) await tick(50);
    assert.ok(motion.isTossing());
    sample(404, 266);
    await tick(16);
    assert.equal(motion.isTossing(), false);
    sample(y, 282); // 首次轻颠后 232 ms，仍在 260 ms 冷却期内。
    await checkLift(y, { bounce: false });
  }
});

for (const sleeping of [false, true]) {
  const mode = sleeping ? '熟睡' : '清醒';
  test(mode + '杯垫回拉后猛托，60 Hz、16 种首帧相位及 129 ms 跨帧均不穿底或重复反弹', async t => {
    async function replay(step, phase, end, fullSize, drop = 15) {
      const { tick, sample, checkLift } = await supportedLift(t, sleeping, fullSize);
      const start = fullSize ? 465 : 70;
      const final = fullSize ? 365 : 52;
      let previous = 0, frame = phase || step;
      for (const [time, y, dx] of [[48, start + drop], [113, start + 2], [117, start + 2, 1], [end, final]]) {
        while (frame <= time) {
          await tick(frame - previous);
          previous = frame;
          frame += step;
        }
        sample(y, time, dx);
      }
      // 小夹具 85 → 52 在 81 ms 内仅 407 DIP/s，改从 87 回拉才越过睡眠轻颠门槛。
      const slowCarry = sleeping && !fullSize && end === 129 && drop === 15;
      await checkLift(final, { step, bounce: !slowCarry });
    }
    for (const fullSize of [true, false]) {
      await replay(1000 / 60, 0, 121, fullSize);
      for (let phase = 0; phase < 16; phase++) await replay(16, phase, 121, fullSize);
      await replay(16, 0, 129, fullSize);
    }
    await replay(16, 0, 129, false, 17);
  });

  test(mode + '站稳后单笔上托 88 至 220 DIP，从新顶面起跳，净空不足时贴顶留在杯垫上', async t => {
    for (const lift of [88, 89, 102, 150, 177, 200, 220]) {
      for (const y of [465 - lift, 147, 146]) {
        const { tick, sample, checkLift } = await supportedLift(t, sleeping, true, y + lift);
        for (let i = 0; i < 3; i++) await tick(16);
        sample(y, 48);
        await checkLift(y, { bounce: sleeping || y >= 147, flight: y >= 147 });
      }
    }
  });

  test(mode + '上升途中杯垫再抬高 220 DIP，保留原有弹起，贴顶后继续上推直至撤垫', async t => {
    for (const y of [231, 146]) {
      const { motion, tick, sample, checkLift } = await supportedLift(t, sleeping, true, y + 234);
      sample(y + 220, 16);
      await tick(16);
      assert.ok(motion.isTossing());
      sample(y, 32);
      await checkLift(y, { bounce: false, flight: y === 231 });
      if (y === 146) {
        // 每段停留 160 帧，重采样当前位置后再快速上推或下撤。
        const hold = 160 * 16;
        sample(146, 16 + hold);
        sample(113, 32 + hold);
        await checkLift(113, { bounce: sleeping, flight: false });
        sample(113, 16 + 2 * hold);
        sample(200, 32 + 2 * hold);
        await tick(16);
        assert.ok(motion.isTossing(), '完全撤去支撑后才能下落');
      }
    }
  });

  test((sleeping ? '熟睡' : '清醒') + '真实滑窗回拉滞后、横向反转或夹入同高横移都只从最终顶面弹一次', async t => {
    const { createInteractionJournal } = await import('../src/renderer/core/interaction-journal.js');
    const chatInteractions = mockChatInteractions(t);
    for (const fullSize of [false, true]) {
      const cases = [{ lag: true }, { lag: false, jitter: true }, { lag: true, jitter: true }];
      for (const flatSteps of [1, 3]) {
        cases.push({ lag: true, flatSteps });
        if (fullSize) cases.push({ lag: true, flatSteps, lift: 100 });
      }
      for (const { lag, jitter, flatSteps = 0, lift = 18 } of cases) {
        const { motion, tick, calls, state, bus } = setup({
          physics: { motionMode: 'stay', roamStyle: 'horizontal' }, send: fullSize ? moveChibi : move,
        });
        t.after(motion.dispose);
        if (sleeping) state.mode = 'sleep_loop';
        if (fullSize) {
          motion.initGeometry({ x: 700, y: 200, ...chibiSize }, desktop);
          bus.emit('clip:changed', { clip: {}, canvas: chibi.canvas });
          await Promise.resolve();
        }
        const events = [];
        const journal = createInteractionJournal({ bus, now: () => 0 });
        t.after(journal.dispose);
        bus.on('motion:settled', () => events.push('settled'));
        bus.on('motion:land', () => events.push('land'));
        bus.on('motion:coaster-hit', e => events.push(e.kind));
        bus.on('interaction:recorded', e => events.push(e.kind));
        const tray = (dy, dx = 0) => fullSize ? capsule(670 + dx, 465 + dy, 268, 30) : capsule(40 + dx, 70 + dy);
        const sample = sampledCoaster(motion, tray(0));
        for (let i = 0; i < 3; i++) await tick(16);
        sample(tray(15), 48);
        for (let i = 0; i < 4; i++) await tick(16);
        assert.ok(motion.isTossing());
        const first = sample(tray(2, jitter ? 1 : 0), lag ? 113 : 121);
        for (let i = 0; i < flatSteps; i++) sample(tray(2, i + 1), 117 + i);
        const last = sample(tray(-lift, jitter ? -1 : 0), lag ? 121 : 129);
        assert.equal(first.vy > 0, lag);
        assert.ok(last.vy < -400);
        if (jitter) assert.ok(first.vx * last.vx < 0);
        await tick(16);
        assert.deepEqual(events, ['bounce']);
        const top = tray(-lift).y - (fullSize ? 265 : 20);
        assert.equal(calls.at(-1).y, top);
        assert.deepEqual(await chatInteractions(journal.snapshot()), undefined);
        await tick(16);
        assert.ok(calls.at(-1).y < top);
        if (lift === 100) assert.equal(calls.at(-1).y, sleeping ? 95 : 89);
        else if (flatSteps) assert.equal(calls.at(-1).y, top - (sleeping ? 1 : 3));
        for (let i = 0; i < 125; i++) {
          await tick(16);
          assert.ok(calls.at(-1).y <= top, '反弹至落稳之间不得穿透');
        }
        assert.equal(events.filter(e => e === 'settled').length, 1);
        assert.equal(calls.at(-1).y, top);
        assert.deepEqual(journal.snapshot(), sleeping ? [] : [{ kind: 'coaster_ride', count: 1, agoSec: 0 }]);
      }
    }
  });

  test((sleeping ? '熟睡' : '清醒') + '轻接后只有同高横移，保留落稳与后续平移', async t => {
    const { motion, state, bus, tick, calls } = setup({ physics: { motionMode: 'stay', roamStyle: 'horizontal' } });
    t.after(motion.dispose);
    if (sleeping) state.mode = 'sleep_loop';
    const events = [];
    bus.on('motion:settled', () => events.push('settled'));
    bus.on('motion:coaster-hit', e => events.push(e.kind));
    bus.on('interaction:recorded', e => events.push(e.kind));
    const sample = sampledCoaster(motion, capsule(40, 70));
    await tick(16);
    sample(capsule(40, 85), 48);
    for (let i = 0; i < 4; i++) await tick(16);
    sample(capsule(40, 72), 113);
    sample(capsule(41, 72), 117);
    await tick(16);
    assert.deepEqual(events, sleeping ? ['settled', 'land', 'sleep_coaster_lift'] : ['coaster_ride', 'settled', 'land']);
    assert.deepEqual([calls.at(-1).x, calls.at(-1).y], [sleeping ? 51 : 50, 52]);
  });

  test((sleeping ? '熟睡' : '清醒') + '杯垫向上接住后同帧下撤分离，不把下撤合入上抛', async t => {
    const { motion, state, bus, tick, calls } = setup({ physics: { motionMode: 'stay', roamStyle: 'horizontal' } });
    t.after(motion.dispose);
    if (sleeping) state.mode = 'sleep_loop';
    const hits = [];
    bus.on('motion:coaster-hit', e => hits.push(e.kind));
    const drive = coasterDriver(motion, capsule(40, 70));
    await tick(16);
    drive(capsule(40, 85), 0, 300);
    for (let i = 0; i < 4; i++) await tick(16);
    drive(capsule(40, 72), 0, -500);
    drive(capsule(40, 105), 0, 600);
    await tick(16);
    assert.deepEqual(hits, ['bounce']);
    assert.equal(calls.at(-1).y, 52);
    await tick(16);
    assert.ok(calls.at(-1).y < 52);
  });

  test((sleeping ? '熟睡' : '清醒') + '同一帧两次向上接球仅反弹一次，不提前落稳或钻到下方', async t => {
    const { motion, tick, calls, state, bus } = setup({
      physics: { motionMode: 'stay', roamStyle: 'horizontal' },
    });
    t.after(motion.dispose);
    if (sleeping) state.mode = 'sleep_loop';
    const events = [];
    bus.on('motion:settled', () => events.push('settled'));
    bus.on('motion:coaster-hit', e => events.push(e.kind));
    bus.on('interaction:recorded', e => events.push(e.kind));
    const drive = coasterDriver(motion, capsule(40, 70));
    await tick(16);
    drive(capsule(40, 85), 0, 300);
    for (let i = 0; i < 4; i++) await tick(16);
    drive(capsule(40, 72), 0, -260);
    drive(capsule(40, 56), 0, -500);
    await tick(16);
    assert.deepEqual(events, ['bounce']);
    assert.equal(calls.at(-1).y, 36);
    await tick(16);
    assert.ok(calls.at(-1).y < 36);
    for (let i = 0; i < 125; i++) await tick(16);
    assert.equal(events.filter(e => e === 'settled').length, 1);
    assert.equal(calls.at(-1).y, 36);
  });

  test((sleeping ? '熟睡' : '清醒') + '短落时杯垫向上接住，一次决定反弹或落稳并提交脚底坐标', async t => {
    for (const speed of [-812.5, -260]) {
      const { motion, tick, calls, state, bus } = setup({
        physics: { motionMode: 'stay', roamStyle: 'horizontal' },
      });
      t.after(motion.dispose);
      if (sleeping) state.mode = 'sleep_loop';
      const events = [];
      bus.on('motion:settled', () => events.push('settled'));
      bus.on('motion:coaster-hit', ({ kind }) => events.push(kind));
      const drive = coasterDriver(motion, capsule(40, 70));
      await tick(16);
      drive(capsule(40, 85), 0, 300);
      for (let i = 0; i < 4; i++) await tick(16);
      assert.ok(motion.isTossing());
      drive(capsule(40, 72), 0, speed);
      await tick(speed < -280 ? 16 : 50);
      if (speed < -280) {
        assert.deepEqual(events, ['bounce']);
        assert.ok(motion.isTossing());
      } else {
        assert.ok(events.includes('land'));
        assert.equal(motion.isTossing(), false);
        assert.equal(calls.at(-1).y, 52);
      }
      for (let i = 0; i < 125; i++) await tick(16);
      assert.equal(events.filter(event => event === 'settled').length, 1);
      assert.equal(motion.isTossing(), false);
      assert.equal(calls.at(-1).y + 20, 72);
    }
  });
}

test('睡着时从侧面铲起一半再反向抽走杯垫，水平模式立即下落，自由模式留在原处', async t => {
  for (const roamStyle of ['horizontal', 'free2d']) {
    const { motion, tick, calls, state, bus } = setup({
      y: 180, physics: { motionMode: 'stay', roamStyle },
    });
    t.after(motion.dispose);
    state.mode = 'sleep_loop';
    bus.emit('clip:changed', { clip: {} });
    const drive = coasterDriver(motion, capsule(10, 190, 40, 10));
    drive(capsule(15, 190, 40, 10), 120);
    await tick(16);
    const liftedY = calls.at(-1).y;
    assert.ok(liftedY > 170 && liftedY < 180);
    for (let i = 0; i < 30; i++) await tick(16);
    assert.equal(motion.isTossing(), false, '半托时仍有支撑');
    drive(capsule(10, 190, 40, 10), -120);
    await tick(16);
    assert.equal(motion.isTossing(), roamStyle === 'horizontal');
    for (let i = 0; i < 60; i++) await tick(16);
    assert.equal(calls.at(-1).y, roamStyle === 'horizontal' ? 180 : liftedY);
    assert.equal(motion.isTossing(), false);
  }
});

test('睡眠下落途中暂停再恢复，水平模式从已确认位置继续落地', async t => {
  const { motion, tick, calls, state, bus } = setup({
    y: 120, physics: { motionMode: 'roam', roamStyle: 'horizontal' },
  });
  t.after(motion.dispose);
  state.mode = 'sleep_loop';
  bus.emit('clip:changed', { clip: {} });
  const drive = coasterDriver(motion, capsule(40, 140));
  drive(capsule(40, 220), 0, 320);
  for (let i = 0; i < 5; i++) await tick(16);
  assert.ok(motion.isTossing() && calls.at(-1).y > 120 && calls.at(-1).y < 180);
  motion.setPaused(true);
  assert.equal(motion.isTossing(), false);
  motion.setPaused(false);
  for (let i = 0; i < 60; i++) await tick(16);
  assert.equal(calls.at(-1).y, 180);
  assert.equal(motion.isTossing(), false);
});

test('150% DPI 触地回读比目标高 1 DIP，逻辑落点保持在地板且不再重发', async t => {
  const { motion, tick, calls, state, bus } = setup({
    y: 65, physics: { motionMode: 'roam', roamStyle: 'horizontal' },
    send(rect) {
      const result = move(rect);
      if (result.hitBottom) {
        result.bounds.y--;
        result.clampedY = true;
      }
      return result;
    },
  });
  t.after(motion.dispose);
  state.mode = 'sleep_loop';
  bus.emit('clip:changed', { clip: {} });
  let settled = 0;
  bus.on('motion:settled', () => settled++);
  const drive = coasterDriver(motion, capsule(40, 85));
  drive(capsule(40, 220), 0, 320);
  for (let i = 0; i < 60; i++) await tick(16);
  const count = calls.length;
  assert.equal(calls.at(-1).y, 180);
  for (let i = 0; i < 120; i++) await tick(16);
  assert.equal(settled, 1);
  assert.equal(motion.isTossing(), false);
  assert.equal(calls.length, count);
});

test('睡眠首次触地速度及惊醒判定不随 0、16、48、100ms 的主进程回包延迟变化', async t => {
  // 115 DIP 的原始复现和阈值两侧。后者用 10 个 50ms 积分步精确命中目标速度。
  for (const target of [513.648, 559, 560, 561]) {
    const exact = target !== 513.648;
    const y = exact ? 32 : 65;
    const gravity = exact ? target / (0.5 * 0.82) : 1450;
    for (const delay of [0, 16, 48, 100]) {
      const gate = Promise.withResolvers();
      let pending = false;
      const { motion, tick, state, stateMachine, bus, calls } = setup({
        y, physics: { motionMode: 'stay', roamStyle: 'horizontal', gravityPxPerSec2: gravity },
        send(rect) {
          const result = move(rect);
          if (!result.hitBottom || pending) return result;
          pending = true;
          return delay ? gate.promise.then(() => result) : result;
        },
      });
      t.after(motion.dispose);
      state.mode = 'sleep_loop';
      let woke = 0;
      stateMachine.wakeUp = () => woke++;
      const impacts = [];
      for (const event of ['motion:land', 'motion:bounce']) {
        bus.on(event, ({ source, impactVy }) => { if (source === 'floor') impacts.push(impactVy); });
      }
      const drive = coasterDriver(motion, capsule(40, y + 20));
      drive(capsule(40, 220), 0, 320);
      let task;
      for (let i = 0; i < 60 && !pending; i++) {
        task = tick(exact ? 50 : 16);
        if (!pending) await task;
      }
      assert.ok(pending, '首次触底应送达主进程');
      assert.equal(calls.at(-1).y, 180);
      for (let ms = delay; ms > 0; ms -= 16) tick(Math.min(ms, 16));
      assert.equal(impacts.length, 0, '确认前不提前落地');
      gate.resolve();
      await task;
      assert.ok(Math.abs(impacts[0] - target) < 1e-6, JSON.stringify({ delay, target, impacts }));
      assert.equal(woke, Number(target >= 560), JSON.stringify({ delay, target }));
    }
  }
});

test('熟睡时从脚底轻颠或从侧面拍起，反弹音效均带睡眠衰减标志', async t => {
  for (const fromSide of [false, true]) {
    const { motion, tick, state, bus } = setup({ physics: { motionMode: 'stay' } });
    t.after(motion.dispose);
    state.mode = 'sleep_loop';
    const hits = [];
    bus.on('motion:coaster-hit', hit => hits.push(hit));
    if (fromSide) {
      const drive = coasterDriver(motion, capsule(10, 55));
      drive(capsule(20, 55), 600);
    } else {
      const drive = coasterDriver(motion, capsule(40, 70));
      drive(capsule(40, 60), 0, -600);
    }
    await tick(16);
    assert.ok(motion.isTossing());
    assert.deepEqual(hits[0], { kind: 'bounce', sleeping: true });
    if (!fromSide) {
      // 轻颠后上升，撞到移至头顶的静止杯垫底面。
      motion.updateCoaster({ seq: 2, solid: capsule(40, 26) });
      await tick(16);
      await tick(16);
      assert.deepEqual(hits[1], { kind: 'bounce', sleeping: true });
    }
  }
});

test('抛掷撞墙、触地和弹弓发射分别触发对应的物理音效事件', async t => {
  const { motion, tick, bus } = setup({
    physics: { motionMode: 'stay', gravityPxPerSec2: 1450, bounceDamping: 0.72 },
  });
  t.after(motion.dispose);
  const events = [];
  bus.on('motion:bounce', payload => events.push(['bounce', payload.source]));
  bus.on('motion:land', payload => events.push(['land', payload.source]));
  bus.on('motion:slingshot', () => events.push(['slingshot']));

  // 右键弹弓猛射，撞墙并落回地板
  motion.beginDrag(50, 50);
  motion.updateDrag(30, 50);
  await tick(16);
  assert.equal(motion.triggerSlingshot(), true);
  for (let i = 0; i < 60; i++) await tick(16);
  assert.ok(events.some(([type]) => type === 'slingshot'), '弹弓应触发 slingshot 音效');
  assert.ok(events.some(([type, src]) => type === 'bounce' && (src === 'wall' || src === 'ceiling' || src === 'floor')),
    '高速四处弹应触发 bounce 音效');
  assert.ok(events.some(([type]) => type === 'land'), '最终着陆应触发 land 音效');
});

test('烂醉贴着四壁爬行或吸壁变身时，杯垫横扫不改变演出轨迹', async t => {
  for (const cVariant of [0, 7, 8]) {
    const options = { cVariant, motionMode: 'stay', random: () => 0.1 };
    const play = await setupChibi(t, options);
    const reference = await setupChibi(t, options);
    const swipe = coasterDriver(play.motion, capsule(600, 400, 100, 150));
    swipe(capsule(1250, 400, 100, 150), 1500);
    await play.frames(20);
    await reference.frames(20);
    assert.deepEqual(play.placements, reference.placements);
    assert.equal(play.bubbles.length, 0);
  }
});

test('wall-crawl attaches to the floor first, then completes four clockwise dive-and-pop corner turns', async t => {
  const { frames, classes, placements, calls, css } = await setupChibi(t);
  const livePose = () => ({
    angle: parseFloat(css.get('--crawl-angle') || '0'),
    dive: parseFloat(css.get('--crawl-dive') || '0'),
  });
  assert.ok(classes.has('wall-crawl'));
  assert.ok((await frames(4)).y < 140, 'entry is interpolated');
  assert.equal((await frames(5)).y, 140);
  const walls = [
    { angle: 0, axis: 'y', value: 140, step: -1, side: 'bottom', inset: 0 },
    { angle: 90, axis: 'x', value: 700, step: -1, side: 'left', inset: 0 },
    { angle: 180, axis: 'y', value: -80, step: 1, side: 'top', inset: 120 },
    { angle: 270, axis: 'x', value: 1020, step: 1, side: 'right', inset: 0 },
  ];
  for (const { angle, axis, value, step, side, inset } of walls) {
    const start = placements.at(-1);
    assert.equal(start.angle, angle);
    assert.equal(livePose().dive, 0);
    assert.equal(start.insets[side], inset);
    assert.equal(start[axis], value);
    const along = axis === 'x' ? 'y' : 'x';
    assert.equal(Math.sign((await frames(5))[along] - start[along]), step);
    let current = placements.at(-1);
    for (let n = 0; livePose().dive === 0 && livePose().angle === angle && n < 1200; n++) {
      assert.equal(current[axis], value);
      current = await frames(1);
    }
    assert.equal(livePose().angle, angle, 'corner dive stays flush with current wall before swapping');
    assert.ok(livePose().dive > 0, 'corner turn dives into wall instead of rotating diagonally');
    let maxDive = livePose().dive;
    let sawSwapHidden = false;
    const nextAngle = (angle + 90) % 360;
    for (let n = 0; (livePose().angle !== nextAngle || livePose().dive > 0) && n < 30; n++) {
      const p = livePose();
      assert.ok(p.angle === angle || p.angle === nextAngle, 'no exposed diagonal angle');
      if (p.angle === nextAngle && p.dive >= 100) sawSwapHidden = true;
      maxDive = Math.max(maxDive, p.dive);
      await frames(1);
    }
    assert.ok(maxDive >= 100, 'dives completely behind the wall edge');
    assert.ok(sawSwapHidden, '90deg swap happens while fully clipped behind the wall');
    assert.equal(livePose().angle, nextAngle);
    assert.equal(livePose().dive, 0);
  }
  for (const [i, pos] of placements.entries()) {
    assert.equal(pos.kind, 'wall-crawl');
    assert.ok(pos.x === calls[i].x && pos.y === calls[i].y, 'no corrective clamp even during turns');
    assert.ok(pos.x + pos.insets.left >= 700 && pos.y + pos.insets.top >= 40);
    assert.ok(pos.x + pos.width - pos.insets.right <= 1340 && pos.y + pos.height - pos.insets.bottom <= 580);
  }
});

test('crawl speed follows the 2-beat tiptoe scuttle video phase with smooth clock blending', async t => {
  const { createWallCrawl } = await import('../src/renderer/core/wall-crawl.js');
  const [clip] = chibi.animations.idle.C;
  const crawl = createWallCrawl(portrait, clip.visualInsets, clip.baselineRatio);
  const speed = (time, media) => (900 - crawl.advance(900, 140, screen.workArea, 0.02, time, media).x) / 0.02;
  assert.ok(Math.abs(speed(0) - 58) < 1e-8);
  assert.ok(Math.abs(speed(125) - 72) < 1e-8);
  assert.ok(Math.abs(speed(250) - 58) < 1e-8);
  assert.ok(Math.abs(speed(375) - 72) < 1e-8);
  assert.ok(Math.abs(speed(500, { duration: 0, currentTime: 0 }) - 58) < 1e-8);
  assert.ok(Math.abs(speed(125, { duration: 0.5, currentTime: NaN }) - 72) < 1e-8);
  assert.ok(Math.abs(speed(250, { duration: Infinity, currentTime: 0 }) - 58) < 1e-8);
  const media = { duration: 0.5, currentTime: 0.125 };
  const switching = speed(250, media);
  assert.ok(switching > 58 && switching < 72, 'a new clock blends in gradually');
  const { frames } = await setupChibi(t, { y: 140, media });
  const fast = await frames(20, 50);
  assert.ok(Math.abs(900 - fast.x - 72) <= 0.6);
  media.currentTime = 0.0;
  const beforePlant = fast.x;
  const cruising = await frames(20, 50);
  assert.ok(Math.abs(beforePlant - cruising.x - 58) <= 1.2, 'keeps brisk continuous scuttle at foot-plant trough');
});

test('wall-crawl keeps pointer presses click-only during attachment, dive-turns and wall travel', async t => {
  const { motion, frames, css, stateMachine, placements } = await setupChibi(t, { x: 633 });
  async function press() {
    const count = placements.length;
    const before = new Map(css);
    assert.equal(motion.beginDrag(800, 400), true);
    await motion.updateDrag(806, 395);
    await motion.updateDrag(1100, 50);
    assert.equal(motion.triggerSlingshot(), false);
    await frames(3);
    assert.equal(await motion.endDrag(), false, 'deliver the click even after a large pointer delta');
    assert.equal(placements.length, count);
    assert.deepEqual(css, before);
    assert.equal(stateMachine.getState().mode, 'idle');
    assert.equal(motion.isDragging(), false);
  }
  await frames(2);
  await press();
  await frames(12);
  assert.ok(parseFloat(css.get('--crawl-dive')) > 0 || css.get('--crawl-angle') === '90deg');
  await press();
  const side = await frames(10);
  assert.deepEqual([parseFloat(css.get('--crawl-angle')), parseFloat(css.get('--crawl-dive')), side.x], [90, 0, 700]);
  await press();
  const next = await frames(10);
  assert.equal(next.x, side.x);
  assert.ok(next.y < side.y);
  assert.ok(placements.every(p => p.kind === 'wall-crawl'));
  assert.equal(css.get('--pet-tilt-deg'), '0deg');
  stateMachine.forceStage('B');
  await Promise.resolve();
  motion.beginDrag(800, 400);
  await motion.updateDrag(900, 300);
  assert.equal(placements.at(-1).kind, 'drag', 'normal drag returns after leaving the clip');
});

test('wall-crawl keeps zero CSS subpixel jitter and zero dive on straight walls', async t => {
  for (const axis of ['x', 'y']) {
    const media = { duration: 0.5, currentTime: 0.125 };
    const { frames, css, placements, stateMachine } = await setupChibi(t, {
      x: axis === 'x' ? 900 : 633, y: 140, media,
    });
    if (axis === 'y') await frames(12); // complete the dive-and-pop turn onto the left wall
    const start = placements.at(-1)[axis];
    await frames(30, 1000 / 60);
    assert.ok(placements.at(-1)[axis] < start - 30);
    assert.equal(css.get('--crawl-x'), '0px');
    assert.equal(css.get('--crawl-y'), '0px');
    assert.equal(css.get('--crawl-dive'), '0px');
    stateMachine.forceStage('A');
    assert.equal(css.get('--crawl-x'), '0px');
    assert.equal(css.get('--crawl-y'), '0px');
    assert.equal(css.get('--crawl-dive'), '0px');
  }
});

for (const exit of ['A', 'B', 'action', 'focus', 'sleep', 'pack']) {
  test('wall-crawl resets rotation, dive and insets immediately on ' + exit, async t => {
    const { motion, bus, frames, css, stateMachine, placements, classes } = await setupChibi(t, { x: 633, y: 140 });
    let lastClip = null;
    const offClip = bus.on('clip:changed', ({ clip }) => { lastClip = clip; });
    t.after(offClip);
    await frames(12);
    assert.equal(css.get('--crawl-angle'), '90deg');
    if (exit === 'action') stateMachine.playOneShotAction('yes_A');
    else if (exit === 'focus') stateMachine.toggleFocusMode();
    else if (exit === 'sleep') stateMachine.startSleep();
    else if (exit === 'pack') stateMachine.setPack({ animations: {} }, { play() {} });
    else stateMachine.forceStage(exit);
    assert.equal(css.get('--crawl-angle'), '0deg');
    assert.equal(css.get('--crawl-dive'), '0px');
    assert.ok(!classes.has('wall-crawl'));
    const expectedInsets = exit === 'pack'
      ? { top: 0, left: 0, right: 0, bottom: 0 }
      : visualPose(portrait, lastClip?.visualInsets ?? chibi.canvas.visualInsets, 0, lastClip?.baselineRatio).insets;
    assert.deepEqual(placements.at(-1).insets, expectedInsets);
    await Promise.resolve();
    const count = placements.length;
    motion.updateFollowPointer(1200, 400);
    await frames(2);
    if (['A', 'B', 'pack'].includes(exit)) assert.equal(placements.at(-1).kind, 'follow');
    else assert.equal(placements.length, count);
  });
}

test('both standing stages use the shoe baseline on startup and after a mid-air drop', async t => {
  const { motion, frames, placements, advance, stateMachine, plays } = await setupChibi(t, {
    score: 0, motionMode: 'roam', y: 140,
  });
  const start = await frames(5);
  assert.deepEqual(start.insets, { top: 178, bottom: standing.bottom, left: 26, right: 26 });
  assert.equal(start.y, 172);
  assert.equal(start.kind, 'roam');
  stateMachine.forceStage('B');
  motion.beginDrag(0, 0);
  await motion.updateDrag(0, -160);
  advance(200);
  await motion.endDrag();
  await frames(200);
  assert.equal(plays.at(-1).label, 'throwLand_B');
  plays.at(-1).onEnded();
  const end = await frames(5);
  assert.ok(placements.some(p => p.kind === 'toss'));
  assert.equal(end.y, 172);
  assert.equal(end.kind, 'roam');
});

test('烂醉听歌时即使抽到普通摇摆，也不自动横走、下落或自由漫游', async t => {
  const cVariant = chibi.animations.idle.C.findIndex(clip => clip.file === 'webm/drunk_sway_c.webm');
  for (const roamStyle of ['horizontal', 'free2d']) {
    const { stateMachine, plays, placements, advance, frames } = await setupChibi(t, {
      cVariant, motionMode: 'roam', roamStyle,
    });
    stateMachine.updateConfig({ features: { nowPlayingMusic: true } });
    stateMachine.setMusic(true);
    const sway = plays.at(-1);
    assert.equal(sway.clip.postDrink, undefined);
    assert.equal(stateMachine.getState().performance, 'listening');
    advance(30_000);
    await frames(40);
    assert.equal(plays.at(-1), sway);
    assert.ok(!placements.some(p => ['toss', 'roam'].includes(p.kind)));
  }
});

test('auto-roaming never interrupts Stage B postDrink loops (P01/I07) in horizontal or free2d modes', async t => {
  for (const roamStyle of ['horizontal', 'free2d']) {
    const { motion, frames, placements, advance, stateMachine, plays } = await setupChibi(t, {
      score: 40, motionMode: 'roam', roamStyle, y: 172,
    });
    stateMachine.feedDrink('hellmouth');
    assert.equal(plays.at(-1).file, 'webm/drink_b_mild.webm');
    plays.at(-1).onEnded();
    if (plays.at(-1).file === 'webm/cheer_nod_b_in.webm') plays.at(-1).onEnded();
    const postDrinkClip = plays.at(-1);
    assert.match(postDrinkClip.file, /^webm\/(poke_b1_bounce|idle_b_b2|cheer_nod_b)\.webm$/);
    assert.equal(postDrinkClip.clip?.postDrink, true);

    const beforeRoam = placements.length;
    advance(30_000);
    await frames(40);
    assert.equal(plays.at(-1).file, postDrinkClip.file, `${roamStyle} 自动漫游不得打断酒后常驻循环`);
    assert.equal(
      placements.slice(beforeRoam).some(p => p.kind === 'roam'),
      false,
      `${roamStyle} 酒后常驻循环期间不得产生漫游位移`,
    );

    // 主动互动结束后回到常规站姿 I03，自动漫游正常恢复
    stateMachine.handlePoke('head');
    plays.at(-1).onEnded();
    assert.equal(plays.at(-1).file, 'webm/idle_b_anchor_v1.webm');
    advance(30_000);
    await frames(10);
    assert.equal(placements.at(-1).kind, 'roam');
  }
});

test('free2d resets roam pause after action ends and never interrupts pixel-shatter teleport mid-reassemble', async t => {
  // 1) free2d 任意互动结束后必须重新开始歇脚计时，不得当帧立刻衔接左右走
  const r1 = await setupChibi(t, { score: 0, motionMode: 'roam', roamStyle: 'free2d', y: 172 });
  r1.advance(25_000);
  r1.stateMachine.handlePoke('head');
  assert.equal(r1.plays.at(-1).label, 'headpat_A_head');
  r1.advance(5_000);
  r1.plays.at(-1).onEnded();
  assert.equal(r1.stateMachine.getState().mode, 'idle');
  const before = r1.placements.length;
  await r1.frames(20);
  assert.equal(r1.stateMachine.getMovePhase(), 'none', '互动刚播完不得立刻起跑左右走');
  assert.equal(r1.placements.slice(before).some(p => p.kind === 'roam'), false);

  // 2) 像素传送（溶解 + 900ms 隐身 + 重组全程）期间，即使横走漫游就绪也绝不打断或取消传送
  let active = false;
  let cancelled = 0;
  let shatterOpts = null;
  const shatter = {
    start(opts) { active = true; shatterOpts = opts; return true; },
    cancel() { if (active) cancelled++; active = false; },
    isActive: () => active,
  };
  const css = new Map();
  const placements = [];
  const plays = [];
  const packManifest = structuredClone(chibi);
  const { actions, idle } = packManifest.animations;
  idle.C = idle.C.filter(clip => clip.anchor);
  actions.puke = actions.puke.filter(clip => clip.sequence === 'puke-teleport');
  const runner = setup({
    physics: { motionMode: 'roam', roamStyle: 'horizontal' },
    style: { setProperty: (name, value) => css.set(name, value) },
    machine: bus => createPetStateMachine({
      config: { intoxication: { initialScore: 85 } }, bus, packManifest, shatter,
      renderer: { play(spec) { plays.push(spec); } }, audio: { play() {} }, setIntervalFn: () => 1, clearIntervalFn() {},
    }),
    send({ x, y, kind, insets }) {
      const { rect, ...contact } = clampWindowRectToDisplays({ x, y, ...portrait }, [screen], { insets });
      placements.push({ ...rect, kind, insets });
      return { ...contact, bounds: rect, edgePeek: detectEdgePeekInWorkAreas(rect, [screen], 26, { insets }) };
    },
  });
  t.after(() => { runner.motion.dispose(); runner.stateMachine.dispose(); });
  runner.motion.initGeometry({ x: 900, y: 172, ...portrait }, [screen]);
  runner.stateMachine.start();
  await Promise.resolve();

  // 烂醉后喂烈酒，固定抽到憋吐传送，避免随机重抽掩盖跨态错误。
  runner.stateMachine.feedDrink('hellspirytus');
  assert.equal(plays.at(-1).clip.sequence, 'puke-teleport');
  plays.at(-1).onEnded();
  assert.equal(active, true);
  assert.equal(shatterOpts.holdMs, 900);
  assert.equal(runner.stateMachine.isTransitioning(), true);
  const preShatter = placements.length;
  for (let i = 0; i < 10; i++) await runner.tick(30);
  assert.equal(cancelled, 0, '溶解阶段不得被漫游取消');
  assert.equal(placements.slice(preShatter).some(p => p.kind === 'roam'), false);

  // 进入重组半段（onReassemble 触发 commit，但 shatter.isActive() 仍为 true 直到 onComplete）
  shatterOpts.onReassemble();
  assert.equal(runner.stateMachine.isTransitioning(), true);
  for (let i = 0; i < 10; i++) await runner.tick(30);
  assert.equal(cancelled, 0, '像素重组半段绝不得被强行触发向右走打断');
  assert.equal(runner.stateMachine.getMovePhase(), 'none');
  assert.equal(placements.slice(preShatter).some(p => p.kind === 'roam'), false);

  // 重组结束后还要播完回场，才能恢复正常漫游。
  active = false;
  shatterOpts.onComplete();
  assert.equal(runner.stateMachine.isTransitioning(), false);
  assert.equal(plays.at(-1).label, 'puke_return_C');
  await runner.tick(30);
  assert.equal(placements.slice(preShatter).some(p => p.kind === 'roam'), false);
  plays.at(-1).onEnded();
  assert.equal(runner.stateMachine.getState().mode, 'idle');
  for (let i = 0; i < 5; i++) await runner.tick(30);
  assert.equal(placements.at(-1).kind, 'roam');
});

test('真实拖拽阈值只拎起一次，C 态高速横抛、取消和靠边拖出都能复位', async t => {
  const { motion, advance, plays, stateMachine, classes } = await setupChibi(t, {
    score: 88, cVariant: 3, x: 900, y: 172, motionMode: 'stay',
  });
  motion.beginDrag(900, 200);
  advance(50);
  await motion.updateDrag(904, 200);
  assert.equal(plays.length, 1);
  await motion.updateDrag(921, 200);
  advance(50);
  await motion.updateDrag(942, 200);
  assert.deepEqual(plays.slice(1).map(p => p.label), ['lift_C']);
  await motion.endDrag();
  assert.equal(plays.at(-1).label, 'airFall_C_fast');
  motion.cancelDrag();
  assert.equal(plays.at(-1).clip.anchor, true);
  motion.beginDrag(900, 200);
  await motion.updateDrag(100, 200);
  advance(200);
  await motion.endDrag();
  assert.equal(stateMachine.getState().mode, 'edge_peek');
  assert.ok(classes.has('peek-left'));
  assert.match(plays.at(-1).file, /edgepeek_left_v[14]_idle/);
  motion.beginDrag(700, 200);
  await motion.updateDrag(810, 200);
  assert.equal(plays.at(-1).label, 'lift_C');
  assert.equal(classes.has('peek-left'), false);
  advance(200);
  await motion.endDrag();
  assert.equal(plays.at(-1).clip.anchor, true);
});

test('wall-crawl teleport warps flush onto a random valid wall with zero clamping and supports freeze', async t => {
  const seq = [0.2, 0.5, 0.4, 0.85, 0.1];
  let idx = 0;
  const { motion, frames, css, placements, calls } = await setupChibi(t, { y: 140 });
  const before = placements.at(-1);
  assert.equal(before.angle, 0);
  motion.setCrawlFrozen(true);
  const frozenCount = placements.length;
  await frames(5);
  assert.equal(placements.length, frozenCount, 'frozen crawl holds window still during pixel shatter');
  assert.equal(motion.teleportWallCrawl(), true);
  const warped = placements.at(-1);
  assert.ok([0, 90, 180, 270].includes(warped.angle));
  assert.equal(warped.dive, 0);
  assert.equal(css.get('--crawl-dive'), '0px');
  assert.ok(warped.x === calls.at(-1).x && warped.y === calls.at(-1).y, 'teleport target needs zero corrective clamp');
  assert.ok(warped.x + warped.insets.left >= 700 && warped.y + warped.insets.top >= 40);
  assert.ok(warped.x + warped.width - warped.insets.right <= 1340 && warped.y + warped.height - warped.insets.bottom <= 580);
  motion.setCrawlFrozen(false);
  const afterFreeze = placements.length;
  await frames(5);
  assert.ok(placements.length > afterFreeze, 'unfreezing immediately resumes scuttling along the new wall');
  void seq; void idx;
});

test('爬墙瞬移只确认自己的移窗，旧爬墙回包、失败、换片和记忆开关均不能代替确认', async t => {
  for (const outcome of ['success', 'failed', 'missing', 'rejected', 'replaced', 'pause', 'before', 'during']) {
    const previous = Promise.withResolvers();
    const target = Promise.withResolvers();
    const physics = { motionMode: 'stay' };
    const { motion, bus, calls } = setup({
      physics, random: () => 0.05,
      send: rect => calls.length === 1 ? previous.promise : calls.length === 2 ? target.promise : move(rect),
    });
    t.after(motion.dispose);
    motion.initGeometry({ x: 900, y: 140, ...portrait }, [screen]);
    bus.emit('clip:changed', { clip: chibi.animations.idle.C[0], canvas: chibi.canvas });
    assert.equal(calls[0].kind, 'wall-crawl');
    motion.setCrawlFrozen(true);
    const toggleMemory = () => {
      for (const shortTermMemory of [false, true]) {
        motion.updateConfig({ physics, features: { shortTermMemory } });
      }
    };
    if (outcome === 'before') toggleMemory();
    let confirmed = 0;
    assert.equal(motion.teleportWallCrawl(() => confirmed++), true);
    assert.equal(calls.length, 1);
    previous.resolve({ bounds: { ...portrait, x: calls[0].x, y: calls[0].y } });
    await Promise.resolve();
    assert.equal(calls[1].kind, 'wall-crawl');
    assert.notEqual(calls[1].x, calls[0].x);
    assert.equal(confirmed, 0, '前一笔爬墙移窗不能提前确认后续瞬移');
    if (outcome === 'during') toggleMemory();
    if (outcome === 'replaced') bus.emit('clip:changed', { clip: chibi.animations.idle.A[0], canvas: chibi.canvas });
    if (outcome === 'pause') motion.setPaused(true);
    motion.setCrawlFrozen(false);
    const bounds = { ...portrait, x: calls[1].x, y: calls[1].y };
    if (outcome === 'rejected') target.reject(new Error('window closed'));
    else target.resolve(outcome === 'missing' ? {} : { ok: outcome !== 'failed', bounds });
    await Promise.resolve();
    assert.equal(confirmed, Number(outcome === 'success'), outcome);
  }
});

test('pixel-shatter controller plays shatter-out, teleports while hidden, reassembles, and supports cancel', async () => {
  const { createPixelShatterController } = await import('../src/renderer/core/pixel-shatter.js');
  const rafs = new Map();
  let nextId = 1;
  let now = 0;
  const classes = new Set();
  const children = [];
  const drawn = [];
  const doc = {
    createElement() {
      const node = {
        width: 0, height: 0, className: '',
        getContext: () => ({
          clearRect() {},
          drawImage() {},
          getImageData: () => ({ data: new Uint8ClampedArray(4) }),
          fillRect: (...args) => drawn.push(args),
        }),
        remove() { const i = children.indexOf(node); if (i >= 0) children.splice(i, 1); },
      };
      return node;
    },
  };
  const container = {
    ownerDocument: doc, offsetWidth: 320, offsetHeight: 320,
    appendChild: el => children.push(el),
    classList: { add: k => classes.add(k), remove: k => classes.delete(k) },
  };
  const step = ms => {
    now += ms;
    const [[id, fn]] = [...rafs.entries()];
    rafs.delete(id);
    fn(now);
  };
  const ctrl = createPixelShatterController({
    container,
    raf: fn => { const id = nextId++; rafs.set(id, fn); return id; },
    cancelRaf: id => rafs.delete(id),
    now: () => now,
    random: () => 0.3,
  });

  // 1) Cancel before teleport completes must not call onTeleport and must clean up.
  let teleports = 0, completes = 0, cancels = 0;
  assert.equal(ctrl.start({ onTeleport: () => teleports++, onComplete: () => completes++, onCancel: () => cancels++ }), true);
  assert.equal(ctrl.isActive(), true);
  assert.ok(classes.has('shatter-active'));
  assert.equal(children.length, 1);
  step(80);
  assert.equal(ctrl.cancel(), true);
  assert.equal(teleports, 0);
  assert.equal(cancels, 1);
  assert.equal(ctrl.isActive(), false);
  assert.ok(!classes.has('shatter-active'));
  assert.equal(children.length, 0);
  assert.equal(rafs.size, 0);

  // 2) Full cycle: walk into portal -> teleport once while hidden -> walk out of exit portal -> cleanup.
  assert.equal(ctrl.start({ onTeleport: () => teleports++, onComplete: () => completes++ }), true);
  step(360);
  assert.equal(teleports, 0);
  assert.equal(ctrl.getPhase(), 'out');
  step(380);
  assert.equal(teleports, 1);
  assert.equal(ctrl.getPhase(), 'hold');
  step(50);
  assert.equal(ctrl.getPhase(), 'in');
  step(740);
  assert.equal(completes, 1);
  assert.equal(ctrl.isActive(), false);
  assert.ok(!classes.has('shatter-active'));
  assert.equal(children.length, 0);
  assert.equal(rafs.size, 0);
  assert.ok(drawn.length > 0);

  const sequence = [];
  const dissolve = () => ctrl.start({
    mode: 'dissolve', holdMs: 900,
    onTeleport: () => sequence.push('hide'),
    onReassemble: () => sequence.push('swap'),
    onComplete: () => sequence.push('done'),
  });
  dissolve();
  step(720);
  step(899);
  assert.deepEqual(sequence, ['hide']);
  assert.equal(ctrl.getPhase(), 'hold');
  step(1);
  assert.deepEqual(sequence, ['hide', 'swap']);
  step(720);
  assert.deepEqual(sequence, ['hide', 'swap', 'done']);
  for (const phase of ['out', 'hold', 'in']) {
    dissolve();
    if (phase !== 'out') step(720);
    if (phase === 'in') step(900);
    assert.equal(ctrl.getPhase(), phase);
    ctrl.dispose();
    assert.equal(rafs.size + children.length + classes.size, 0);
  }
});

test('C07 bumper-bounce ricochets off all four walls with directional squash, fling and poke kick', async t => {
  const hits = [];
  const { motion, bus, classes, css, placements, frames, stateMachine, tick } = await setupChibi(t, {
    cVariant: 2, motionMode: 'stay', x: 700, y: 120, random: () => 0.1,
  });
  bus.on('motion:bumper-hit', impact => hits.push(impact));
  assert.equal(classes.has('bumper-bounce'), true);
  assert.equal(classes.has('wall-crawl'), false);
  assert.equal(motion.isBumperBouncing(), true);

  // Run enough frames on the compact 800x600 screen (workArea x=200..1000, y=-20..580) to hit all 4 walls.
  await frames(260, 30);
  assert.ok(placements.some(p => p.kind === 'bumper-bounce'), 'moves with bumper-bounce IPC kind');
  assert.ok(hits.some(h => h.hitRight), 'bounces off right wall');
  assert.ok(hits.some(h => h.hitLeft), 'bounces off left wall');
  assert.ok(hits.some(h => h.hitTop), 'bounces off top wall');
  assert.ok(hits.some(h => h.hitBottom), 'bounces off bottom wall');
  assert.ok(hits.every(h => h.hit), 'only emits on real incoming wall impacts');

  // Poke kick boosts speed & applies elastic squish cleanly.
  assert.equal(motion.kickBumperBounce(), true);
  assert.ok(parseFloat(css.get('--pet-scale-x')) > 1.1, 'poke kick applies immediate horizontal squish');

  // Drag-fling redirects bumper motion without falling into gravity toss or edgePeek.
  motion.beginDrag(500, 200);
  motion.updateDrag(560, 140);
  await tick(30);
  assert.equal(await motion.endDrag(), true);
  assert.equal(stateMachine.getState().mode, 'idle');
  await frames(5, 30);
  assert.equal(placements.at(-1).kind, 'bumper-bounce');

  // Exiting to Stage A cleanly disables bumper-bounce and restores standing insets.
  stateMachine.forceStage('A');
  assert.equal(classes.has('bumper-bounce'), false);
  assert.equal(motion.isBumperBouncing(), false);
  assert.deepEqual(placements.at(-1).insets, standing);
});

test('bumper-bounce reports exact corner impacts and keeps diagonal escape angle', async () => {
  const { createBumperBounce } = await import('../src/renderer/core/bumper-bounce.js');
  const bumper = createBumperBounce({ baseSpeed: 180, random: () => 0.1 }); // Quadrant 0: +x, -y
  const before = bumper.getVelocity();
  assert.ok(before.vx > 0 && before.vy < 0);
  const corner = bumper.collide({
    bounds: { x: 800, y: 0 }, clampedX: true, clampedY: true,
    hitLeft: false, hitRight: true, hitTop: true, hitBottom: false,
  });
  assert.equal(corner.hit, true);
  assert.equal(corner.corner, true);
  assert.equal(corner.snapX, 800);
  assert.equal(corner.snapY, 0);
  assert.ok(corner.vx < 0 && corner.vy > 0, 'reflects both axes away from top-right corner');
});

test('free2d honors occasional idle-roam timings and eases start/stop walk turn phases', async () => {
  let phase = 'none';
  const dirChanges = [];
  const { tick, calls, motion } = setup({
    physics: {
      roamStyle: 'free2d', walkSpeedPxPerSec: 100,
      roamPauseMinMs: 10000, roamPauseMaxMs: 10000,
      roamWalkMinMs: 2000, roamWalkMaxMs: 2000,
    },
    random: () => 0.25, // near-vertical angle -> nudged to clear horizontal component
    machine: () => ({
      getState: () => ({ mode: 'idle', stage: 'A', edgeSide: null }),
      getMovePhase: () => phase,
      setMoveDirection(dir) { dirChanges.push(dir); },
      setInteracting() {},
      setEdgePeek() {},
    }),
  });
  await tick(9950);
  assert.equal(calls.length, 0, 'stays idle through configured pause window');
  phase = 'start';
  await tick(50);
  assert.equal(calls.length, 1, 'starts strolling after idle pause');
  const startDx = Math.abs(calls[0].x - 50);
  phase = 'loop';
  await tick(50);
  const loopDx = Math.abs(calls[1].x - calls[0].x);
  assert.ok(startDx <= loopDx, 'start turn eases into full walk speed');
  phase = 'stop';
  const beforeStop = calls.length;
  await tick(50);
  assert.equal(calls.length, beforeStop, 'stop turn brakes cleanly in place without sliding');
  motion.dispose();
});

test('high drop bounces at most once, triggers land immediately on settle touchdown while smoothly braking horizontal slide', async () => {
  const dragPhases = [];
  let settled = 0;
  const { tick, motion, calls, advance, bus } = setup({
    x: 40, y: 10, physics: { motionMode: 'stay', bounceDamping: 0.62 },
    machine: () => ({
      getState: () => ({ mode: 'idle', stage: 'A', edgeSide: null }),
      setInteracting() {},
      setEdgePeek() {},
      setDragState(phase) { dragPhases.push(phase); },
    }),
  });
  bus.on('motion:settled', () => { settled++; });

  // 斜向大力下甩：既有足够 vy 触发 1 次小弹跳，又有明显 vx 检验触地即切 land + 贴地惯性滑停
  motion.beginDrag(40, 10);
  advance(50);
  await motion.updateDrag(75, 85); // vx=700, vy=1500
  await motion.endDrag();

  let callsAtLand = -1;
  let settledAtLand = -1;
  for (let i = 0; i < 300 && !settled; i++) {
    await tick(1000 / 60);
    if (callsAtLand < 0 && dragPhases.includes('land')) {
      callsAtLand = calls.length;
      settledAtLand = settled;
    }
  }
  assert.equal(settled, 1);
  assert.ok(dragPhases.includes('fall') && dragPhases.includes('land'));
  assert.ok(callsAtLand > 0, 'land fires upon touchdown');
  assert.equal(settledAtLand, 0, 'land fires before horizontal ground slide finishes braking');
  assert.ok(calls.length > callsAtLand, 'continues braking horizontally on the floor during throwLand');
  const postLandCalls = calls.slice(callsAtLand);
  assert.ok(postLandCalls.every(c => c.y === 180), 'stays planted on the floor throughout slide braking');
  const tossYs = calls.filter(c => c.kind === 'toss').map(c => c.y);
  let bounces = 0;
  for (let i = 1; i < tossYs.length; i++) {
    if (tossYs[i - 1] >= 180 && tossYs[i] < 180) bounces++;
  }
  assert.equal(bounces, 1, 'hard drop keeps strictly 1 crisp bounce before touchdown land');
  motion.dispose();
});

test('gentle in-place release in stay mode applies a soft squash cushion without launching a fall', async () => {
  const css = new Map();
  const dragPhases = [];
  const { tick, motion, calls, advance } = setup({
    x: 60, y: 40, physics: { motionMode: 'stay' },
    style: { setProperty: (k, v) => css.set(k, v) },
    machine: () => ({
      getState: () => ({ mode: 'idle', stage: 'A', edgeSide: null }),
      setInteracting() {},
      setEdgePeek() {},
      setDragState(phase) { dragPhases.push(phase); },
    }),
  });
  dragPhases.length = 0;
  motion.beginDrag(60, 40);
  advance(100);
  await motion.updateDrag(70, 50); // slow drag (~141 DIP/s < 180)
  advance(120); // pause before gentle drop
  await motion.endDrag();
  assert.deepEqual(dragPhases, ['lift', 'none']);
  assert.ok(Number(css.get('--pet-scale-x')) > 1.05, 'soft cushion widens x slightly on gentle drop');
  assert.ok(Number(css.get('--pet-scale-y')) < 0.95, 'soft cushion compresses y slightly on gentle drop');
  const callsAfterRelease = calls.length;
  for (let i = 0; i < 30; i++) await tick(16);
  assert.equal(calls.length, callsAfterRelease, 'stays put in place without falling');
  assert.equal(css.get('--pet-scale-x'), '1');
  assert.equal(css.get('--pet-scale-y'), '1');
  motion.dispose();
});

test('follow mode freezes window movement during puff cut-in without cancelling walkStart from postDrink', async t => {
  const overlays = [];
  const plays = [];
  const placements = [];
  // 确定性锁定 B 态 postDrink 为带 puff 过场的项（排除无云 intro 的 cheer_nod_b），稳定测试云团峰值前冻结位移
  const puffPostDrinkPack = {
    ...chibi,
    animations: {
      ...chibi.animations,
      idle: {
        ...chibi.animations.idle,
        B: chibi.animations.idle.B.filter(c => !c.postDrink || c.transition === 'puff'),
      },
    },
  };
  const runner = setup({
    physics: { motionMode: 'follow' },
    machine: bus => createPetStateMachine({
      config: { intoxication: { initialScore: 40 } }, bus, packManifest: puffPostDrinkPack,
      renderer: {
        play(spec) { plays.push(spec); },
        playOverlay(file, opts) { overlays.push({ file, ...opts }); return true; },
        cancelOverlay() {},
      },
      audio: { play() {} }, setIntervalFn: () => 1, clearIntervalFn() {},
    }),
    send({ x, y, kind, insets }) {
      const { rect, ...contact } = clampWindowRectToDisplays({ x, y, ...portrait }, [screen], { insets });
      placements.push({ ...rect, kind, insets });
      return { ...contact, bounds: rect, edgePeek: detectEdgePeekInWorkAreas(rect, [screen], 26, { insets }) };
    },
  });
  t.after(() => { runner.motion.dispose(); runner.stateMachine.dispose(); });
  runner.motion.initGeometry({ x: 900, y: 172, ...portrait }, [screen]);
  runner.stateMachine.start();
  await Promise.resolve();

  // 进入微醺酒后常驻循环（带 transition: "puff"）
  runner.stateMachine.feedDrink('hellmouth');
  plays.at(-1).onEnded();
  overlays.at(-1).onPeak();
  overlays.at(-1).onEnded();
  assert.equal(plays.at(-1).clip?.postDrink, true);

  // 鼠标移到右侧触发跟随：粉云切入 walkStartLeft/Right_B 峰值前窗口绝不平移，也不得反手取消过场
  const beforeFollow = placements.length;
  runner.motion.updateFollowPointer(1320, 350);
  await runner.tick(30);
  await runner.tick(30);
  await runner.tick(30);
  assert.equal(runner.stateMachine.isWaitingForCut(), true, 'waiting for puff peak before swapping from postDrink');
  assert.equal(runner.stateMachine.getMovePhase(), 'start', 'must not cancel walkStart during puff transition');
  assert.equal(
    placements.slice(beforeFollow).some(p => p.kind === 'follow'),
    false,
    'window must stay stationary while postDrink puff cut-in is pending',
  );

  // 粉云到达峰值 commit 切入 walkStartRight_B 后立刻顺畅起步跟随
  overlays.at(-1).onPeak();
  assert.equal(runner.stateMachine.isWaitingForCut(), false);
  assert.equal(plays.at(-1).label, 'walkStartRight_B');
  runner.motion.updateFollowPointer(1320, 350);
  await runner.tick(30);
  assert.equal(placements.at(-1).kind, 'follow');
});

test('follow mode keeps walk facing during pure vertical or wall-blocked movement and applies turn hysteresis', async () => {
  const dirs = [];
  let movePhase = 'loop';
  const media = { currentTime: 0.9, duration: 1.0 };
  const { motion, calls, tick, classes } = setup({
    x: 90, y: 90,
    physics: { motionMode: 'follow', walkSpeedPxPerSec: 100 },
    media,
    machine: () => ({
      getState: () => ({ mode: 'idle', stage: 'B', edgeSide: null }),
      getMovePhase: () => movePhase,
      setMoveDirection(dir) { dirs.push(dir); },
      setInteracting() {},
      setEdgePeek() {},
    }),
  });
  // 鼠标在正下方（dx === 0）：必须进入行走朝向（不能站桩垂直平移）
  motion.updateFollowPointer(100, 320);
  await tick(50);
  assert.ok(calls.length >= 1 && calls.at(-1).y > 90, 'moves vertically toward cursor');
  assert.ok(dirs.at(-1) !== 0, 'keeps active walk facing instead of standing idle during vertical follow');
  const initialDir = dirs.at(-1);

  // 鼠标向反方向只越过中心 15px（小于 28px 滞回阈值）：不得抽风掉头
  motion.updateFollowPointer(100 - initialDir * 15, 320);
  await tick(50);
  assert.equal(dirs.at(-1), initialDir, 'small horizontal jitter across center must not flip walk direction');
  assert.ok(classes.has(initialDir > 0 ? 'walk-right' : 'walk-left'));

  // 鼠标明确越过中心 60px：干脆掉头
  motion.updateFollowPointer(100 - initialDir * 60, 320);
  await tick(50);
  assert.equal(dirs.at(-1), -initialDir, 'crossing hysteresis threshold flips walk facing');
  motion.dispose();
});

test('follow mode holds window planted while walkStart media is loading or in opening pivot phase', async () => {
  let mediaReady = false;
  let phase = 'none';
  const media = { currentTime: 0.95, duration: 1.0 }; // 模拟换片空窗期里残留的旧视频高进度
  let time = 0;
  let id = 0;
  const frames = new Map();
  const calls = [];
  const bus = createEventBus();
  const classes = new Set();
  const classList = {
    remove: (...names) => names.forEach(name => classes.delete(name)),
    add: name => classes.add(name),
    toggle: (name, value) => value ? classes.add(name) : classes.delete(name),
  };
  const motion = createPhysicsMotion({
    config: { physics: { motionMode: 'follow', walkSpeedPxPerSec: 100 }, features: { roaming: true } },
    stageWrap: { classList },
    stateMachine: {
      getState: () => ({ mode: 'idle', stage: 'B', edgeSide: null }),
      getMovePhase: () => phase,
      setMoveDirection(dir) { phase = dir ? 'start' : 'none'; },
      setInteracting() {},
      setEdgePeek() {},
    },
    bus,
    getActiveMediaElement: () => media,
    isMediaReady: () => mediaReady,
    bridge: {
      moveWindow(rect) { calls.push(rect); return move(rect); },
      getCursorAndDisplays: async () => ({ cursor: { x: 400, y: 60 }, displays }),
    },
    raf(cb) { frames.set(id, cb); return id++; },
    cancelRaf: key => frames.delete(key),
    now: () => time,
  });
  motion.initGeometry(bounds(50, 50), displays);
  motion.start();
  const tick = ms => {
    const [key, cb] = frames.entries().next().value;
    frames.delete(key);
    time += ms;
    return cb(time);
  };

  // 1) 视频未就绪时即使旧 media.currentTime=0.95，也绝不滑动窗口
  motion.updateFollowPointer(400, 60);
  await tick(50);
  assert.equal(phase, 'start');
  assert.equal(calls.length, 0, 'no sliding before walkStart first frame is rendered');

  // 2) 新视频上屏处于前 32% 原地转身段，仍保持原地不滑冰
  mediaReady = true;
  media.currentTime = 0.2;
  await tick(50);
  assert.equal(calls.length, 0, 'stays planted during opening pivot of walkStart');

  // 3) 进入迈步阶段（65%），平滑加速跟随
  media.currentTime = 0.65;
  await tick(50);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'follow');
  assert.ok(calls[0].x > 50);
  motion.dispose();
});

test('follow mode preserves subpixel progress across 150% DPI 1px rounding and avoids 10Hz stage-C approach judder', async () => {
  // 模拟 Windows 150% DPI（AppliedDPI=144）：偶数 DIP 原样落地，奇数 DIP 向下舍入回偶数并报告 clampedX=true
  const { motion, calls, tick } = setup({
    x: 40, y: 50, stage: 'C',
    physics: { motionMode: 'follow', walkSpeedPxPerSec: 72 },
    send: ({ x, y }) => {
      const snappedX = x % 2 === 0 ? x : x - 1;
      return {
        ...move({ x: snappedX, y }),
        clampedX: snappedX !== x,
        clampedY: false,
      };
    },
  });
  // 目标离当前中心（x=50）136 DIP（remaining = 40 DIP，接近鼠标收尾区）
  motion.updateFollowPointer(186, 60);
  for (let i = 0; i < 16; i++) {
    motion.updateFollowPointer(186, 60);
    await tick(1000 / 60);
  }
  const maxX = Math.max(...calls.map(c => c.x));
  assert.ok(maxX >= 48, `stage C must glide past 150% DPI odd-pixel rounding without stalling (maxX=${maxX})`);
  motion.dispose();
});

test('roam mode keeps walkStart active without resetting to idle while media loads or pivots', async () => {
  for (const roamStyle of ['free2d', 'horizontal']) {
    let mediaReady = false;
    let phase = 'none';
    const dirs = [];
    const media = { currentTime: 0.95, duration: 1.0 };
    let time = 0;
    const frames = new Map();
    let id = 1;
    const calls = [];
    const bus = createEventBus();
    const classList = {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(...cs) { cs.forEach(c => this.set.delete(c)); },
      toggle(c, on) { on ? this.set.add(c) : this.set.delete(c); },
    };
    const motion = createPhysicsMotion({
      config: {
        physics: {
          motionMode: 'roam', roamStyle, walkSpeedPxPerSec: 100,
          roamPauseMinMs: 1000, roamPauseMaxMs: 1000,
          roamWalkMinMs: 4000, roamWalkMaxMs: 4000,
        },
        features: { roaming: true },
      },
      stageWrap: { classList },
      stateMachine: {
        getState: () => ({ mode: 'idle', stage: 'A', edgeSide: null }),
        getMovePhase: () => phase,
        setMoveDirection(dir) {
          dirs.push(dir);
          phase = dir ? 'start' : 'none';
        },
        setInteracting() {},
        setEdgePeek() {},
      },
      bus,
      getActiveMediaElement: () => media,
      isMediaReady: () => mediaReady,
      bridge: { moveWindow(rect) { calls.push(rect); return move(rect); } },
      raf(cb) { frames.set(id, cb); return id++; },
      cancelRaf(key) { frames.delete(key); },
      now: () => time,
      random: () => 0,
    });
    motion.initGeometry({ x: 50, y: 50, width: 20, height: 20 }, displays);
    motion.start();
    const tick = ms => {
      const [key, cb] = frames.entries().next().value;
      frames.delete(key);
      time += ms;
      return cb(time);
    };

    if (roamStyle === 'free2d') {
      await tick(1050);
    } else {
      await tick(50);
    }
    // 1) walkStart 加载中（isMediaReady=false）：保持 phase='start'，绝不回落为 0 取消起步，也不滑冰
    assert.equal(phase, 'start', `${roamStyle}: must stay in walkStart while media loads`);
    assert.equal(calls.length, 0, `${roamStyle}: must stay planted before walkStart first frame`);
    assert.ok(classList.set.has('walk-right'), `${roamStyle}: must keep walk-right class`);

    // 2) 连续多帧处于起步前 32% 原地转身段：仍稳稳保持 walkStart，不回弹待机
    mediaReady = true;
    media.currentTime = 0.15;
    await tick(50);
    await tick(50);
    assert.equal(phase, 'start', `${roamStyle}: must not cancel walkStart during opening pivot`);
    assert.equal(calls.length, 0, `${roamStyle}: must stay planted during opening pivot`);

    // 3) 进入迈步阶段（65%），平滑开始移动且期间没有误触发过 setMoveDirection(0)
    media.currentTime = 0.65;
    await tick(50);
    assert.equal(phase, 'start');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, 'roam');
    assert.ok(calls[0].x > 50);
    assert.deepEqual(dirs, [1], `${roamStyle}: must not bounce direction back to 0 during walkStart`);
    motion.dispose();
  }
});

test('edge-pin-any pins V03 rockhand flush to all 4 screen edges and restores position on exit; edge-pin-bottom pins V04 strictly to bottom', async () => {
  const area = { x: 0, y: 0, width: 1000, height: 600 };
  const displays = [{ id: 1, bounds: area, workArea: area, scaleFactor: 1 }];
  const rockClip = chibi.animations.idle.C.find(c => c.file === 'webm/vfx_rockhand_c.webm');
  const juggleClip = chibi.animations.idle.C.find(c => c.file === 'webm/vfx_shotjuggle_c.webm');
  const anchorClip = chibi.animations.idle.C.find(c => c.file === 'webm/idle_c_anchor_v3.webm');
  assert.equal(rockClip.behavior, 'edge-pin-any');
  assert.equal(juggleClip.behavior, 'edge-pin-bottom');

  for (const [edgeIdx, roll, expectedAngle] of [[0, 0.05, '0deg'], [1, 0.30, '90deg'], [2, 0.55, '180deg'], [3, 0.80, '270deg']]) {
    const handlers = new Map();
    const bus = { on(k, fn) { handlers.set(k, fn); return () => handlers.delete(k); }, emit() {} };
    const css = new Map();
    const classSet = new Set();
    const calls = [];
    const motion = createPhysicsMotion({
      config: { features: { dragAndToss: true, roaming: true }, physics: { roamStyle: 'free2d', motionMode: 'roam' } },
      bus,
      stateMachine: { getState: () => ({ mode: 'idle', stage: 'C' }), setMoveDirection() {} },
      stageWrap: {
        style: { setProperty: (k, v) => css.set(k, v) },
        classList: {
          add: c => classSet.add(c),
          remove: c => classSet.delete(c),
          toggle: (c, f) => (f ? classSet.add(c) : classSet.delete(c)),
        },
      },
      bridge: {
        moveWindow(rect) {
          calls.push(rect);
          return Promise.resolve({ bounds: { width: 200, height: 280, ...rect }, clampedX: false, clampedY: false });
        },
      },
      raf: () => 1, cancelRaf() {}, now: () => 0, random: () => roll,
    });
    motion.initGeometry({ x: 420, y: 200, width: 200, height: 280 }, displays);
    handlers.get('clip:changed')({ clip: anchorClip, canvas: chibi.canvas, moveDirection: 0, movePhase: 'none' });
    await Promise.resolve();
    calls.length = 0;

    // 切入四边随机摇滚手 V03
    handlers.get('clip:changed')({ clip: rockClip, canvas: chibi.canvas, moveDirection: 0, movePhase: 'none' });
    await Promise.resolve();
    assert.equal(css.get('--crawl-angle'), expectedAngle, `edge ${edgeIdx} angle`);
    assert.equal(classSet.has('wall-crawl'), true);
    assert.ok(calls.length >= 1);
    const placed = calls.at(-1);
    if (edgeIdx === 0) assert.equal(placed.y + 280 - placed.insets.bottom, area.height);
    if (edgeIdx === 1) assert.equal(placed.x + placed.insets.left, area.x);
    if (edgeIdx === 2) assert.equal(placed.y + placed.insets.top, area.y);
    if (edgeIdx === 3) assert.equal(placed.x + 200 - placed.insets.right, area.width);

    // 切回普通锚点待机：角度清零并回到变身前的原地附近
    handlers.get('clip:changed')({ clip: anchorClip, canvas: chibi.canvas, moveDirection: 0, movePhase: 'none' });
    await Promise.resolve();
    assert.equal(css.get('--crawl-angle'), '0deg');
    assert.equal(classSet.has('wall-crawl'), false);
    assert.equal(calls.at(-1).x, 420);
    assert.equal(calls.at(-1).y, 200);

    // 切入底边抛酒杯 V04：无论随机值多大都必须锁死屏幕最底边且角度为 0deg
    handlers.get('clip:changed')({ clip: juggleClip, canvas: chibi.canvas, moveDirection: 0, movePhase: 'none' });
    await Promise.resolve();
    assert.equal(css.get('--crawl-angle'), '0deg');
    const jug = calls.at(-1);
    assert.equal(jug.y + 280 - jug.insets.bottom, area.height);
    motion.dispose();
  }
});

test('回读高 1 DIP 的地面恢复水平走路，不会每走一步都重新坠落', async t => {
  const { motion, calls, bus, tick } = setup({
    y: 160, physics: { motionMode: 'roam', roamStyle: 'horizontal' },
    send(rect) {
      const result = move(rect);
      if (result.hitBottom) {
        result.bounds.y--;
        result.clampedY = true;
      }
      return result;
    },
  });
  t.after(motion.dispose);
  let settled = 0;
  bus.on('motion:settled', () => settled++);
  bus.emit('clip:changed', { clip: {} });
  for (let frame = 0; frame < 90; frame++) await tick(16);
  assert.equal(settled, 1);
  assert.ok(calls.slice(-10).every(call => call.kind === 'roam' && call.y === 180));
});

test('横抛时仅忽略同屏一格舍入，保留大幅修正、换屏及跨屏补偿', async t => {
  for (const [dx, extra, expected] of [
    [-1, {}, 79], [1, {}, 79], [-2, {}, 77],
    [-1, { displayId: 2 }, 78], [-1, { snapOrigin: { x: 75, y: 50 } }, 78],
  ]) {
    const { motion, tick, calls } = setup({
      physics: { motionMode: 'stay' },
      send(rect) {
        if (rect.kind !== 'toss') return move(rect);
        const result = move(rect);
        result.bounds.x += dx;
        return { ...result, clampedX: true, ...extra };
      },
    });
    t.after(motion.dispose);
    motion.beginDrag(50, 50);
    await tick(100);
    await motion.updateDrag(74, 50);
    await motion.endDrag();
    await tick(5);
    assert.equal(calls.at(-1).x, 75);
    await tick(16);
    assert.equal(calls.at(-1).x, expected, JSON.stringify({ dx, extra }));
  }
});

for (const [x, fullSize] of [[50, false], [0, false], [180, false], [700, true], [-33, true], [1745, true]]) {
  const targets = fullSize ? [551.696] : [513, 559, 560, 561, 513.648, 551.696];
  for (const target of targets) {
    test(`熟睡下落 x=${x}，延迟与 1 DIP 舍入不改变首次落地速度 ${target}`, async t => {
      await checkSleepDrop(t, x, fullSize, target);
    });
  }
}

async function checkSleepDrop(t, x, fullSize, target) {
  const exact = Number.isInteger(target);
  const y = fullSize ? 645 : exact ? 180 - Math.floor(target * 0.016 * 29 / 2) : target === 513.648 ? 65 : 50;
  const gravity = exact ? target / (0.016 * 28 * 0.82) : 1450;
  for (const delay of [0, 16, 48, 100]) {
    let time = 0, response = null, woke = 0, rounded = 0;
    const { motion, state, stateMachine, bus, tick } = setup({
      x, y, physics: { motionMode: 'stay', roamStyle: 'horizontal', gravityPxPerSec2: gravity },
      send(rect) {
        const result = fullSize ? moveChibi(rect) : move(rect);
        // Force exactly one 648 -> 647 reply even if a slow earlier reply
        // would otherwise coalesce away the frame at y=648.
        if (fullSize && rect.y < 648) return result;
        if (!result.hitBottom && (target === 551.696 ? rect.y === y + 3 : rect.y % 2)) {
          rounded++;
          result.bounds.y--;
          result.clampedY = true;
        }
        if (!delay) return result;
        assert.equal(response, null);
        return new Promise(resolve => { response = { at: time + delay, done: () => resolve(result) }; });
      },
    });
    t.after(motion.dispose);
    state.mode = 'sleep_loop';
    if (fullSize) {
      motion.initGeometry({ x, y, ...chibiSize }, desktop);
      bus.emit('clip:changed', { clip: {}, canvas: chibi.canvas });
      await Promise.resolve();
    }
    stateMachine.wakeUp = () => woke++;
    const impacts = [];
    for (const name of ['motion:land', 'motion:bounce']) {
      bus.on(name, e => { if (e.source === 'floor') impacts.push(e.impactVy); });
    }
    const tray = top => fullSize ? capsule(x - 30, top, 268, 30) : capsule(x, top);
    const drive = coasterDriver(motion, tray(y + (fullSize ? 265 : 20)));
    drive(tray(fullSize ? 1060 : 220), 0, 320);
    for (time = 1; time <= 1200 && !impacts.length; time++) {
      if (response?.at === time) {
        response.done();
        response = null;
        await Promise.resolve();
      }
      if (time % 16 === 0) {
        tick(16);
        await Promise.resolve();
      }
    }
    if (fullSize) assert.equal(rounded, 1);
    assert.ok(Math.abs(impacts[0] - target) < 1e-6, JSON.stringify({ x, target, delay, impacts }));
    assert.equal(woke, Number(target >= 560));
  }
}

test('全程延迟每一笔移窗回包，首次落地的速度仍与同步回包一致', async t => {
  for (const delay of [0, 16, 48, 100]) {
    let time = 0;
    let response = null;
    const { motion, tick, state, bus, calls, stateMachine } = setup({
      y: 65, physics: { motionMode: 'stay', roamStyle: 'horizontal' },
      send(rect) {
        const result = move(rect);
        if (!delay) return result;
        assert.equal(response, null);
        return new Promise(resolve => { response = { at: time + delay, done: () => resolve(result) }; });
      },
    });
    t.after(motion.dispose);
    state.mode = 'sleep_loop';
    stateMachine.wakeUp = () => assert.fail('115 DIP 下落不应惊醒');
    const impacts = [];
    bus.on('motion:land', event => impacts.push(event.impactVy));
    const drive = coasterDriver(motion, capsule(40, 85));
    drive(capsule(40, 220), 0, 320);
    for (time = 16; time < 1200; time += 16) {
      if (response && time >= response.at) {
        response.done();
        response = null;
        await Promise.resolve();
      }
      tick(16);
      await Promise.resolve();
    }
    assert.equal(impacts.length, 1);
    assert.ok(Math.abs(impacts[0] - 513.648) < 1e-6);
    assert.equal(calls.at(-1).y, 180);
    assert.equal(motion.isTossing(), false);
  }
});
