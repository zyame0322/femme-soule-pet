// All positions and distances are in screen DIP. Normals point out of the
// capsule, so the same contact works for a moving pet or a moving platform.
const right = r => r.x + r.width;
const bottom = r => r.y + r.height;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
export const overlapX = (a, b) => a.x < right(b) && b.x < right(a);
export const overlaps = (a, b) => overlapX(a, b) && a.y < bottom(b) && b.y < bottom(a);

export function petSolid(x, y, { width, height }, insets = {}, out = {}) {
  const { left = 0, top = 0, right = 0, bottom = 0 } = insets;
  out.x = x + left;
  out.y = y + top;
  out.width = width - left - right;
  out.height = height - top - bottom;
  return out;
}

export function supported(pet, solid, tolerance = 0.001) {
  return Boolean(solid && overlapX(pet, solid) && Math.abs(bottom(pet) - solid.y) <= tolerance);
}

// Shared only inside this module. Public sweep results remain independent.
const leftFace = { nx: -1, ny: 0 }, rightFace = { nx: 1, ny: 0 };
const topFace = { nx: 0, ny: -1 }, bottomFace = { nx: 0, ny: 1 };

// Scalar slab entry/exit times. Reject separated axes before division. A
// flush slide never enters the perpendicular face, even at a corner.
function sweepFace(pet, solid, dx, dy) {
  const left = right(pet) - solid.x, rightGap = right(solid) - pet.x;
  if (left <= 0 && (dx <= 0 || -left > dx)) return null;
  if (rightGap <= 0 && (dx >= 0 || rightGap < dx)) return null;
  const top = bottom(pet) - solid.y, bottomGap = bottom(solid) - pet.y;
  if (top <= 0 && (dy <= 0 || -top > dy)) return null;
  if (bottomGap <= 0 && (dy >= 0 || bottomGap < dy)) return null;
  if (left > 0 && rightGap > 0 && top > 0 && bottomGap > 0) {
    // An existing overlap uses the nearest face on the dominant axis.
    const vertical = Math.abs(dy) > Math.abs(dx)
      || (Math.abs(dy) === Math.abs(dx) && Math.min(top, bottomGap) <= Math.min(left, rightGap));
    if (vertical) return top < bottomGap || (top === bottomGap && dy >= 0) ? topFace : bottomFace;
    return left < rightGap || (left === rightGap && dx >= 0) ? leftFace : rightFace;
  }
  const tx = dx > 0 ? -left / dx : dx < 0 ? rightGap / dx : -Infinity;
  const ty = dy > 0 ? -top / dy : dy < 0 ? bottomGap / dy : -Infinity;
  const exitX = dx > 0 ? rightGap / dx : dx < 0 ? -left / dx : Infinity;
  const exitY = dy > 0 ? bottomGap / dy : dy < 0 ? -top / dy : Infinity;
  const enter = Math.max(tx, ty);
  if (enter < 0 || enter > 1 || enter >= Math.min(exitX, exitY)) return null;
  if (tx > ty) return dx > 0 ? leftFace : rightFace;
  return dy > 0 ? topFace : bottomFace;
}

export function sweep(pet, solid, dx, dy) {
  const face = sweepFace(pet, solid, dx, dy);
  return face && { nx: face.nx, ny: face.ny };
}

function contact(out, nx, ny, dx, dy, incoming, pinned = false) {
  if (!out) return { nx, ny, dx, dy, incoming, pinned };
  out.nx = nx;
  out.ny = ny;
  out.dx = dx;
  out.dy = dy;
  out.incoming = incoming;
  out.pinned = pinned;
  return out;
}

// Resolve only the normal component. Preserve the entire tangential step for
// follow and landing slides. A moving obstacle is swept in relative space.
export function resolveContact(pet, solid, dx, dy, area, previous = solid, out) {
  const rx = dx - (solid.x - previous.x), ry = dy - (solid.y - previous.y);
  const normal = sweepFace(pet, previous, rx, ry);
  if (!normal) return null;
  const { nx, ny } = normal;
  const incoming = rx * nx + ry * ny < 0;
  const destX = pet.x + dx, destY = pet.y + dy;
  if (!incoming && !(destX < right(solid) && solid.x < destX + pet.width
      && destY < bottom(solid) && solid.y < destY + pet.height)) return null;
  if (nx) dx = nx < 0 ? solid.x - right(pet) : right(solid) - pet.x;
  if (ny) dy = ny < 0 ? solid.y - bottom(pet) : bottom(solid) - pet.y;
  if (!area) return contact(out, nx, ny, dx, dy, incoming);
  const maxX = right(area) - pet.width, maxY = bottom(area) - pet.height;
  // Only the normal can force a second separation. Compute the tangent
  // clamp just for that fallback, preserving the original edge tolerance.
  let x, y;
  if (nx) {
    x = clamp(pet.x + dx, area.x, maxX);
    if (Math.abs(x - pet.x - dx) <= 0.001) return contact(out, nx, ny, dx, dy, incoming);
    y = clamp(pet.y + dy, area.y, maxY);
  } else {
    y = clamp(pet.y + dy, area.y, maxY);
    if (Math.abs(y - pet.y - dy) <= 0.001) return contact(out, nx, ny, dx, dy, incoming);
    x = clamp(pet.x + dx, area.x, maxX);
  }

  // Against a wall, scoop the pet onto the top. At the ceiling/floor,
  // slide out on the roomier side. Test all four faces before giving up.
  const left = solid.x - pet.width, rightEdge = right(solid);
  const above = solid.y - pet.height, below = bottom(solid);
  if (nx && above >= area.y && above <= maxY) return contact(out, 0, -1, x - pet.x, above - pet.y, incoming);
  const leftRoom = left - area.x, rightRoom = maxX - rightEdge;
  if (leftRoom >= 0 && left <= maxX && leftRoom >= rightRoom) return contact(out, -1, 0, left - pet.x, y - pet.y, incoming);
  if (rightRoom >= 0 && rightEdge >= area.x) return contact(out, 1, 0, rightEdge - pet.x, y - pet.y, incoming);
  if (above >= area.y && above <= maxY) return contact(out, 0, -1, x - pet.x, above - pet.y, incoming);
  if (below >= area.y && below <= maxY) return contact(out, 0, 1, x - pet.x, below - pet.y, incoming);
  // No fit even on the opposite face. Let the paddle pass without
  // shuttling the pet between opposite walls on successive frames.
  return contact(out, nx, ny, clamp(destX, area.x, maxX) - pet.x, clamp(destY, area.y, maxY) - pet.y, incoming, true);
}

