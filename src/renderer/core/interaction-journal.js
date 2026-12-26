export const INTERACTION_KINDS = Object.freeze([
  'sleep_coaster_lift',
  'sleep_coaster_bump',
  'sleep_drop_wake',
  'sleep_poked_wake',
  'sleep_manual_start',
  'sleep_manual_wake',
  'sleep_auto_start',
  'coaster_bat',
  'coaster_push',
  'coaster_ride',
  'headpat',
  'ear_touch',
  'face_poke',
  'horn_touch',
  'tail_touch',
  'body_poke',
  'poke_protest',
  'drag_lift',
  'tossed',
  'slingshot',
  'edge_peek',
  'crawl_teleport',
  'bumper_kick',
  'fed_drink',
  'puked',
  'stage_changed',
  'focus_started',
  'focus_completed',
  'focus_cancelled',
  'music_companion',
]);

const KIND_SET = new Set(INTERACTION_KINDS);
const CONTINUOUS_KINDS = new Set(['sleep_coaster_lift', 'coaster_push']);
// Keep external packs playable without passing custom IDs to the chat IPC.
export const DRINK_IDS = Object.freeze([
  'water', 'hellmouth', 'hellquila', 'hellspirytus', 'lucifabsinthe', 'belphemead',
  'asmoretto', 'satavodka', 'mammotreau', 'leviavit', 'beelzebourbon', 'astaquila',
]);
const STAGES = new Set(['A', 'B', 'C']);
const EDGES = new Set(['left', 'right']);

const DEFAULT_WINDOW_MS = 15 * 60_000;
const DEFAULT_MAX_ENTRIES = 8;
const DEFAULT_COALESCE_MS = 45_000;
const CONTINUOUS_COOLDOWN_MS = 1_500;

function sanitizeDetail(kind, detail) {
  if (typeof detail !== 'string' || !detail) return undefined;
  if (kind === 'fed_drink') return DRINK_IDS.includes(detail) ? detail : undefined;
  if (kind === 'stage_changed') return STAGES.has(detail) ? detail : undefined;
  if (kind === 'edge_peek') return EDGES.has(detail) ? detail : undefined;
  return undefined;
}

export function createInteractionJournal({
  bus,
  enabled = true,
  now = () => Date.now(),
  windowMs = DEFAULT_WINDOW_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  coalesceMs = DEFAULT_COALESCE_MS,
} = {}) {
  const entries = [];
  let disposed = false;
  let lastSeenMs = -Infinity;
  // This is a lower bound, not an expiry timestamp: subtraction at the
  // window boundary must keep exactly the same floating-point semantics.
  let oldest = Infinity;

  function prune(currentMs) {
    if (currentMs < lastSeenMs) clear();
    lastSeenMs = currentMs;
    const cutoff = currentMs - windowMs;
    if (oldest >= cutoff) return;
    oldest = Infinity;
    let live = 0;
    for (const item of entries) {
      // A merged entry can straddle the cutoff. Never reset firstAt: it
      // also bounds coalescing independently of the retained tap count.
      while (item.count && item.times[item.head] < cutoff) {
        item.head = (item.head + 1) % 99;
        item.count--;
      }
      if (item.count) {
        oldest = Math.min(oldest, item.times[item.head]);
        entries[live++] = item;
      }
    }
    entries.length = live;
  }

  function record(kind, detail) {
    if (disposed || !enabled || !KIND_SET.has(kind)) return false;
    const currentMs = now();
    if (!Number.isFinite(currentMs)) return false;
    prune(currentMs);
    const cleanDetail = sanitizeDetail(kind, detail);
    for (let i = entries.length - 1; i >= 0; i--) {
      const item = entries[i];
      if (currentMs - item.at > coalesceMs) break;
      if (currentMs - item.firstAt > windowMs) continue;
      if (item.kind === kind && item.detail === cleanDetail) {
        const continuousHold = CONTINUOUS_KINDS.has(kind) && currentMs - item.at < CONTINUOUS_COOLDOWN_MS;
        item.at = currentMs;
        if (continuousHold) item.times[(item.head + item.count - 1) % 99] = currentMs;
        else {
          item.times[(item.head + item.count) % 99] = currentMs;
          if (item.count < 99) item.count++;
          else item.head = (item.head + 1) % 99;
        }
        // Keep most-recent order without allocating splice's removal list.
        for (let j = i + 1; j < entries.length; j++) entries[j - 1] = entries[j];
        entries[entries.length - 1] = item;
        return true;
      }
    }
    oldest = Math.min(oldest, currentMs);
    if (entries.length && entries.length === maxEntries) {
      const item = entries.shift();
      item.kind = kind;
      item.detail = cleanDetail;
      item.head = 0;
      if (item.times.length > 1) item.times.length = 1;
      item.count = 1;
      item.times[0] = item.firstAt = item.at = currentMs;
      entries.push(item);
    } else {
      entries.push({ kind, detail: cleanDetail, times: [currentMs], head: 0, count: 1, firstAt: currentMs, at: currentMs });
      if (entries.length > maxEntries) entries.splice(0, entries.length - maxEntries);
    }
    return true;
  }

  function snapshot(currentMs = now()) {
    if (disposed || !Number.isFinite(currentMs)) return [];
    prune(currentMs);
    const result = new Array(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const { kind, detail, count, at } = entries[i];
      const agoSec = Math.max(0, Math.min(900, Math.round((currentMs - at) / 1000)));
      result[i] = detail ? { kind, count, agoSec, detail } : { kind, count, agoSec };
    }
    return result;
  }

  function latestDrinkId(currentMs = now()) {
    if (disposed || !Number.isFinite(currentMs)) return null;
    prune(currentMs);
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].kind === 'fed_drink') return entries[i].detail ?? null;
    }
    return null;
  }

  function clear() {
    entries.length = 0;
    lastSeenMs = -Infinity;
    oldest = Infinity;
  }

  function setEnabled(value) {
    enabled = value === true;
    if (!enabled) clear();
  }

  const off = bus?.on?.('interaction:recorded', payload => {
    if (payload && typeof payload === 'object') record(payload.kind, payload.detail);
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    off?.();
    clear();
  }

  return { record, snapshot, latestDrinkId, clear, setEnabled, dispose };
}
