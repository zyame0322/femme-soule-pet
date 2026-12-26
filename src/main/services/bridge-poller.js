'use strict';

// Each consumer owns its timer. A manual refresh shares the current sample, and
// a reply from a retired run cannot update the cache of its successor.
function createBridgePoller({
  bridge, op, intervalMs, maxIntervalMs, receive,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
}) {
  const delay = Number.isFinite(intervalMs) ? Math.max(1000, Math.min(maxIntervalMs, intervalMs)) : 2500;
  let active = null;

  function stop() {
    if (active) clearIntervalFn(active.timer);
    active = null;
  }

  function start(onChange) {
    stop();
    if (!bridge) return;
    const run = { inFlight: null };
    function sampled(result) {
      if (run === active) return receive(result, onChange);
    }
    function unavailable() { return sampled(null); }
    function sample() {
      try { return Promise.resolve(bridge.request(op)).then(sampled, unavailable); }
      catch {
        try { return Promise.resolve(unavailable()); }
        catch (error) { return Promise.reject(error); }
      }
    }
    // Share the fulfillment/rejection callbacks for this generation. A
    // synchronous bridge error and a rejected receiver both release the slot.
    function finish(value) {
      run.inFlight = null;
      return value;
    }
    function fail(error) {
      run.inFlight = null;
      throw error;
    }
    function poll() {
      if (run !== active) return;
      return run.inFlight ??= sample().then(finish, fail);
    }
    run.poll = poll;
    active = run;
    run.timer = setIntervalFn(poll, delay);
    poll();
  }

  return {
    start, stop, poll: () => active?.poll(),
    // A delayed confirmation must not join a query that started before its deadline.
    whenIdle: () => active?.inFlight,
  };
}

module.exports = { createBridgePoller };
