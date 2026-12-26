'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');

let createPetStateMachine, computeStage, normalizeIntoxThresholds;
before(async () => {
  ({ createPetStateMachine, computeStage, normalizeIntoxThresholds } = await import('../src/renderer/core/pet-state-machine.js'));
});

function fixture({ features = {}, intoxication = {}, persona = {}, pack = {}, overlay = false, reportsPresentation = false } = {}) {
  const plays = [], sounds = [], events = [], labels = [], overlays = [];
  let time = 0;
  let id = 0;
  const timers = new Map();
  const scheduled = (ms) => [...timers.values()].filter((item) => item.ms === ms);
  const machine = createPetStateMachine({
    config: {
      features: {
        threeStageSleep: true, edgePeek: true, shortTermMemory: true, bodyHitZones: true,
        focusCoasterTimer: true, drinkFeedBar: true, intoxicationSystem: true,
        innerThoughtBubble: true, agentHookServer: true, ...features,
      },
      intoxication, persona,
    },
    packManifest: {
      animations: {
        idle: { A: [{ file: 'idle' }] },
        actions: Object.fromEntries(['focusIdle', 'edgePeek', 'puke', 'drink_A', 'drink_B',
          'drink_C', 'cheers_A', 'cheers_B', 'cheers_C', 'bow'].map((key) => [key, { file: key }])),
        sleep: { start: ['start'], loop: ['loop'], end: ['end'] },
      },
      drinks: [
        { id: 'hellspirytus', delta: 65, lines: ['a', 'b'], action: 'puke', sfx: 'puke.wav' },
        { id: 'water', delta: -25, line: 'water' },
        { id: 'small', delta: 12, lines: ['small'] },
      ],
      lines: { pokeMemory: ['点单', '又来啦', '诡计税3', '诡计税4', '先停一下'], innerThoughts: ['thought'] },
      sfx: { click: 'click.wav', bell: 'bell.wav' },
      ...pack,
    },
    bus: { emit: (event, data) => events.push({ event, data }) },
    renderer: {
      reportsPresentation,
      play: (spec) => plays.push(spec), setStageLabel: stage => labels.push(stage),
      playOverlay: overlay ? (file, options) => overlays.push({ file, ...options }) : undefined,
    },
    audio: { play: (file) => sounds.push(file) },
    now: () => time,
    setIntervalFn(fn, ms) {
      timers.set(id, { fn, ms });
      return id++;
    },
    clearIntervalFn: (key) => timers.delete(key),
  });
  machine.start();
  return {
    machine, plays, sounds, timers, scheduled, labels, overlays,
    advance(ms) { time += ms; },
    tick(ms) { time += ms; for (const timer of scheduled(ms)) timer.fn(); },
    emitted: (name) => events.filter(({ event }) => event === name).map(({ data }) => data),
  };
}

const chibi = require('../pet-packs/femme-chibi-webm/pack.json');

for (const reportsPresentation of [true, false]) {
  test('微醺点头退场不算跟拍，真正跟拍首帧只记一次，' + (reportsPresentation ? '渲染确认' : '同步播放'), t => {
    let roll;
    t.mock.method(Math, 'random', () => roll);
    for (const stopOnExit of [true, false]) {
      roll = 0.99;
      const { machine, plays, emitted } = fixture({
        pack: chibi, intoxication: { initialScore: 41 }, features: { nowPlayingMusic: true }, reportsPresentation,
      });
      t.after(machine.dispose);
      const count = () => emitted('interaction:recorded').filter(e => e.kind === 'music_companion').length;
      const last = () => plays.at(-1);
      machine.feedDrink('hellmouth');
      for (const name of ['drink_b_mild', 'cheer_nod_b_in']) {
        assert.equal(last().file, 'webm/' + name + '.webm');
        last().onPresented();
        last().onEnded();
      }
      assert.equal(last().file, 'webm/cheer_nod_b.webm');
      last().onPresented();
      roll = 0.01;
      machine.setMusic(true);
      const exit = last();
      assert.equal(exit.file, 'webm/cheer_nod_b_out.webm');
      assert.equal(exit.preload, 'webm/poke_b1_bounce.webm');
      exit.onPresented();
      assert.equal(count(), 0);
      if (stopOnExit) {
        machine.setMusic(false);
        exit.onEnded();
        exit.onPresented();
        assert.equal(count(), 0);
        assert.ok(!plays.some(p => p.file === exit.preload));
      } else {
        exit.onEnded();
        assert.equal(last().file, exit.preload);
        if (reportsPresentation) assert.equal(count(), 0);
        last().onPresented();
        last().onPresented();
        assert.equal(count(), 1);
      }
    }
  });
}

