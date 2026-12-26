const FALLBACK_COLOR = '#f9d0df';
const CA_CYAN = '#24f2ff';
const CA_MAGENTA = '#ff227a';

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Deterministic fast hash for crisp quantized two-scale pixel-grid cutouts.
function hash01(a, b, c = 0) {
  let x = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263) + Math.imul(c | 0, 1442695041)) | 0;
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function makeScratchCanvas(doc, size) {
  const c = doc.createElement('canvas');
  c.width = size;
  c.height = size;
  return { canvas: c, ctx: c.getContext?.('2d') ?? null };
}

// Use the same two-pixel grid and alpha threshold. Once the first and
// last occupied rows are known, only a point outside the current x span
// can affect any bound. This also works with disconnected pieces.
function alphaBounds(data, size) {
  const last = size - 1 - ((size - 1) % 2);
  let lx = size, rx = -1, ty = 0, by = last;
  for (; ty < size; ty += 2) {
    const row = ty * size * 4 + 3;
    for (let x = 0; x < size; x += 2) {
      if (data[row + x * 4] > 36) {
        lx = rx = x;
        break;
      }
    }
    if (rx >= 0) break;
  }
  if (rx < 0) return null;
  for (; by > ty; by -= 2) {
    const row = by * size * 4 + 3;
    let x = last;
    for (; x >= 0; x -= 2) if (data[row + x * 4] > 36) break;
    if (x >= 0) {
      if (x > rx) rx = x;
      if (x < lx) lx = x;
      break;
    }
  }
  for (let y = ty; y <= by && (lx > 0 || rx < last); y += 2) {
    const row = y * size * 4 + 3;
    for (let x = 0; x < lx; x += 2) {
      if (data[row + x * 4] > 36) { lx = x; break; }
    }
    for (let x = last; x > rx; x -= 2) {
      if (data[row + x * 4] > 36) { rx = x; break; }
    }
  }
  return { lx, rx, ty, by };
}

/**
 * Measure the live character's horizontal span (minX..maxX) and vertical span (minY..maxY)
 * inside the square stage so the entry/exit dissolve curtains sit flush against her leading
 * and trailing silhouette margins without popping on frame 0 or frame 1.
 */
export function measurePortalBounds({
  media, width, height, doc = document,
}) {
  const size = Math.max(64, Math.round(Math.min(width || 320, height || 320)));
  const scratch = doc.createElement('canvas');
  scratch.width = size;
  scratch.height = size;
  const sctx = scratch.getContext?.('2d', { willReadFrequently: true });

  let minX = Math.round(size * 0.21);
  let maxX = Math.round(size * 0.78);
  let minY = Math.round(size * 0.69);
  let maxY = size;
  let hasLivePixels = false;

  if (sctx && media) {
    try {
      const mw = media.videoWidth ?? media.width;
      const mh = media.videoHeight ?? media.height;
      if (mw > 0 && mh > 0) {
        const scale = Math.min(size / mw, size / mh);
        const rw = mw * scale;
        const rh = mh * scale;
        const ox = (size - rw) / 2;
        const oy = (size - rh) / 2;
        sctx.clearRect(0, 0, size, size);
        sctx.drawImage(media, ox, oy, rw, rh);
        const raw = sctx.getImageData(0, 0, size, size);
        if (raw?.data && raw.data.length >= size * size * 4) {
          hasLivePixels = true;
          const bounds = alphaBounds(raw.data, size);
          if (bounds && bounds.rx > bounds.lx + 8) {
            const { lx, rx, ty, by } = bounds;
            minX = lx;
            maxX = Math.min(size, rx + 2);
            minY = ty;
            maxY = Math.min(size, by + 2);
          }
        }
      }
    } catch {
      hasLivePixels = false;
    }
  }

  // Drop the readback surface before allocating the four effect layers.
  scratch.width = 0;
  return {
    size,
    minX,
    maxX,
    minY,
    maxY,
    spanX: Math.max(24, maxX - minX),
    hasLivePixels,
  };
}

/**
 * Play a two-phase "walk INTO pixel-dissolve curtain -> walk OUT OF exit curtain" teleport
 * modeled on the official game's two-scale binary alpha-mask dissolve with chunky blocks
 * (~11% / 5.5% head width) and GPU-composited Cyan/Magenta chromatic aberration strictly
 * along the shattering edge seam:
 *   - Draws the live running <video> directly onto offscreen scratch (zero per-frame
 *     getImageData readback; preserves 60fps tiptoe bounce and flickering spiral eyes).
 *   - Cuts the character with a two-scale square grid (big tile + half-size sub-tile for
 *     crisp L-notches and isolated real-art squares) refreshing at 60ms stepped intervals.
 *   - Feathers Cyan (-shift) and Magenta (+shift) chromatic aberration strictly across the
 *     fracture curtain so the intact side stays razor clean while every broken edge splits.
 */
