const FADE_MS = 360;
const GAP_MS = 750;
const RESUME_MS = 1500;

// One wake-up for the next arrival, fade or removal. Only the oldest
// bubble can leave, even when a long sentence is followed by a short one.
export function createBubbleQueue({ enter, leave, restore, remove, done, now = () => performance.now() }) {
  const visible = [];
  let pending = [], singleMs, nextAt, pausedAt = null, timer = null;

  function showNext(time) {
    const text = pending.shift();
    const chars = Array.from(text).length;
    const lifetime = singleMs ?? Math.min(11_000, Math.max(4600, 4000 + chars * 130));
    visible.push({ node: enter(text), expires: lifetime ? time + lifetime : Infinity });
    nextAt = pending.length ? time + Math.min(1650, Math.max(GAP_MS, chars * 48)) : Infinity;
  }

  function schedule() {
    const first = visible[0];
    if (!first || pausedAt !== null) return;
    const at = first.removal ?? Math.min(first.expires, nextAt);
    if (at !== Infinity) timer = setTimeout(advance, Math.max(0, Math.ceil(at - now())));
  }

  function advance() {
    timer = null;
    const time = now();
    const first = visible[0];
    if (first.removal != null) {
      visible.shift();
      remove(first.node);
      if (nextAt <= time) showNext(time);
      if (!visible.length) return done();
      visible[0].expires = Math.max(visible[0].expires, time + GAP_MS - FADE_MS);
    } else if (visible.length === 3 || first.expires <= nextAt) {
      // A fourth arrival waits for the oldest card to finish fading.
      first.removal = time + FADE_MS;
      leave(first.node);
    } else {
      showNext(time);
    }
    schedule();
  }

  function setHovered(hovered) {
    if (!visible.length || hovered === (pausedAt !== null)) return;
    const time = now();
    if (hovered) {
      pausedAt = time;
      clearTimeout(timer);
      timer = null;
      // Keep a card caught mid-fade readable throughout the hover and
      // give it the same grace period as a card about to expire.
      if (visible[0].removal != null) {
        visible[0].removal = null;
        restore(visible[0].node);
      }
      return;
    }
    const elapsed = time - pausedAt;
    pausedAt = null;
    nextAt += elapsed;
    // A pending arrival at capacity would also start a fade.
    if (visible.length === 3 && visible[0].removal == null) nextAt = Math.max(nextAt, time + RESUME_MS);
    for (const item of visible) {
      item.expires = Math.max(item.expires + elapsed, time + RESUME_MS);
    }
    schedule();
  }

  function clear() {
    clearTimeout(timer);
    timer = pausedAt = null;
    pending = [];
    for (const item of visible.splice(0)) remove(item.node);
  }

  function start(segments, durationMs = 4500) {
    clear();
    if (!segments.length) return;
    pending = segments.slice();
    singleMs = pending.length === 1 ? durationMs : null;
    showNext(now());
    schedule();
  }

  return { start, setHovered, clear };
}