test('喂酒按喝前阶段和烈度选槽，显式动作优先，负值先用原阶段干杯', () => {
  for (const [initialScore, stage] of [[0, 'A'], [40, 'B'], [80, 'C']]) {
    for (const [delta, tier] of [[0, 'mild'], [18, 'mild'], [19, 'high'], [59, 'high'], [60, 'high'], [-20, 'cheers']]) {
      const { machine, plays } = fixture({
        intoxication: { initialScore }, pack: { ...chibi, drinks: [{ id: 'sample', delta }] },
      });
      machine.feedDrink('sample');
      const puke = delta >= 60 && initialScore + delta >= 75;
      const key = delta < 0 ? `cheers_${stage}` : puke ? 'puke' : `drink_${stage}_${tier}`;
      assert.equal(plays.at(-1).label, key);
      const entry = chibi.animations.actions[key];
      assert.ok([entry].flat().some(clip => clip.file === plays.at(-1).file));
      assert.equal(plays.at(-1).loop, false);
      const teleport = plays.at(-1).clip.sequence === 'puke-teleport';
      plays.at(-1).onEnded();
      if (teleport && machine.getState().stage === 'C') {
        assert.equal(plays.at(-1).label, 'puke_return_C');
        plays.at(-1).onEnded();
      }
      assert.equal(machine.getState().mode, 'idle');
    }
  }
  const pack = structuredClone(chibi);
  delete pack.animations.actions.cheers_B;
  pack.drinks.push({ id: 'override', delta: 65, action: 'bow' });
  const { machine, plays } = fixture({ pack, intoxication: { initialScore: 40 } });
  machine.feedDrink('water');
  assert.equal(plays.at(-1).label, 'cheers_A');
  machine.feedDrink('override');
  assert.equal(plays.at(-1).label, 'bow');
});

test('A 喝 +8 同态无云进清醒酒后常驻循环 T12；再喝 +30 升 B 等云团峰值进微醺酒后常驻循环，B 态续饮交替切换', () => {
  const { machine, plays, overlays, emitted } = fixture({ pack: chibi, overlay: true });
  machine.feedDrink('hellmouth');
  assert.equal(plays.at(-1).label, 'drink_A_mild');
  assert.equal(machine.getState().stage, 'A');
  plays.at(-1).onEnded();
  assert.equal(plays.at(-1).file, 'webm/cheer_nod_a_in.webm');
  plays.at(-1).onEnded();
  assert.equal(plays.at(-1).label, '待机 A');
  assert.equal(plays.at(-1).file, 'webm/cheer_nod_a.webm');
  assert.equal(plays.at(-1).clip.postDrink, true);
  assert.equal(overlays.length, 0);

  machine.feedDrink('lucifabsinthe');
  assert.equal(plays.at(-1).label, 'drink_A_high');
  assert.equal(plays.at(-1).file, 'webm/drink_a.webm');
  assert.equal(machine.getState().stage, 'B');
  assert.equal(overlays.length, 0);
  const end = plays.at(-1).onEnded;
  end();
  end();
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0].file, 'webm/vfx_alcohol_puff.webm');
  assert.equal(overlays[0].peakMs, 245);
  assert.equal(emitted('state:changed').at(-1).stage, 'B');
  assert.equal(plays.length, 5);
  overlays[0].onPeak();
  overlays[0].onPeak();
  // 若首轮随机抽中带 intro 的无云常驻循环 T13，需先播完 cheer_nod_b_in 再落入 postDrink 循环
  if (plays.at(-1).file === 'webm/cheer_nod_b_in.webm') {
    plays.at(-1).onEnded();
  }
  assert.equal(plays.at(-1).label, '待机 B');
  assert.equal(plays.at(-1).clip.postDrink, true);
  const firstPostDrink = plays.at(-1).file;
  const firstHasPuff = plays.at(-1).clip.transition === 'puff';
  const overlaysBeforeSecondDrink = overlays.length;

  machine.feedDrink('hellmouth');
  if (firstHasPuff) {
    assert.equal(overlays.length, overlaysBeforeSecondDrink + 1);
    overlays.at(-1).onPeak();
  } else {
    assert.equal(overlays.length, overlaysBeforeSecondDrink);
  }
  assert.equal(plays.at(-1).file, 'webm/drink_b_mild.webm');

  const overlaysAfterDrink = overlays.length;
  plays.at(-1).onEnded();
  if (overlays.length > overlaysAfterDrink) {
    // 抽中 puff 型微醺酒后常驻（P01 / I07）
    overlays.at(-1).onPeak();
  } else {
    // 抽中无云微醺点头常驻（T13），先走无烟 intro 过渡 T26
    assert.equal(plays.at(-1).file, 'webm/cheer_nod_b_in.webm');
    plays.at(-1).onEnded();
  }
  assert.equal(plays.at(-1).label, '待机 B');
  assert.equal(plays.at(-1).clip.postDrink, true);
  assert.notEqual(plays.at(-1).file, firstPostDrink);
});

test('旧包缺分档、云团和戳击槽时按喝前阶段播放并同步回待机', () => {
  const pack = require('../pet-packs/femme-official-demo/pack.json');
  for (const [initialScore, stage] of [[0, 'A'], [40, 'B'], [80, 'C']]) {
    for (const id of ['asmoretto', 'lucifabsinthe']) {
      const { machine, plays, overlays } = fixture({ intoxication: { initialScore }, pack, overlay: true });
      machine.feedDrink(id);
      assert.equal(plays.at(-1).label, `drink_${stage}`);
      plays.at(-1).onEnded();
      assert.equal(plays.at(-1).label, `待机 ${machine.getState().stage}`);
      machine.handlePoke('head');
      assert.equal(machine.getState().mode, 'idle');
      assert.equal(plays.length, 3);
      assert.equal(overlays.length, 0);
    }
  }
});