export function createPixelShatterController({
  container,
  getActiveMediaElement = () => null,
  raf = cb => requestAnimationFrame(cb),
  cancelRaf = id => globalThis.cancelAnimationFrame?.(id),
  now = () => performance.now(),
  random = Math.random,
  shatterOutMs = 720,
  swapHoldMs = 40,
  reassembleMs = 720,
  tickMs = 60,
}) {
  let active = null;

  function cleanup(state) {
    if (!state) return;
    if (state.rafId !== null) cancelRaf(state.rafId);
    state.rafId = null;
    state.canvas.remove?.();
    // A cancelled RAF can still hold state until the end of the frame.
    state.canvas.width = 0;
    state.dissolved.canvas.width = 0;
    state.band.canvas.width = 0;
    state.tint.canvas.width = 0;
    container.classList?.remove?.('shatter-active');
    if (active === state) active = null;
  }

  function cancel() {
    if (!active) return false;
    const state = active;
    state.cancelled = true;
    cleanup(state);
    state.onCancel?.();
    return true;
  }

  function drawLiveCharacter(targetCtx, size, slideX, portal) {
    const media = getActiveMediaElement();
    if (media) {
      try {
        const mw = media.videoWidth ?? media.width;
        const mh = media.videoHeight ?? media.height;
        if (mw > 0 && mh > 0) {
          const scale = Math.min(size / mw, size / mh);
          const rw = mw * scale;
          const rh = mh * scale;
          const ox = (size - rw) / 2 + slideX;
          const oy = (size - rh) / 2;
          targetCtx.drawImage(media, ox, oy, rw, rh);
          return true;
        }
      } catch {
        // Fall through to headless/mock silhouette fallback below.
      }
    }
    targetCtx.fillStyle = FALLBACK_COLOR;
    targetCtx.fillRect(
      Math.round(portal.minX + slideX),
      portal.minY,
      portal.maxX - portal.minX,
      portal.maxY - portal.minY,
    );
    return false;
  }

  function applyDissolveCurtain(targetCtx, {
    size, minY, maxY, outerX, xStart, xEnd, small, big, mode, tick, phaseSeed, weights, mask,
  }) {
    targetCtx.globalCompositeOperation = 'destination-out';
    targetCtx.fillStyle = '#000000';
    if (mode === 'out') {
      if (outerX > 0) targetCtx.fillRect(0, 0, outerX, size);
    } else if (outerX < size) {
      targetCtx.fillRect(outerX, 0, size - outerX, size);
    }

    // The portal keeps a fixed size and span for its entire lifetime.
    // Between noise ticks its live video can move behind the same cutouts.
    if (mask && mask.tick === tick && mask.phaseSeed === phaseSeed && mask.start === xStart && mask.end === xEnd) {
      for (let i = 0; i < mask.used; i += 2) targetCtx.fillRect(mask.xy[i], mask.xy[i + 1], small, small);
      targetCtx.globalCompositeOperation = 'source-over';
      return;
    }
    let used = 0;
    const effBand = Math.max(1, xEnd - xStart);
    const colStart = Math.floor(xStart / small);
    const colEnd = Math.ceil(xEnd / small);
    const rowStart = Math.max(0, Math.floor((minY - big) / small));
    const rowEnd = Math.min(Math.ceil(size / small), Math.ceil((maxY + small) / small));

    // Probability depends only on the column. The larger tile's noise is
    // shared by adjacent subtiles. Preserve the original row-major draw order.
    for (let sx = colStart; sx < colEnd; sx++) {
      const cx = sx * small + small * 0.5;
      const u = mode === 'out' ? (cx - outerX) / effBand : (outerX - cx) / effBand;
      weights[sx - colStart] = u <= 0 ? 0 : u >= 1 ? 1 : Math.pow(u, 1.05);
    }
    const bigSeed = tick * 13 + phaseSeed;
    const subSeed = tick * 29 + phaseSeed + 71;
    for (let sy = rowStart; sy < rowEnd; sy++) {
      const gy = sy >> 1;
      const py = sy * small;
      let previous = (colStart >> 1) - 1, large = 0;
      for (let sx = colStart; sx < colEnd; sx++) {
        const keep = weights[sx - colStart];
        if (keep === 1) continue;
        const gx = sx >> 1;
        if (gx !== previous) {
          large = 0.66 * hash01(gx, gy, bigSeed);
          previous = gx;
        }
        if (keep === 0 || large + 0.34 * hash01(sx, sy, subSeed) >= keep) {
          const px = sx * small;
          if (mask) {
            mask.xy[used++] = px;
            mask.xy[used++] = py;
          }
          targetCtx.fillRect(px, py, small, small);
        }
      }
    }
    if (mask) {
      mask.used = used;
      mask.tick = tick;
      mask.phaseSeed = phaseSeed;
      mask.start = xStart;
      mask.end = xEnd;
    }
    targetCtx.globalCompositeOperation = 'source-over';
  }

  function drawChromaticEdge(ctx, state, {
    size, xStart, xEnd, small, mode, p, tick, phaseSeed,
  }) {
    const { dissolved, band, tint } = state;
    const bctx = band.ctx;
    if (!bctx || !tint.ctx || typeof bctx.createLinearGradient !== 'function') return;

    const caStrength = mode === 'out'
      ? smoothstep(0.0, 0.12, p)
      : (1 - smoothstep(0.88, 1.0, p));
    if (caStrength <= 0.01) return;

    const jitter = hash01(tick, phaseSeed, 9) > 0.6 ? 1 : 0;
    const caShift = maxShift(small) + jitter;

    // 1) Isolate ONLY the shattering band with a linear alpha feather (1 at broken seam -> 0 at intact edge).
    bctx.clearRect(0, 0, size, size);
    bctx.globalCompositeOperation = 'source-over';
    bctx.globalAlpha = 1;
    bctx.drawImage(dissolved.canvas, 0, 0, size, size);

    const grad = mode === 'out'
      ? bctx.createLinearGradient(xStart, 0, xEnd, 0)
      : bctx.createLinearGradient(xEnd, 0, xStart, 0);
    if (!grad?.addColorStop) return;
    grad.addColorStop(0, 'rgba(0,0,0,1)');
    grad.addColorStop(0.28, 'rgba(0,0,0,1)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');

    bctx.globalCompositeOperation = 'destination-in';
    bctx.fillStyle = grad;
    bctx.fillRect(0, 0, size, size);
    bctx.globalCompositeOperation = 'source-over';

    // 2) Tint the isolated fractured edge to Cyan (-caShift) and Magenta (+caShift) behind the live sprite.
    drawTintPass(ctx, band, tint, size, CA_CYAN, -caShift, 0.82 * caStrength);
    drawTintPass(ctx, band, tint, size, CA_MAGENTA, caShift, 0.84 * caStrength);
    ctx.globalAlpha = 1;
  }

  function drawTintPass(ctx, band, tint, size, color, dx, alpha) {
    const tctx = tint.ctx;
    tctx.clearRect(0, 0, size, size);
    tctx.globalCompositeOperation = 'source-over';
    tctx.globalAlpha = 1;
    tctx.drawImage(band.canvas, 0, 0, size, size);
    tctx.globalCompositeOperation = 'source-in';
    tctx.fillStyle = color;
    tctx.fillRect(0, 0, size, size);
    tctx.globalCompositeOperation = 'source-over';

    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = alpha;
    ctx.drawImage(tint.canvas, dx, 0, size, size);
  }

  function maxShift(small) {
    return Math.max(2, Math.round(small * 0.36));
  }

  function renderPortalWalk(state, progress, elapsed, mode) {
    const { ctx, portal, seed, dissolved } = state;
    if (!ctx) return;
    const { size, minX, maxX, minY, maxY, spanX } = portal;
    const p = clamp(progress, 0, 1);

    // Chunky two-scale blocks (~8px/16px at 256px stage, ~10px/20px at 320px stage).
    const small = Math.max(6, Math.round(spanX * 0.056));
    const big = small * 2;
    const baseBand = Math.max(big * 3, Math.round(spanX * 0.38));
    const tick = Math.floor(Math.max(0, elapsed) / Math.max(16, tickMs));
    const phaseSeed = mode === 'out' ? seed : seed + 503;

    let innerX, outerX, slideX, xStart, xEnd;
    if (state.mode !== 'portal') {
      // Sweep the same two-scale cutouts over stationary artwork.
      slideX = 0;
      const edge = Math.round((size + baseBand) * p);
      outerX = mode === 'out' ? edge - baseBand : edge;
      xStart = edge - baseBand;
      xEnd = edge;
    } else if (mode === 'out') {
      const expand = Math.round(big * 1.15 * smoothstep(0.0, 0.16, p));
      innerX = minX + expand;
      outerX = Math.max(2, minX - baseBand);
      const travel = Math.max(Math.round(spanX * 0.9), maxX - outerX - Math.round(big * 1.05));
      slideX = -Math.round(travel * p);
      xStart = outerX;
      xEnd = innerX;
    } else {
      const expand = Math.round(big * 1.15 * (1 - smoothstep(0.84, 1.0, p)));
      innerX = maxX - expand;
      outerX = Math.min(size - 2, maxX + baseBand);
      const travel = Math.max(Math.round(spanX * 0.9), outerX - minX - Math.round(big * 1.25));
      slideX = Math.round(travel * (1 - p));
      xStart = innerX;
      xEnd = outerX;
    }

    const dctx = dissolved.ctx ?? ctx;
    dctx.clearRect(0, 0, size, size);
    dctx.imageSmoothingEnabled = false;
    dctx.globalAlpha = 1;
    dctx.globalCompositeOperation = 'source-over';

    // 1) Render live moving character + two-scale alpha dissolve curtain onto offscreen scratch.
    drawLiveCharacter(dctx, size, slideX, portal);
    const frame = state.frame;
    frame.size = size;
    frame.minY = state.mode === 'portal' ? minY : 0;
    frame.maxY = state.mode === 'portal' ? maxY : size;
    frame.outerX = outerX;
    frame.xStart = xStart;
    frame.xEnd = xEnd;
    frame.small = small;
    frame.big = big;
    frame.mode = mode;
    frame.p = p;
    frame.tick = tick;
    frame.phaseSeed = phaseSeed;
    applyDissolveCurtain(dctx, frame);

    // 2) Composite chromatic aberration along the shattering seam, then crisp dissolved character on top.
    if (dctx !== ctx) {
      ctx.clearRect(0, 0, size, size);
      ctx.imageSmoothingEnabled = false;
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      drawChromaticEdge(ctx, state, frame);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.drawImage(dissolved.canvas, 0, 0, size, size);
    }
  }

  function start({ onTeleport, onReassemble, onComplete, onCancel, mode = 'portal', holdMs = swapHoldMs } = {}) {
    if (active) return false;
    const doc = container.ownerDocument ?? document;
    const width = container.offsetWidth || container.clientWidth || 320;
    const height = container.offsetHeight || container.clientHeight || 320;
    const portal = measurePortalBounds({
      media: getActiveMediaElement(), width, height, doc,
    });
    const canvas = doc.createElement('canvas');
    canvas.className = 'shatter-fx-canvas';
    canvas.width = portal.size;
    canvas.height = portal.size;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) {
      canvas.width = 0;
      return false;
    }
    container.appendChild(canvas);
    container.classList?.add?.('shatter-active');

    const state = {
      canvas,
      ctx,
      portal,
      frame: {
        weights: [],
        mask: mode === 'portal' ? { xy: [], used: 0, tick: -1, phaseSeed: 0, start: 0, end: 0 } : null,
      },
      dissolved: makeScratchCanvas(doc, portal.size),
      band: makeScratchCanvas(doc, portal.size),
      tint: makeScratchCanvas(doc, portal.size),
      seed: Math.floor(random() * 100000) + 1,
      mode,
      phase: mode === 'in-only' ? 'in' : 'out',
      pausedAt: null,
      phaseStart: now(),
      rafId: null,
      cancelled: false,
      teleported: false,
      onTeleport,
      onComplete,
      onCancel,
    };
    active = state;

    renderPortalWalk(state, 0, 0, state.phase);

    function tick(ts = now()) {
      if (state.cancelled || active !== state || state.pausedAt !== null) return;
      const elapsed = Math.max(0, ts - state.phaseStart);

      if (state.phase === 'out') {
        const p = clamp(elapsed / shatterOutMs, 0, 1);
        renderPortalWalk(state, p, elapsed, 'out');
        if (p >= 1) {
          state.phase = 'hold';
          state.phaseStart = ts;
          state.teleported = true;
          if (state.ctx) state.ctx.clearRect(0, 0, state.portal.size, state.portal.size);
          state.onTeleport?.();
          if (mode === 'out-only' && active === state) {
            cleanup(state);
            state.onComplete?.();
            return;
          }
        }
      } else if (state.phase === 'hold') {
        if (elapsed >= holdMs) {
          onReassemble?.();
          if (active !== state) return;
          if (mode === 'dissolve') {
            state.portal = measurePortalBounds({ media: getActiveMediaElement(), width, height, doc });
          }
          state.phase = 'in';
          state.phaseStart = ts;
          renderPortalWalk(state, 0, 0, 'in');
        }
      } else if (state.phase === 'in') {
        const p = clamp(elapsed / reassembleMs, 0, 1);
        renderPortalWalk(state, p, elapsed, 'in');
        if (p >= 1) {
          cleanup(state);
          state.onComplete?.();
          return;
        }
      }

      if (!state.cancelled && active === state) {
        state.rafId = raf(tick);
      }
    }

    state.tick = tick;
    state.rafId = raf(tick);
    return true;
  }

  return {
    start,
    cancel,
    pause() {
      if (!active || active.pausedAt !== null) return;
      active.pausedAt = now();
      cancelRaf(active.rafId);
      active.rafId = null;
    },
    resume() {
      if (!active || active.pausedAt === null) return;
      active.phaseStart += now() - active.pausedAt;
      active.pausedAt = null;
      active.rafId = raf(active.tick);
    },
    isActive: () => Boolean(active),
    getPhase: () => active?.phase ?? null,
    dispose: cancel,
  };
}
