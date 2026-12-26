'use strict';

const { boundedText } = require('./bounded-text');
const { createBridgePoller } = require('./bridge-poller');

const unavailable = Object.freeze({
  available: false, listening: false, status: 'stopped', title: '', artist: '', album: '', appId: '', updatedAt: null,
});

const FAILURE_GRACE_MS = 12_000;
// Allow the bridge time to reply even when the regular poll is just shy of expiry.
const REFRESH_AFTER_MS = FAILURE_GRACE_MS - 2_000;
const MIN_POLL_GAP_MS = 1_000;
const expired = Object.freeze({ ...unavailable, status: 'unavailable' });
const confirmingStop = Object.freeze({ ...unavailable, listening: true });
const orUnavailable = result => result ?? unavailable;

// Cc, Bidi_Control and the two line separators all fit in the BMP.
// A code-unit scan leaves surrogate pairs untouched, even in 64K captions.
const CAPTION_CONTROLS = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
const SEPARATOR = /(?<=\s)[-–—](?=\s)/g;

function cleanCaption(text) {
  return text.toWellFormed().replace(CAPTION_CONTROLS, '').trim();
}

function limitPoints(text, limit) {
  if (text.length <= limit) return text;
  let end = 0;
  // Already well-formed: a high surrogate always begins a pair.
  for (let i = 0; i < limit && end < text.length; i++) end += (text.charCodeAt(end) & 0xfc00) === 0xd800 ? 2 : 1;
  return text.slice(0, end);
}

function captionField(text) {
  // The whole caption has already been cleaned. Keep the original order
  // of code-unit cap, trim, and code-point cap for the individual fields.
  return limitPoints(text.slice(0, 320).replace(/[\uD800-\uDBFF]$/, '').trim(), 160);
}

function clean(value, limit = 160) {
  if (typeof value !== 'string') return '';
  // Keep complete Unicode code points, including non-BMP characters in track names.
  const text = cleanCaption(value.slice(0, limit * 2).replace(/[\uD800-\uDBFF]$/, ''));
  return boundedText(limitPoints(text, limit), value.length);
}

const FALLBACK_SUFFIX = /\s*(?:[-–—]\s*(?:网易云音乐|NetEase Cloud Music|QQ音乐|QQ Music|酷狗音乐|酷我音乐|汽水音乐|MusicBee|foobar2000|YesPlayMusic|洛雪音乐助手|Spotify(?:\s+(?:Free|Premium))?|Apple Music)|\[foobar2000\])\s*$/i;
const FALLBACK_PLACEHOLDER = /^(?:网易云音乐|NetEase Cloud Music|QQ音乐|QQ Music|酷狗音乐|酷我音乐|汽水音乐|MusicBee|foobar2000|YesPlayMusic|洛雪音乐助手|Spotify(?:\s+(?:Free|Premium))?|Apple Music)$/i;
const ARTIST_FIRST_APPS = new Set(['kugou']);

function stripBrand(caption) {
  const suffix = FALLBACK_SUFFIX.exec(caption.slice(-128));
  return suffix ? caption.slice(0, -suffix[0].length).trimEnd() : caption;
}

function splitPoint(text, artistFirst) {
  let split = -1;
  SEPARATOR.lastIndex = 0;
  while (SEPARATOR.test(text)) {
    split = SEPARATOR.lastIndex - 1;
    if (artistFirst) break;
  }
  return split;
}

// The first field cannot use anything after its first 320 cleaned units.
// A separator wholly inside the tail fixes the other field and the brand.
// For artist-first apps also prove there was no earlier possible delimiter.
// Any uncertainty (controls, edge whitespace, long artist) takes the full path.
function splitLongCaption(text, artistFirst) {
  const tailSize = 192; // 128 units of brand context plus room for a short artist.
  const suffix = cleanCaption(text.slice(-tailSize));
  if (suffix.length <= 128) return null;
  const tail = stripBrand(suffix);
  const split = splitPoint(tail, artistFirst);
  if (split < 0) return null;
  if (artistFirst) {
    const before = text.slice(0, -tailSize);
    if (/^[-–—]/.test(tail) || !/^[^-–—]*$/.test(before)) return null;
  }
  const head = cleanCaption(text.slice(0, 336));
  if (head.length <= 320) return null;
  const left = captionField(head);
  const right = captionField(tail.slice(split + 1).trimStart());
  if (!left || !right) return null;
  return artistFirst ? { title: right, artist: left } : { title: left, artist: right };
}

