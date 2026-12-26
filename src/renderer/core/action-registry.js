const callbacks = ['isVisible', 'isEnabled', 'onConfigUpdated', 'onPauseChanged', 'dispose'];
const validId = id => typeof id === 'string' && /^[a-z][a-z\d_.:-]{0,63}$/i.test(id)
  && !['constructor', 'prototype'].includes(id);

// Lifecycle faults must not prevent the next action from receiving the event.
function notify(action, hook, value) {
  const report = error => console.error(`[interaction ${action.id}] ${hook} failed`, error);
  try {
    const result = action[hook]?.(value);
    if (result?.then) Promise.resolve(result).catch(report);
  } catch (error) {
    report(error);
  }
}

export function createActionRegistry() {
  const actions = new Map();

  function register(def) {
    const action = { ...def };
    const { id, label, run, order = 100, group = 'interaction' } = action;
    if (!validId(id) || typeof label !== 'string' || !label.trim() || typeof run !== 'function'
        || callbacks.some(key => action[key] !== undefined && typeof action[key] !== 'function')) {
      throw new TypeError('Invalid action definition');
    }
    if (!Number.isFinite(order) || typeof group !== 'string' || !group.trim()) {
      throw new TypeError('Invalid action order or group');
    }
    action.order = order;
    action.group = group;
    if (actions.has(id)) throw new Error(`Duplicate action: ${id}`);
    actions.set(id, action);
    return () => {
      if (actions.get(id) !== action) return;
      actions.delete(id);
      notify(action, 'dispose');
    };
  }

  function listMenuItems(ctx = {}) {
    const items = [];
    for (const action of [...actions.values()]) {
      const { id, label, group, order } = action;
      try {
        if (action.isVisible && !action.isVisible(ctx)) continue;
        items.push({ id, label, group, order, enabled: !action.isEnabled || Boolean(action.isEnabled(ctx)) });
      } catch (error) {
        console.error(`[interaction ${id}] menu failed`, error);
      }
    }
    // Map insertion order and a stable sort preserve ties.
    return items.sort((a, b) => a.order - b.order);
  }

  function trigger(id, ctx = {}, payload) {
    const action = actions.get(id);
    if (!action) return { ok: false, error: 'unknown_action' };
    const success = result => ({ ok: true, result });
    const failure = error => ({ ok: false, error: error?.message || 'action_failed' });
    try {
      // A menu may be stale by the time its button is pressed.
      if (action.isVisible && !action.isVisible(ctx)) return { ok: false, error: 'hidden' };
      if (action.isEnabled && !action.isEnabled(ctx)) return { ok: false, error: 'disabled' };
      const result = action.run(ctx, payload);
      return result?.then ? Promise.resolve(result).then(success, failure) : success(result);
    } catch (error) {
      return failure(error);
    }
  }

  function broadcast(hook, value) {
    for (const [id, action] of [...actions]) {
      if (actions.get(id) === action) notify(action, hook, value);
    }
  }

  return {
    register, listMenuItems, trigger,
    notifyConfigUpdated: config => broadcast('onConfigUpdated', config),
    notifyPauseChanged: paused => broadcast('onPauseChanged', paused),
    disposeAll() {
      const previous = [...actions.values()];
      actions.clear();
      for (const action of previous) notify(action, 'dispose');
    },
  };
}
