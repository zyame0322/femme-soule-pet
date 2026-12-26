import { createPixelShatterController } from './pixel-shatter.js';

const MAX_SPRITE_PIXELS = 64 * 1024 * 1024; // Across all unique decoded images in a clip.
const MAX_IMAGE_LOADS = 4;

function sizeSpriteCanvas(canvas, { width = 640, height = 360 } = {}) {
  const scale = Math.min(2048 / Math.max(width, height), Math.max(1, 64 / Math.min(width, height)));
  // Ratios beyond 32:1 need transparent padding on the shorter side to keep a 64px buffer.
  canvas.width = Math.max(64, Math.round(width * scale));
  canvas.height = Math.max(64, Math.round(height * scale));
}

function drawPlaceholder(canvas, ctx, stage, caption) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  // Keep the placeholder centered on non-square sprite canvases as well.
  const scale = Math.min(canvas.width, canvas.height) / 320;
  ctx.translate(canvas.width / 2, canvas.height / 2 - 6 * scale);
  if (scale !== 1) ctx.scale(scale, scale);
  const ink = '#201923';
  const pink = '#ffb1ce';
  function disk(x, y, r, fill, border = false) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    if (border) ctx.stroke();
  }
  function plus(x, y, r) {
    ctx.fillStyle = 'white';
    ctx.fillRect(x - r, y - 1.5, 2 * r, 3);
    ctx.fillRect(x - 1.5, y - r, 3, 2 * r);
  }
  ctx.strokeStyle = ink;
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  // Screen left is the character's right. Never mirror these features.
  for (const side of [-1, 1]) {
    ctx.fillStyle = side < 0 ? '#35323b' : '#dddce2';
    ctx.beginPath();
    ctx.moveTo(side * 25, -68);
    ctx.quadraticCurveTo(side * 82, -139, side * 42, -126);
    ctx.quadraticCurveTo(side * 85, -132, side * 66, -77);
    ctx.quadraticCurveTo(side * 60, -59, side * 34, -52);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  disk(0, -45, 63, pink, true);
  for (const side of [-1, 1]) {
    disk(side * 49, -9, 24, pink, true);
    disk(side * 49, 22, 22, pink, true);
  }
  ctx.fillStyle = '#342839';
  ctx.beginPath();
  ctx.moveTo(-33, 3);
  ctx.lineTo(33, 3);
  ctx.lineTo(61, 105);
  ctx.lineTo(-61, 105);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  disk(0, -38, 46, '#ffedeb', true);
  disk(0, 16, 8, '#d1d5df', true);
  disk(2, 13, 2.5, '#fff');
  ctx.fillStyle = pink;
  ctx.beginPath();
  ctx.moveTo(-51, -47);
  ctx.quadraticCurveTo(-39, -140, 52, -65);
  ctx.quadraticCurveTo(47, -47, 12, -60);
  ctx.quadraticCurveTo(-14, -52, -51, -47);
  ctx.fill();
  ctx.fillStyle = 'white';
  ctx.beginPath();
  ctx.moveTo(-8, -104);
  ctx.quadraticCurveTo(-12, -68, 0, -57);
  ctx.quadraticCurveTo(-2, -82, 8, -104);
  ctx.fill();
  disk(-20, -37, 12, '#070509');
  plus(-20, -37, 7);
  disk(20, -37, 12, 'white', true);
  disk(20, -37, 7, '#f12483');
  disk(22, -40, 2, 'white');
  ctx.fillStyle = 'black';
  ctx.beginPath();
  ctx.arc(0, -18, 6, 0, Math.PI);
  ctx.fill();
  plus(0, 47, 11);
  ctx.textAlign = 'center';
  ctx.font = 'bold 12px sans-serif';
  ctx.fillStyle = '#ffd9ec';
  ctx.fillText(`梵·醺儿 [${stage}]`, 0, 84);
  ctx.font = '12px sans-serif';
  ctx.fillStyle = '#f6d197';
  ctx.strokeStyle = ink;
  ctx.strokeText(caption, 0, 127, 290);
  ctx.fillText(caption, 0, 127, 290);
  ctx.restore();
}

