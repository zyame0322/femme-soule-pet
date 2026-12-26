'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EMOTIONS, parseChatResponse } = require('../src/main/services/ai-response');

const envelope = content => ({
  choices: [{ message: { role: 'assistant', reasoning_content: 'private', content } }],
});
const parse = content => parseChatResponse({ id: 'custom' }, envelope(content));
const success = (text, emotion = 'neutral') => ({ ok: true, text, emotion });
const failure = reason => ({ ok: false, reason, text: '' });

test('all compatible providers return only the text and allowlisted emotion', () => {
  for (const id of ['deepseek', 'openai', 'gemini', 'minimax-cn', 'minimax-io', 'custom']) {
    const content = JSON.stringify({
      text: '  等、等一下！ ', emotion: 'shy', reasoning_content: 'private',
      action: 'poke', file: 'clip.webm', command: 'feed',
    });
    const raw = envelope(content);
    if (id.startsWith('minimax-')) raw.base_resp = { status_code: 0, status_msg: 'success' };
    assert.deepEqual(parseChatResponse({ id }, raw), success('等、等一下！', 'shy'), id);
  }
});

test('HTTP 200 business failures reject stale choices and never forward diagnostic text', () => {
  for (const error of [
    { error: { message: 'private' } }, { code: 401, message: 'private' }, { success: false },
    { base_resp: { status_code: 1004, status_msg: 'private' } },
    { base_resp: { status_code: '1008' } }, { choices: [{ finish_reason: 'content_filter' }] },
  ]) {
    const raw = { ...envelope('stale text'), ...error };
    assert.deepEqual(parseChatResponse({ id: 'minimax-io' }, raw), failure('provider_error'));
  }
});

test('malformed envelopes and non-text payloads never become chat messages', () => {
  for (const raw of [
    null, [], 'ok', {}, { choices: [] }, { choices: [{ text: 'wrong field' }] },
    { choices: [{ message: { role: 'system', content: 'bad role' } }] },
    envelope(123), envelope([]), envelope({ text: 'bad type' }),
    envelope('{"text":42}'), envelope('{"reasoning_content":"private"}'),
    envelope('[{"command":"poke"}]'), envelope('{"text":"truncated'),
  ]) assert.deepEqual(parseChatResponse({ id: 'openai' }, raw), failure('invalid_response'));
});

test('blank, reasoning-only and unbalanced thought blocks fail even when a prefix looks usable', () => {
  for (const content of [
    undefined, null, '', ' \t\n', '\u200b', '<think>private</think>', '<think>private',
    'prefix<think>unfinished', 'private</think>answer', '<think><think>nested</think>private',
    '{"text":"prefix"}<think>unfinished',
    '{"text":"   ","emotion":"happy"}', '{"text":"<think>private","emotion":"happy"}',
    '```text\n<think>private</think>\n```',
  ]) assert.deepEqual(parse(content), failure('empty_response'));
});

test('thinking is removed before the JSON envelope and inside its decoded text', () => {
  const thoughts = '<THINK>hidden\n<think>private</think>tail</THINK><think>again</think>';
  const content = '{"text":"你\\u003cthink>private</think>好","emotion":"happy"}';
  assert.deepEqual(parse(thoughts + content), success('你好', 'happy'));
  assert.deepEqual(parse('你' + thoughts + '好'), success('你好'));
});

test('plain text, fenced JSON and recoverable truncation remain readable with a neutral emotion', () => {
  for (const content of [
    '  早安。\n', '```\n早安。\n```', '```text\n早安。\n```',
    '```json\n{"text":"早安。","emotion":"shy"}\n```',
    '```json\n<think>private</think>{"text":"早安。","emotion":"happy"}\n```',
    '{"text":"早安。","emotion":"happy"', '{"text":"早安。"}',
  ]) assert.deepEqual(parse(content), success('早安。'));
});

test('exactly eight emotion strings may cross the response boundary', () => {
  const allowed = ['neutral', 'happy', 'shy', 'surprised', 'playful', 'sleepy', 'concerned', 'confident'];
  assert.deepEqual(EMOTIONS, allowed);
  assert.ok(Object.isFrozen(EMOTIONS));
  for (const emotion of allowed) {
    assert.deepEqual(parse(JSON.stringify({ text: 'ok', emotion })), success('ok', emotion));
  }
  for (const emotion of ['Happy', 'shy ', 'happy\npoke', 'ai_happy', '__proto__', 'constructor',
    '../clip.webm', 'F04', 1, null, ['shy'], { command: 'feed' }]) {
    assert.deepEqual(parse(JSON.stringify({ text: 'ok', emotion })), success('ok'));
  }
});
