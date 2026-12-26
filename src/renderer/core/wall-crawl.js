// The portrait media query puts the square stage at the bottom. Otherwise
// object-fit: contain centres it on both axes.
function stageBox({ width, height }) {
  const size = Math.min(width, height);
  return { size, x: (width - size) / 2, y: width <= height * 0.9 ? height - size : (height - size) / 2 };
}

// Use the exact V8 trigonometric values, including the small non-zero
// cosine at 90 degrees. Snapping them to integers changes half-pixel ties.
const quadrants = [0, 90, 180, 270].map(angle => {
  const rad = angle * Math.PI / 180;
  return { cos: Math.cos(rad), sin: Math.sin(rad) };
});

export function visualPose(bounds, ratios = {}, angle = 0, baselineRatio) {
  const { width, height } = bounds;
  const size = Math.min(width, height);
  const cx = (width - size) / 2 + size / 2;
  const cy = (width <= height * 0.9 ? height - size : (height - size) / 2) + size / 2;
  const quarter = angle / 90;
  let cos, sin;
  if (Number.isInteger(quarter) && quarter >= 0 && quarter < 4) {
    const fixed = quadrants[quarter];
    cos = fixed.cos;
    sin = fixed.sin;
  } else {
    const rad = angle * Math.PI / 180;
    cos = Math.cos(rad);
    sin = Math.sin(rad);
  }
  const left = (ratios.left ?? 0) - 0.5, right = 0.5 - (ratios.right ?? 0);
  const top = (ratios.top ?? 0) - 0.5, bottom = (baselineRatio ?? (1 - (ratios.bottom ?? 0))) - 0.5;
  // Project the four corners about the stage centre. During a turn the
  // baseline may extend beyond the native window. Shift the stage back by
  // just that overflow and compensate with the window position at the wall.
  const xl = cos * left, xr = cos * right, xt = -sin * top, xb = -sin * bottom;
  const yl = sin * left, yr = sin * right, yt = cos * top, yb = cos * bottom;
  const l = Math.round(cx + size * (Math.min(xl, xr) + Math.min(xt, xb)));
  const r = Math.round(width - cx - size * (Math.max(xl, xr) + Math.max(xt, xb)));
  const t = Math.round(cy + size * (Math.min(yl, yr) + Math.min(yt, yb)));
  const b = Math.round(height - cy - size * (Math.max(yl, yr) + Math.max(yt, yb)));
  const shiftX = Math.max(0, -l) - Math.max(0, -r);
  const shiftY = Math.max(0, -t) - Math.max(0, -b);
  return {
    angle, shiftX, shiftY, dive: 0,
    insets: {
      left: Math.max(0, l + shiftX), right: Math.max(0, r - shiftX),
      top: Math.max(0, t + shiftY), bottom: Math.max(0, b - shiftY),
    },
  };
}

function playbackPhase(media) {
  if (!media) return null;
  const { currentTime, duration } = media;
  return Number.isFinite(currentTime) && Number.isFinite(duration) && duration > 0
    ? ((currentTime % 0.5) + 0.5) % 0.5 / 0.5 : null;
}

// Brisk tiptoe scuttle: continuous glide (~67 px/s avg) with a subtle 2-beat
// surge synced to each half-cycle step of the 4 steps/s animation clip.
function speedAt(phase) {
  const step = Math.abs(Math.sin(2 * Math.PI * phase));
  return 58 + 14 * step;
}

// Clockwise in screen coordinates. Each wall ends where the next one starts.
const walls = ['bottom', 'left', 'top', 'right'];
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
const mix = (a, b, t) => a + (b - a) * t;

