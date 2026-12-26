const MIN_AXIS_RATIO = 0.42;
const MAX_FLING_SPEED = 380;
const MIN_FLING_SPEED = 135;

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function playbackPhase(media) {
  if (!media) return null;
  const { currentTime, duration } = media;
  return Number.isFinite(currentTime) && Number.isFinite(duration) && duration > 0
    ? ((currentTime % duration) + duration) % duration / duration : null;
}

// Keep every bounce diagonal enough to visit all four walls instead of trapping along one axis.
function normalizeDiagonal(vx, vy, speed) {
  const mag = Math.hypot(vx, vy);
  if (!Number.isFinite(mag) || mag < 1e-6) {
    const diag = speed * Math.SQRT1_2;
    return [diag, -diag];
  }
  let ux = vx / mag;
  let uy = vy / mag;
  const sx = ux < 0 ? -1 : 1;
  const sy = uy < 0 ? -1 : 1;
  if (Math.abs(ux) < MIN_AXIS_RATIO) {
    ux = sx * MIN_AXIS_RATIO;
    uy = sy * Math.sqrt(1 - MIN_AXIS_RATIO * MIN_AXIS_RATIO);
  } else if (Math.abs(uy) < MIN_AXIS_RATIO) {
    uy = sy * MIN_AXIS_RATIO;
    ux = sx * Math.sqrt(1 - MIN_AXIS_RATIO * MIN_AXIS_RATIO);
  }
  return [ux * speed, uy * speed];
}

function pickDiagonal(speed, random) {
  const quadrant = Math.floor(clamp(random(), 0, 0.999999) * 4);
  const deg = 30 + clamp(random(), 0, 1) * 28; // 30..58 deg
  const rad = deg * Math.PI / 180;
  const sx = quadrant === 0 || quadrant === 3 ? 1 : -1;
  const sy = quadrant < 2 ? -1 : 1;
  return [Math.cos(rad) * speed * sx, Math.sin(rad) * speed * sy];
}

/**
 * Playful 4-wall desktop bumper-car / DVD-logo ricochet controller for C07:
 *   - Glides continuously along diagonal trajectories across the full work area.
 *   - Pulses subtly in sync with C07's 1.00s vertical-stretch / flat-squash cycle.
 *   - Reflects crisply off all 4 screen walls with slight playful angle drift and
 *     reports directional impacts (wall, vertical, corner) for spring squish & easter eggs.
 *   - Supports user drag-fling and poke-kick boosts that ease back to cruise speed.
 */
export function createBumperBounce({
  baseSpeed = 175,
  maxSpeed = MAX_FLING_SPEED,
  minSpeed = MIN_FLING_SPEED,
  random = Math.random,
} = {}) {
  const cruiseSpeed = Math.max(minSpeed, baseSpeed);
  let [vx, vy] = pickDiagonal(cruiseSpeed, random);
  let cruising = false;

  function setSpeedClamped(nextVx, nextVy, targetSpeed) {
    const speed = clamp(targetSpeed, minSpeed, maxSpeed);
    [vx, vy] = normalizeDiagonal(nextVx, nextVy, speed);
    cruising = false;
  }

  function relax(dt) {
    // Once inside the original dead band, velocity cannot change without
    // an impact, fling or kick. Re-evaluate its length only after such input.
    const currentSpeed = Math.hypot(vx, vy);
    if (currentSpeed > cruiseSpeed + 0.5) {
      const relaxed = cruiseSpeed + (currentSpeed - cruiseSpeed) * Math.exp(-1.6 * dt);
      const ratio = relaxed / currentSpeed;
      vx *= ratio;
      vy *= ratio;
    } else if (currentSpeed < cruiseSpeed - 0.5) {
      setSpeedClamped(vx, vy, cruiseSpeed);
    } else cruising = true;
  }

  function advance(x, y, dt, time, media, out) {
    if (!Number.isFinite(dt) || dt <= 0) return { x, y, vx, vy };
    if (!cruising) relax(dt);

    // Subtle elastic surge synced to C07's 1.00s stretch/squash beat.
    const phase = playbackPhase(media) ?? ((time % 1000) / 1000);
    const pulse = 0.90 + 0.20 * Math.abs(Math.sin(Math.PI * phase));
    x += vx * pulse * dt;
    y += vy * pulse * dt;
    if (!out) return { x, y, vx, vy };
    out.x = x;
    out.y = y;
    out.vx = vx;
    out.vy = vy;
    return out;
  }

  function collide(result) {
    const { bounds, clampedX, clampedY, hitLeft, hitRight, hitTop, hitBottom } = result ?? {};
    const wall = Boolean((vx < 0 && hitLeft) || (vx > 0 && hitRight));
    const vertical = Boolean((vy < 0 && hitTop) || (vy > 0 && hitBottom));
    const snapX = (wall || clampedX) && Number.isFinite(bounds?.x) ? bounds.x : null;
    const snapY = (vertical || clampedY) && Number.isFinite(bounds?.y) ? bounds.y : null;

    if (wall) vx = -vx;
    if (vertical) vy = -vy;

    if (wall || vertical) {
      // Gentle random ricochet perturbation (+/-6 deg) keeps paths lively without stalling.
      const speed = Math.max(cruiseSpeed, Math.hypot(vx, vy));
      const jitterRad = (clamp(random(), 0, 1) - 0.5) * (12 * Math.PI / 180);
      const cos = Math.cos(jitterRad);
      const sin = Math.sin(jitterRad);
      const rx = vx * cos - vy * sin;
      const ry = vx * sin + vy * cos;
      // Preserve post-reflection quadrant signs even if jitter nudges across an axis.
      const nextVx = Math.sign(vx) * Math.abs(rx);
      const nextVy = Math.sign(vy) * Math.abs(ry);
      setSpeedClamped(nextVx, nextVy, speed);
    }

    return {
      hit: wall || vertical,
      wall,
      vertical,
      corner: wall && vertical,
      hitLeft: Boolean(hitLeft),
      hitRight: Boolean(hitRight),
      hitTop: Boolean(hitTop),
      hitBottom: Boolean(hitBottom),
      snapX,
      snapY,
      vx,
      vy,
    };
  }

  function fling(releaseVx, releaseVy, targetSpeed) {
    const speed = Math.hypot(releaseVx || 0, releaseVy || 0);
    if (Number.isFinite(targetSpeed)) {
      setSpeedClamped(releaseVx, releaseVy, targetSpeed);
    } else if (!Number.isFinite(speed) || speed < 90) {
      [vx, vy] = pickDiagonal(cruiseSpeed, random);
      cruising = false;
    } else {
      setSpeedClamped(releaseVx, releaseVy, speed * 0.55);
    }
    return { vx, vy };
  }

  function kick(rand = random) {
    // Flip at least one axis and burst to ~1.45x cruise speed like tapping a rubber ball.
    const boost = clamp(cruiseSpeed * 1.45, minSpeed, maxSpeed);
    const flipBoth = rand() < 0.35;
    const nextVx = flipBoth || rand() < 0.5 ? -vx : vx;
    const nextVy = flipBoth || nextVx === vx ? -vy : vy;
    const jitterRad = (clamp(rand(), 0, 1) - 0.5) * (24 * Math.PI / 180);
    const cos = Math.cos(jitterRad);
    const sin = Math.sin(jitterRad);
    setSpeedClamped(nextVx * cos - nextVy * sin, nextVx * sin + nextVy * cos, boost);
    return { vx, vy };
  }

  return {
    advance,
    collide,
    fling,
    kick,
    getVelocity: () => ({ vx, vy }),
    getHorizontalSpeed: () => vx,
  };
}
