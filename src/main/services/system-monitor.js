/**
 * Optional system resource monitor (inspired by 1190fasheqi/dafeiyu-pet, MIT).
 * Uses Node.js built-in os module for CPU/RAM.
 */
'use strict';

const os = require('node:os');

const COOLDOWN_MS = 10 * 60_000;

function trackMetric(kind, high, low, onAlert) {
  let raised = false;
  let streak = 0;
  let lastRaisedAt = -Infinity;

  return value => {
    const qualifies = raised ? value < low : value >= high;
    if (!Number.isFinite(value) || !qualifies) {
      streak = 0;
      return;
    }
    if (++streak < (raised ? 2 : 3)) return;
    // Recovery always reaches the renderer, even during the alert cooldown.
    if (!raised && Date.now() - lastRaisedAt < COOLDOWN_MS) return;
    if (!raised) lastRaisedAt = Date.now();
    raised = !raised;
    streak = 0;
    onAlert({ kind, state: raised ? 'raised' : 'recovered', value: Math.round(value) });
  };
}

function createSystemMonitor(config) {
  let timer = null;
  let prevCpu = null;

  function sampleCpuPercent() {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
    }
    if (!prevCpu) {
      prevCpu = { idle, total };
      return NaN;
    }
    const dIdle = idle - prevCpu.idle;
    const dTotal = total - prevCpu.total;
    prevCpu = { idle, total };
    if (dTotal <= 0 || dIdle < 0 || dIdle > dTotal) return NaN;
    return (dTotal - dIdle) * 100 / dTotal;
  }

  function sampleRamPercent() {
    const total = os.totalmem();
    const free = os.freemem();
    return total > 0 ? (total - free) * 100 / total : NaN;
  }

  function start(onAlert) {
    if (timer !== null) return;
    const settings = config.systemMonitor || {};
    const sec = Math.max(5, settings.pollIntervalSec || 10);
    const cpu = trackMetric('cpu', settings.cpuWarnPercent || 90, 75, onAlert);
    const ram = trackMetric('ram', settings.ramWarnPercent || 92, 85, onAlert);
    sampleCpuPercent();
    timer = setInterval(() => {
      cpu(sampleCpuPercent());
      ram(sampleRamPercent());
    }, sec * 1000);
  }

  function stop() {
    if (timer !== null) clearInterval(timer);
    timer = null;
    prevCpu = null;
  }

  return { start, stop };
}

module.exports = { createSystemMonitor };
