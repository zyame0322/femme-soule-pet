'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { animations, actionCodes } = require('../pet-packs/femme-chibi-webm/pack.json');
let createActionPolicy;
before(async () => {
  ({ createActionPolicy } = await import('../src/renderer/core/action-policy.js'));
});

const code = clip => actionCodes[clip.file].code;
const make = options => createActionPolicy({ animations, random: () => 0, ...options });

test('三态提醒、讨杯、律动、聊天情绪和随机表演只抽当前酒态的指定活跃片段', () => {
  const expected = {
    error: ['F03 P04', 'P07', 'K12'],
    waiting_choice: ['T09 P12', 'T10', 'T11 P19'],
    done: ['T06 P13', 'T07 T14', 'T08 P20'],
    working: ['T09', 'T10', 'T11'],
    thinking: ['T09', 'T10', 'T11'],
    cpu_high: ['P02 P04', 'P07', 'P08'],
    ram_high: ['P02 P04', 'P07', 'P08'],
    crave_drink: ['T09 P11 P14', 'T10 P15', ''],
    listening: ['T12', 'P01 I06 I07 T13', 'I15 I12 I14'],
    music_egg: ['', '', 'P20 V03 V04'],
    ambient_idle: ['T05 T18', 'T15 T16 T17', 'P09 P19 P20'],
    ai_neutral: ['', '', ''],
    ai_concerned: ['', '', ''],
    ai_happy: ['H03 K07', 'H08 K08 T14', 'P20 K09'],
    ai_shy: ['F04', 'F08', 'F12 P09'],
    ai_surprised: ['F02 F01', 'F06 F05', 'F10 F09'],
    ai_playful: ['P11 P13 T06', 'P16 T07', 'P19 P21 T08'],
    ai_sleepy: ['H03', 'H07', 'I10'],
    ai_confident: ['T06 P14 K07', 'T07 P17 K08', 'T08 P21 K10'],
  };
  const { pick } = make();
  for (const [kind, stages] of Object.entries(expected)) {
    for (const [index, stage] of ['A', 'B', 'C'].entries()) {
      const allowed = stages[index];
      if (!allowed) {
        assert.equal(pick(kind, stage), null);
        continue;
      }
      const drawn = new Set();
      for (let i = 0; i < 12; i++) {
        const clip = pick(kind, stage);
        assert.equal(clip.loop, kind === 'listening');
        drawn.add(code(clip));
      }
      assert.deepEqual(drawn, new Set(allowed.split(' ')), kind + ' ' + stage);
    }
  }
  const error = pick('error', 'C');
  assert.equal(error.actionKey, 'puke_black_C');
  assert.equal(error.sequence, undefined);
  assert.equal(error.transition, 'puff');
});

test('深夜自然表演可以变绵羊，白天不选，切换时不影响其它语义', () => {
  const { pick } = make({ random: () => 0.999 });
  for (const stage of ['A', 'B', 'C']) {
    assert.equal(code(pick('ambient_idle', stage, { lateNight: true })), 'T19');
    assert.notEqual(code(pick('ambient_idle', stage)), 'T19');
    assert.equal(code(pick('ai_sleepy', stage, { lateNight: true })), 'T19');
    assert.notEqual(code(pick('ai_sleepy', stage)), 'T19');
    assert.equal(pick('ai_concerned', stage, { lateNight: true }), null);
    assert.notEqual(code(pick('working', stage, { lateNight: true })), 'T19');
  }
});

test('微醺弹耳与戳弹共用一族，跨轮不连抽，单一来源缺片时仍能听歌', () => {
  const { pick } = make({ random: () => 0.999 });
  const names = Array.from({ length: 18 }, () => code(pick('listening', 'B')));
  const family = name => ['P01', 'I06'].includes(name) ? 'bounce' : name;
  assert.equal(new Set(names).size, 4);
  for (let i = 1; i < names.length; i++) assert.notEqual(family(names[i]), family(names[i - 1]));
  const limited = make({ hasAsset: file => actionCodes[file].code === 'I06' });
  assert.equal(code(limited.pick('listening', 'B')), 'I06');
  assert.equal(animations.idleExtras.B.find(c => code(c) === 'I06').loop, false);
});

test('听歌保留点头进出场，醉态摇滚手和抛杯只用待机的四边吸壁与底边通道', () => {
  const { pick } = make();
  const nod = pick('listening', 'A');
  assert.equal(code(animations.actions[nod.intro]), 'T20');
  assert.equal(code(animations.actions[nod.outro]), 'T21');
  assert.equal(pick('music_egg', 'C').actionKey, 'taunt_C');
  for (const behavior of ['edge-pin-any', 'edge-pin-bottom']) {
    const egg = pick('music_egg', 'C');
    assert.equal(egg.actionKey, 'idle.C');
    assert.equal(egg.behavior, behavior);
    assert.equal(egg.baselineRatio, 1);
    assert.deepEqual(egg.visualInsets, animations.idle.C.find(c => c.behavior === behavior).visualInsets);
  }
});

test('无片、资产不可用、跨态替换、恶意文件名或继承属性均降级为纯气泡', () => {
  const { pick } = make();
  for (const kind of ['constructor', '__proto__', 'resumed', 'cancelled', 'webm/yes_a.webm', { file: 'yes_a' }]) {
    assert.equal(pick(kind, 'A'), null);
  }
  for (const stage of ['a', '', null, 'D', ['C'], 'constructor']) assert.equal(pick('error', stage), null);
  assert.equal(make({ animations: {} }).pick('music_egg', 'C'), null);
  assert.equal(make({ hasAsset: file => code({ file }) !== 'K12' }).pick('error', 'C'), null);
  assert.equal(make({ hasAsset: file => code({ file }) !== 'T21' }).pick('listening', 'A'), null);
  assert.equal(make({ hasAsset: file => code({ file }) !== 'F08' }).pick('ai_shy', 'B'), null);
  const actions = Object.assign(Object.create(animations.actions), {
    suggest_A: animations.actions.suggest_C,
    fluster_A_confess: animations.actions.fluster_C_confess,
    yes_A: { file: '../webm/yes_a.webm' },
    puke: animations.actions.puke.filter(c => code(c) !== 'K12'),
  });
  const bad = make({ animations: { actions, agentStatus: { done: 'yes_A' } } });
  assert.equal(bad.pick('done', 'A'), null);
  assert.equal(bad.pick('ai_shy', 'A'), null);
  assert.equal(bad.pick('working', 'A'), null);
  assert.equal(bad.pick('working', 'B'), null);
  assert.equal(bad.pick('error', 'C'), null);
});
