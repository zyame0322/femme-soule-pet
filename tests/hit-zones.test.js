'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let hits;
before(async () => { hits = await import('../src/renderer/core/hit-zones.js'); });

const stageRect = { left: 10, top: 20, width: 320, height: 320 };
const media = { stageRect, mediaW: 640, mediaH: 360 };

test('contain centers both wide and tall sources and rejects unready media', () => {
  assert.deepEqual(hits.computeContainRect(320, 320, 640, 360), { ox: 0, oy: 70, rw: 320, rh: 180 });
  assert.deepEqual(hits.computeContainRect(320, 320, 360, 640), { ox: 70, oy: 0, rw: 180, rh: 320 });
  assert.equal(hits.mapClientToMediaPoint({ ...media, mediaW: 0, clientX: 170, clientY: 180 }).inside, false);
});

test('pointer mapping excludes the 70px bars and uses half-open source bounds', () => {
  const map = (clientX, clientY) => hits.mapClientToMediaPoint({ ...media, clientX, clientY });
  assert.deepEqual(map(170, 180), {
    inside: true, nx: 0.5, ny: 0.5, srcX: 320, srcY: 180,
    containRect: { ox: 0, oy: 70, rw: 320, rh: 180 },
  });
  assert.equal(map(10, 89.99).inside, false);
  assert.equal(map(10, 90).srcY, 0);
  assert.equal(map(329.99, 269.99).srcX, 639);
  assert.equal(map(329.99, 269.99).srcY, 359);
  assert.equal(map(330, 200).inside, false);
  assert.equal(map(170, 270).inside, false);
});

test('affine inverse recovers a rotated/translated point relative to center bottom', () => {
  const matrix = { a: 0, b: 1, c: -1, d: 0, e: -100, f: 5 };
  for (const transformOrigin of ['160px 320px', 'center bottom', ['50%', '100%'], { x: 160, y: 320 }]) {
    const rect = { ...stageRect, transformOrigin };
    const inversePoint = hits.invertStageTransform(275, 345, rect, matrix);
    assert.deepEqual(inversePoint, { x: 160, y: 115 });
    const { nx, ny } = hits.mapClientToMediaPoint({ ...media, inversePoint });
    assert.deepEqual([nx, ny], [0.5, 0.25]);
  }
  const squish = { a: 1.1, d: 0.9, transformOrigin: [160, 320] };
  assert.deepEqual(hits.invertStageTransform(225, 160, stageRect, squish), { x: 210, y: 120 });
  const singular = hits.invertStageTransform(170, 180, stageRect, { d: 0 });
  assert.equal(hits.mapClientToMediaPoint({ ...media, inversePoint: singular }).inside, false);
});

test('normalized zone precedence keeps horns, face and tail distinct from overlapping regions', () => {
  const zone = hits.detectZoneFromNormalized;
  assert.equal(zone(0.5, 0.2), 'horns');
  assert.equal(zone(0.5, 0.3), 'face');
  assert.equal(zone(0.36, 0.32), 'head');
  assert.equal(zone(0.65, 0.7), 'tail');
  assert.equal(zone(0.5, 0.7), 'body');
  assert.equal(zone(0.1, 0.2, { tail: { x: [0, 0.25], y: [0, 0.25] } }), 'tail');
  assert.equal(zone(-0.1, 0.2), null);
  assert.equal(zone(null, null), null);
});