test('动作中途切回旧包重新解析喝前槽位，回弹和云团结束后不重放', () => {
  const legacy = require('../pet-packs/femme-official-demo/pack.json');
  for (const phase of ['drink', 'puff', 'poke']) {
    const { machine, plays, overlays, emitted } = fixture({ pack: chibi, overlay: true, intoxication: { initialScore: phase === 'poke' ? 0 : 10 } });
    if (phase === 'poke') machine.handlePoke('body');
    else machine.feedDrink('lucifabsinthe');
    const end = plays.at(-1).onEnded;
    if (phase === 'puff') end();
    machine.setPack(legacy, { play: spec => plays.push(spec) });
    const count = plays.length;
    end();
    overlays[0]?.onPeak();
    assert.equal(plays.length, count);
    assert.equal(machine.getState().intoxication, phase === 'poke' ? 0 : 40);
    assert.equal(emitted('drink:served').length, phase === 'poke' ? 0 : 1);
    if (phase === 'drink') {
      assert.equal(plays.at(-1).file, legacy.animations.actions.drink_A.file);
      plays.at(-1).onEnded();
    }
    assert.equal(machine.getState().mode, 'idle');
    assert.equal(plays.at(-1).stage, phase === 'poke' ? 'A' : 'B');
  }
});

test('强制切态和自然醒酒先通知后换片，同态锚点仅轮播，暂停时不等云团', t => {
  t.mock.method(Math, 'random', () => 0);
  const { machine, plays, overlays, emitted, tick } = fixture({
    pack: chibi, overlay: true, intoxication: { soberDecayPerMinute: 30 },
  });
  machine.forceStage('B');
  assert.equal(machine.getState().stage, 'B');
  assert.equal(emitted('state:changed').at(-1).stage, 'B');
  assert.equal(plays.at(-1).label, '待机 A');
  overlays[0].onPeak();
  assert.equal(plays.at(-1).label, '待机 B');
  const first = plays.at(-1).file;
  machine.forceStage('B');
  assert.notEqual(plays.at(-1).file, first);
  assert.equal(overlays.length, 1);
  tick(60_000);
  assert.equal(emitted('state:changed').at(-1).stage, 'A');
  assert.equal(plays.at(-1).label, '待机 B');
  overlays[1].onPeak();
  assert.equal(plays.at(-1).label, '待机 A');
  machine.setPaused(true);
  machine.forceStage('C');
  assert.equal(plays.at(-1).label, '待机 C');
  assert.equal(overlays.length, 2);
});

test('新切态、喂酒、睡眠和销毁会使未到峰值的旧云团失效', () => {
  for (const interrupt of [m => m.forceStage('C'), m => m.feedDrink('hellmouth'), m => m.startSleep(), m => m.dispose()]) {
    const { machine, plays, overlays } = fixture({ pack: chibi, overlay: true });
    machine.forceStage('B');
    interrupt(machine);
    const count = plays.length;
    overlays[0].onPeak();
    assert.equal(plays.length, count);
    if (overlays.length > 1) {
      overlays[1].onPeak();
      const expected = { idle: '待机 C', action: 'drink_B_mild', sleep_start: '入睡过渡' };
      assert.equal(plays.at(-1).label, expected[machine.getState().mode]);
    }
  }
  const { machine, overlays, plays } = fixture({ pack: chibi, overlay: true, intoxication: { initialScore: 10 } });
  machine.feedDrink('lucifabsinthe');
  plays.at(-1).onEnded();
  machine.forceStage('A');
  overlays[0].onPeak();
  assert.equal(plays.length, 2);
  overlays[1].onPeak();
  assert.equal(plays.at(-1).label, '待机 A');
});

test('分阶段走路优先解析 B/C 专属起跑/循环/刹停槽，缺省自动回退清醒 A 槽', () => {
  // B 态左右起跑 → 循环 → 刹停全走 _B 槽
  const bRun = fixture({ pack: chibi, intoxication: { initialScore: 40 } });
  bRun.machine.setMoveDirection(-1);
  assert.equal(bRun.plays.at(-1).label, 'walkStartLeft_B');
  assert.equal(bRun.plays.at(-1).file, 'webm/turn_walk_start_l_b.webm');
  bRun.plays.at(-1).onEnded();
  assert.equal(bRun.plays.at(-1).label, 'walkLeft_B');
  assert.equal(bRun.plays.at(-1).file, 'webm/walk_left_b.webm');
  bRun.machine.setMoveDirection(0);
  assert.equal(bRun.plays.at(-1).label, 'walkStopLeft_B');
  assert.equal(bRun.plays.at(-1).file, 'webm/turn_walk_stop_l_b.webm');
  bRun.plays.at(-1).onEnded();
  assert.equal(bRun.plays.at(-1).label, '待机 B');

  // C 态向右起跑 → 掉头向左刹停接左起跑全走 _C 槽
  const cPack = structuredClone(chibi);
  cPack.animations.idle.C = cPack.animations.idle.C.filter(c => !c.behavior);
  const cRun = fixture({ pack: cPack, intoxication: { initialScore: 85 } });
  cRun.machine.setMoveDirection(1);
  assert.equal(cRun.plays.at(-1).label, 'walkStartRight_C');
  cRun.plays.at(-1).onEnded();
  assert.equal(cRun.plays.at(-1).label, 'walkRight_C');
  cRun.machine.setMoveDirection(-1);
  assert.equal(cRun.plays.at(-1).label, 'walkStopRight_C');
  cRun.plays.at(-1).onEnded();
  assert.equal(cRun.plays.at(-1).label, 'walkStartLeft_C');

  // 缺省 B/C 槽时无缝回退到清醒 A 通用槽
  const fallbackPack = structuredClone(chibi);
  for (const k of Object.keys(fallbackPack.animations.move)) {
    if (/_[BC]$/.test(k)) delete fallbackPack.animations.move[k];
  }
  const fbRun = fixture({ pack: fallbackPack, intoxication: { initialScore: 40 } });
  fbRun.machine.setMoveDirection(-1);
  assert.equal(fbRun.plays.at(-1).label, 'walkStartLeft');
  fbRun.plays.at(-1).onEnded();
  assert.equal(fbRun.plays.at(-1).label, 'walkLeft');
});

