'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const pack = require('../pet-packs/femme-chibi-webm/pack.json');
let createPetStateMachine;
before(async () => {
  ({ createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js'));
});

const minute = 60_000;
function setup(t, { initialScore = 0, enabled = true, roll = 0.5 } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  t.mock.method(Math, 'random', () => roll);
  const plays = [], requests = [];
  const m = createPetStateMachine({
    config: {
      features: { drinkFeedBar: true, intoxicationSystem: enabled, nowPlayingMusic: true },
      intoxication: { initialScore, soberDecayPerMinute: 0, sleepIdleMinutes: 0 },
    },
    packManifest: pack, renderer: { play: p => plays.push(p) },
    bus: { emit(name, value) {
      if (name === 'bubble:show' && value.key === 'crave_drink') requests.push(value);
    } },
  });
  m.start();
  t.after(m.dispose);
  const last = () => plays.at(-1);
  const tick = ms => t.mock.timers.tick(ms);
  function minutes(count) {
    for (let i = 0; i < count; i++) {
      tick(minute);
      if (m.getState().performance === 'ambient_idle' || last().label.startsWith('idleExtras.')) last().onEnded();
    }
  }
  return { m, plays, last, tick, minutes, requests };
}

for (const [initialScore, enabled, stage] of [[0, true, 'B'], [9, true, 'B'], [10, true, 'C'], [90, false, 'A']]) {
  test(`生命之水从 ${initialScore} 分饮用后进入 ${stage}，只允许烂醉爆吐`, t => {
    const { m, last, tick } = setup(t, { initialScore, enabled });
    tick(400);
    m.feedDrink('hellspirytus');
    const state = m.getState();
    assert.equal(state.stage, stage);
    assert.equal(state.lastDrinkAt, 400);
    assert.equal(state.stageEnteredAt, enabled ? 400 : 0);
    assert.equal(last().label, stage === 'C' ? 'puke' : 'drink_A_high');
    if (stage !== 'C') {
      assert.equal(m.playOneShotAction('puke'), false);
      last().onEnded();
      if (last().onEnded) last().onEnded();
      assert.equal(last().clip.postDrink, true);
      assert.equal(m.getState().intoxication, enabled ? initialScore + 65 : 0);
    }
  });
}

test('清醒 14 分钟主动讨一杯虚拟特调，仅再轻催两次，全程不自动增加醉意', t => {
  const { m, last, minutes, tick, requests } = setup(t);
  minutes(13);
  assert.equal(requests.length, 0);
  assert.ok(m.getState().lastAmbientAt > 0);
  minutes(1);
  assert.equal(m.getState().performance, 'crave_drink');
  assert.match(requests[0].text, /虚拟/);
  last().onEnded();
  tick(30_000);
  assert.equal(requests.length, 2);
  tick(minute);
  assert.equal(requests.length, 3);
  minutes(4);
  assert.equal(requests.length, 3);
  assert.equal(m.getState().pendingCount, 1);
  assert.equal(m.getState().lastUserAt, 0);
  assert.equal(m.getState().intoxication, 0);
});

test('安慰回复抵达后撤掉之前的讨杯提醒，等下一个正常周期再开口', t => {
  const { m, minutes, requests } = setup(t);
  minutes(14);
  assert.equal(m.getState().pendingCount, 1);
  m.setChatActive(true);
  m.setChatActive(false, { emotion: 'concerned' });
  assert.equal(m.getState().pendingCount, 0);
  minutes(13);
  assert.equal(requests.length, 1);
  minutes(1);
  assert.equal(requests.length, 2);
});

for (const action of ['关提示', '喂水']) {
  test(action + '后取消讨杯，至少半小时不再讨', t => {
    const { m, last, minutes, requests } = setup(t);
    minutes(14);
    assert.equal(requests.length, 1);
    if (action === '喂水') m.feedDrink('water');
    else m.dismissPending(requests[0].key);
    last().onEnded();
    assert.equal(m.getState().pendingCount, 0);
    minutes(29);
    assert.equal(requests.length, 1);
    minutes(1);
    assert.equal(requests.length, 2);
  });
}

for (const [reason, enter] of [
  ['专注', m => m.toggleFocusMode(30)], ['睡觉', m => m.startSleep()],
  ['全屏', m => m.setPaused(true)], ['输入', m => m.setChatActive(true)],
  ['听歌', m => m.setMusic(true)], ['微醺', m => m.forceStage('B')],
]) {
  test(reason + '时不主动讨杯', t => {
    const { m, minutes, requests } = setup(t);
    enter(m);
    minutes(17);
    assert.equal(requests.length, 0);
    assert.equal(m.getState().pendingCount, 0);
  });
}
