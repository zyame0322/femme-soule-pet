'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let petSolid, supported, overlaps, sweep, resolveContact, floorImpact, coasterTopImpact,
  sleepTopImpact, sleepFloorImpact, batVelocity, sleepBatVelocity, bumperWalls, paddleFling;
before(async () => {
  ({
    petSolid, supported, overlaps, sweep, resolveContact, floorImpact, coasterTopImpact,
    sleepTopImpact, sleepFloorImpact, batVelocity, sleepBatVelocity, bumperWalls, paddleFling,
  } = await import('../src/renderer/core/coaster-collision.js'));
});

const box = (x, y, width = 20, height = 20) => ({ x, y, width, height });

test('实体在负坐标副屏按四边可见边距取框，只有鞋底实际重叠才提供支撑', () => {
  const pet = petSolid(-340, -70, { width: 320, height: 440 }, { left: 45, top: 181, right: 55, bottom: 32 });
  assert.deepEqual(pet, box(-295, 111, 220, 227));
  assert.equal(supported(pet, box(-76, 338)), true);
  assert.equal(supported(pet, box(-75, 338)), false);
  assert.equal(supported(pet, box(-315, 338)), false);
  assert.equal(supported(pet, box(-100, 340)), false);
  assert.equal(supported(pet, box(-100, 340), 2), true);
  assert.equal(supported(pet, null), false);
});

test('扫掠按最早接触面解算，四面高速穿越、平行擦边、只碰到角与初始浅穿透', () => {
  const platform = box(50, 50, 30, 4);
  assert.deepEqual(sweep(box(10, 40), platform, 150, 0), { nx: -1, ny: 0 });
  assert.deepEqual(sweep(box(90, 40), platform, -150, 0), { nx: 1, ny: 0 });
  assert.deepEqual(sweep(box(45, 20), platform, 30, 90), { nx: 0, ny: -1 });
  assert.deepEqual(sweep(box(40, 105), platform, 0, -150), { nx: 0, ny: 1 });
  assert.deepEqual(sweep(box(40, 31), platform, 0, 2), { nx: 0, ny: -1 });
  assert.equal(sweep(box(45, 30), platform, 60, 0), null);
  assert.equal(sweep(box(80, 50), platform, 40, 0), null);
  assert.equal(sweep(box(0, 0), platform, 160, 60), null);
  assert.equal(sweep(box(0, 0), platform, 100, 30), null);
  assert.equal(sweep(box(0, 35), platform, 30, 0).nx, -1);
});

test('贴面保留切向位移，垂直顶到天花板时向水平空间较大的一侧滑出', () => {
  const area = box(0, 0, 200, 200);
  const pet = box(100, 80);
  assert.deepEqual(resolveContact(pet, box(125, 75), 48, 6, area),
    { nx: -1, ny: 0, dx: 5, dy: 6, incoming: true, pinned: false });
  assert.deepEqual(resolveContact(pet, box(110, 80), 0, 0, area, box(50, 80)),
    { nx: 1, ny: 0, dx: 30, dy: 0, incoming: true, pinned: false });
  assert.deepEqual(resolveContact(box(100, 5), box(100, 8), 0, 0, area, box(100, 25)),
    { nx: -1, ny: 0, dx: -20, dy: -5, incoming: true, pinned: false });
  assert.deepEqual(resolveContact(box(10, 5), box(10, 8), 0, 0, area, box(10, 25)),
    { nx: 1, ny: 0, dx: 20, dy: -5, incoming: true, pinned: false });
});

test('在负坐标副屏慢推到左右墙角时，沿杯垫顶面脱困，只有四面全堵才允许夹住', () => {
  const area = box(-200, -50, 200, 200);
  for (const [x, from, to] of [[-200, -180, -184], [-20, -70, -66]]) {
    const pet = box(x, 130), solid = box(to, 120, 50, 30);
    const hit = resolveContact(pet, solid, 0, 0, area, box(from, 120, 50, 30));
    assert.deepEqual(hit, { nx: 0, ny: -1, dx: 0, dy: -30, incoming: true, pinned: false });
    const result = box(x + hit.dx, pet.y + hit.dy);
    assert.ok(!overlaps(result, solid) && supported(result, solid));
  }
  const onlyBelow = resolveContact(box(0, 0), box(0, 10, 30, 10), 0, 0, box(0, 0, 30, 40), box(0, 20, 30, 10));
  assert.deepEqual(onlyBelow, { nx: 0, ny: 1, dx: 0, dy: 20, incoming: true, pinned: false });
  const trapped = resolveContact(box(0, 0), box(0, 10, 30, 10), 0, 0, box(0, 0, 30, 30), box(0, 20, 30, 10));
  assert.ok(trapped.pinned && !trapped.dx && !trapped.dy);
});