test('旧包普通戳击播一次回弹，摸头戳耳不计抗议，非亲昵区第 3 至 5 下警告并冷却', () => {
  const pack = { ...chibi, animations: { idle: chibi.animations.idle, actions: { poke: { file: 'webm/poke_b1_bounce.webm', loop: false } } } };
  const { machine, plays, sounds, emitted } = fixture({ pack });
  assert.equal(machine.handlePoke('head'), true);
  plays.at(-1).onEnded();
  assert.equal(machine.handlePoke('ears'), true);
  plays.at(-1).onEnded();
  assert.equal(machine.getState().pokeCount, 0);
  for (let i = 0; i < 2; ++i) {
    assert.equal(machine.handlePoke('body'), true);
    assert.equal(machine.getState().mode, 'action');
    assert.equal(plays.at(-1).file, 'webm/poke_b1_bounce.webm');
    assert.equal(plays.at(-1).loop, false);
    plays.at(-1).onEnded();
    assert.equal(machine.getState().mode, 'idle');
  }
  for (let count = 3; count <= 5; ++count) {
    assert.equal(machine.handlePoke('body'), count < 5);
    assert.equal(emitted('bubble:show').at(-1).text, chibi.lines.pokeMemory[count - 1]);
  }
  assert.equal(machine.handlePoke('body'), false);
  assert.equal(plays.length, 9);
  assert.equal(sounds.length, 4);
  assert.equal(emitted('bubble:show').length, 7);
});

test('戳击不打断爬墙、碰碰车或喝酒', () => {
  for (const behavior of ['wall-crawl', 'bumper-bounce']) {
    const pack = structuredClone(chibi);
    pack.animations.idle.C = pack.animations.idle.C.filter(clip => clip.behavior === behavior);
    const { machine, plays } = fixture({ pack, intoxication: { initialScore: 80 } });
    assert.equal(plays[0].clip.behavior, behavior);
    assert.equal(machine.handlePoke('body'), true);
    assert.equal(plays.length, 1);
    machine.feedDrink('hellmouth');
    machine.handlePoke('head');
    assert.equal(plays.length, 2);
    assert.equal(plays.at(-1).label, 'drink_C_mild');
  }
});

test('A/B/C hysteresis includes each threshold and permits large jumps', () => {
  for (const [from, score, expected] of [
    ['A', 34.99, 'A'], ['A', 35, 'B'], ['B', 34, 'B'], ['B', 25.01, 'B'], ['B', 25, 'A'],
    ['B', 74.99, 'B'], ['B', 75, 'C'], ['C', 74, 'C'], ['C', 60.01, 'C'], ['C', 60, 'B'],
    ['A', 95, 'C'], ['C', 10, 'A'],
  ]) assert.equal(computeStage(score, from), expected);
  const { machine } = fixture({ intoxication: { initialScore: 40, thresholdB: 40, dropThresholdB: 30 } });
  assert.equal(machine.getState().stage, 'B');
  assert.equal(machine.computeStage(30), 'A');
});

test('feeding clamps scores, samples both ends of a line pool and supports a legacy line', t => {
  const random = t.mock.method(Math, 'random', () => 0);
  const { machine, emitted, sounds, plays } = fixture();
  machine.feedDrink('water');
  assert.equal(machine.getState().intoxication, 0);
  assert.equal(emitted('bubble:show').at(-1).text, 'water');
  machine.feedDrink('hellspirytus');
  assert.equal(machine.getState().stage, 'B');
  assert.equal(plays.at(-1).file, 'drink_A');
  assert.deepEqual(sounds, ['drink', 'drink']);
  assert.equal(emitted('bubble:show').at(-1).text, 'a');
  random.mock.mockImplementation(() => 0.999);
  machine.feedDrink('hellspirytus');
  assert.equal(emitted('bubble:show').at(-1).text, 'b');
  assert.equal(plays.at(-1).file, 'puke');
  assert.deepEqual(sounds, ['drink', 'drink', 'special', 'stageChange']);
  assert.equal(machine.getState().stage, 'C');
  assert.equal(machine.getState().intoxication, 100);
  machine.feedDrink('water');
  machine.feedDrink('water');
  assert.equal(machine.getState().stage, 'B');
  machine.feedDrink('water');
  assert.equal(machine.getState().stage, 'A');
});

