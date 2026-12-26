'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { setImmediate: flush } = require('node:timers/promises');
const { sanitizeConfigForRenderer } = require('../src/main/services/config-store');
const { createAgentHookServer } = require('../src/main/services/agent-hook-server');
const { createWeatherService } = require('../src/main/services/weather-service');

test('P2-08 projects known fields only, dropping unknown credentials at every level', () => {
  const secret = { futureKey: 'private', nested: { token: 'private' } };
  const config = {
    ...secret,
    pet: { ...secret, activePack: 'demo', scale: 1, initialPosition: secret },
    features: { ...secret, roaming: false, agentHookServer: true, edgePeek: secret },
    physics: { ...secret, gravityPxPerSec2: 900, motionMode: 'stay' },
    intoxication: { ...secret, thresholdB: 35, dropThresholdC: 60 },
    weather: { ...secret, cityName: '上海', longitude: 121, latitude: 31 },
    focusTimer: { ...secret, defaultMinutes: 20 },
    persona: { ...secret, nicknameAllowed: false, locale: secret, unlockedLoreIds: ['A', secret] },
    ai: { ...secret, apiKey: 'private', baseUrl: 'private', systemPrompt: 'private' },
    agentHook: { ...secret, token: 'private', port: 17340 },
  };
  const safe = sanitizeConfigForRenderer(config);
  assert.deepEqual(safe, {
    pet: { activePack: 'demo', scale: 1 },
    features: { roaming: false, agentHookServer: true },
    physics: { gravityPxPerSec2: 900, motionMode: 'stay' },
    intoxication: { thresholdB: 35, dropThresholdC: 60 },
    weather: { cityName: '上海' },
    focusTimer: { defaultMinutes: 20 },
    persona: { nicknameAllowed: false, unlockedLoreIds: ['A'] },
    ai: { hasApiKey: true }, agentHook: { hasToken: true },
  });
  safe.persona.unlockedLoreIds.push('B');
  assert.deepEqual(config.persona.unlockedLoreIds, ['A', secret]);
});

// Exercise the real server request handler without binding a socket.
function hookFixture(t) {
  const servers = [];
  t.mock.method(http, 'createServer', handler => {
    const server = Object.assign(new EventEmitter(), {
      closed: 0,
      listen(port, host) { this.address = { port, host }; },
      close() { this.closed++; },
      async post(url, payload, authorization = 'Bearer private') {
        const bytes = Buffer.from(JSON.stringify(payload));
        const split = Math.max(1, bytes.indexOf('你') + 1);
        const req = Readable.from([bytes.subarray(0, split), bytes.subarray(split)], { objectMode: false });
        Object.assign(req, { method: 'POST', url, headers: { authorization } });
        return new Promise(resolve => {
          handler(req, {
            writeHead(status) { this.status = status; },
            end() { resolve(this.status); },
          });
        });
      },
    });
    servers.push(server);
    return server;
  });
  const hook = createAgentHookServer({ agentHook: { host: '0.0.0.0', token: 'private' } });
  t.after(() => hook.stop());
  return { hook, servers };
}

test('P2-08 hook rejects unauthorized requests, owns endpoint and timestamp and bounds typed events', async t => {
  const { hook, servers } = hookFixture(t);
  const events = [];
  hook.start(event => events.push(event));
  const [server] = servers;
  assert.deepEqual(server.address, { host: '127.0.0.1', port: 17340 });
  assert.equal(await server.post('/event', {}, 'wrong'), 401);
  assert.equal(await server.post('/event', []), 400);
  assert.deepEqual(events, []);
  t.mock.method(Date, 'now', () => 12345);
  assert.equal(await server.post('/event', {
    endpoint: '/say', ts: -1, token: 'private', apiKey: 'private', future: { password: 'private' },
    source: 'x'.repeat(100), status: 'done', text: '你'.repeat(600), thought: true,
  }), 200);
  assert.equal(await server.post('/say', {
    source: { secret: 'private' }, status: '__proto__', text: ['private'], thought: 'true',
  }), 200);
  assert.deepEqual(events, [
    { endpoint: '/event', ts: 12345, source: 'x'.repeat(64), status: 'done', text: '你'.repeat(512), thought: true },
    { endpoint: '/say', ts: 12345, source: '', status: '', text: '', thought: false },
  ]);
});

