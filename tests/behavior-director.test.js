'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const pack = require('../pet-packs/femme-chibi-webm/pack.json');
let createPetStateMachine;
before(async () => {
  ({ createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js'));
});

function run(t, { score = 0, sleep = 0, decay = 0, roll = 0.3, renderer = {} } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  t.mock.method(Math, 'random', () => roll);
  const plays = [], events = [];
  const machine = createPetStateMachine({
    config: {
      features: { agentHookServer: true, nowPlayingMusic: true, systemMonitor: true },
      intoxication: { initialScore: score, sleepIdleMinutes: sleep, soberDecayPerMinute: decay },
    },
    packManifest: pack,
    renderer: { play: p => plays.push(p), ...renderer },
    bus: { emit: (key, value) => events.push([key, value]) },
  });
  machine.start();
  t.after(machine.dispose);
  const last = () => plays.at(-1);
  const emitted = name => events.filter(([key]) => key === name).map(([, value]) => value);
  return {
    m: machine, last, plays, tick: ms => t.mock.timers.tick(ms), end: () => last().onEnded(),
    interactions: () => emitted('interaction:recorded').map(item => item.kind),
    bubbles: () => emitted('bubble:show'), hint: () => emitted('pending:changed').at(-1),
    code: () => pack.actionCodes[last().file].code,
  };
}

const choice = { source: 'Claude Code', sessionId: 'a', status: 'waiting_choice' };

test('等待选择只演一次，重复推送不重排 30 秒和 90 秒两次轻催，之后保留静默标记', t => {
  const { m, plays, tick, bubbles, hint, end, code } = run(t);
  m.handleAgentEvent(choice);
  assert.equal(code(), 'T09');
  end();
  tick(20_000);
  m.handleAgentEvent({ ...choice, text: '仍在等待' });
  tick(9999);
  assert.equal(bubbles().length, 1);
  tick(1);
  assert.equal(bubbles().length, 2);
  tick(59_999);
  assert.equal(bubbles().length, 2);
  tick(1);
  assert.equal(bubbles().length, 3);
  assert.ok(bubbles().slice(1).every(item => item.thought));
  assert.equal(plays.filter(item => item.label === 'suggest_A').length, 1);
  tick(120_000);
  assert.equal(bubbles().length, 3);
  assert.equal(hint().count, 1);
  assert.equal(m.getState().lastUserAt, 0);
  tick(30 * 60_000);
  assert.equal(m.getState().pendingCount, 0);
  assert.equal(hint(), null);
});

test('按来源和会话分别消隐与取消，点击仅静默当前项，恢复信号清掉对应标记', t => {
  const { m, end, hint, tick, bubbles } = run(t);
  m.handleAgentEvent(choice);
  end();
  m.handleAgentEvent({ ...choice, sessionId: 'b' });
  end();
  m.handleAgentEvent({ ...choice, source: 'Codex', status: 'done' });
  end();
  assert.equal(hint().count, 2);
  m.dismissPending(hint().key);
  assert.equal(m.getState().pendingCount, 2);
  assert.equal(hint().count, 1);
  m.handleAgentEvent({ ...choice, sessionId: 'b', status: 'resumed' });
  assert.equal(hint(), null);
  const count = bubbles().length;
  tick(91_000);
  assert.equal(bubbles().length, count);
  assert.equal(m.getState().pendingCount, 1);
  m.handleAgentEvent({ ...choice, status: 'cancelled' });
  assert.equal(m.getState().pendingCount, 0);
});

test('拎起、喂酒不被抢播，报错等放下再演，摸头立即打断且旧回调无效', t => {
  const { m, last, end, code } = run(t);
  m.setDragState('lift');
  const lift = last();
  m.handleAgentEvent({ status: 'error', file: 'webm/puke_hold_c.webm' });
  assert.equal(last(), lift);
  m.setDragState('none');
  assert.equal(code(), 'F03');
  const stale = last().onEnded;
  m.handlePoke('head');
  const pat = last();
  assert.equal(pat.label, 'headpat_A_head');
  stale();
  assert.equal(last(), pat);
  end();
  m.feedDrink('hellspirytus');
  m.handleAgentEvent(choice);
  assert.equal(last().label, 'drink_A_high');
  end();
  assert.equal(code(), 'T10');
  end();
  assert.equal(last().clip.postDrink, true);
  assert.equal(m.getState().stage, 'B');
});

test('持续听歌不重启，真播完再回律动，暂停等整圈末帧无云退出', t => {
  let finish;
  const { m, last, end, code, tick } = run(t, {
    renderer: { finishCurrentLoop: cb => { finish = cb; return true; } },
  });
  m.setMusic(true);
  assert.equal(code(), 'T20');
  end();
  const nod = last();
  assert.equal(code(), 'T12');
  m.setMusic(true);
  m.setMoveDirection(1);
  assert.equal(last(), nod);
  m.handleAgentEvent({ status: 'error' });
  assert.equal(code(), 'F03');
  tick(12_000);
  assert.equal(code(), 'F03');
  end();
  assert.equal(code(), 'T20');
  end();
  m.setMusic(false);
  assert.equal(code(), 'T12');
  finish();
  assert.equal(code(), 'T21');
  end();
  assert.equal(code(), 'I01');
  assert.equal(m.getState().lastUserAt, 0);
});

test('摸头中途停歌和酒醒，均不恢复过期预热片；喂酒后按新阶段续拍', t => {
  const { m, end, last, code, tick } = run(t, { score: 36, decay: 12 });
  m.setMusic(true);
  m.handlePoke('head');
  assert.equal(last().label, 'headpat_B_head');
  tick(60_000);
  assert.equal(m.getState().stage, 'A');
  end();
  assert.equal(code(), 'T20');
  end();
  m.handlePoke('head');
  m.setMusic(false);
  end();
  assert.equal(code(), 'I01');
  m.setMusic(true);
  m.feedDrink('lucifabsinthe');
  assert.equal(last().label, 'drink_A_high');
  end();
  assert.equal(m.getState().stage, 'B');
  assert.ok(['P01', 'I06', 'I07', 'T13', 'T26'].includes(code()));
  assert.equal(m.getState().performance, 'listening');
});

test('微醺专注到点只庆祝一次，接着提醒待选择，再恢复听歌', t => {
  const { m, tick, last, end, hint } = run(t, { score: 40, roll: 0.5 });
  m.enterFocus(1 / 60);
  m.setMusic(true);
  m.handleAgentEvent(choice);
  tick(1000);
  assert.ok(['cheers_B', 'victory_B_claw'].includes(last().label));
  assert.equal(last().loop, false);
  end();
  assert.equal(m.getState().performance, 'waiting_choice');
  assert.equal(hint().count, 1);
  end();
  if (last().label === 'cheer_nod_B_in') end();
  assert.equal(m.getState().performance, 'listening');
  assert.equal(last().clip.actionKey, 'idle.B');
});

test('微醺短时点头退场后恢复听歌，不把普通站姿当成听歌动作', t => {
  const { m, tick, code, end } = run(t, { score: 40 });
  m.setMusic(true);
  m.playOneShotAction('cheer_nod_B');
  end();
  assert.equal(code(), 'T13');
  tick(10_000);
  assert.equal(code(), 'T27');
  end();
  assert.equal(m.getState().performance, 'listening');
  assert.equal(code(), 'I07');
});

test('微醺听歌从点头换拍走完整出场，后续循环仍锁漫游', t => {
  const { m, end, tick, code, last } = run(t, { score: 40, roll: 0.99 });
  m.setMusic(true);
  end();
  assert.equal(code(), 'T13');
  tick(40_000);
  assert.match(last().file, /cheer_nod_b_out/);
  end();
  assert.equal(code(), 'I07');
  assert.equal(m.getState().performance, 'listening');
  assert.equal(m.setMoveDirection(-1), false);
});

test('烂醉每隔 25～40 秒插播摇臂、贴墙摇滚手与贴底抛杯，结束自动续拍', t => {
  const { m, end, tick, last, code } = run(t, { score: 85 });
  m.setMusic(true);
  for (const [egg, behavior] of [['P20'], ['V03', 'edge-pin-any'], ['V04', 'edge-pin-bottom']]) {
    assert.ok(['I12', 'I14', 'I15'].includes(code()));
    tick(24_999);
    assert.equal(m.getState().performance, 'listening');
    tick(4501);
    assert.equal(code(), egg);
    assert.equal(last().loop, false);
    assert.equal(last().clip.behavior, behavior);
    assert.equal(m.getState().mode, behavior ? 'idle' : 'action');
    end();
  }
  m.handleAgentEvent({ status: 'error' });
  assert.equal(code(), 'K12');
  end();
  assert.equal(m.getState().performance, 'listening');
});

test('全屏和专注屏蔽低级打扰，外部消息、听歌、负载都不延长自动入睡时间', t => {
  const { m, last, end, tick, bubbles } = run(t, { sleep: 1 });
  m.setPaused(true);
  m.setMusic(true);
  m.handleAgentEvent({ status: 'done' });
  m.handleSystemEvent({ kind: 'cpu', state: 'raised', value: 98 });
  assert.equal(bubbles().length, 0);
  m.setPaused(false);
  m.toggleFocusMode(5);
  m.handleAgentEvent({ status: 'error' });
  assert.equal(m.getState().mode, 'focused');
  m.toggleFocusMode();
  tick(55_000);
  m.handleAgentEvent({ status: 'done' });
  end();
  m.handleSystemEvent({ kind: 'ram', state: 'raised', value: 96 });
  assert.match(bubbles().at(-1).text, /内存/);
  assert.deepEqual(m.getState().highLoad, ['cpu_high', 'ram_high']);
  m.handleSystemEvent({ kind: 'cpu', state: 'recovered', value: 71 });
  assert.deepEqual(m.getState().highLoad, ['ram_high']);
  tick(5000);
  end();
  assert.equal(m.getState().lastUserAt, 0);
  assert.equal(m.getState().mode, 'sleep_start');
  end();
  const asleep = last();
  m.handleAgentEvent({ status: 'done' });
  assert.equal(last(), asleep);
  m.handleAgentEvent({ status: 'error' });
  end();
  assert.equal(m.getState().mode, 'sleep_loop');
});

for (const [mode, label] of [['sleep_start', '入睡过渡'], ['sleep_loop', '熟睡']]) {
  test(label + '中隐藏时收到待选择，重显后提醒一次，睡回去仍按原时间轻催', t => {
    const { m, tick, last, end, bubbles, hint } = run(t);
    m.startSleep();
    if (mode === 'sleep_loop') end();
    assert.equal(m.getState().mode, mode);
    const asleep = last();
    m.setPaused(true);
    m.handleAgentEvent(choice);
    tick(10_000);
    assert.equal(last(), asleep);
    assert.equal(hint(), null);
    m.setPaused(false);
    assert.equal(m.getState().performance, 'waiting_choice');
    assert.match(hint().label, /待选择/);
    const key = hint().key;
    const prompts = () => bubbles().filter(item => item.key === key);
    assert.equal(prompts().length, 1);
    end();
    assert.equal(m.getState().mode, 'sleep_loop');
    const loop = last();
    tick(20_000);
    assert.equal(prompts().length, 2);
    tick(60_000);
    assert.equal(prompts().length, 3);
    assert.ok(prompts().slice(1).every(item => item.thought));
    assert.equal(last(), loop);
    m.handleAgentEvent({ ...choice, status: 'done' });
    assert.equal(hint(), null);
    assert.equal(last(), loop);
  });
}

test('熟睡隐藏期间只补报仍有效的错误，已完成或过期的待选择不打扰睡眠', t => {
  const { m, tick, end, bubbles, hint } = run(t);
  m.startSleep();
  end();
  m.setPaused(true);
  m.handleAgentEvent(choice);
  tick(30 * 60_000);
  m.handleAgentEvent({ ...choice, sessionId: 'b', status: 'done' });
  m.handleAgentEvent({ ...choice, sessionId: 'c', status: 'error' });
  const count = bubbles().length;
  m.setPaused(false);
  assert.equal(m.getState().pendingCount, 0);
  assert.equal(hint(), null);
  assert.equal(m.getState().performance, 'error');
  assert.match(bubbles().at(-1).text, /出错/);
  end();
  assert.equal(m.getState().mode, 'sleep_loop');
  assert.equal(bubbles().length, count + 1);
});

test('聊天输入立即打断外部表演，输入中不弹提醒，结束查询最新伴随态', t => {
  const { m, bubbles, last } = run(t);
  m.setMusic(true);
  m.handleAgentEvent({ status: 'done' });
  m.setChatActive(true);
  assert.equal(last().clip.anchor, true);
  const count = bubbles().length;
  m.handleSystemEvent({ kind: 'cpu', state: 'raised', value: 97 });
  assert.equal(bubbles().length, count);
  m.setMusic(false);
  m.setChatActive(false);
  assert.equal(last().clip.anchor, true);
});

test('按住期间暂停，松手即退出点头；拖到边缘放手先处理待选提醒', t => {
  const { m, last, end, code, hint } = run(t);
  m.setMusic(true);
  end();
  m.setInteracting(true);
  m.setMusic(false);
  assert.equal(code(), 'T12');
  m.setInteracting(false);
  assert.equal(code(), 'T21');
  end();
  m.setInteracting(true);
  m.setDragState('lift');
  m.handleAgentEvent(choice);
  m.setInteracting(false);
  assert.equal(last().label, 'lift_A');
  m.setEdgePeek('left');
  assert.equal(code(), 'T09');
  assert.equal(hint().count, 1);
});

test('普通完工只演一次，音乐开播和别的会话思考都等播完', t => {
  const { m, last, end, code } = run(t);
  m.handleAgentEvent({ status: 'done' });
  const done = last();
  m.setMusic(true);
  m.handleAgentEvent({ status: 'thinking', source: 'other' });
  assert.equal(last(), done);
  end();
  assert.equal(code(), 'T20');
});

test('清醒酒后点头可直接切听歌，打开聊天退出酒后余韵', t => {
  const { m, last, end, code } = run(t);
  m.feedDrink('hellmouth');
  end();
  end();
  const nod = last();
  m.setMusic(true);
  assert.equal(last(), nod);
  assert.equal(m.getState().performance, 'listening');
  m.setMusic(false);
  end();
  m.feedDrink('hellmouth');
  end();
  end();
  m.setChatActive(true);
  assert.equal(code(), 'I01');
  m.setChatActive(false);
  assert.equal(m.getState().companion.postDrink, false);
  assert.equal(code(), 'I01');
});

test('听歌复用正在加载的酒后点头，等同一片首帧上屏才记账', t => {
  const { m, last, end, interactions } = run(t, { renderer: { reportsPresentation: true } });
  m.feedDrink('hellmouth');
  end();
  end();
  const nod = last();
  m.setMusic(true);
  assert.equal(last(), nod);
  assert.equal(m.getState().performance, 'listening');
  assert.ok(!interactions().includes('music_companion'));
  nod.onPresented();
  nod.onPresented();
  assert.equal(interactions().filter(kind => kind === 'music_companion').length, 1);
});

for (const block of ['pause', 'focus', 'sleep']) {
  test('听歌跟拍在 ' + block + ' 期间不记账，实际演出后才记一次', t => {
    const { m, interactions, end, last } = run(t);
    const count = () => interactions().filter(kind => kind === 'music_companion').length;
    if (block === 'pause') m.setPaused(true);
    if (block === 'focus') m.enterFocus(1);
    if (block === 'sleep') m.startSleep();
    m.setMusic(true);
    assert.equal(count(), 0);
    m.setMusic(false);
    m.setMusic(true);
    assert.equal(count(), 0);
    if (block === 'pause') m.setPaused(false);
    if (block === 'focus') m.leaveFocusMode();
    if (block === 'sleep') m.wakeUp();
    if (m.getState().performance !== 'listening' && last().onEnded) end();
    assert.equal(m.getState().performance, 'listening');
    assert.equal(count(), 1);
    if (last().onEnded) end();
    m.setMusic(true);
    assert.equal(count(), 1);
    m.setMusic(false);
    if (last().onEnded) end();
    m.setMusic(true);
    assert.equal(count(), 2);
  });
}