test('demo drinks select original tavern lines, respecting disabled nicknames', t => {
  t.mock.method(Math, 'random', () => 0);
  const pack = require('../pet-packs/femme-official-demo/pack.json');
  const { machine, emitted, plays } = fixture({ persona: { nicknameAllowed: false }, pack });
  assert.equal(pack.drinks.length, 12);
  for (const drink of pack.drinks) {
    machine.feedDrink(drink.id);
    const line = emitted('bubble:show').at(-1).text;
    assert.equal(line, drink.lines.find(text => !/亲爱的|ダーリン|darling/i.test(text)), drink.id);
    assert.doesNotMatch(line, /亲爱的/);
    assert.equal(machine.getState().mode, 'action');
    if (drink.id === 'hellspirytus') assert.equal(plays.at(-1).label, 'puke');
    plays.at(-1).onEnded();
  }
  for (let i = 0; i < 5; i++) machine.handlePoke('body');
  const stop = emitted('bubble:show').at(-1).text;
  assert.match(stop, /先停一下/);
  assert.doesNotMatch(stop, /亲爱的/);
});

for (const [romanceAllowed, nicknameAllowed] of [[true, true], [true, false], [false, true], [false, false]]) {
  test(`正式包恋爱${romanceAllowed ? '开' : '关'}、昵称${nicknameAllowed ? '开' : '关'}时的日常、心声和互动台词`, t => {
    const persona = { romanceAllowed, nicknameAllowed };
    const nickname = romanceAllowed && nicknameAllowed;
    const { lines, drinks } = chibi;
    const run = options => fixture({ pack: chibi, persona, ...options });
    const last = f => f.emitted('bubble:show').at(-1).text;
    const random = t.mock.method(Math, 'random', () => 0);
    const poke = run();
    const expected = [
      romanceAllowed ? lines.pokeMemory[0] : '嗯？想点杯什么？',
      ...lines.pokeMemory.slice(1, 4),
      nickname ? lines.pokeMemory[4] : '先停一下。我也要喘口气。',
    ];
    for (let i = 0; i < 5; i++) {
      assert.equal(poke.machine.handlePoke('body'), i < 4);
      assert.equal(last(poke), expected[i], `第 ${i + 1} 下`);
    }
    assert.equal(poke.machine.getState().pokeCooldownUntil, 20_000);
    poke.advance(19_999);
    assert.equal(poke.machine.handlePoke('body'), false);
    assert.equal(poke.emitted('bubble:show').length, 5);
    poke.advance(1);
    assert.equal(poke.machine.handlePoke('body'), true);
    assert.equal(last(poke), expected[0]);

    const focus = run();
    focus.machine.enterFocus();
    assert.equal(last(focus), nickname ? '好，收杯。你忙你的，我把“亲爱的”留到休息时再叫。' : '好，收杯。你忙你的，我就在这里等你。');

    for (const roll of [0, 0.5, 0.999]) {
      random.mock.mockImplementation(() => roll);
      const choose = pool => pool[Math.floor(roll * pool.length)];
      // 独立列出可见位置，防止漏标台词时测试跟着放行。
      for (const [initialScore, key, indices] of [
        [0, 'idle_A', nickname ? [0, 1, 2] : romanceAllowed ? [1, 2] : [1]],
        [40, 'idle_B', nickname ? [0, 1, 2] : romanceAllowed ? [0, 2] : [0]],
        [80, 'idle_C', [0, 1, 2]],
      ]) {
        const idle = run({ features: { shortTermMemory: false }, intoxication: { initialScore } });
        idle.machine.handlePoke('body');
        assert.equal(last(idle), lines[key][choose(indices)], key);
      }
      for (const [hour, slot] of [[8, 'morning'], [15, 'afternoon'], [19, 'evening'], [23, 'lateNight']]) {
        const timed = run({ features: { shortTermMemory: false }, intoxication: { circadianMoodBias: true } });
        timed.advance(new Date(2026, 0, 1, hour).getTime());
        random.mock.mockImplementationOnce(() => 0); // 先命中时段池，再用 roll 抽具体台词。
        timed.machine.handlePoke('body');
        const gated = slot === 'morning' || slot === 'evening';
        assert.equal(last(timed), gated && !nickname ? lines[slot][1] : choose(lines[slot]), slot);
      }
      const idle = run();
      random.mock.mockImplementationOnce(() => 0); // 触发本地心声，覆盖首尾两句无昵称的恋爱台词。
      idle.tick(45_000);
      assert.equal(idle.emitted('bubble:show').at(-1).thought, true);
      assert.equal(last(idle), romanceAllowed ? choose(lines.innerThoughts) : lines.innerThoughts[1]);

      const bar = run();
      for (const drink of drinks) {
        bar.machine.feedDrink(drink.id);
        assert.equal(last(bar), nickname ? choose(drink.lines) : drink.lines[1], drink.id);
      }
      const sleep = run();
      sleep.machine.startSleep();
      assert.equal(last(sleep), romanceAllowed ? choose(lines.sleepStart) : lines.sleepStart[0]);
      sleep.plays.at(-1).onEnded();
      random.mock.mockImplementationOnce(() => 0);
      sleep.tick(45_000);
      assert.equal(last(sleep), nickname ? choose(lines.sleepRefuse) : lines.sleepRefuse[0]);
      sleep.machine.wakeUp();
      assert.equal(last(sleep), choose(lines.sleepEnd));
    }
  });
}

