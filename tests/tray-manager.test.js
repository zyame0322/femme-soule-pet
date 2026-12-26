'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { buildFallbackTrayBitmap, createTrayManager, loadIcon, loadOptionalIcon } = require('../src/main/tray-manager');

test('托盘优先读取实际 ICO，解码失败再尝试 PNG，缺失时窗口可省略图标', () => {
  const assets = path.resolve(__dirname, '../assets');
  const ico = path.join(assets, 'tray-icon.ico');
  const png = path.join(assets, 'tray-icon.png');
  const nativeImage = { createFromPath: file => ({ file, isEmpty: () => false }) };
  assert.equal(loadIcon(assets, nativeImage).file, ico);
  assert.equal(loadOptionalIcon(assets, nativeImage).file, ico);
  assert.equal(loadOptionalIcon(assets, {
    createFromPath: file => ({ file, isEmpty: () => file === ico }),
  }).file, png);
  assert.equal(loadOptionalIcon(path.join(assets, 'missing'), nativeImage), undefined);
  assert.equal(loadOptionalIcon(assets, { createFromPath() { throw new Error('解码失败'); } }), undefined);
});

function fixture(nativeImage, failMenu = false) {
  const lifecycle = [];
  class Tray extends EventEmitter {
    constructor(image) {
      super();
      lifecycle.push(image);
    }
    setToolTip() {}
    setContextMenu() {
      if (failMenu) throw new Error('menu failed');
    }
    destroy() { lifecycle.push('destroyed'); }
  }
  const create = () => createTrayManager({
    repoRoot: __dirname,
    config: { features: {}, pet: { activePack: 'test' } },
    electron: { nativeImage, Tray, Menu: { buildFromTemplate: items => items } },
    windowManager: { isClickThroughLocked: () => false, isGamePaused: () => false },
  });
  return { create, lifecycle };
}

test('P2-01 Windows tray uses exact BGRA bytes at both 1x and 2x scales', () => {
  const representations = [];
  const image = {
    isEmpty: () => representations.length === 0,
    addRepresentation: rep => representations.push(rep),
  };
  const { create, lifecycle } = fixture({ createEmpty: () => image });
  const tray = create();
  assert.deepEqual(lifecycle, [image]);
  assert.equal(representations.length, 2);
  for (const scaleFactor of [1, 2]) {
    const size = 16 * scaleFactor;
    const { buffer, ...options } = representations[scaleFactor - 1];
    assert.deepEqual(options, { scaleFactor, width: size, height: size });
    assert.equal(buffer.length, 4 * size * size);
    assert.deepEqual(buffer, buildFallbackTrayBitmap(size));
    function pixel(x, y) {
      const offset = 4 * (y * size + x);
      return Array.from(buffer.subarray(offset, offset + 4));
    }
    assert.deepEqual(pixel(0, 0), [0, 0, 0, 0]);
    assert.deepEqual(pixel(size / 2, size / 2), [255, 241, 255, 255]);
    assert.deepEqual(pixel(size / 4, size / 4), [186, 65, 239, 255]); // #ef41ba
    assert.deepEqual(pixel(size / 2, 0), [39, 17, 35, 255]);
  }
  tray.dispose();
  tray.dispose();
  assert.deepEqual(lifecycle, [image, 'destroyed']);
});

test('P2-01 missing or empty representations use the 16 DIP bitmap and reject an empty icon', () => {
  for (const empty of [{}, { addRepresentation() {}, isEmpty: () => true }]) {
    let invalid = false;
    const icon = { isEmpty: () => invalid };
    const { create, lifecycle } = fixture({
      createEmpty: () => empty,
      createFromBitmap: (buffer, size) => {
        assert.deepEqual(buffer, buildFallbackTrayBitmap());
        assert.deepEqual(size, { width: 16, height: 16 });
        return icon;
      },
    });
    create().dispose();
    invalid = true;
    assert.throws(create, /non-empty tray icon/);
    assert.deepEqual(lifecycle, [icon, 'destroyed']);
  }
});

test('P1-07 failed tray menu setup destroys the partially initialized native tray', () => {
  const image = { isEmpty: () => false };
  const { create, lifecycle } = fixture({ createFromBitmap: () => image }, true);
  assert.throws(create, /menu failed/);
  assert.deepEqual(lifecycle, [image, 'destroyed']);
});