test('video alpha samples one in-bounds pixel at all four corners and skips letterboxing', () => {
  const source = { videoWidth: 640, videoHeight: 360, width: 320, height: 320 };
  let alpha = 16;
  const draws = [];
  const canvas = {
    getContext: () => ({
      clearRect: (...args) => draws.push(args),
      drawImage: (...args) => draws.push(args),
      getImageData(...args) {
        draws.push(args);
        return { data: [0, 0, 0, alpha] };
      },
    }),
  };
  const zones = hits.createHitZones({
    stageWrap: {
      ownerDocument: { createElement: () => canvas },
      getBoundingClientRect: () => stageRect,
    },
    renderer: { getActiveMediaElement: () => source },
  });
  assert.deepEqual([canvas.width, canvas.height], [1, 1]);
  assert.equal(zones.isOpaqueAt(170, 89), false);
  assert.equal(zones.detectZone(170, 89), null);
  assert.deepEqual(draws, []);
  assert.equal(zones.detectZone(170, 108), 'horns');
  assert.equal(zones.isOpaqueAt(170, 108), false);
  assert.deepEqual(draws, [
    [0, 0, 1, 1],
    [source, 320, 36, 1, 1, 0, 0, 1, 1],
    [0, 0, 1, 1],
  ]);
  alpha = 17;
  assert.equal(zones.isOpaqueAt(170, 108), true);
  assert.equal(draws.length, 6);
  for (const [x, sx] of [[10, 0], [329.99, 639]]) {
    for (const [y, sy] of [[90, 0], [269.99, 359]]) {
      assert.equal(zones.isOpaqueAt(x, y), true);
      assert.deepEqual(draws.slice(-3), [
        [0, 0, 1, 1], [source, sx, sy, 1, 1, 0, 0, 1, 1], [0, 0, 1, 1],
      ]);
    }
  }
  assert.equal(zones.isOpaqueAt(330, 90), false);
  assert.equal(zones.isOpaqueAt(10, 270), false);
  source.videoWidth = 0;
  assert.equal(zones.isOpaqueAt(170, 108), false);
  assert.equal(draws.length, 18);
});

test('the layout origin survives a peek transform, including parent borders and scrolling', () => {
  const stageWrap = {
    ownerDocument: {
      createElement: () => ({ getContext: () => ({}) }),
      defaultView: {
        getComputedStyle: () => ({ transform: 'matrix(0,1,-1,0,-100,5)', transformOrigin: '160px 320px' }),
        DOMMatrix: class {
          constructor(css) {
            assert.equal(css, 'matrix(0,1,-1,0,-100,5)');
            Object.assign(this, { a: 0, b: 1, c: -1, d: 0, e: -100, f: 5 });
          }
        },
      },
    },
    offsetParent: {
      getBoundingClientRect: () => ({ left: 6, top: 16 }),
      clientLeft: 1, clientTop: 2, scrollLeft: 5, scrollTop: 6,
    },
    offsetLeft: 8, offsetTop: 8, offsetWidth: 320, offsetHeight: 320,
    getBoundingClientRect: () => assert.fail('the transformed bounds are not the layout box'),
  };
  const zones = hits.createHitZones({
    stageWrap, renderer: { getActiveMediaElement: () => ({ width: 640, height: 360 }) },
  });
  assert.equal(zones.detectZone(275, 345), 'head');
  assert.equal(zones.detectZone(330, 345), null);
});

for (const degrees of [45, 90, 180, 270]) {
  test('wall-crawl samples the same media pixel and zone at ' + degrees + ' degrees', () => {
    const radians = degrees * Math.PI / 180;
    const a = Math.cos(radians), b = Math.sin(radians);
    // Screen-axis subpixel motion is added to the turn correction before rotation is sampled.
    const e = (degrees === 45 ? 12 : 0) + 0.375, f = (degrees === 45 ? -12 : 0) - 0.25;
    const project = (x, y) => [
      160 + e + a * (x - 160) - b * (y - 160),
      280 + f + b * (x - 160) + a * (y - 160),
    ];
    let pixel;
    const stageWrap = {
      ownerDocument: {
        createElement: () => ({ getContext: () => ({
          clearRect() {},
          drawImage(_media, x, y) { pixel = [x, y]; },
          getImageData: () => ({ data: [0, 0, 0, pixel[1] > 256 ? 255 : 0] }),
        }) }),
        defaultView: {
          getComputedStyle: () => ({ transform: 'matrix(...)', transformOrigin: degrees === 180 ? 'center' : '160px 160px' }),
          DOMMatrix: class { constructor() { Object.assign(this, { a, b, c: -b, d: a, e, f }); } },
        },
      },
      offsetParent: {
        getBoundingClientRect: () => ({ left: 0, top: 0 }),
        clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0,
      },
      offsetLeft: 0, offsetTop: 120, offsetWidth: 320, offsetHeight: 320,
    };
    const zones = hits.createHitZones({
      stageWrap, renderer: { getActiveMediaElement: () => ({ videoWidth: 512, videoHeight: 512 }) },
    });
    const tail = project(224, 240.2);
    assert.equal(zones.isOpaqueAt(...tail), true);
    assert.deepEqual(pixel, [358, 384]);
    assert.equal(zones.detectZone(...tail), 'tail');
    assert.equal(zones.isOpaqueAt(...project(145, 90)), false);
    assert.equal(zones.detectZone(...project(-10, 120)), null);
  });
}
