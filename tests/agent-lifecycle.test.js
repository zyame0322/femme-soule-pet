'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createAgentHookServer } = require('../src/main/services/agent-hook-server');

function hookFixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  let handle;
  t.mock.method(http, 'createServer', handler => {
    handle = handler;
    return Object.assign(new EventEmitter(), {
      listen(port, host) { assert.equal(host, '127.0.0.1'); },
      close() {},
    });
  });
  const hook = createAgentHookServer({ agentHook: { host: 'localhost' } });
  const events = [];
  hook.start(event => events.push(event));
  t.after(() => hook.stop());
  function post(payload, url = '/event') {
    const req = Readable.from([Buffer.from(JSON.stringify(payload))], { objectMode: false });
    Object.assign(req, { method: 'POST', url, headers: {} });
    return new Promise(resolve => handle(req, {
      writeHead(code) { this.code = code; },
      end() { resolve(this.code); },
    }));
  }
  return { events, post, hook };
}

test('typed Agent events keep only display fields and isolate IDs by source and session', async t => {
  const { events, post } = hookFixture(t);
  const waiting = { version: 1, source: 'claude', sessionId: 'one', eventId: '1', status: 'waiting_choice' };
  assert.equal(await post({ ...waiting, file: '../other.webm', action: 'run', ts: -5, text: '选项' }), 200);
  assert.deepEqual(events, [
    { ...waiting, endpoint: '/event', ts: 0, thought: false, text: '选项' },
  ]);
  await post({ ...waiting, status: 'done' }); // replay with a different status
  await post({ ...waiting, eventId: '2', text: 'repeat' });
  await post({ ...waiting, source: 'codex', status: 'done' });
  await post({ ...waiting, sessionId: 'two' });
  await post({ ...waiting, sessionId: 'two', eventId: '2', status: 'resumed' });
  assert.deepEqual(events.map(e => e.status), ['waiting_choice', 'done', 'waiting_choice', 'resumed']);
  t.mock.timers.tick(29 * 60_000);
  await post({ ...waiting, eventId: '3' });
  await post({ ...waiting, eventId: '4', text: '旁白' }, '/say');
  t.mock.timers.tick(60_000 - 1);
  assert.equal(events.at(-1).endpoint, '/say');
  t.mock.timers.tick(1);
  assert.deepEqual(events.filter(e => e.status === 'cancelled').map(e => [e.source, e.sessionId]), [['claude', 'one']]);
  assert.equal(events.at(-1).text, '');
});

test('Agent text is bounded, old statuses work, and cancellation and stop retire expiry timers', async t => {
  const { post, events, hook } = hookFixture(t);
  for (const status of ['thinking', 'working', 'waiting_choice', 'cancelled', 'done', 'error']) {
    await post({ status, text: '甲'.repeat(511) + '🎶乙' });
    await post({ status });
  }
  assert.deepEqual(events.map(e => e.status), ['thinking', 'working', 'waiting_choice', 'cancelled', 'done', 'error']);
  assert.ok(events.every(e => e.text === '甲'.repeat(511)));
  assert.equal(await post({ status: 'waiting_choice', sessionId: 'a'.repeat(129) }), 400);
  assert.equal(await post({ status: 'waiting_choice', text: 'a'.repeat(32768) }), 413);
  t.mock.timers.tick(31 * 60_000);
  assert.equal(events.length, 6);
  await post({ status: 'waiting_choice' });
  hook.stop();
  t.mock.timers.tick(31 * 60_000);
  assert.equal(events.length, 7);
});

test('Agent POST burst limit is shared across endpoints and resets after ten seconds', async t => {
  const { events, post } = hookFixture(t);
  for (let i = 0; i < 30; i++) assert.equal(await post({ text: 'hi' }, '/say'), 200);
  assert.equal(await post({ status: 'done' }), 429);
  assert.equal(events.length, 30);
  t.mock.timers.tick(10_000);
  assert.equal(await post({ status: 'done' }), 200);
  assert.equal(events.length, 31);
});