test('鞋底只重叠 2 DIP、横向已重叠 15 DIP 时仍由相对移动主轴决定推出面', () => {
  const pet = box(100, 100), area = box(0, 0, 500, 300);
  for (const dir of [-1, 1]) {
    const x = dir < 0 ? 105 : 75;
    const hit = resolveContact(pet, box(x + dir * 3, 117, 40, 30), 0, 0, area, box(x, 118, 40, 30));
    assert.deepEqual(hit, { nx: dir, ny: 0, dx: 18 * dir, dy: 0, incoming: true, pinned: false });
  }
  assert.deepEqual(sweep(pet, box(119, 110), 1, 3), { nx: 0, ny: -1 });
  assert.deepEqual(sweep(pet, box(119, 110), 0, 0), { nx: -1, ny: 0 });
  assert.equal(resolveContact(pet, box(120, 110, 40, 30), 0, 0, area, box(119, 110, 40, 30)), null,
    '已经沿近侧撤出时不能反向横穿整个杯垫');
  assert.equal(resolveContact(pet, box(110, 120), 0, 0, area, box(110, 119)), null);
});

test('普通地板保留 210 DIP/s 单弹门槛，杯垫顶面独立按 0.72 连弹两次，低于 185 时直接落稳', () => {
  const phys = { bounceDamping: 0.75, friction: 0.91 };
  assert.equal(floorImpact(100, 499, 0, phys).vy, 0);
  const rebound = floorImpact(100, 500, 0, phys);
  assert.ok(Math.abs(rebound.vy + 210) < 1e-6);
  assert.equal(rebound.vx, 86);
  assert.deepEqual(floorImpact(100, 1600, 1, phys), { vx: 72, vy: 0, squash: 0.24 });
  assert.ok(Math.abs(floorImpact(0, 1000, 0, { bounceDamping: 0.62 }).vy + 347.2) < 1e-6);
  assert.equal(coasterTopImpact(100, 1000, 0, phys).vy, -720);
  assert.equal(coasterTopImpact(100, 720, 1, phys).vy, -518.4);
  assert.equal(coasterTopImpact(100, 1000, 2, phys).vy, 0);
  assert.equal(coasterTopImpact(100, 256, 0, phys).vy, 0);
  assert.equal(coasterTopImpact(100, 257, 1, phys).vy, -185.04);
});

test('挥拍从 380 DIP/s 平滑起飞无阶跃突刺，只有向下超过 420 才允许扣杀', () => {
  assert.equal(batVelocity(379, 0), null);
  assert.deepEqual(batVelocity(380, 0), { vx: 437, vy: -360 });
  assert.deepEqual(batVelocity(-100, 390), { vx: -115, vy: -360 });
  assert.deepEqual(batVelocity(80, -400), { vx: 92, vy: -820 });
  assert.deepEqual(batVelocity(400, 500), { vx: 460, vy: 575 });
  assert.deepEqual(batVelocity(-5000, 2000), { vx: -1800, vy: 1100 });
  assert.deepEqual(batVelocity(2000, -2000), { vx: 1800, vy: -1800 });
  const area = box(0, 0, 200, 200);
  assert.deepEqual(batVelocity(400, 500, box(178, 160), area), { vx: -460, vy: -460 });
  assert.deepEqual(batVelocity(-400, -600, box(2, 160), area), { vx: 460, vy: -1123 });
  assert.deepEqual(batVelocity(400, 0, box(2, 160), area), { vx: 460, vy: -360 });
});

test('碰碰车挡板沿法线反射，快速挥拍融合切向速度仍保留对角保护', async () => {
  const { createBumperBounce } = await import('../src/renderer/core/bumper-bounce.js');
  const bumper = createBumperBounce({ random: () => 0.1 });
  const hit = { nx: -1, ny: 0 };
  assert.deepEqual(paddleFling({ vx: -120, vy: -90 }, { vx: -60, vy: 80 }, hit),
    { vx: -171, vy: -22, speed: 235 });
  const ball = bumper.collide(bumperWalls(hit));
  assert.ok(ball.hit && ball.vx < 0 && ball.vy < 0);
  const velocity = paddleFling(ball, { vx: -550, vy: 500 }, hit);
  const boosted = bumper.fling(velocity.vx, velocity.vy, velocity.speed);
  assert.ok(Math.hypot(boosted.vx, boosted.vy) > Math.hypot(ball.vx, ball.vy));
  assert.ok(boosted.vx < -150 && boosted.vy > 150);
});

test('睡眠态采用微弱弹力：顶面 0.36 单弹、地板 0.28 单弹，挥拍 420 DIP/s 以上也仅轻柔小颠', () => {
  const phys = { friction: 0.92 };
  assert.equal(sleepTopImpact(100, 400, 0, phys).vy, -144);
  assert.equal(sleepTopImpact(100, 400, 1, phys).vy, 0);
  assert.equal(sleepTopImpact(100, 350, 0, phys).vy, 0);
  assert.ok(Math.abs(sleepFloorImpact(100, 520, 0, phys).vy + 145.6) < 1e-6);
  assert.equal(sleepFloorImpact(100, 520, 1, phys).vy, 0);
  assert.equal(sleepFloorImpact(100, 500, 0, phys).vy, 0);

  assert.equal(sleepBatVelocity(419, 0), null);
  assert.deepEqual(sleepBatVelocity(500, 0), { vx: 170, vy: -170 });
  assert.deepEqual(sleepBatVelocity(2000, -2000), { vx: 340, vy: -360 });
  assert.deepEqual(sleepBatVelocity(-2000, 2000), { vx: -340, vy: 320 });
  const area = box(0, 0, 200, 200);
  assert.deepEqual(sleepBatVelocity(500, 0, box(178, 160), area), { vx: -170, vy: -210 });
});
