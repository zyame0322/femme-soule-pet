'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const packManifest = require('../pet-packs/femme-chibi-webm/pack.json');
let createUiOverlays, createPetStateMachine, createEventBus;
before(async () => {
  ({ createUiOverlays } = await import('../src/renderer/core/ui-overlays.js'));
  ({ createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js'));
  ({ createEventBus } = await import('../src/renderer/core/event-bus.js'));
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const turn = n => [{ role: 'user', content: '问' + n }, { role: 'assistant', content: '答' + n }];

function chatWindow() {
  let onAction, view = null, draft = '';
  return {
    bridge: {
      onChatAction(fn) { onAction = fn; return () => { onAction = null; }; },
      async showChat(state) {
        view = state;
        if (state.draft !== undefined) draft = state.draft;
        return { ok: true };
      },
      async closeChat() { view = null; },
    },
    view: () => view,
    action: (action, fields) => onAction({ action, ...fields }),
    send: message => onAction({ action: 'send', message: message ?? draft }),
    type(message) { draft = message; onAction({ action: 'draft', message }); },
    draft: () => draft,
    history: () => view.history.map(row => row.content),
    status: () => view.status,
  };
}

function setup(t, getChatHistory = async () => ({ ok: true, history: [] }), bubbleBridge = {}) {
  const previous = globalThis.document;
  const nodes = new Map(), requests = [], plays = [];
  let onReset, cancellations = 0;
  function element() {
    const classes = new Set(['hidden']);
    return Object.assign(new EventTarget(), {
      classList: {
        add: k => classes.add(k), remove: k => classes.delete(k), contains: k => classes.has(k),
        toggle: (k, on) => on ? classes.add(k) : classes.delete(k),
      },
      children: [], appendChild(child) { this.children.push(child); },
      replaceChildren(...children) { this.children = children; },
    });
  }
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  globalThis.document = { getElementById: byId, createElement: element };
  const bus = createEventBus();
  const config = { ai: { hasApiKey: true }, features: { aiChatAndWhisper: true, shortTermMemory: false, nowPlayingMusic: true } };
  const machine = createPetStateMachine({
    config, packManifest, renderer: { play: clip => plays.push(clip) }, bus,
  });
  machine.start();
  const chat = chatWindow(), recorded = [];
  const ui = createUiOverlays({
    config, bus, packManifest, stateMachine: machine,
    interactionJournal: { record: kind => recorded.push(kind), snapshot: () => [], latestDrinkId: () => null },
    bridge: {
      ...chat.bridge,
      ...bubbleBridge,
      getChatHistory,
      onChatHistoryReset(fn) { onReset = fn; return () => { onReset = null; }; },
      cancelAiChat: async () => { cancellations++; },
      sendAiChat: payload => new Promise(resolve => requests.push({ ...payload, resolve })),
    },
  });
  t.after(() => {
    ui.dispose();
    machine.dispose();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  return {
    ui, machine, requests, byId, recorded, ...chat,
    reset: data => onReset(data), last: () => plays.at(-1), cancellations: () => cancellations,
  };
}

test('头顶逐句展示，轻聊保留整条原文；迟到的结束事件、切歌和心声不覆盖对话', async t => {
  const shown = [], hidden = [];
  let end;
  const { ui, send, action, history, requests, byId } = setup(t, undefined, {
    onBubbleEnd(fn) { end = fn; return () => { end = null; }; },
    async showBubble(value) { shown.push(value); return { ok: true }; },
    async hideBubble(id) { hidden.push(id); },
  });
  ui.openChat();
  send('早呀');
  assert.deepEqual(shown[0], { id: 1, segments: ['……'], durationMs: 0, thought: true });
  const text = '早上好呀。昨晚睡得好吗？来喝点什么吧！';
  requests[0].resolve({ ok: true, text });
  await flush();
  assert.deepEqual(history(), ['早呀', text]);
  assert.deepEqual(shown[1].segments, ['早上好呀。', '昨晚睡得好吗？', '来喝点什么吧！']);
  end({ id: 1, failed: true });
  assert.ok(byId('bubble').classList.contains('hidden'));
  assert.equal(ui.showBubble({ text: '切歌', music: true }), false);
  assert.equal(ui.showBubble({ text: '心声', thought: true }), false);
  send('下一句');
  action('cancel');
  assert.deepEqual(hidden, [3]);
  requests[1].resolve({ ok: true, text: '晚到的回复' });
  await flush();
  assert.equal(shown.length, 3);
  assert.ok(ui.showBubble({ text: '提示。很短。', thought: true }));
  assert.deepEqual(shown.at(-1).segments, ['提示。很短。']);
  ui.setPaused(true);
  assert.deepEqual(hidden, [3, 4]);
  assert.equal(ui.showBubble({ text: '暂停中' }), false);
});

test('浮窗调用失败或加载异常时回退主窗，过期的失败不复活旧消息', async t => {
  let end;
  const { ui, byId } = setup(t, undefined, {
    onBubbleEnd(fn) { end = fn; return () => {}; },
    async showBubble({ id }) { return { ok: id === 2 }; },
    async hideBubble() {},
  });
  ui.showBubble({ text: '旧消息' });
  ui.showBubble({ text: '最新一句' });
  await flush();
  assert.ok(byId('bubble').classList.contains('hidden'));
  end({ id: 2, failed: true });
  assert.equal(byId('bubble-text').textContent, '最新一句');
  assert.ok(!byId('bubble').classList.contains('hidden'));
  ui.showBubble({ text: '普通回复' });
  await flush();
  assert.ok(!byId('bubble').classList.contains('hidden'));
  assert.equal(byId('bubble-text').textContent, '普通回复');
});

test('保存权限立即撤下专注、欢迎、酒单、待机及探头中被禁气泡，保留仍允许的句子', t => {
  const { ui, machine, byId } = setup(t);
  const apply = (romanceAllowed, nicknameAllowed) => {
    const config = { features: { focusCoasterTimer: true }, persona: { romanceAllowed, nicknameAllowed } };
    machine.updateConfig(config);
    ui.updateConfig(config);
  };
  const hidden = () => byId('bubble').classList.contains('hidden');
  apply(true, true);
  machine.enterFocus();
  assert.ok(!hidden());
  assert.match(byId('bubble-text').textContent, /亲爱的/);
  apply(true, false);
  assert.ok(hidden());
  machine.leaveFocusMode();
  for (const text of ['欢迎回来，亲爱的！', 'ダーリン、来啦', 'Darling!', packManifest.drinks[0].lines[0]]) {
    apply(true, true);
    ui.showBubble({ text });
    assert.ok(!hidden());
    apply(true, false);
    assert.ok(hidden());
  }
  for (const message of [
    { text: packManifest.lines.idle_B[2] }, { text: packManifest.lines.innerThoughts[0], thought: true },
    { text: packManifest.lines.pokeMemory[0] }, { text: '我只探出来一点点……', romance: true },
  ]) {
    apply(true, true);
    ui.showBubble(message);
    apply(true, false);
    assert.ok(!hidden(), '仅关闭昵称时允许无昵称的恋爱句');
    apply(false, false);
    assert.ok(hidden());
    ui.showBubble(message);
    assert.ok(hidden(), '迟到的旧句不能再次上屏');
  }
  apply(true, true);
  ui.showBubble({ text: packManifest.lines.idle_A[1] });
  apply(false, false);
  assert.ok(!hidden());
});

test('右键聊天暂停漫游，头顶先思考再冒出回复，表演结束后收起恢复听歌', async t => {
  const { ui, machine, last, requests, history, byId, view, send, action } = setup(t);
  machine.setMusic(true);
  ui.openContextMenu();
  byId('ctx-menu').children.find(button => button.children[0]?.textContent.includes('和她聊聊')).onclick();
  assert.equal(ui.hasOpenMenu(), false);
  assert.ok(view().focus && !view().expanded);
  assert.equal(machine.getState().chat, true);
  assert.equal(machine.setMoveDirection(1), false);
  send('嗨'.repeat(400));
  assert.equal(requests[0].message, '嗨'.repeat(400));
  assert.deepEqual(Object.keys(requests[0].context).sort(), ['event', 'timeOfDay']);
  assert.equal(byId('bubble-text').textContent, '……');
  assert.ok(view().busy);
  requests[0].resolve({ ok: true, text: '你好呀', emotion: 'shy' });
  await flush();
  assert.equal(byId('bubble-text').textContent, '你好呀');
  assert.ok(!byId('bubble').classList.contains('thought'));
  action('expand', { expanded: true });
  assert.ok(view().expanded);
  assert.equal(history().at(-1), '你好呀');
  assert.equal(machine.getState().performance, 'ai_shy');
  last().onEnded();
  assert.equal(machine.getState().chat, true);
  assert.equal(machine.setMoveDirection(-1), false);
  action('close');
  assert.equal(ui.hasOpenPopover(), false);
  assert.equal(machine.getState().chat, false);
  assert.equal(machine.getState().performance, 'listening');
});

test('AI 未启用或无远端密钥仍能打开，配好本机接口后原地开聊并保留草稿', async t => {
  const { ui, type, send, view, reset, draft, requests, machine, byId } = setup(t);
  for (const enabled of [false, true]) {
    ui.updateConfig({ features: { aiChatAndWhisper: enabled }, ai: { hasApiKey: false } });
    ui.openChat();
    assert.equal(view().ready, false);
    assert.ok(machine.getState().chat);
    type('先写一句');
    send();
    assert.equal(requests.length, 0);
  }
  await reset({ keepDraft: true });
  ui.updateConfig({ features: { aiChatAndWhisper: true }, ai: { localEndpoint: true } });
  assert.equal(view().ready, true);
  assert.equal(draft(), '先写一句');
  send();
  assert.equal(requests[0].message, '先写一句');
  ui.toggleChat();
  assert.equal(view(), null);
  assert.ok(!machine.getState().chat);
  requests[0].resolve({ ok: true, text: '收起来也能看见', emotion: 'shy' });
  await flush();
  assert.equal(byId('bubble-text').textContent, '收起来也能看见');
  assert.equal(view(), null);
  assert.equal(machine.getState().performance, 'ai_shy');
});

test('开启短期记忆时将近期互动与睡眠状态同步给 AI，关闭短期记忆时自动隔离', async t => {
  const { createInteractionJournal } = await import('../src/renderer/core/interaction-journal.js');
  const previous = globalThis.document;
  const nodes = new Map(), requests = [];
  const element = () => {
    const classes = new Set(['hidden']);
    return Object.assign(new EventTarget(), {
      classList: {
        add: k => classes.add(k), remove: k => classes.delete(k), contains: k => classes.has(k),
        toggle: (k, on) => on ? classes.add(k) : classes.delete(k),
      },
      children: [], appendChild(c) { this.children.push(c); },
      replaceChildren(...c) { this.children = c; },
      focus() {},
    });
  };
  const byId = id => (nodes.has(id) ? nodes.get(id) : (nodes.set(id, element()), nodes.get(id)));
  globalThis.document = { getElementById: byId, createElement: element };
  const bus = createEventBus();
  let nowMs = 10_000;
  const journal = createInteractionJournal({ bus, now: () => nowMs });
  const config = { ai: { hasApiKey: true }, features: { aiChatAndWhisper: true, shortTermMemory: true, threeStageSleep: true, drinkFeedBar: true } };
  const machine = createPetStateMachine({ config, packManifest, renderer: { play() {} }, bus });
  machine.start();
  const chat = chatWindow();
  const ui = createUiOverlays({
    config, bus, packManifest, stateMachine: machine, interactionJournal: journal,
    bridge: {
      ...chat.bridge,
      getChatHistory: async () => ({ ok: true, history: [] }),
      onChatHistoryReset: () => () => {},
      cancelAiChat: async () => {},
      sendAiChat: payload => new Promise(resolve => requests.push({ ...payload, resolve })),
    },
  });
  t.after(() => {
    ui.dispose();
    journal.dispose();
    machine.dispose();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });

  machine.feedDrink('hellquila');
  nowMs += 5_000;
  machine.startSleep();
  bus.emit('interaction:recorded', { kind: 'sleep_coaster_lift' });
  nowMs += 5_000;
  machine.wakeUp({ reason: 'sleep_drop_wake' });
  machine.setEdgePeek('left');

  ui.openChat();
  chat.send('刚才怎么醒啦？');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].context.drinkId, 'hellquila');
  assert.equal(requests[0].context.petMode, 'edge_peek');
  assert.deepEqual(requests[0].context.recentEvents.map(e => e.kind), [
    'fed_drink', 'sleep_manual_start', 'sleep_coaster_lift', 'sleep_drop_wake', 'edge_peek',
  ]);
  requests[0].resolve({ ok: true, text: '还不是你把我摔醒了！', emotion: 'surprised' });
  await flush();

  // 关闭短期记忆后不再上送 recentEvents 与 petMode
  ui.updateConfig({ ...config, features: { ...config.features, shortTermMemory: false } });
  chat.send('再聊聊');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].context.recentEvents, undefined);
  assert.equal(requests[1].context.petMode, undefined);
});

test('点击取消中止请求并保留原始草稿，迟到结果不覆盖新一轮，失败也找回输入', async t => {
  const { ui, action, send, draft, view, requests, cancellations, history, status, byId } = setup(t);
  ui.openChat();
  send(' 听写确认 ');
  assert.ok(view().busy);
  action('cancel');
  assert.equal(cancellations(), 1);
  assert.equal(draft(), ' 听写确认 ');
  assert.ok(!view().busy && byId('bubble').classList.contains('hidden'));
  send();
  requests[0].resolve({ ok: true, text: '旧回复' });
  await flush();
  assert.ok(view().busy);
  assert.deepEqual(history(), ['听写确认']);
  requests[1].resolve({ ok: false, reason: 'request_error' });
  await flush();
  assert.equal(draft(), ' 听写确认 ');
  assert.match(status(), /稍后/);
  assert.ok(byId('bubble').classList.contains('hidden'));
});

test('同接口改模型取消回复时找回问题，不覆盖新草稿，也不接收旧接口的取消', async t => {
  const { ui, send, type, draft, requests, reset, status, history, view } = setup(t);
  ui.openChat();
  const cancelled = { ok: false, reason: 'cancelled', text: '' };
  type('刚才的问题');
  send();
  requests[0].resolve(cancelled);
  await flush();
  assert.equal(draft(), '刚才的问题');
  assert.match(status(), /取消/);
  assert.deepEqual(history(), []);
  assert.equal(view().busy, false);

  send();
  type('下一句');
  await reset({ historyOnly: true });
  requests[1].resolve(cancelled);
  await flush();
  assert.equal(draft(), '下一句');
  assert.match(status(), /取消/);
  send();
  type('旧接口草稿');
  await reset();
  requests[2].resolve(cancelled);
  await flush();
  assert.equal(draft(), '');
  assert.equal(status(), '');
});

test('暂停隐藏、收起重开和调整记忆轮数保留草稿，清空历史或关闭 AI 才删除', async t => {
  const { ui, type, draft, action, reset } = setup(t);
  const open = ui.openChat;
  open();
  type('  写到一半 ');
  ui.setPaused(true);
  assert.equal(ui.hasOpenPopover(), false);
  ui.setPaused(false);
  open();
  assert.equal(draft(), '  写到一半 ');
  action('close');
  open();
  assert.equal(draft(), '  写到一半 ');
  await reset({ historyOnly: true });
  assert.equal(draft(), '  写到一半 ');
  await reset();
  assert.equal(draft(), '');
  type('关闭前的草稿');
  action('close');
  ui.updateConfig({ features: { aiChatAndWhisper: false } });
  ui.updateConfig({ features: { aiChatAndWhisper: true }, ai: { hasApiKey: true } });
  open();
  assert.equal(draft(), '');
});

test('只展示三轮纯文本，清理或切换供应商后拒绝旧会话和延迟读取结果', async t => {
  const reads = [];
  const { ui, send, type, draft, requests, reset, history, cancellations } =
    setup(t, () => new Promise(resolve => reads.push(resolve)));
  ui.openChat();
  reads[0]({ ok: true, history: [1, 2, 3, 4].flatMap(turn) });
  await flush();
  assert.deepEqual(history(), ['问2', '答2', '问3', '答3', '问4', '答4']);
  type('<img>');
  send();
  requests[0].resolve({ ok: true, text: '<b>原样</b>' });
  await flush();
  assert.deepEqual(history(), ['问3', '答3', '问4', '答4', '<img>', '<b>原样</b>']);
  type('旧供应商的问题');
  send();
  reset();
  assert.equal(cancellations(), 1);
  assert.deepEqual(history(), []);
  assert.equal(draft(), '');
  reset();
  reads[2]({ ok: true, history: turn('新') });
  reads[1]({ ok: true, history: turn('旧') });
  requests[1].resolve({ ok: true, text: '旧答复' });
  await flush();
  assert.deepEqual(history(), ['问新', '答新']);
});

test('主动心声即使开启短期记忆也只发送事件和时段', t => {
  let tick;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { if (ms === 60_000) tick = fn; });
  const { ui, requests } = setup(t);
  ui.updateConfig({ features: { aiChatAndWhisper: true, shortTermMemory: true },
    ai: { hasApiKey: true, proactiveWhisper: true, whisperIntervalSec: 60 } });
  tick();
  assert.equal(requests[0].context.event, 'whisper');
  assert.deepEqual(Object.keys(requests[0].context).sort(), ['event', 'timeOfDay']);
});

test('短回复按码点、长回复最高 18 秒，悬停暂停，替换、移出、暂停与销毁清理计时', async t => {
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { timers.set(fn, ms); return fn; });
  t.mock.method(globalThis, 'clearTimeout', fn => timers.delete(fn));
  const { ui, send, requests, byId } = setup(t);
  const bubble = byId('bubble');
  const hover = () => bubble.dispatchEvent(new Event('mouseenter'));
  const leave = () => bubble.dispatchEvent(new Event('mouseleave'));
  const delays = () => [...timers.values()];
  ui.openChat();
  send('短回答');
  assert.deepEqual(delays(), []);
  hover();
  requests[0].resolve({ ok: true, text: '🌙好' });
  await flush();
  assert.deepEqual(delays(), []);
  leave();
  assert.deepEqual(delays(), [6740]);
  hover();
  assert.deepEqual(delays(), []);
  send('长回答');
  requests[1].resolve({ ok: true, text: '文'.repeat(180) });
  await flush();
  assert.deepEqual(delays(), []);
  leave();
  assert.deepEqual(delays(), [18000]);
  ui.showBubble({ text: '新气泡', durationMs: 3210 });
  assert.deepEqual(delays(), [3210]);
  ui.setPaused(true);
  leave();
  assert.deepEqual(delays(), []);
  ui.setPaused(false);
  ui.showBubble({ text: '最后一句' });
  ui.dispose();
  leave();
  assert.deepEqual(delays(), []);
});

test('打开轻聊唤醒睡眠，记录手动唤醒，重复聚焦只记一次', async t => {
  const { ui, machine, send, requests, recorded } = setup(t);
  machine.startSleep();
  assert.match(machine.getState().mode, /^sleep_/);
  ui.openChat();
  ui.openChat();
  assert.deepEqual(recorded, ['sleep_manual_wake']);
  assert.equal(machine.getState().mode, 'idle');
  assert.ok(machine.getState().chat);
  send('醒了吗');
  assert.equal(requests[0].context.event, 'chat');
});

test('主窗口不再包含内部聊天弹层或残留样式', () => {
  const fs = require('node:fs');
  for (const file of ['index.html', 'styles/pet.css', 'core/app.js']) {
    const src = fs.readFileSync(require('node:path').join(__dirname, '../src/renderer', file), 'utf8');
    assert.doesNotMatch(src, /chat-box|chat-compose|chat-input/);
  }
});