export function floorImpact(vx, vy, bounces, { bounceDamping = 0.76, friction = 0.92 }) {
  const rebound = vy * bounceDamping * 0.56;
  const bounce = !bounces && rebound >= 210;
  return {
    vx: vx * Math.min(friction, bounce ? 0.86 : 0.72),
    vy: bounce ? -rebound : 0,
    squash: vy > 180 ? Math.min(0.24, vy / 6000) : 0,
  };
}

export function coasterTopImpact(vx, vy, bounces, { friction = 0.92 } = {}) {
  const rebound = vy * 0.72;
  const bounce = bounces < 2 && rebound >= 185;
  return {
    vx: vx * Math.min(friction, bounce ? 0.86 : 0.72),
    vy: bounce ? -rebound : 0,
    squash: vy > 180 ? Math.min(0.24, vy / 6000) : 0,
  };
}

export function sleepTopImpact(vx, vy, bounces, { friction = 0.92 } = {}) {
  const rebound = vy * 0.36;
  const bounce = !bounces && rebound >= 130;
  return {
    vx: vx * Math.min(friction, bounce ? 0.65 : 0.55),
    vy: bounce ? -rebound : 0,
    squash: vy > 140 ? Math.min(0.14, vy / 4500) : 0,
  };
}

export function sleepFloorImpact(vx, vy, bounces, { friction = 0.92 } = {}) {
  const rebound = vy * 0.28;
  const bounce = !bounces && rebound >= 145;
  return {
    vx: vx * Math.min(friction, bounce ? 0.62 : 0.52),
    vy: bounce ? -rebound : 0,
    squash: vy > 140 ? Math.min(0.14, vy / 4500) : 0,
  };
}

export function pushesWall(pet, area, dx) {
  return area && pet && ((dx < 0 && pet.x <= area.x + 8) || (dx > 0 && right(pet) >= right(area) - 8));
}

export function batVelocity(cvx, cvy, pet, area) {
  const speed = Math.hypot(cvx, cvy);
  if (speed < 380) return null;
  let vx = clamp(cvx * 1.15, -1800, 1800);
  const lift = cvy * 1.15 - clamp(speed * 0.6, 360, 560);
  let vy = clamp(cvy > 420 ? cvy * 1.15 : Math.min(lift, -360), -1800, 1100);
  if (pushesWall(pet, area, cvx)) {
    vx = -Math.sign(cvx) * Math.max(380, Math.abs(vx));
    vy = Math.min(vy, -460);
  }
  return { vx: Math.round(vx), vy: Math.round(vy) };
}

export function sleepBatVelocity(cvx, cvy, pet, area) {
  const speed = Math.hypot(cvx, cvy);
  if (speed < 420) return null;
  let vx = clamp(cvx * 0.34, -340, 340);
  const lift = cvy * 0.34 - clamp(speed * 0.24, 150, 250);
  let vy = clamp(cvy > 460 ? cvy * 0.3 : Math.min(lift, -170), -360, 320);
  if (pushesWall(pet, area, cvx)) {
    vx = -Math.sign(cvx) * Math.max(160, Math.abs(vx));
    vy = Math.min(vy, -210);
  }
  return { vx: Math.round(vx), vy: Math.round(vy) };
}

export function reflect(vx, vy, { nx, ny }, damping = 1) {
  return [nx ? -vx * damping : vx, ny ? -vy * damping : vy];
}

export function bumperWalls({ nx, ny }) {
  return { hitLeft: nx > 0, hitRight: nx < 0, hitTop: ny > 0, hitBottom: ny < 0 };
}

export function paddleFling(ball, paddle, { nx, ny }) {
  // Even a glancing stroke against the incoming tangent should add energy.
  // The bumper controller supplies its usual speed cap and diagonal guard.
  const gain = 0.85;
  const speed = Math.hypot(ball.vx, ball.vy) + Math.hypot(paddle.vx, paddle.vy) * gain;
  const x = ball.vx + paddle.vx * gain;
  const y = ball.vy + paddle.vy * gain;
  return { vx: nx ? nx * Math.abs(x) : x, vy: ny ? ny * Math.abs(y) : y, speed };
}
