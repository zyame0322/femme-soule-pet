'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
let split;
before(async () => {
  ({ splitBubbleSegments: split } = await import('../src/renderer/core/bubble-segments.js'));
});

test('早安特调保留完整问候，按语气分成三颗', () => {
  const text = '早上好呀。刚把我拎起来晃了两下，现在才来打招呼？嘻嘻，把我当成雪克杯一样摇来摇去，是想调出一杯什么味道的早安特调呢？';
  assert.deepEqual(split(text), [
    '早上好呀。',
    '刚把我拎起来晃了两下，现在才来打招呼？',
    '嘻嘻，把我当成雪克杯一样摇来摇去，是想调出一杯什么味道的早安特调呢？',
  ]);
});

test('标点串和多层右引号、括号留在原句末尾', () => {
  assert.deepEqual(split('她说：“早上好！”（喝一杯？！）「おはよう。」「またね！」'), [
    '她说：“早上好！”', '（喝一杯？！）', '「おはよう。」', '「またね！」',
  ]);
  assert.deepEqual(split('【『再等等……』】"Hold on..." Ready?!'), [
    '【『再等等……』】', '"Hold on..."', 'Ready?!',
  ]);
  assert.deepEqual(split('"Hello. How are you?"Take care.'), ['"Hello.', 'How are you?"', 'Take care.']);
});

test('英文句号和换行分段，保留小数、网址和字符', () => {
  assert.deepEqual(split('Try 3.14 at example.org. Good morning!\r\n\r\n轻轻摇一摇\n可以了🧋'), [
    'Try 3.14 at example.org.', 'Good morning!', '轻轻摇一摇', '可以了🧋',
  ]);
});

test('短语气词、末尾碎片和纯标点不单独占一颗', () => {
  assert.deepEqual(split('……嗯。早上好。好呀！再来一杯吗？嗯。'), ['……嗯。早上好。', '好呀！再来一杯吗？嗯。']);
  for (const text of ['……', '好的。', '来啦！……', '已经复制', '第一句，第二句；第三句']) {
    assert.deepEqual(split(text), [text]);
  }
  assert.deepEqual(split('  \r\n  '), []);
  assert.deepEqual(split(null), []);
});

test('超过四颗时保留开场，按邻近句长均分剩余内容', () => {
  const lines = ['早上好。', '第一句。', '第二句。', '第三句。', '第四句。', '第五句。', '第六句。'];
  assert.deepEqual(split(lines.join(''), { maxSegments: 8 }), [
    '早上好。', '第一句。第二句。', '第三句。第四句。', '第五句。第六句。',
  ]);
  const english = 'Good morning. Here we go! Carry on.';
  assert.deepEqual(split(english, { maxSegments: 2 }), ['Good morning.', 'Here we go! Carry on.']);
  assert.deepEqual(split(english, { maxSegments: 1 }), [english]);
});

test('超 65 字才按弱停顿拆两三颗，不硬切没有标点的内容', () => {
  const first = '甲'.repeat(32) + '，', second = '乙'.repeat(32);
  assert.deepEqual(split(first + second), [first + second]);
  assert.deepEqual(split(first + second + '呀'), [first, second + '呀']);
  const clauses = ['甲'.repeat(45) + '、', '乙'.repeat(45) + '；', '丙'.repeat(45)];
  assert.deepEqual(split(clauses.join('')), clauses);
  const long = '🧋'.repeat(100);
  assert.deepEqual(split(long), [long]);
});
