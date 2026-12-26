'use strict';

// Keep at least 16 DIP of each axis visible, even for absurd IPC values.
function margin(value) {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function fitMargins(size, a, b) {
  const limit = Math.max(0, size - 16);
  const scale = Math.max(a, b);
  const first = Math.round(limit * (a / scale) / (a / scale + b / scale));
  return [first, limit - first];
}

function normalizeInsets({ width, height }, insets) {
  let left = margin(insets?.left), right = margin(insets?.right);
  let top = margin(insets?.top), bottom = margin(insets?.bottom);
  if (left + right > Math.max(0, width - 16)) [left, right] = fitMargins(width, left, right);
  if (top + bottom > Math.max(0, height - 16)) [top, bottom] = fitMargins(height, top, bottom);
  return { top, right, bottom, left };
}

// IPC sends the same four scalar insets on almost every move. Retain one
// normalized projection, never a sender object or a public return value.
const zeroInsets = { top: 0, right: 0, bottom: 0, left: 0 };
let lastInsets;
function motionInsets(size, insets) {
  if (!insets) return zeroInsets;
  const { width, height } = size;
  const { left, right, top, bottom } = insets;
  if (lastInsets && lastInsets.width === width && lastInsets.height === height
      && lastInsets.left === left && lastInsets.right === right && lastInsets.top === top
      && lastInsets.bottom === bottom) return lastInsets.value;
  const value = normalizeInsets(size, { left, right, top, bottom });
  if (Number.isFinite(left) && Number.isFinite(right) && Number.isFinite(top) && Number.isFinite(bottom)
      && Number.isFinite(width) && Number.isFinite(height)) {
    lastInsets = { width, height, left, right, top, bottom, value };
  }
  return value;
}

function visibleRect(rect, { top, right, bottom, left }) {
  return {
    x: rect.x + left, y: rect.y + top,
    width: rect.width - left - right, height: rect.height - top - bottom,
  };
}

// A straddling HWND may be mapped back to its old monitor by Windows.
// Only retry a failed transition, never a normal one-DIP rounding error.
function needsDpiStep(displays, fromId, { displayId, rect }, actual, insets) {
  if (displayId === fromId) return false;
  const screens = displays.getAllWorkAreas();
  const from = screens.find(d => d.id === fromId);
  const to = screens.find(d => d.id === displayId);
  if (!from || !to || from.scaleFactor === to.scaleFactor) return false;
  return Math.abs(actual.x - rect.x) > 4 || Math.abs(actual.y - rect.y) > 4
    || displays.getNearestDisplay(actual, insets)?.id !== displayId;
}

// Electron supplies both window rectangles and work areas in DIP.
function defaultAnchor(size, primary, displays, { confineToCurrentDisplay = false, insets } = {}) {
  const area = primary.workArea;
  const { width, height } = size;
  const { top, right, bottom, left } = normalizeInsets(size, insets);
  const target = {
    x: area.x + Math.max(-left, area.width - width + right - 24),
    y: area.y + Math.max(-top, area.height - height + bottom),
    width, height,
  };
  if (width - left - right <= area.width && height - top - bottom <= area.height) return target;
  return clampWindowRectToDisplays(target, displays.length ? displays : [primary], {
    confineToCurrentDisplay, lockedDisplayId: primary.id, insets,
  }).rect;
}

function containsCenter(rect, area) {
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  return x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;
}

function distanceTo(dx, dy) {
  // A one-axis displacement has exactly its absolute value, including -0.
  if (dx === 0) return Math.abs(dy);
  if (dy === 0) return Math.abs(dx);
  return Math.hypot(dx, dy);
}

function nearestDisplay(rect, displays) {
  return nearestCenter(rect.x + rect.width / 2, rect.y + rect.height / 2, displays);
}

function nearestCenter(x, y, displays) {
  for (const display of displays) {
    const area = display.workArea;
    if (x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height) return display;
  }
  let best = null;
  let distance = Infinity;
  for (const display of displays) {
    const area = display.workArea;
    const dx = Math.max(area.x - x, 0, x - area.x - area.width);
    const dy = Math.max(area.y - y, 0, y - area.y - area.height);
    const d = distanceTo(dx, dy);
    if (d < distance) {
      distance = d;
      best = display;
    }
  }
  return best;
}

// A window can span adjacent work areas only within their common band.
// Never bridge a gap, taskbar or diagonal corner.
let lastLayout;
function layoutMatches(displays) {
  if (lastLayout?.count !== displays.length) return false;
  for (let i = 0; i < displays.length; i++) {
    const a = displays[i].workArea, b = lastLayout.areas[i];
    if (!Object.is(a.x, b.x) || !Object.is(a.y, b.y)
        || !Object.is(a.width, b.width) || !Object.is(a.height, b.height)) return false;
  }
  return true;
}

function movementLayout(displays) {
  // Electron can return fresh arrays or mutate existing rectangles after a
  // DPI change. Retain one geometry-only snapshot and recheck every scalar.
  if (layoutMatches(displays)) return lastLayout;
  const areas = displays.map(({ workArea: { x, y, width, height } }) => ({ x, y, width, height }));
  for (let i = 0; i < displays.length; i++) {
    const a = areas[i];
    for (let j = i + 1; j < displays.length; j++) {
      const b = areas[j];
      if (a.x + a.width === b.x || b.x + b.width === a.x) {
        const y = Math.max(a.y, b.y);
        const height = Math.min(a.y + a.height, b.y + b.height) - y;
        if (height > 0) areas.push({ x: Math.min(a.x, b.x), y, width: a.width + b.width, height });
      } else if (a.y + a.height === b.y || b.y + b.height === a.y) {
        const x = Math.max(a.x, b.x);
        const width = Math.min(a.x + a.width, b.x + b.width) - x;
        if (width > 0) areas.push({ x, y: Math.min(a.y, b.y), width, height: a.height + b.height });
      }
    }
  }
  lastLayout = { count: displays.length, areas, byX: areas.slice().sort((a, b) => a.x - b.x) };
  return lastLayout;
}

function fits(area, x, y, width, height) {
  return x >= area.x && x + width <= area.x + area.width && y >= area.y && y + height <= area.y + area.height;
}

function clampWindowRectToDisplays(windowRect, displays, {
  confineToCurrentDisplay = false, lockedDisplayId = null, insets,
} = {}) {
  if (!displays.length) return null;
  const margins = motionInsets(windowRect, insets);
  const rect = visibleRect(windowRect, margins);
  let currentIndex = -1;
  for (let i = 0; i < displays.length; i++) {
    if (displays[i].id === lockedDisplayId) { currentIndex = i; break; }
  }
  const single = displays.length === 1 ? displays[0]
    : confineToCurrentDisplay ? displays[currentIndex] || nearestDisplay(rect, displays) : null;
  if (single) {
    const area = single.workArea;
    const width = Math.min(rect.width, area.width), height = Math.min(rect.height, area.height);
    const x = Math.max(area.x, Math.min(rect.x, area.x + area.width - width));
    const y = Math.max(area.y, Math.min(rect.y, area.y + area.height - height));
    return {
      rect: {
        x: x - margins.left, y: y - margins.top,
        width: width + margins.left + margins.right, height: height + margins.top + margins.bottom,
      },
      displayId: single.id, workArea: area,
      clampedX: x !== rect.x, clampedY: y !== rect.y,
      hitLeft: !fits(area, x - 1, y, width, height), hitRight: !fits(area, x + 1, y, width, height),
      hitTop: !fits(area, x, y - 1, width, height), hitBottom: !fits(area, x, y + 1, width, height),
    };
  }
  const areas = movementLayout(displays).areas;
  const count = areas.length;
  let x, y, width, height;
  let bestDistance = Infinity, bestPriority = -1, fullSize = false;
  for (let i = 0; i < count; i++) {
    const area = areas[i];
    // A single full-size candidate always wins over a smaller monitor.
    // Synthetic seams must not be used for the undersized fallback.
    const fitsHere = area.width >= rect.width && area.height >= rect.height;
    if (!fitsHere && (fullSize || i >= displays.length)) continue;
    const w = Math.min(rect.width, area.width), h = Math.min(rect.height, area.height);
    const px = Math.max(area.x, Math.min(rect.x, area.x + area.width - w));
    const py = Math.max(area.y, Math.min(rect.y, area.y + area.height - h));
    const distance = distanceTo(px - rect.x, py - rect.y);
    const priority = containsCenter(rect, area) ? 2 : i === currentIndex ? 1 : 0;
    if (fullSize === fitsHere && (distance > bestDistance
        || (distance === bestDistance && priority <= bestPriority))) continue;
    fullSize = fitsHere;
    bestDistance = distance;
    bestPriority = priority;
    x = px;
    y = py;
    width = w;
    height = h;
    if (fullSize && distance === 0 && priority === 2) break;
  }
  const display = nearestCenter(x + width / 2, y + height / 2, displays);
  let hitLeft = true, hitRight = true, hitTop = true, hitBottom = true;
  // Test full, one-DIP displacements against the entire union in one pass.
  for (let i = 0; i < count; i++) {
    const area = areas[i];
    if (hitLeft && fits(area, x - 1, y, width, height)) hitLeft = false;
    if (hitRight && fits(area, x + 1, y, width, height)) hitRight = false;
    if (hitTop && fits(area, x, y - 1, width, height)) hitTop = false;
    if (hitBottom && fits(area, x, y + 1, width, height)) hitBottom = false;
    if (!hitLeft && !hitRight && !hitTop && !hitBottom) break;
  }
  return {
    rect: {
      x: x - margins.left, y: y - margins.top,
      width: width + margins.left + margins.right, height: height + margins.top + margins.bottom,
    },
    displayId: display.id, workArea: display.workArea,
    clampedX: x !== rect.x, clampedY: y !== rect.y,
    hitLeft, hitRight, hitTop, hitBottom,
  };
}

function ensureRectVisibleInDisplays(rect, displays, primaryDisplay, options) {
  // Even a visible center can leave a sizable part behind a taskbar or in a gap.
  const home = displays.find(d => d.id === primaryDisplay?.id) || displays[0] || primaryDisplay;
  if (!home) return null;
  const visible = visibleRect(rect, normalizeInsets(rect, options?.insets));
  if (!displays.some(d => containsCenter(visible, d.workArea))) return defaultAnchor(rect, home, displays, options);
  return clampWindowRectToDisplays(rect, displays, options).rect;
}

function detectEdgePeekInWorkAreas(windowRect, displays, snapThresholdPx = 26, {
  confineToCurrentDisplay = false, lockedDisplayId = null, insets,
} = {}) {
  const rect = visibleRect(windowRect, motionInsets(windowRect, insets));
  let display;
  for (const candidate of displays) {
    if (confineToCurrentDisplay && candidate.id === lockedDisplayId) { display = candidate; break; }
    if (!display && containsCenter(rect, candidate.workArea)) display = candidate;
  }
  if (!display) return null;
  // Merge intervals in cached x order. Filter at the current height and
  // width on every call so a change in the clip's insets stays observable.
  const single = confineToCurrentDisplay || displays.length === 1;
  const areas = single ? null : movementLayout(displays).byX;
  const count = single ? 1 : areas.length;
  let start, end;
  for (let i = 0; i < count; i++) {
    const area = single ? display.workArea : areas[i];
    if (area.width < rect.width || rect.y < area.y || rect.y + rect.height > area.y + area.height) continue;
    const min = area.x, max = area.x + area.width - rect.width;
    if (start === undefined || min > end + 1) {
      if (min > rect.x) break;
      start = min;
      end = max;
    } else {
      end = Math.max(end, max);
    }
  }
  if (start === undefined || rect.x > end) return null;
  const left = rect.x - start;
  const right = end - rect.x;
  if (Math.min(left, right) > snapThresholdPx) return null;
  return { side: left <= right ? 'left' : 'right', workArea: display.workArea };
}

function createDisplayBounds(screen = require('electron').screen) {
  const getAllWorkAreas = () => screen.getAllDisplays().map(({ id, scaleFactor, workArea, bounds }) =>
    ({ id, scaleFactor, workArea, bounds }));
  return {
    getAllWorkAreas,
    // Pure geometry reads the live display records directly. Only project
    // fields for callers that receive and retain a public display object.
    getDefaultAnchor: (width, height, options) =>
      defaultAnchor({ width, height }, screen.getPrimaryDisplay(), screen.getAllDisplays(), options),
    getNearestDisplay: (rect, insets) => nearestDisplay(visibleRect(rect, normalizeInsets(rect, insets)), getAllWorkAreas()),
    clampWindowRect: (rect, options) => clampWindowRectToDisplays(rect, screen.getAllDisplays(), options),
    ensureVisible: (rect, options) => ensureRectVisibleInDisplays(rect, screen.getAllDisplays(), screen.getPrimaryDisplay(), options),
    detectEdgePeek: (rect, threshold, options) => detectEdgePeekInWorkAreas(rect, screen.getAllDisplays(), threshold, options),
  };
}

module.exports = {
  normalizeInsets, visibleRect, needsDpiStep, defaultAnchor,
  clampWindowRectToDisplays, ensureRectVisibleInDisplays, detectEdgePeekInWorkAreas, createDisplayBounds,
};