function parseFallbackTitle(rawTitle, appId = '') {
  if (typeof rawTitle !== 'string') return { title: '', artist: '' };
  // Direct callers may supply the entire window caption. Scan at most the
  // native 64K window budget, then limit each field independently to 160 points.
  const bounded = rawTitle.length <= 65_535 ? rawTitle
    : rawTitle.slice(0, 32_768).replace(/[\uD800-\uDBFF]$/, '')
      + rawTitle.slice(-32_767).replace(/^[\uDC00-\uDFFF]/, '');
  const fields = splitCaption(bounded, ARTIST_FIRST_APPS.has(clean(appId).toLowerCase()));
  if (rawTitle.length > 1024) {
    fields.title = boundedText(fields.title, rawTitle.length);
    fields.artist = boundedText(fields.artist, rawTitle.length);
  }
  return fields;
}

function splitCaption(bounded, artistFirst) {
  if (bounded.length > 1024) {
    const fields = splitLongCaption(bounded, artistFirst);
    if (fields) return fields;
  }
  const cleaned = stripBrand(cleanCaption(bounded));
  if (!cleaned || FALLBACK_PLACEHOLDER.test(cleaned)) return { title: '', artist: '' };
  const split = splitPoint(cleaned, artistFirst);
  if (split < 0) return { title: captionField(cleaned), artist: '' };
  const left = captionField(cleaned.slice(0, split));
  const right = captionField(cleaned.slice(split + 1).trimStart());
  if (!left || !right) return { title: captionField(cleaned), artist: '' };
  return artistFirst
    ? { title: right, artist: left }
    : { title: left, artist: right };
}

function normalize(result, listening, sampledAt, previous) {
  if (!result) return listening ? confirmingStop : unavailable;
  if (result === previous) {
    if (previous.listening === listening && Object.is(previous.updatedAt, sampledAt)) return previous;
    const { status, title, artist, album, appId } = previous;
    return Object.freeze({ available: true, listening, status, title, artist, album, appId, updatedAt: sampledAt });
  }
  return Object.freeze({
    available: true, listening,
    status: ['playing', 'paused'].includes(result.status) ? result.status : 'stopped',
    title: clean(result.title), artist: clean(result.artist),
    album: clean(result.album), appId: clean(result.appId), updatedAt: sampledAt,
  });
}

