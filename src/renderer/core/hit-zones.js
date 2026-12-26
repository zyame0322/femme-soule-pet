const defaultZones = {
  horns: { x: [0.35, 0.65], y: [0.06, 0.22] },
  head:  { x: [0.34, 0.66], y: [0.18, 0.42] },
  face:  { x: [0.40, 0.60], y: [0.26, 0.46] },
  body:  { x: [0.32, 0.68], y: [0.46, 0.88] },
  tail:  { x: [0.64, 0.88], y: [0.62, 0.95] },
};

// CSS object-fit: contain, object-position: center.
export function computeContainRect(containerW, containerH, mediaW, mediaH) {
  if (!Number.isFinite(containerW) || containerW <= 0 || !Number.isFinite(containerH) || containerH <= 0
      || !Number.isFinite(mediaW) || mediaW <= 0 || !Number.isFinite(mediaH) || mediaH <= 0) {
    return { ox: 0, oy: 0, rw: 0, rh: 0 };
  }
  const scale = Math.min(containerW / mediaW, containerH / mediaH);
  const rw = mediaW * scale;
  const rh = mediaH * scale;
  return { ox: (containerW - rw) / 2, oy: (containerH - rh) / 2, rw, rh };
}

function originOffset(value, size) {
  if (value === 'center') return size / 2;
  if (value === 'right' || value === 'bottom') return size;
  if (typeof value === 'string' && value.endsWith('%')) return parseFloat(value) * size / 100;
  return parseFloat(value) || 0;
}

/** Return stage-local coordinates, using the layout rect before CSS transforms.
 *  transformOrigin may be a computed CSS string, [x, y], or { x, y }.
 */
export function invertStageTransform(clientX, clientY, stageRect, matrix) {
  return inversePointAt(clientX, clientY, stageRect, projection(stageRect, matrix), {});
}

function projection(stageRect, matrix, previous, sameOrigin = false) {
  const { a = 1, b = 0, c = 0, d = 1, e = 0, f = 0 } = matrix ?? {};
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const out = previous ?? {};
  out.a = a;
  out.b = b;
  out.c = c;
  out.d = d;
  out.e = e;
  out.f = f;
  out.det = det;
  if (!previous || !sameOrigin) {
    const origin = stageRect.transformOrigin ?? matrix?.transformOrigin ?? {};
    const offsets = typeof origin === 'string' ? origin.trim().split(/\s+/) : origin;
    out.ox = originOffset(offsets.x ?? offsets[0] ?? stageRect.originX, stageRect.width);
    out.oy = originOffset(offsets.y ?? offsets[1] ?? stageRect.originY
      ?? (offsets[0] === 'center' ? 'center' : 0), stageRect.height);
  }
  return out;
}

const identity = projection({}, null);
function inversePointAt(clientX, clientY, stageRect, transform, out) {
  if (!transform) return null;
  const { a, b, c, d, e, f, det, ox, oy } = transform;
  const dx = clientX - (stageRect.left ?? stageRect.x ?? 0) - ox - e;
  const dy = clientY - (stageRect.top ?? stageRect.y ?? 0) - oy - f;
  out.x = ox + (d * dx - c * dy) / det;
  out.y = oy + (a * dy - b * dx) / det;
  return out;
}

export function mapClientToMediaPoint({
  clientX, clientY, stageRect, mediaW, mediaH,
  inversePoint = invertStageTransform(clientX, clientY, stageRect),
}) {
  const containRect = computeContainRect(stageRect.width, stageRect.height, mediaW, mediaH);
  const point = typeof inversePoint === 'function' ? inversePoint(clientX, clientY, stageRect) : inversePoint;
  return projectMediaPoint(point, containRect, mediaW, mediaH, {});
}

function projectMediaPoint(point, containRect, mediaW, mediaH, out) {
  const { ox, oy, rw, rh } = containRect;
  const nx = (point?.x - ox) / rw;
  const ny = (point?.y - oy) / rh;
  const inside = nx >= 0 && nx < 1 && ny >= 0 && ny < 1;
  out.inside = inside;
  out.nx = inside ? nx : null;
  out.ny = inside ? ny : null;
  out.srcX = inside ? Math.floor(nx * mediaW) : null;
  out.srcY = inside ? Math.floor(ny * mediaH) : null;
  out.containRect = containRect;
  return out;
}

const zoneOrder = ['horns', 'face', 'ears', 'head', 'tail', 'body'];
function contains(zone, nx, ny) {
  return nx >= zone?.x?.[0] && nx <= zone.x[1] && ny >= zone.y?.[0] && ny <= zone.y[1];
}

