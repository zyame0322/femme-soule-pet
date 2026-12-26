'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
let createBubbleQueue;
before(async () => { ({ createBubbleQueue } = await import('../src/bubble/bubble-queue.js')); });

function scene(t) {
  const events = [], cards = [];
  let time = 0, job = null;
  t.mock.method(globalThis, 'setTimeout', (run, delay) => {
    assert.equal(job, null, '最多一个待执行的定时器');
    job = { run, at: time + delay };
    return job;
  });
  t.mock.method(globalThis, 'clearTimeout', id => { if (id === job) job = null; });
  function tick(ms) {
    const until = time + ms;
    while (job && job.at <= until) {
      const { run, at } = job;
      job = null;
      time = at;
      run();
    }
    time = until;
  }
  const queue = createBubbleQueue({
    now: () => time,
    enter(text) {
      const card = { text };
      cards.push(card);
      assert.ok(cards.length <= 3);
      events.push(['enter', time, text]);
      return card;
    },
    leave(card) { assert.equal(cards[0], card); events.push(['leave', time, card.text]); },
    restore(card) { assert.equal(cards[0], card); events.push(['restore', time, card.text]); },
    remove(card) { assert.equal(cards.shift(), card); events.push(['remove', time, card.text]); },
    done() { assert.equal(cards.length, 0); events.push(['done', time]); },
  });
  return { ...queue, tick, events, cards, idle: () => assert.equal(job, null) };
}

test('首颗立即显示，后面按上一句字数出场，每颗从出场时起算自己的寿命', t => {
  const { start, tick, events, idle } = scene(t);
  const a = '早上好呀。', b = '🍹'.repeat(20), c = '长'.repeat(60);
  start([a, b, c], 100);
  assert.deepEqual(events, [['enter', 0, a]]);
  tick(14_000);
  assert.deepEqual(events, [
    ['enter', 0, a], ['enter', 750, b], ['enter', 1710, c],
    ['leave', 4650, a], ['remove', 5010, a],
    ['leave', 7350, b], ['remove', 7710, b],
    ['leave', 12_710, c], ['remove', 13_070, c], ['done', 13_070],
  ]);
  idle();
});

test('长句之后的短句要等上一颗消散完，退场间留出停顿', t => {
  const { start, tick, events, idle } = scene(t);
  start(['长'.repeat(60), '短句', '末句']);
  tick(15_000);
  assert.deepEqual(events.slice(0, 3).map(e => e[1]), [0, 1650, 2400]);
  assert.deepEqual(events.filter(e => e[0] === 'leave').map(e => e[1]), [11_000, 11_750, 12_500]);
  idle();
});

test('同屏最多三颗，第四颗须等最老的退完，悬停也暂停满栈挤出和正在退场的动画', t => {
  const { start, tick, events, setHovered, cards, idle } = scene(t);
  start(['一', '二', '三', '四']);
  tick(2249);
  setHovered(true);
  tick(3000);
  idle();
  setHovered(false);
  tick(1499);
  assert.equal(events.length, 3);
  tick(1);
  assert.deepEqual(events.at(-1), ['leave', 6749, '一']);
  tick(300);
  setHovered(true);
  tick(2000);
  idle();
  setHovered(false);
  tick(1499);
  assert.equal(events.at(-1)[0], 'restore');
  tick(1);
  assert.deepEqual(events.at(-1), ['leave', 10_549, '一']);
  tick(360);
  assert.deepEqual(events.slice(-2), [['remove', 10_909, '一'], ['enter', 10_909, '四']]);
  assert.deepEqual(cards.map(c => c.text), ['二', '三', '四']);
  tick(20_000);
  assert.equal(events.at(-1)[0], 'done');
  idle();
});

test('悬停冻结未出场和已显示的倒计时，移开后接着计时，临近消散至少保留 1500ms', t => {
  const { start, tick, events, setHovered, idle } = scene(t);
  start(['一', '二']);
  tick(700);
  setHovered(true);
  tick(5000);
  setHovered(true);
  tick(5000);
  idle();
  setHovered(false);
  tick(49);
  assert.equal(events.length, 1);
  tick(1);
  assert.deepEqual(events.at(-1), ['enter', 10_750, '二']);
  tick(3850);
  assert.deepEqual(events.at(-1), ['leave', 14_600, '一']);
  tick(749);
  setHovered(true);
  tick(5000);
  setHovered(false);
  tick(1499);
  assert.equal(events.at(-1)[0], 'remove');
  tick(1);
  assert.deepEqual(events.at(-1), ['leave', 21_849, '二']);
  tick(360);
  idle();
});

test('替换、取消和清空均立即释放旧队列，思考中无超时，单颗保留指定时长', t => {
  const { start, tick, events, cards, setHovered, clear, idle } = scene(t);
  start(['旧', '待发']);
  tick(400);
  start(['……'], 0);
  idle();
  tick(30_000);
  assert.deepEqual(events, [['enter', 0, '旧'], ['remove', 400, '旧'], ['enter', 400, '……']]);
  setHovered(true);
  start(['答复'], 2500);
  tick(2500);
  assert.deepEqual(events.at(-1), ['leave', 32_900, '答复']);
  clear();
  clear();
  idle();
  tick(30_000);
  assert.deepEqual(events.at(-1), ['remove', 32_900, '答复']);
  assert.equal(cards.length, 0);
});
