'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { createSystemMonitor } = require('../src/main/services/system-monitor');

function monitorFixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
  const times = { user: 0, idle: 0, nice: 0, sys: 0, irq: 0 };
  let free = 1000;
  t.mock.method(os, 'cpus', () => [{ times }]);
  t.mock.method(os, 'totalmem', () => 1000);
  t.mock.method(os, 'freemem', () => free);
  const events = [];
  const monitor = createSystemMonitor({ systemMonitor: { pollIntervalSec: 10 } });
  monitor.start(event => events.push(event));
  t.after(() => monitor.stop());
  function tick(cpu, ram, count = 1) {
    for (let i = 0; i < count; i++) {
      if (cpu !== null) {
        const busy = Math.round(cpu * 10);
        times.user += busy;
        times.idle += 1000 - busy;
      }
      free = 1000 - Math.round(ram * 10);
      t.mock.timers.tick(10_000);
    }
  }
  return { events, tick, monitor };
}

test('CPU and RAM raise independently after three exact high samples and recover strictly below the low marks', t => {
  const { events, tick } = monitorFixture(t);
  tick(90, 92, 2);
  tick(89.9, 91.9);
  tick(90, 92, 2);
  assert.deepEqual(events, []);
  tick(90, 92);
  assert.deepEqual(events, [
    { kind: 'cpu', state: 'raised', value: 90 },
    { kind: 'ram', state: 'raised', value: 92 },
  ]);
  tick(74, 84);
  tick(75, 85);
  tick(73, 82);
  assert.equal(events.length, 2);
  tick(null, 83); // A zero CPU delta is not evidence of recovery.
  assert.deepEqual(events[2], { kind: 'ram', state: 'recovered', value: 83 });
  tick(74, 91, 2);
  assert.deepEqual(events[3], { kind: 'cpu', state: 'recovered', value: 74 });
});

test('per-metric cooldown lasts ten minutes, without repeating sustained load or delaying recovery', t => {
  const { tick, events, monitor } = monitorFixture(t);
  tick(95, 50, 3);
  tick(50, 93, 3);
  tick(98, 94, 56);
  assert.deepEqual(events, [
    { kind: 'cpu', state: 'raised', value: 95 },
    { kind: 'cpu', state: 'recovered', value: 50 },
    { kind: 'ram', state: 'raised', value: 93 },
  ]);
  tick(98, 94);
  assert.deepEqual(events[3], { kind: 'cpu', state: 'raised', value: 98 });
  tick(99, 99, 120);
  assert.equal(events.length, 4);
  monitor.stop();
  tick(0, 0, 3);
  assert.equal(events.length, 4);
});