export function detectZoneFromNormalized(nx, ny, zones = defaultZones) {
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx >= 1 || ny < 0 || ny >= 1) return null;
  // Prefer specific, overlapping zones (e.g. face before head).
  for (const name of zoneOrder) {
    const zone = zones?.[name];
    if (Array.isArray(zone)) {
      for (const rect of zone) if (contains(rect, nx, ny)) return name;
    } else if (contains(zone, nx, ny)) return name;
  }
  return 'body';
}

export function createHitZones({ stageWrap, renderer, packManifest }) {
  const view = stageWrap.ownerDocument?.defaultView ?? globalThis;
  const sampleCanvas = (stageWrap.ownerDocument ?? document).createElement('canvas');
  sampleCanvas.width = sampleCanvas.height = 1;
  const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  // Only cache the projection, never the position, the video or its pixels.
  // All offsets are read again, including parent scrolling and border widths.
  const layout = { left: 0, top: 0, width: 0, height: 0, transformOrigin: '' };
  const local = { x: 0, y: 0 }, point = {};
  let lastTransform, transform, fit, fitWidth, fitHeight, fitMediaW, fitMediaH;

  function locate(clientX, clientY) {
    const media = renderer.getActiveMediaElement();
    if (!media) return null;
    const mediaW = media.videoWidth ?? media.width;
    const mediaH = media.videoHeight ?? media.height;
    if (!mediaW || !mediaH) return null;

    // getBoundingClientRect on the rotated/translated stage is an expanded
    // bounding box. Read the untransformed layout from its positioned parent.
    const style = view.getComputedStyle?.(stageWrap);
    const parent = stageWrap.offsetParent;
    let stageRect, current;
    const css = parent && style?.transform;
    if (css && css !== 'none') {
      const rect = parent.getBoundingClientRect();
      layout.left = rect.left + parent.clientLeft + stageWrap.offsetLeft - parent.scrollLeft;
      layout.top = rect.top + parent.clientTop + stageWrap.offsetTop - parent.scrollTop;
      const width = stageWrap.offsetWidth, height = stageWrap.offsetHeight, origin = style.transformOrigin;
      const sameOrigin = typeof origin === 'string' && origin === layout.transformOrigin
        && width === layout.width && height === layout.height;
      if (css !== lastTransform || !sameOrigin) {
        layout.width = width;
        layout.height = height;
        layout.transformOrigin = origin;
        transform = projection(layout, new view.DOMMatrix(css), transform, sameOrigin);
        lastTransform = css;
      }
      current = transform;
      stageRect = layout;
    } else {
      stageRect = stageWrap.getBoundingClientRect();
      current = stageRect.transformOrigin == null && stageRect.originX == null && stageRect.originY == null
        ? identity : projection(stageRect, null);
    }
    if (!inversePointAt(clientX, clientY, stageRect, current, local)) return null;
    if (!fit || fitWidth !== stageRect.width || fitHeight !== stageRect.height
        || fitMediaW !== mediaW || fitMediaH !== mediaH) {
      fitWidth = stageRect.width;
      fitHeight = stageRect.height;
      fitMediaW = mediaW;
      fitMediaH = mediaH;
      fit = computeContainRect(fitWidth, fitHeight, mediaW, mediaH);
    }
    projectMediaPoint(local, fit, mediaW, mediaH, point);
    return point.inside ? media : null;
  }

  function isOpaqueAt(clientX, clientY) {
    const media = locate(clientX, clientY);
    if (!media) return false;
    const { srcX, srcY } = point;
    try {
      ctx.clearRect(0, 0, 1, 1);
      ctx.drawImage(media, srcX, srcY, 1, 1, 0, 0, 1, 1);
      return ctx.getImageData(0, 0, 1, 1).data[3] > 16;
    } catch {
      // A video can lose its current frame while the decoder swaps sources.
      return false;
    }
  }

  function detectZone(clientX, clientY) {
    return locate(clientX, clientY) ? detectZoneFromNormalized(point.nx, point.ny, packManifest?.hitZones) : null;
  }

  function opaqueZoneAt(clientX, clientY) {
    return isOpaqueAt(clientX, clientY) ? detectZoneFromNormalized(point.nx, point.ny, packManifest?.hitZones) : null;
  }

  function setPack(nextRenderer, nextManifest) {
    renderer = nextRenderer;
    packManifest = nextManifest;
  }

  return { isOpaqueAt, detectZone, opaqueZoneAt, setPack };
}