test('leaving focus by drink, sleep or peek removes exactly one timer and resets the HUD', () => {
  for (const [switchMode, expected] of [
    [(m) => m.feedDrink('small'), 'action'],
    [(m) => m.startSleep(), 'sleep_start'],
    [(m) => m.setEdgePeek('left'), 'edge_peek'],
  ]) {
    const { machine, emitted, scheduled } = fixture();
    machine.toggleFocusMode(5);
    const [old] = scheduled(1000);
    switchMode(machine);
    assert.equal(machine.getState().mode, expected);
    assert.equal(machine.getState().focusRemainingSec, 0);
    assert.equal(scheduled(1000).length, 0);
    assert.deepEqual(emitted('focus:tick').at(-1), { active: false, remainingSec: 0 });
    machine.toggleFocusMode(2);
    old.fn(); // A queued tick from the previous focus cannot advance the new one.
    assert.equal(machine.getState().focusRemainingSec, 120);
    assert.equal(machine.getState().edgeSide, null);
    machine.toggleFocusMode();
    assert.equal(scheduled(1000).length, 0);
    assert.equal(emitted('focus:tick').filter((tick) => !tick.active).length, 2);
  }
});

test('forceStage preserves focus and expiry uses the new stage once', () => {
  const { machine, emitted, plays, tick, scheduled, labels } = fixture();
  machine.toggleFocusMode(2 / 60);
  const version = machine.getVersion();
  const count = plays.length;
  machine.forceStage('C');
  machine.handleAgentEvent({ endpoint: '/say', text: 'do not interrupt' });
  assert.equal(machine.playOneShotAction('bow'), false);
  assert.equal(machine.handlePoke('head'), false);
  assert.equal(plays.length, count);
  assert.deepEqual(labels, ['C']);
  assert.equal(machine.getVersion(), version, 'a label update must preserve the active focus timer');
  assert.equal(emitted('state:changed').at(-1).stage, 'C');
  assert.equal(emitted('state:changed').at(-1).mode, 'focused');
  assert.equal(emitted('bubble:show').length, 1);
  tick(1000);
  assert.equal(machine.getState().focusRemainingSec, 1);
  tick(1000);
  assert.equal(scheduled(1000).length, 0);
  assert.equal(plays.at(-1).file, 'cheers_C');
  assert.deepEqual(emitted('focus:tick').map((e) => e.remainingSec), [2, 1, 0]);
  plays.at(-1).onEnded();
  assert.equal(machine.getState().mode, 'idle');
});

test('P2-06 a long hold suppresses idle sleep and thoughts, release starts a full idle period', t => {
  t.mock.method(Math, 'random', () => 0);
  const { machine, advance, tick, emitted, scheduled } = fixture({
    intoxication: { sleepIdleMinutes: 1, initialScore: 10, soberDecayPerMinute: 1 },
  });
  advance(59_000);
  machine.setInteracting(true);
  assert.equal(machine.getState().lastUserAt, 59_000);
  tick(60_000);
  tick(45_000);
  assert.equal(machine.getState().mode, 'idle');
  assert.equal(machine.getState().intoxication, 9, 'dragging preserves sober decay');
  assert.deepEqual(emitted('bubble:show'), []);
  machine.setInteracting(false);
  assert.equal(machine.getState().lastUserAt, 164_000);
  tick(45_000);
  assert.deepEqual(emitted('bubble:show'), [{ text: 'thought', thought: true }]);
  advance(14_999);
  scheduled(60_000)[0].fn();
  assert.equal(machine.getState().mode, 'idle');
  advance(1);
  scheduled(60_000)[0].fn();
  assert.equal(machine.getState().mode, 'sleep_start');
  machine.dispose();
});

test('P2-07 custom thresholds determine representative scores, so decay never promotes B to C', () => {
  const { machine, tick, labels, plays } = fixture({
    intoxication: { thresholdB: 10, thresholdC: 20, dropThresholdB: 7, dropThresholdC: 16, soberDecayPerMinute: 1 },
  });
  machine.forceStage('B');
  assert.equal(machine.getState().intoxication, 13);
  tick(60_000);
  assert.equal(machine.getState().stage, 'B');
  machine.startSleep();
  const count = plays.length;
  machine.forceStage('C');
  assert.equal(machine.getState().intoxication, 60);
  machine.forceStage('A');
  assert.equal(machine.getState().intoxication, 0);
  assert.equal(plays.length, count);
  assert.deepEqual(labels, ['C', 'A']);
  plays.at(-1).onEnded();
  assert.equal(machine.getState().mode, 'sleep_loop');
  machine.dispose();
});

test('P2-07 malformed thresholds yield monotonic bounded values and viable A, B and C stages', () => {
  const standard = { thresholdB: 35, thresholdC: 75, dropThresholdB: 25, dropThresholdC: 60 };
  assert.deepEqual(normalizeIntoxThresholds({ thresholdB: '20', thresholdC: Infinity, dropThresholdB: NaN }), standard);
  for (const raw of [
    { dropThresholdB: 500, thresholdB: 90, dropThresholdC: -4, thresholdC: 30 },
    { dropThresholdB: 0, thresholdB: 0, dropThresholdC: 0, thresholdC: 0 },
    { thresholdB: 100, thresholdC: 100, dropThresholdC: 100 },
    { thresholdB: 34.3, thresholdC: 35.3, dropThresholdC: 34.3 },
  ]) {
    const { thresholdB, thresholdC, dropThresholdB, dropThresholdC } = normalizeIntoxThresholds(raw);
    assert.ok(0 <= dropThresholdB && dropThresholdB <= thresholdB && thresholdB <= dropThresholdC
      && dropThresholdC <= thresholdC && thresholdC <= 100);
    const { machine } = fixture({ intoxication: raw });
    for (const stage of ['A', 'B', 'C']) {
      machine.forceStage(stage);
      assert.equal(machine.computeStage(machine.getState().intoxication, 'A'), stage);
    }
    machine.dispose();
  }
});

