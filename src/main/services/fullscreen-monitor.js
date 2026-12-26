'use strict';

const { createBridgePoller } = require('./bridge-poller');

function createFullscreenMonitor(config, { bridge, setIntervalFn, clearIntervalFn } = {}) {
  const { pollIntervalMs, confirmPolls } = config.autoGamePause ?? {};
  const required = Number.isFinite(confirmPolls) ? Math.max(1, Math.min(10, Math.trunc(confirmPolls))) : 2;
  let confirmed = null;
  let candidate = null;
  let count = 0;
  const poller = createBridgePoller({
    bridge: config.features?.autoGamePause === true && bridge,
    op: 'quns', intervalMs: pollIntervalMs, maxIntervalMs: 30000, setIntervalFn, clearIntervalFn,
    receive(result, onChange) {
      const stateCode = result?.ok ? result.stateCode : null;
      const fullscreen = [2, 3, 4].includes(stateCode);
      if (!fullscreen && ![5, 7].includes(stateCode)) {
        // Unknown samples break a streak without changing the confirmed state.
        count = 0;
        return;
      }
      count = candidate === fullscreen ? count + 1 : 1;
      candidate = fullscreen;
      if (count >= required && confirmed !== fullscreen) {
        confirmed = fullscreen;
        onChange?.({ fullscreen, stateCode });
      }
    },
  });
  return {
    start(onChange) {
      confirmed = candidate = null;
      count = 0;
      poller.start(onChange);
    },
    stop: poller.stop,
  };
}

module.exports = { createFullscreenMonitor };