test('P1-07 asynchronous hook bind errors close the instance and notify cleanup exactly once', t => {
  const { hook, servers } = hookFixture(t);
  const errors = [];
  const error = Object.assign(new Error('address in use'), { code: 'EADDRINUSE' });
  hook.start(() => {}, err => errors.push(err));
  servers[0].emit('error', error);
  hook.stop();
  assert.equal(servers[0].closed, 1);
  const log = t.mock.method(console, 'error', () => {});
  hook.start(() => {});
  servers[0].emit('error', error);
  assert.deepEqual(errors, [error]);
  assert.equal(servers[1].closed, 0);
  servers[1].emit('error', error);
  assert.equal(servers[1].closed, 1);
  assert.equal(log.mock.callCount(), 1);
  assert.ok(log.mock.calls[0].arguments.includes('EADDRINUSE'));
});

const weatherConfig = { weather: { cityName: '上海', latitude: 31, longitude: 121, refreshMinutes: 10 } };
const current = { temperature_2m: 0, apparent_temperature: -2, weather_code: 0 };
const response = data => ({ ok: true, json: async () => data });

test('P2-10 weather requires complete finite temperatures and integer code, preserving only valid caches', async t => {
  let data;
  t.mock.method(globalThis, 'fetch', async () => response(data));
  const service = createWeatherService(weatherConfig);
  const invalid = [
    null, {}, { current: null }, { current: {} },
    ...[
      { temperature_2m: '20' }, { temperature_2m: NaN }, { apparent_temperature: Infinity },
      { apparent_temperature: null }, { weather_code: '0' }, { weather_code: 1.2 },
    ].map(fields => ({ current: { ...current, ...fields } })),
  ];
  for (data of invalid) {
    const snap = await service.fetchNow();
    assert.equal(snap.ok, false);
    assert.equal(snap.stale, true);
    assert.equal(snap.updatedAt, null);
    assert.equal(service.getSnapshot(), null);
  }
  data = { current };
  const good = await service.fetchNow();
  assert.equal(Number.isFinite(good.updatedAt), true);
  assert.deepEqual(good, {
    ok: true, stale: false, city: '上海', tempC: 0, feelsLikeC: -2, code: 0,
    label: '晴朗', humidity: null, windKmh: null, updatedAt: good.updatedAt,
  });
  data = {};
  const stale = await service.fetchNow();
  assert.deepEqual(stale, { ...good, stale: true, error: 'weather_unavailable' });
  assert.equal(service.getSnapshot(), stale);
});

test('P2-10 older replies and failures cannot overwrite a newer snapshot after fetch or JSON parsing', async t => {
  const pending = [];
  t.mock.method(globalThis, 'fetch', (_, { signal }) => {
    const request = Promise.withResolvers();
    pending.push({ ...request, signal });
    return request.promise;
  });
  const service = createWeatherService(weatherConfig);
  const body = Promise.withResolvers();
  const old = service.fetchNow();
  pending[0].resolve({ ok: true, json: () => body.promise });
  await Promise.resolve();
  const failing = service.fetchNow();
  const latest = service.fetchNow();
  assert.deepEqual(pending.map(req => req.signal.aborted), [true, true, false]);
  pending[2].resolve(response({ current: { ...current, temperature_2m: 22 } }));
  const fresh = await latest;
  assert.equal(fresh.tempC, 22);
  assert.equal(fresh.stale, false);
  body.resolve({ current });
  pending[1].reject(new Error('late failure'));
  assert.deepEqual(await Promise.all([old, failing]), [fresh, fresh]);
  assert.equal(service.getSnapshot(), fresh);
});

test('P2-10 polling ignores superseded requests and stop aborts pending work without late callbacks', async t => {
  const pending = [];
  const events = [];
  t.mock.method(globalThis, 'fetch', (_, { signal }) => {
    const request = Promise.withResolvers();
    pending.push({ ...request, signal });
    return request.promise;
  });
  const interval = t.mock.method(globalThis, 'setInterval', (fn, ms) => ({ fn, ms }));
  const clear = t.mock.method(globalThis, 'clearInterval', () => {});
  const service = createWeatherService(weatherConfig);
  service.start(snapshot => events.push(snapshot));
  const timer = interval.mock.calls[0].result;
  assert.equal(timer.ms, 600000);
  const manual = service.fetchNow();
  pending[1].resolve(response({ current }));
  await manual;
  pending[0].resolve(response({ current: { ...current, temperature_2m: 55 } }));
  await flush();
  assert.deepEqual(events, []);
  const tick = timer.fn();
  pending[2].resolve(response({ current: { ...current, temperature_2m: 12 } }));
  await tick;
  assert.deepEqual(events.map(snap => snap.tempC), [12]);
  const late = timer.fn();
  service.stop();
  assert.equal(clear.mock.calls[0].arguments[0], timer);
  assert.equal(pending[3].signal.aborted, true);
  pending[3].resolve(response({ current }));
  await late;
  await timer.fn();
  assert.equal(pending.length, 4);
  assert.equal(service.getSnapshot(), events[0]);
  assert.equal(events.length, 1);
});