test('stale action, sleep, wake and disposal callbacks cannot replace a newer animation', () => {
  const { machine, plays } = fixture();
  machine.playOneShotAction('bow');
  const action = plays.at(-1).onEnded;
  machine.feedDrink('small');
  const drink = plays.at(-1).onEnded;
  action();
  assert.equal(machine.getState().mode, 'action');
  machine.startSleep();
  const sleep = plays.at(-1).onEnded;
  drink();
  assert.equal(machine.getState().mode, 'sleep_start');
  machine.wakeUp();
  const wake = plays.at(-1).onEnded;
  sleep();
  assert.equal(machine.getState().mode, 'sleep_end');
  machine.toggleFocusMode();
  wake();
  assert.equal(machine.getState().mode, 'focused');
  machine.startSleep();
  plays.at(-1).onEnded();
  assert.equal(machine.getState().mode, 'sleep_loop');
  machine.handlePoke('body');
  assert.equal(machine.getState().mode, 'sleep_end');
  plays.at(-1).onEnded();
  assert.equal(machine.getState().mode, 'idle');
  machine.playOneShotAction('bow');
  const count = plays.length;
  machine.dispose();
  plays.at(-1).onEnded();
  assert.equal(plays.length, count);
});

test('feature switches apply at entry points even when called outside the menus', () => {
  const { machine, emitted, sounds, plays } = fixture({
    features: {
      focusCoasterTimer: false, bodyHitZones: false, intoxicationSystem: false,
      sfxAudio: false, edgePeek: false, threeStageSleep: false,
    },
  });
  machine.toggleFocusMode();
  machine.startSleep();
  machine.setEdgePeek('right');
  machine.forceStage('C');
  assert.equal(machine.getState().mode, 'idle');
  assert.equal(emitted('focus:tick').length, 0);
  machine.handlePoke('head');
  assert.equal(emitted('bubble:show').at(-1).text, '点单');
  machine.feedDrink('hellspirytus');
  assert.equal(machine.getState().stage, 'A');
  assert.equal(machine.getState().intoxication, 0);
  assert.equal(plays.at(-1).file, 'drink_A');
  assert.deepEqual(sounds, []);
  const disabled = fixture({ features: { drinkFeedBar: false, shortTermMemory: false } });
  disabled.machine.feedDrink('small');
  assert.equal(disabled.machine.getState().mode, 'idle');
  disabled.machine.handlePoke('head');
  assert.match(disabled.emitted('bubble:show').at(-1).text, /恶魔也会得意忘形/);
  assert.equal(disabled.machine.getState().pokeCount, 0);
});

test('pokes use a sliding 30s window, enforce a quiet 20s cooldown and then reset', () => {
  const { machine, emitted, advance, sounds } = fixture();
  machine.handlePoke('body');
  advance(20_000);
  machine.handlePoke('body');
  advance(11_000);
  machine.handlePoke('body'); // The first poke expired, the second still counts.
  assert.equal(machine.getState().pokeCount, 2);
  machine.handlePoke('body');
  machine.handlePoke('body');
  assert.equal(machine.handlePoke('body'), false);
  assert.deepEqual(emitted('bubble:show').map((e) => e.text),
    ['点单', '又来啦', '又来啦', '诡计税3', '诡计税4', '先停一下']);
  assert.equal(machine.getState().pokeCooldownUntil, 51_000);
  advance(19_999);
  assert.equal(machine.handlePoke('head'), false);
  assert.equal(sounds.length, 3);
  assert.equal(emitted('bubble:show').length, 6);
  advance(1);
  assert.equal(machine.handlePoke('body'), true);
  assert.equal(machine.getState().pokeCount, 1);
  assert.equal(machine.getState().pokeCooldownUntil, 0);
  assert.equal(emitted('bubble:show').at(-1).text, '点单');
});

test('pause suspends periodic work, resume preserves idle age and decay respects hysteresis during sleep', () => {
  const { machine, timers, emitted, tick, advance, scheduled, plays } = fixture({
    intoxication: { initialScore: 80, soberDecayPerMinute: 10, sleepIdleMinutes: 2 },
  });
  machine.start();
  assert.equal(timers.size, 2);
  machine.toggleFocusMode(1);
  tick(1000);
  assert.equal(machine.getState().focusRemainingSec, 59);
  const queued = [...timers.values()];
  machine.setPaused(true);
  machine.setPaused(true);
  assert.equal(timers.size, 0);
  advance(3_600_000);
  for (const job of queued) job.fn();
  assert.equal(machine.getState().intoxication, 80);
  assert.equal(machine.getState().focusRemainingSec, 59);
  assert.equal(emitted('bubble:show').length, 1);
  machine.setPaused(false);
  machine.setPaused(false);
  assert.equal(timers.size, 3);
  tick(1000);
  assert.equal(machine.getState().focusRemainingSec, 58);
  machine.leaveFocusMode();
  const lastUserAt = machine.getState().lastUserAt;
  advance(3_600_000);
  machine.setPaused(true);
  machine.setPaused(false);
  assert.equal(machine.getState().lastUserAt, lastUserAt);
  assert.equal(scheduled(60_000).length, 1);
  tick(60_000);
  assert.equal(machine.getState().mode, 'sleep_start');
  assert.equal(machine.getState().intoxication, 70);
  assert.equal(machine.getState().stage, 'C');
  plays.at(-1).onEnded();
  tick(60_000);
  assert.equal(machine.getState().mode, 'sleep_loop');
  assert.equal(machine.getState().intoxication, 60);
  assert.equal(machine.getState().stage, 'B');
  assert.equal(machine.getState().lastUserAt, lastUserAt);
  machine.dispose();
  machine.setPaused(false);
  machine.start();
  assert.equal(timers.size, 0);
});