export function createWallCrawl(bounds, ratios = {}, baselineRatio, initialAngle = 0) {
  const poseAt = angle => visualPose(bounds, ratios, angle, baselineRatio);
  const stage = stageBox(bounds);
  const effectiveBottom = baselineRatio ?? (1 - (ratios.bottom ?? 0));
  const diveDepth = Math.max(16, Math.ceil(stage.size * Math.max(0.05, effectiveBottom - (ratios.top ?? 0))) + 4);
  let pose = poseAt(initialAngle);
  let edge = 0;
  let transition;
  let lastSpeed, videoClock, blendFrom, blendTime = 0;

  function crawlSpeed(time, media, dt) {
    const phase = playbackPhase(media);
    // Ease across clock changes without filtering the actual video pulse.
    if (lastSpeed !== undefined && videoClock !== (phase !== null)) {
      blendFrom = lastSpeed;
      blendTime = 0.12;
    }
    videoClock = phase !== null;
    const speed = speedAt(phase ?? (time % 500) / 500);
    blendTime = Math.max(0, blendTime - dt);
    lastSpeed = blendTime ? mix(speed, blendFrom, blendTime / 0.12) : speed;
    return lastSpeed;
  }

  // No range escapes the controller. Recompute the current monitor's
  // limits even if Electron mutated its work area in place.
  const range = { left: 0, top: 0, right: 0, bottom: 0 };
  function limits(area, { insets }) {
    range.left = area.x - insets.left;
    range.top = area.y - insets.top;
    range.right = Math.max(range.left, area.x + area.width - bounds.width + insets.right);
    range.bottom = Math.max(range.top, area.y + area.height - bounds.height + insets.bottom);
    return range;
  }

  function attach(x, y, area, first = false) {
    const cx = x + stage.x + stage.size / 2 - area.x;
    const cy = y + stage.y + stage.size / 2 - area.y;
    const distances = [area.height - cy, cx, cy, area.width - cx];
    edge = first ? 0 : distances.indexOf(Math.min(...distances));
    const end = limits(area, poseAt(edge * 90));
    const toX = edge % 2 ? end[walls[edge]] : clamp(x, end.left, end.right);
    const toY = edge % 2 ? clamp(y, end.top, end.bottom) : end[walls[edge]];
    const delta = (edge * 90 - pose.angle + 540) % 360 - 180;
    transition = x === toX && y === toY && delta === 0 ? null
      : { elapsed: 0, angle: pose.angle, delta, x, y, toX, toY };
  }

  function advance(x, y, area, dt, time, media, out) {
    if (transition) {
      const turn = transition;
      turn.elapsed += dt;
      if (turn.corner) {
        // Scheme B dive-and-pop corner turn: duck straight into the current wall
        // (clipped cleanly by .stage-wrap), hold fully hidden across the 90deg wall
        // swap so native window IPC never flashes, then pop straight out onto the new wall.
        const p = Math.min(1, turn.elapsed / 0.28);
        if (p < 0.46) {
          const u = p / 0.46;
          pose = poseAt(edge * 90);
          pose.dive = Math.round(diveDepth * u * u);
        } else if (p < 0.54) {
          if (!turn.swapped) {
            edge = (edge + 1) % 4;
            turn.swapped = true;
          }
          pose = poseAt(edge * 90);
          pose.dive = diveDepth;
          const range = limits(area, pose);
          const prev = (edge + 3) % 4;
          x = range[walls[edge % 2 ? edge : prev]];
          y = range[walls[edge % 2 ? prev : edge]];
        } else {
          if (!turn.swapped) {
            edge = (edge + 1) % 4;
            turn.swapped = true;
          }
          const u = (p - 0.54) / 0.46;
          pose = poseAt(edge * 90);
          pose.dive = p === 1 ? 0 : Math.round(diveDepth * (1 - u) * (1 - u));
          const range = limits(area, pose);
          const prev = (edge + 3) % 4;
          x = range[walls[edge % 2 ? edge : prev]];
          y = range[walls[edge % 2 ? prev : edge]];
        }
        if (p === 1) transition = null;
      } else {
        const p = Math.min(1, turn.elapsed / 0.27);
        const t = p * p * (3 - 2 * p);
        pose = poseAt((turn.angle + turn.delta * t + 360) % 360);
        const range = limits(area, pose);
        x = clamp(mix(turn.x, turn.toX, t), range.left, range.right);
        y = clamp(mix(turn.y, turn.toY, t), range.top, range.bottom);
        if (p === 1) transition = null;
      }
    } else {
      const range = limits(area, pose);
      const distance = crawlSpeed(time, media, dt) * dt * (edge < 2 ? -1 : 1);
      const vertical = edge % 2 === 1;
      let atCorner;
      if (vertical) {
        x = edge === 1 ? range.left : range.right;
        y = clamp(y + distance, range.top, range.bottom);
        atCorner = y === (edge === 1 ? range.top : range.bottom);
      } else {
        x = clamp(x + distance, range.left, range.right);
        y = edge === 0 ? range.bottom : range.top;
        atCorner = x === (edge === 0 ? range.left : range.right);
      }
      if (atCorner) {
        transition = { elapsed: 0, corner: true, swapped: false };
      }
    }
    if (!out) return { x, y, pose };
    out.x = x;
    out.y = y;
    out.pose = pose;
    return out;
  }

  function teleport(x, y, area, random = Math.random) {
    // Prefer landing on a different wall (75%) or a distant spot on the same wall (25%)
    // so every teleport reads unmistakably as a playful screen-wide warp.
    const differentWall = random() < 0.75;
    const nextEdge = differentWall
      ? (edge + 1 + Math.floor(random() * 3)) % 4
      : edge;
    edge = nextEdge;
    transition = null;
    pose = poseAt(edge * 90);
    const range = limits(area, pose);
    const vertical = edge % 2 === 1;
    const minAlong = vertical ? range.top : range.left;
    const maxAlong = vertical ? range.bottom : range.right;
    const span = Math.max(0, maxAlong - minAlong);
    const pad = Math.min(span * 0.14, 72);
    const lo = minAlong + pad;
    const hi = Math.max(lo, maxAlong - pad);
    const currentAlong = vertical ? y : x;
    let targetAlong = lo + random() * (hi - lo);
    if (!differentWall && span > 80 && Math.abs(targetAlong - currentAlong) < span * 0.3) {
      targetAlong = currentAlong > (minAlong + maxAlong) / 2
        ? lo + random() * Math.max(0, (minAlong + maxAlong) / 2 - lo)
        : (minAlong + maxAlong) / 2 + random() * Math.max(0, hi - (minAlong + maxAlong) / 2);
    }
    targetAlong = Math.round(clamp(targetAlong, minAlong, maxAlong));
    const nextX = vertical ? range[walls[edge]] : targetAlong;
    const nextY = vertical ? targetAlong : range[walls[edge]];
    return { x: nextX, y: nextY, pose, edge };
  }

  return { attach, advance, teleport, getPose: () => pose, getEdge: () => edge };
}