export function createPetRenderer({
  container, resolvedAssetUrls = {}, packManifest, fallbackPack = false, onMediaChanged, loadTimeoutMs = 8000,
  now = () => performance.now(),
  createImage = () => new Image(),
  raf = callback => requestAnimationFrame(callback),
  cancelRaf = id => globalThis.cancelAnimationFrame?.(id),
}) {
  const requested = packManifest?.rendererType;
  const type = ['sprite-sheet', 'live2d'].includes(requested) ? requested : 'webm-alpha';
  const sprites = type === 'sprite-sheet';
  const preview = fallbackPack ? '角色包不可用 · 请检查 pet.activePack'
    : type === 'live2d' ? 'Live2D · M2 尚未接入' : '';
  const canvas = document.createElement('canvas');
  if (sprites) sizeSpriteCanvas(canvas, packManifest.canvas);
  else canvas.width = canvas.height = 320;
  // Complete all canvas initialization before allocating video slots or touching the stage.
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法初始化角色画布');
  let caption = preview || (sprites ? '等待 SpriteSheet 素材' : '等待透明 WebM 素材');
  let stageLabel = 'A';
  drawPlaceholder(canvas, ctx, stageLabel, caption);
  const slots = preview || sprites ? [] : [document.createElement('video'), document.createElement('video')];
  // 无可用资源的旧包保留双槽和画布，不额外挂载视频节点。
  const overlayVideo = slots.length && Object.keys(resolvedAssetUrls).length ? document.createElement('video') : null;
  const propWrap = overlayVideo && document.createElement('div');
  const propVideo = propWrap && document.createElement('video');
  const propPuffVideo = propWrap && document.createElement('video');
  const videos = overlayVideo ? [...slots, overlayVideo, propVideo, propPuffVideo] : slots;
  const nodes = [...slots, canvas];
  if (overlayVideo) {
    overlayVideo.className = 'vfx-overlay';
    overlayVideo.style.display = 'none';
    propWrap.className = 'side-prop-wrap side-right';
    propPuffVideo.className = 'prop-puff';
    propWrap.replaceChildren(propVideo, propPuffVideo);
    nodes.push(overlayVideo, propWrap);
  }
  for (const video of videos) {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.style.opacity = '0';
  }
  container.replaceChildren(...nodes);

  let requestId = 0;
  let activeSlot = null;
  let activeReqId = 0;
  let activeEnded = false;
  let visibleSlot = null;
  let loadingSlot = null;
  let loadingReqId = 0;
  let pendingReveal = null;
  let onStarted = null;
  let preloadRafId = null;
  let playAttempt = 0;
  let paused = false;
  let disposed = false;
  let sprite = null;
  let showingSprite = false;

  // 主画面和覆盖层各自计时，暂停时只保留当前任务的剩余时长。
  function createTimer() {
    let timer = null;
    function clear() {
      if (timer) clearTimeout(timer.id);
      timer = null;
    }
    function schedule(ms, callback) {
      clear();
      const task = { ms, callback, id: null };
      timer = task;
      if (paused) return;
      task.deadline = now() + ms;
      task.id = setTimeout(() => {
        if (timer !== task || disposed || paused) return;
        timer = null;
        callback();
      }, ms);
    }
    return {
      clear, schedule,
      pause() { if (timer) schedule(Math.max(0, timer.deadline - now()), timer.callback); },
      resume() { if (timer) schedule(timer.ms, timer.callback); },
    };
  }
  const mainTimer = createTimer();
  const { clear: clearTimer, schedule } = mainTimer;

  function clearCallbacks(video) {
    video.onended = video.onerror = video.oncanplay = null;
  }

  function startActive() {
    if (paused || !activeSlot || activeReqId !== requestId || activeEnded) return;
    const video = activeSlot;
    // The decoder may have reached EOF before its queued ended event runs.
    if (video.ended) {
      video.onended?.();
      return;
    }
    const attempt = ++playAttempt;
    video.play().then(() => {
      if (attempt === playAttempt && !paused && activeReqId === requestId) onStarted?.();
    }, () => {
      if (attempt !== playAttempt || paused || disposed || activeEnded || activeReqId !== requestId) return;
      video.onerror?.();
    });
  }

  function assetUrl(file) {
    return file && Object.hasOwn(resolvedAssetUrls, file) && resolvedAssetUrls[file];
  }

  function createPuffChannel(overlayVideo) {
    const overlayTimer = createTimer();
    let overlayReqId = 0;
    let overlayAttempt = 0;
    let resumeOverlay = null;

    function resetOverlay(replacing = false) {
      ++overlayReqId;
      overlayTimer.clear();
      resumeOverlay = null;
      clearCallbacks(overlayVideo);
      overlayVideo.pause();
      overlayVideo.style.opacity = '0';
      overlayVideo.style.display = 'none';
      if (!replacing) detachSource(overlayVideo);
    }

    function playOverlay(file, { peakMs = 245, onPeak, onEnded } = {}) {
      const url = assetUrl(file);
      if (overlayVideo && !disposed) resetOverlay(Boolean(url));
      if (!overlayVideo || disposed || !url) {
        onPeak?.();
        onEnded?.();
        return false;
      }
      const reqId = overlayReqId;
      const current = () => !disposed && reqId === overlayReqId;
      let peaked = false;
      function peak() {
        if (!current() || peaked) return;
        peaked = true;
        onPeak?.();
      }
      function finish() {
        if (!current()) return;
        if (paused) {
          clearCallbacks(overlayVideo);
          resumeOverlay = null;
          overlayTimer.schedule(0, finish);
          return;
        }
        peak();
        if (!current()) return;
        resetOverlay();
        onEnded?.();
      }
      function startOverlay() {
        if (overlayVideo.ended) return finish();
        const attempt = ++overlayAttempt;
        overlayVideo.style.display = '';
        overlayVideo.style.opacity = '1';
        try {
          overlayVideo.play()?.catch(() => {
            if (attempt === overlayAttempt && !paused) finish();
          });
        } catch {
          finish();
        }
      }

      overlayVideo.loop = false;
      overlayVideo.onended = overlayVideo.onerror = finish;
      overlayVideo.oncanplay = () => {
        if (!current() || !overlayVideo.oncanplay) return;
        overlayVideo.oncanplay = null;
        resumeOverlay = startOverlay;
        overlayTimer.schedule(peakMs, peak);
        if (!paused) startOverlay();
      };
      overlayTimer.schedule(Math.min(loadTimeoutMs, 2000), finish);
      overlayVideo.src = url;
      overlayVideo.load();
      return true;
    }

    return {
      play: playOverlay, reset: () => resetOverlay(),
      pause() { ++overlayAttempt; overlayTimer.pause(); },
      resume() { overlayTimer.resume(); resumeOverlay?.(); },
      dispose() { overlayTimer.clear(); resumeOverlay = null; },
    };
  }

  const mainPuff = createPuffChannel(overlayVideo);
  const sidePuff = createPuffChannel(propPuffVideo);
  const propTimer = createTimer();
  const propShatter = propWrap && createPixelShatterController({
    container: propWrap, getActiveMediaElement: () => propVideo, raf, cancelRaf, now,
    shatterOutMs: 420, reassembleMs: 420,
  });
  let prop = null;
  let propAttempt = 0;

  let prealignHold = null;
  let edgeSlideTimer = null;
  let edgeOffset;

  function setEdgeOffset(value) {
    if (edgeOffset === value) return;
    edgeOffset = value;
    for (const slot of slots) slot.style?.setProperty?.('--edge-slide-x', value);
  }

  function clearEdgeSlide() {
    if (edgeSlideTimer === null && edgeOffset === '0%') return;
    if (edgeSlideTimer !== null) {
      clearTimeout(edgeSlideTimer);
      edgeSlideTimer = null;
    }
    container.classList?.remove('edge-slide-in', 'edge-slide-out');
    setEdgeOffset('0%');
  }

  function armEdgeSlideIn(side, delayMs = 520) {
    clearEdgeSlide();
    if (disposed || (side !== 'left' && side !== 'right')) return;
    const hiddenX = side === 'left' ? '-100%' : '100%';
    setEdgeOffset(hiddenX);
    edgeSlideTimer = setTimeout(() => {
      edgeSlideTimer = null;
      if (disposed) return;
      container.classList?.add('edge-slide-in');
      void container.offsetWidth;
      setEdgeOffset('0%');
      edgeSlideTimer = setTimeout(() => {
        edgeSlideTimer = null;
        container.classList?.remove('edge-slide-in');
      }, 450);
    }, delayMs);
  }

  function playEdgeRetreat(side) {
    clearEdgeSlide();
    if (disposed || (side !== 'left' && side !== 'right')) return;
    const hiddenX = side === 'left' ? '-100%' : '100%';
    container.classList?.add('edge-slide-out');
    void container.offsetWidth;
    setEdgeOffset(hiddenX);
  }

  function clearPrealignHold() {
    if (!prealignHold) return;
    if (prealignHold.x) prealignHold.slot?.style?.setProperty?.('--prealign-x', '0px');
    if (prealignHold.y) prealignHold.slot?.style?.setProperty?.('--prealign-y', '0px');
    prealignHold = null;
  }

  function beginPrealignHold() {
    clearPrealignHold();
    const slot = visibleSlot || activeSlot;
    if (!slot || disposed) return;
    prealignHold = { slot, x: 0, y: 0 };
  }

  function compensatePrealignShift(dx, dy) {
    if (!prealignHold || (!dx && !dy)) return;
    prealignHold.x -= dx;
    prealignHold.y -= dy;
    if (dx) prealignHold.slot?.style?.setProperty?.('--prealign-x', prealignHold.x + 'px');
    if (dy) prealignHold.slot?.style?.setProperty?.('--prealign-y', prealignHold.y + 'px');
  }

  // Removing src alone can leave the decoder and decoded frames alive.
  function detachSource(video) {
    if (!(video.hasAttribute?.('src') ?? video.src)) return;
    video.removeAttribute('src');
    video.load();
  }

  function releaseVideo(video) {
    clearCallbacks(video);
    video.pause();
    video.style.opacity = '0';
    detachSource(video);
  }

  function clearProp() {
    if (!prop) return;
    prop = null;
    ++propAttempt;
    propTimer.clear();
    propShatter.cancel();
    sidePuff.reset();
    releaseVideo(propVideo);
  }

  function hideSideProp({ puffFile, transition, immediate = false, onEnded } = {}) {
    const task = prop;
    if (!task) return false;
    function finish() {
      if (prop !== task) return;
      clearProp();
      task.onEnded?.();
      if (onEnded !== task.onEnded) onEnded?.();
    }
    if (immediate || !task.visible) {
      finish();
      return true;
    }
    if (task.hiding) return false;
    task.hiding = true;
    ++propAttempt;
    clearCallbacks(propVideo);
    propVideo.pause();
    propShatter.cancel();
    sidePuff.reset();
    if ((transition ?? task.transition) === 'shatter'
        && propShatter.start({ mode: 'out-only', onComplete: finish })) return true;
    sidePuff.play(puffFile ?? task.puffFile, {
      onPeak: () => releaseVideo(propVideo),
      onEnded: finish,
    });
    return true;
  }

  function playProp() {
    if (!prop?.visible || prop.hiding || paused) return;
    const attempt = ++propAttempt;
    propVideo.play()?.catch(() => {
      if (attempt === propAttempt && !paused) propVideo.onerror?.();
    });
  }

  function showSideProp({ file, puffFile, side = 'right', transition = 'puff', loops = 3, onEnded } = {}) {
    const url = assetUrl(file);
    if (!propWrap || !url || paused || disposed) return false;
    clearProp();
    const task = { puffFile, transition, onEnded, visible: false, hiding: false };
    prop = task;
    propWrap.className = 'side-prop-wrap ' + (side === 'left' ? 'side-left' : 'side-right');
    let remaining = Number.isFinite(loops) ? Math.max(1, Math.round(loops)) : 3;
    propVideo.loop = false;
    propVideo.onended = () => {
      if (prop !== task || task.hiding) return;
      if (--remaining <= 0) return hideSideProp();
      propVideo.currentTime = 0;
      playProp();
    };
    propVideo.onerror = () => {
      if (prop === task) hideSideProp({ immediate: true });
    };
    function reveal() {
      if (prop !== task || task.visible) return;
      task.visible = true;
      propVideo.style.opacity = '1';
      playProp();
    }
    function enter() {
      if (prop !== task || !propVideo.oncanplay) return;
      propTimer.clear();
      if (paused) return propTimer.schedule(0, enter);
      propVideo.oncanplay = null;
      if (transition === 'shatter' && propShatter.start({ mode: 'in-only' })) reveal();
      else sidePuff.play(puffFile, { onPeak: reveal });
    }
    propVideo.oncanplay = enter;
    propTimer.schedule(loadTimeoutMs, propVideo.onerror);
    propVideo.src = url;
    propVideo.load();
    return true;
  }

  // Decode the standby slot under cover so the peak can swap it synchronously.
  // Only an unplayed standby is reusable. A previously played slot may be at EOF.
  let preparedSlot = null;
  let preparedFile = null;
  let preparedUrl = null;
  function forgetStandby() {
    preparedSlot = preparedFile = preparedUrl = null;
  }

  function cancelPreloadRaf() {
    if (preloadRafId !== null) cancelRaf(preloadRafId);
    preloadRafId = null;
  }

  function cancelPendingReveal(keepPrevVisible = false) {
    if (!pendingReveal) return;
    const rev = pendingReveal;
    pendingReveal = null;
    if (rev.vfcId !== null && typeof rev.next.cancelVideoFrameCallback === 'function') {
      try { rev.next.cancelVideoFrameCallback(rev.vfcId); } catch {}
    }
    if (rev.timerId !== null) clearTimeout(rev.timerId);
    if (keepPrevVisible) {
      rev.next.pause();
      rev.next.style.opacity = '0';
      visibleSlot = rev.prev;
    }
  }

  function schedulePreload(file, reqId, prev) {
    cancelPreloadRaf();
    if (disposed || reqId !== requestId) return;
    // Preserve the extra paint after a compositor hand-off. A synchronous
    // onPresented or a later explicit prepare may already own the hidden slot.
    function settle() {
      // play() clears the old prediction. A still valid standby here was
      // explicitly requested later, possibly by onPresented itself.
      if (preparedSlot && !preparedSlot.error && preparedUrl === assetUrl(preparedFile)) return;
      if (file && assetUrl(file)) prepare(file);
      else if (prev && prev !== preparedSlot && prev !== loadingSlot && prev !== visibleSlot) detachSource(prev);
    }
    if (typeof activeSlot?.requestVideoFrameCallback !== 'function') return settle();
    const id = raf(() => {
      if (id !== preloadRafId || disposed || reqId !== requestId) return;
      preloadRafId = null;
      settle();
    });
    preloadRafId = id;
  }

  function prepare(file) {
    const url = assetUrl(file);
    if (!url || disposed || !slots.length) return;
    if (preparedSlot && file === preparedFile && url === preparedUrl && !preparedSlot.error) return;
    const first = slots[0];
    const slot = first === activeSlot || first === loadingSlot || first === visibleSlot ? slots[1] : first;
    if (slot === activeSlot || slot === loadingSlot || slot === visibleSlot) return;
    clearCallbacks(slot);
    // Slots start transparent. The flip, cancellation and fallback paths
    // all leave an unused slot transparent. Only its first use needs a layer.
    if (slot.style.zIndex !== '1') slot.style.zIndex = '1';
    slot.src = url;
    slot.load();
    preparedSlot = slot;
    preparedFile = file;
    preparedUrl = url;
  }

  function cancelSprite() {
    sprite?.cancel();
    sprite = null;
  }

  function playSprite({ file, clip, loop, current, finish, fallback, onPresented }) {
    const sequence = Array.isArray(clip?.frames);
    const urls = (sequence ? clip.frames : [clip?.file || file]).map(assetUrl);
    if (!urls.length || urls.some(url => !url)) return fallback();
    const cols = sequence ? 1 : clip?.cols ?? 1;
    const rows = sequence ? 1 : clip?.rows ?? 1;
    const count = sequence ? urls.length : clip?.frames || cols * rows;
    const fps = clip?.fps || 10;
    const uniqueUrls = [...new Set(urls)];
    const images = new Map();
    let pending = uniqueUrls.length;
    let nextImage = 0;
    let decodedPixels = 0;
    let started = false;
    let frame = 0;
    let progress = 0;
    let lastTime;
    let rafId = null;

    function draw() {
      const image = images.get(urls[sequence ? frame : 0]);
      try {
        const sw = (image.naturalWidth ?? image.width) / cols;
        const sh = (image.naturalHeight ?? image.height) / rows;
        if (!Number.isInteger(sw) || !Number.isInteger(sh) || sw <= 0 || sh <= 0) return fallback();
        // Keep the same normalized ground line in the source and destination.
        const fitWidth = sw * canvas.height >= sh * canvas.width;
        const dw = fitWidth ? canvas.width : sw * canvas.height / sh;
        const dh = fitWidth ? sh * canvas.width / sw : canvas.height;
        const x = (canvas.width - dw) / 2;
        const y = (canvas.height - dh) * (packManifest.canvas?.groundYRatio ?? 0.5);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (sequence) {
          ctx.drawImage(image, x, y, dw, dh);
        } else {
          ctx.drawImage(image, (frame % cols) * sw, Math.floor(frame / cols) * sh, sw, sh, x, y, dw, dh);
        }
      } catch {
        return fallback();
      }
      showingSprite = true;
      return true;
    }

    function accumulate(time) {
      const dt = Math.max(0, Math.min(0.1, (time - lastTime) / 1000));
      lastTime = Math.max(time, lastTime);
      progress += dt * fps;
    }

    function queueFrame() {
      if (paused || !current() || rafId !== null || (loop && count === 1)) return;
      const id = raf((time = now()) => {
        if (!current() || paused || id !== rafId) return;
        rafId = null;
        accumulate(time);
        const steps = Math.floor(progress + 1e-9);
        if (steps) {
          progress = Math.max(0, progress - steps);
          const done = !loop && frame + steps >= count;
          const next = done ? count - 1 : (frame + steps) % count;
          if (frame !== next) {
            frame = next;
            if (!draw()) return;
          }
          if (done) {
            sprite = null;
            finish();
            return;
          }
        }
        queueFrame();
      });
      rafId = id;
    }

    function start() {
      if (pending || paused || !current()) return;
      lastTime = now();
      if (!started) {
        started = true;
        if (!draw()) return;
        onPresented?.();
        onMediaChanged?.();
      }
      queueFrame();
    }

    function stop() {
      if (rafId !== null) cancelRaf(rafId);
      rafId = null;
    }

    sprite = {
      pause() {
        if (started) accumulate(now());
        stop();
      },
      resume: start,
      cancel() {
        stop();
        for (const image of images.values()) image.onload = image.onerror = null;
      },
    };

    function loadNext() {
      if (!current() || nextImage >= uniqueUrls.length) return;
      const url = uniqueUrls[nextImage++];
      try {
        const image = createImage();
        if (!image) return fallback();
        images.set(url, image);
        image.onload = () => {
          if (!current() || !image.onload) return;
          image.onload = image.onerror = null;
          const width = image.naturalWidth ?? image.width;
          const height = image.naturalHeight ?? image.height;
          if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return fallback();
          decodedPixels += width * height;
          if (decodedPixels > MAX_SPRITE_PIXELS) return fallback();
          if (--pending === 0) {
            clearTimer();
            start();
          } else loadNext();
        };
        image.onerror = () => {
          if (current() && image.onerror) fallback();
        };
        image.src = url;
      } catch {
        return fallback();
      }
    }
    schedule(loadTimeoutMs, fallback);
    for (let i = 0; i < MAX_IMAGE_LOADS; i++) loadNext();
  }

  function play({ file, clip, loop = sprites ? clip?.loop ?? true : true, stage = 'A', label = '', onEnded, preload, onPresented }) {
    if (disposed) return;
    const reqId = ++requestId;
    onStarted = null;
    clearTimer();
    cancelSprite();
    cancelPreloadRaf();
    cancelPendingReveal(true);
    clearEdgeSlide();
    stageLabel = stage;
    // Keep the last decoded frame visible while its replacement is loading.
    if (activeSlot) {
      clearCallbacks(activeSlot);
      activeSlot.pause();
    }
    if (loadingSlot) {
      clearCallbacks(loadingSlot);
      loadingSlot.pause();
    }
    loadingSlot = null;
    loadingReqId = 0;
    let finished = false;
    let failed = false;
    const current = () => !disposed && reqId === requestId && !finished;

    function finish() {
      if (!current() || loop) return;
      if (paused) {
        schedule(0, finish);
        return;
      }
      finished = true;
      onEnded?.();
    }

    function fallback() {
      if (!current() || failed || (activeReqId === reqId && activeEnded)) return;
      failed = true;
      onStarted = null;
      clearTimer();
      cancelSprite();
      cancelPreloadRaf();
      cancelPendingReveal(false);
      showingSprite = false;
      forgetStandby();
      for (const slot of slots) {
        releaseVideo(slot);
        slot.style.zIndex = '1';
      }
      activeSlot = visibleSlot = loadingSlot = null;
      activeReqId = loadingReqId = 0;
      caption = preview || `缺少或无法播放 ${sprites ? 'SpriteSheet' : 'WebM'} · ${label || '占位'}`;
      if (!sprites && !canvas.width) canvas.width = 320;
      canvas.style.display = 'block';
      drawPlaceholder(canvas, ctx, stageLabel, caption);
      if (!loop && onEnded) schedule(1200, finish);
      onMediaChanged?.();
    }

    if (sprites && !preview) {
      return playSprite({ file, clip, loop, current: () => current() && !failed, finish, fallback, onPresented });
    }

    const url = assetUrl(file);
    const keepSlot = visibleSlot || activeSlot;
    const next = slots[0] === keepSlot ? slots[1] : slots[0];
    const buffered = preparedSlot === next && preparedFile === file && preparedUrl === url;
    // Before first presentation, prepare may run while the other slot is
    // loading. Superseding that request must not strand a second decoder.
    if (preparedSlot && preparedSlot !== next && !keepSlot) detachSource(preparedSlot);
    forgetStandby();
    if (!next || !url) return fallback();

    loadingSlot = next;
    loadingReqId = reqId;
    if (next.loop !== Boolean(loop)) next.loop = Boolean(loop);
    next.onerror = fallback;
    next.onended = loop ? null : () => {
      if (!current() || activeReqId !== reqId || activeSlot !== next || activeEnded) return;
      activeEnded = true;
      finish();
    };
    next.oncanplay = () => {
      if (!current() || loadingReqId !== reqId || loadingSlot !== next) return;
      clearTimer();
      next.oncanplay = null;
      const prev = visibleSlot && visibleSlot !== next ? visibleSlot
        : (activeSlot && activeSlot !== next ? activeSlot : null);
      activeSlot = next;
      activeReqId = reqId;
      activeEnded = false;
      loadingSlot = null;
      loadingReqId = 0;
      if (canvas.width) {
        canvas.style.display = 'none';
        // Placeholder only. Recreate the backing bitmap on a real fallback.
        canvas.width = 0;
      }

      // play() and the compositor can finish in either order. A rejected
      // play, a superseded slot or a paused reveal is not a presentation.
      let playing = false;
      function confirmPresentation() {
        if (!playing || paused || !current() || failed || visibleSlot !== next || !onStarted) return;
        onStarted = null;
        onPresented?.();
      }
      if (onPresented) onStarted = () => { playing = true; confirmPresentation(); };

      function commitReveal(skipPreload = false) {
        if (pendingReveal?.reqId === reqId) cancelPendingReveal(false);
        if (disposed || requestId !== reqId || activeReqId !== reqId || activeSlot !== next || visibleSlot === next) return;
        clearPrealignHold();
        next.style.zIndex = '2';
        next.style.opacity = '1';
        if (prev) {
          prev.style.opacity = '0';
          prev.style.zIndex = '1';
        }
        visibleSlot = next;
        confirmPresentation();
        if (!skipPreload && !paused && (prev || preload) && current()) schedulePreload(preload, reqId, prev);
      }

      if (prev && !paused && typeof next.requestVideoFrameCallback === 'function') {
        // Keep prev solidly visible on top while next decodes & uploads Frame 0 to Chromium's GPU compositor.
        // opacity 0.001 stays non-zero (avoids decode culling) yet rounds to 0 alpha in 8-bit compositing.
        // A committed foreground slot stays at opacity 1 on layer 2 until
        // commitReveal. Even an interrupted upload leaves that slot alone.
        if (next.style.zIndex !== '1') next.style.zIndex = '1';
        next.style.opacity = '0.001';
        const rev = { next, prev, reqId, vfcId: null, timerId: null, commit: commitReveal };
        pendingReveal = rev;
        rev.vfcId = next.requestVideoFrameCallback(() => {
          rev.vfcId = null;
          commitReveal();
        });
        rev.timerId = setTimeout(() => {
          rev.timerId = null;
          commitReveal();
        }, 150);
        startActive();
      } else {
        commitReveal();
        startActive();
      }
      onMediaChanged?.();
    };
    if (buffered && !next.error) {
      if (next.readyState >= 2) next.oncanplay();
      else schedule(loadTimeoutMs, fallback);
      return;
    }
    schedule(loadTimeoutMs, fallback);
    next.src = url;
    next.load();
  }

  function finishCurrentLoop(callback) {
    if (disposed || sprites || !activeSlot || activeReqId !== requestId || !activeSlot.loop || activeEnded) {
      return false;
    }
    const reqId = activeReqId;
    const slot = activeSlot;
    let done = false;
    function fire() {
      if (done || disposed || reqId !== requestId || activeReqId !== reqId || activeSlot !== slot) return;
      if (paused) {
        schedule(0, fire);
        return;
      }
      done = true;
      activeEnded = true;
      callback?.();
    }
    slot.loop = false;
    slot.onended = () => {
      if (done || disposed || reqId !== requestId || activeReqId !== reqId || activeSlot !== slot) return;
      fire();
    };
    if (slot.ended) fire();
    return true;
  }

  function pause() {
    if (disposed || paused) return;
    paused = true;
    ++playAttempt;
    ++propAttempt;
    cancelPreloadRaf();
    if (pendingReveal) pendingReveal.commit(true);
    sprite?.pause();
    videos.forEach(video => video.pause());
    mainTimer.pause();
    mainPuff.pause();
    sidePuff.pause();
    propTimer.pause();
    propShatter?.pause();
  }

  function resume() {
    if (disposed || !paused) return;
    paused = false;
    mainTimer.resume();
    mainPuff.resume();
    sidePuff.resume();
    propTimer.resume();
    propShatter?.resume();
    playProp();
    if (sprite) return sprite.resume();
    if (loadingSlot && loadingReqId === requestId) {
      // load() is still pending. Reissuing it would discard buffered data.
      if (loadingSlot.readyState >= 3) loadingSlot.oncanplay?.();
      return;
    }
    startActive();
    // A pause can cancel the extra paint that retired the previous decoder.
    // Give the visible frame a paint after resume too, never evict a standby.
    if (activeSlot && activeSlot === visibleSlot && activeReqId === requestId && !preparedSlot) {
      const hidden = slots[0] === activeSlot ? slots[1] : slots[0];
      if (hidden.hasAttribute?.('src') ?? hidden.src) schedulePreload(null, requestId, hidden);
    }
  }

  function setStageLabel(stage) {
    if (disposed) return;
    stageLabel = stage;
    if (!activeSlot && !showingSprite) drawPlaceholder(canvas, ctx, stageLabel, caption);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    requestId++;
    onStarted = null;
    forgetStandby();
    clearTimer();
    cancelPreloadRaf();
    cancelPendingReveal(false);
    clearPrealignHold();
    clearEdgeSlide();
    mainPuff.dispose();
    sidePuff.dispose();
    propTimer.clear();
    propShatter?.dispose();
    prop = null;
    cancelSprite();
    activeSlot = visibleSlot = loadingSlot = null;
    for (const video of videos) {
      clearCallbacks(video);
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    // The stage may already hold the next pack, or our nodes may have moved there.
    for (const node of nodes) node.remove();
    if (canvas.width) canvas.width = 0;
  }

  return {
    type, play, reportsPresentation: true, prepare, finishCurrentLoop, playOverlay: mainPuff.play,
    cancelOverlay: overlayVideo ? mainPuff.reset : undefined,
    beginPrealignHold, clearPrealignHold, compensatePrealignShift,
    armEdgeSlideIn, playEdgeRetreat, clearEdgeSlide,
    showSideProp, hideSideProp, pause, resume, dispose, setStageLabel,
    hasAsset: file => Boolean(assetUrl(file)),
    canShatter: file => Boolean(activeSlot && assetUrl(file)),
    isMediaReady: () => (sprites ? Boolean(showingSprite) : Boolean(activeSlot && activeReqId === requestId && !loadingSlot && !pendingReveal)),
    getActiveMediaElement: () => activeSlot || canvas,
    setLookTarget() {},
  };
}