test('romance opt-out skips marked drink lines and demo Agent events fall back to bubbles without eligible clips', t => {
  t.mock.method(Math, 'random', () => 0);
  const pack = require('../pet-packs/femme-official-demo/pack.json');
  const { machine, emitted, plays } = fixture({ persona: { romanceAllowed: false }, pack });
  for (const drink of pack.drinks) {
    machine.feedDrink(drink.id);
    const line = emitted('bubble:show').at(-1).text;
    assert.doesNotMatch(line, /亲爱的/);
    const eligible = drink.lines.find((text, i) => !drink.romanceLineIndices?.includes(i)
      && !/亲爱的|ダーリン|darling/i.test(text));
    assert.equal(line, eligible ?? '杯子拿稳哦——我是说我自己。', drink.id);
    plays.at(-1).onEnded();
  }
  const idle = plays.at(-1);
  for (const status of ['thinking', 'working', 'done', 'error']) {
    const count = emitted('bubble:show').length;
    machine.handleAgentEvent({ endpoint: '/event', status, text: '收到 ' + status });
    assert.equal(plays.at(-1), idle);
    assert.equal(emitted('bubble:show').length, count + 1);
    assert.ok(emitted('bubble:show').at(-1).text.includes('收到 ' + status));
  }
});

test('喝酒动作播放期提前预热下一条酒后常驻入场过渡（如 T26 点头B入）并无云无缝接力', () => {
  // 构造仅含带 intro 的酒后常驻 T13 的微醺池，确定性验证饮酒 -> T26 -> T13 全程零冷加载预热链
  const nodOnlyBPack = {
    ...chibi,
    animations: {
      ...chibi.animations,
      idle: {
        ...chibi.animations.idle,
        B: chibi.animations.idle.B.filter(c => !c.postDrink || c.intro === 'cheer_nod_B_in'),
      },
    },
  };
  const { machine, plays, overlays } = fixture({
    pack: nodOnlyBPack,
    intoxication: { initialScore: 40 },
    overlay: true,
  });
  machine.feedDrink('lucifabsinthe');
  const drinkPlay = plays.at(-1);
  assert.equal(drinkPlay.label, 'drink_B_high');
  assert.equal(drinkPlay.preload, 'webm/cheer_nod_b_in.webm');
  assert.equal(overlays.length, 0);

  drinkPlay.onEnded();
  const introPlay = plays.at(-1);
  assert.equal(introPlay.file, 'webm/cheer_nod_b_in.webm');
  assert.equal(introPlay.preload, 'webm/cheer_nod_b.webm');
  assert.equal(overlays.length, 0);

  introPlay.onEnded();
  assert.equal(plays.at(-1).file, 'webm/cheer_nod_b.webm');
  assert.equal(plays.at(-1).clip.postDrink, true);
});

test('烂醉高度酒 K06 开启 skipPostDrink 后播完零云直回主待机，低度酒 K05 仍照常进入酒后常驻', () => {
  const anchorFirstCPack = {
    ...chibi,
    animations: {
      ...chibi.animations,
      idle: {
        ...chibi.animations.idle,
        C: chibi.animations.idle.C.filter(c => c.anchor || c.postDrink),
      },
    },
  };
  const { machine, plays, overlays } = fixture({
    pack: anchorFirstCPack,
    intoxication: { initialScore: 80 },
    overlay: true,
  });
  machine.feedDrink('lucifabsinthe');
  const highPlay = plays.at(-1);
  assert.equal(highPlay.label, 'drink_C_high');
  assert.equal(highPlay.clip.skipPostDrink, true);
  assert.match(highPlay.preload || '', /^webm\/idle_c_anchor_v[13]\.webm$/);
  const overlaysBeforeHighEnd = overlays.length;

  highPlay.onEnded();
  assert.equal(overlays.length, overlaysBeforeHighEnd);
  assert.equal(plays.at(-1).label, '待机 C');
  assert.equal(plays.at(-1).clip.anchor, true);
  assert.notEqual(plays.at(-1).clip.postDrink, true);

  machine.feedDrink('hellmouth');
  const mildPlay = plays.at(-1);
  assert.equal(mildPlay.label, 'drink_C_mild');
  mildPlay.onEnded();
  assert.equal(overlays.length, overlaysBeforeHighEnd + 1);
  overlays.at(-1).onPeak();
  assert.equal(plays.at(-1).label, '待机 C');
  assert.equal(plays.at(-1).clip.postDrink, true);
});