function createMediaService(config, {
  bridge, now = Date.now, monotonicNow = () => performance.now(), setIntervalFn = setInterval, clearIntervalFn,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
} = {}) {
  let snapshot = null;
  // Retain only one short sample, never a service reply or an unbounded
  // window caption. Presentation metadata can be reused, liveness cannot.
  let lastMedia;
  const short = value => value == null || (typeof value === 'string' && value.length <= 512);
  function unchanged(media) {
    return lastMedia && lastMedia.title === media.title && lastMedia.artist === media.artist
      && lastMedia.album === media.album && lastMedia.appId === media.appId
      && lastMedia.status === media.status && lastMedia.wasapi === (media.source === 'wasapi')
      && lastMedia.silent === (media.peak === 0);
  }

  function remember(media) {
    if (!media || !short(media.title) || !short(media.artist) || !short(media.album)
        || !short(media.appId) || !short(media.status)) return null;
    const { title, artist, album, appId, status } = media;
    return { title, artist, album, appId, status, wasapi: media.source === 'wasapi', silent: media.peak === 0 };
  }

  let pending = null;
  let deadline = null, expiryTimer = null, refreshTimer = null;
  let lastRefreshAt = -Infinity;

  function clearExpiry() {
    if (expiryTimer !== null) clearTimeoutFn(expiryTimer);
    if (refreshTimer !== null) clearTimeoutFn(refreshTimer);
    deadline = expiryTimer = refreshTimer = null;
  }

  function armExpiry(sampleTime, onChange) {
    clearExpiry();
    deadline = sampleTime + FAILURE_GRACE_MS;
    // The next query can still be in flight when this sample expires.
    expiryTimer = setTimeoutFn(() => expire(onChange), FAILURE_GRACE_MS);
    if (config.music?.pollIntervalMs >= REFRESH_AFTER_MS && (snapshot.available || snapshot.listening)) {
      refreshTimer = setTimeoutFn(() => {
        lastRefreshAt = monotonicNow();
        return poller.poll();
      }, REFRESH_AFTER_MS);
    }
  }

  function expire(onChange) {
    clearExpiry();
    cancelConfirmation();
    lastMedia = null;
    if (snapshot !== expired) {
      snapshot = expired;
      onChange?.(snapshot);
    }
    return snapshot;
  }

  function cancelConfirmation() {
    if (pending) clearTimeoutFn(pending.timer);
    pending = null;
  }

  // Keep the title live, but change the companion only after another valid
  // sample. Repeated observations and track changes never restart the timer.
  function listeningState(playing) {
    const listening = snapshot?.listening ?? false;
    if (playing === listening || pending?.ready) {
      cancelConfirmation();
      return playing;
    }
    if (!pending) {
      const change = pending = { ready: false };
      change.timer = setTimeoutFn(async () => {
        await poller.whenIdle();
        if (change !== pending) return;
        change.ready = true;
        await poller.poll();
      }, playing ? 2000 : 2500);
    }
    return listening;
  }

  const poller = createBridgePoller({
    bridge: config.features?.nowPlayingMusic === true && bridge,
    op: 'smtc', intervalMs: config.music?.pollIntervalMs, maxIntervalMs: 60000, clearIntervalFn,
    setIntervalFn(poll, ms) {
      // An early refresh can land just before a regular tick. Coalesce those
      // requests without delaying manual queries or playback confirmation.
      return setIntervalFn(() => {
        if (monotonicNow() - lastRefreshAt >= MIN_POLL_GAP_MS) return poll();
      }, ms);
    },
    receive(result, onChange) {
      const sampleTime = monotonicNow();
      // Also enforce the boundary if the event loop delayed the expiry callback.
      if (deadline !== null && sampleTime >= deadline) expire(onChange);
      const previous = snapshot;
      if (!result?.ok) {
        if (deadline === null || ['unsupported_platform', 'smtc_access_denied', 'access_denied'].includes(result?.reason)) {
          return expire(onChange);
        }
        return previous;
      }
      // WinRT MediaPlaybackType can be missing/Unknown on older players.
      let media = result.available === true && !/^(video|image|2|3)$/i.test(result.playbackType)
        ? result : null;
      const same = media && previous?.available && unchanged(media);
      if (same) media = previous;
      else lastMedia = remember(media);
      if (!same && media?.source === 'wasapi') {
        const parsed = parseFallbackTitle(media.title, media.appId);
        if (media.peak === 0 && !parsed.title) {
          // A player can keep a silent session open after an explicit pause.
          media = previous?.status === 'paused' ? previous : null;
        } else if (!clean(media.artist)) {
          media = { ...media, ...parsed };
        }
      }
      snapshot = normalize(media, listeningState(media?.status === 'playing'), now(), same ? previous : null);
      armExpiry(sampleTime, onChange);
      if (!previous || previous.available !== snapshot.available || previous.listening !== snapshot.listening
          || previous.status !== snapshot.status || previous.title !== snapshot.title || previous.artist !== snapshot.artist) {
        onChange?.(snapshot);
      }
      return snapshot;
    },
  });
  return {
    start(onChange) {
      cancelConfirmation();
      clearExpiry();
      lastRefreshAt = -Infinity;
      snapshot = lastMedia = null;
      poller.start(onChange);
    },
    stop() {
      cancelConfirmation();
      clearExpiry();
      lastMedia = null;
      poller.stop();
    },
    // Bootstrap must distinguish an unsampled service from a real empty session.
    getSnapshot: () => snapshot,
    queryNow() { return poller.poll()?.then(orUnavailable) ?? Promise.resolve(unavailable); },
  };
}

module.exports = { createMediaService, parseFallbackTitle };
