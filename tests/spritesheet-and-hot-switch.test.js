'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { createTrayManager } = require('../src/main/tray-manager');
const {
  collectPackAssetUrls, existingAssetUrls, listValidPacks, loadPack, registerIpcBridge, validateAndNormalizeManifest,
} = require('../src/main/ipc-bridge');

// A virtual clock keeps frame boundaries, suspended deadlines and late events reproducible.
async function spriteHarness(t, canvasSize, extraUrls = {}) {
  const { createPetRenderer } = await import('../src/renderer/core/renderer-adapter.js');
  const images = [], draws = [], labels = [], changes = [];
  const frames = new Map();
  const timers = new Set();
  let clock = 0, nextFrame = 0;
  const context = new Proxy({
    drawImage: (...args) => draws.push(args),
    fillText: text => labels.push(text),
  }, { get: (target, key) => target[key] ?? (() => {}) });
  const container = { replaceChildren(...children) { this.children = children; } };
  const canvas = { style: {}, getContext: () => context, remove: () => container.replaceChildren() };
  const previous = globalThis.document;
  globalThis.document = { createElement(tag) { assert.equal(tag, 'canvas'); return canvas; } };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const task = { fn, ms };
    timers.add(task);
    return task;
  });
  t.mock.method(globalThis, 'clearTimeout', task => timers.delete(task));
  const renderer = createPetRenderer({
    container, packManifest: { rendererType: 'sprite-sheet', canvas: canvasSize, animations: {} },
    resolvedAssetUrls: {
      'grid.png': 'file:///grid.png', 'a.png': 'file:///a.png', 'b.webp': 'file:///b.webp', ...extraUrls,
    },
    now: () => clock, loadTimeoutMs: 100,
    createImage() {
      const image = { naturalWidth: 600, naturalHeight: 200 };
      images.push(image);
      return image;
    },
    raf(fn) { frames.set(nextFrame, fn); return nextFrame++; },
    cancelRaf: id => frames.delete(id),
    onMediaChanged: () => changes.push(renderer.getActiveMediaElement()),
  });
  t.after(() => renderer.dispose());
  function step(ms) {
    assert.equal(frames.size, 1);
    const [[id, fn]] = frames;
    frames.delete(id);
    clock += ms;
    fn(clock);
    return fn;
  }
  function fire(ms) {
    assert.deepEqual([...timers].map(task => task.ms), [ms]);
    const [task] = timers;
    timers.delete(task);
    clock += ms;
    task.fn();
    return task.fn;
  }
  return { renderer, container, canvas, images, labels, changes, draws, frames, timers,
    step, fire, advance(ms) { clock += ms; } };
}

test('sprite atlas draws row-major cells, skips padding and caps a delayed RAF at 100ms', async t => {
  const { renderer, container, canvas, images, draws, changes, labels, step, frames } =
    await spriteHarness(t, { width: 4096, height: 1024 });
  assert.deepEqual(container.children, [canvas]);
  assert.deepEqual([canvas.width, canvas.height], [2048, 512]);
  assert.doesNotMatch(labels.at(-1), /尚未接入/);
  renderer.play({ clip: { file: 'grid.png', cols: 3, rows: 2, frames: 4 } });
  const [atlas] = images;
  assert.equal(atlas.src, 'file:///grid.png');
  atlas.onload();
  assert.deepEqual(changes, [canvas]);
  const initialLabels = labels.length;
  renderer.setStageLabel('B');
  assert.equal(labels.length, initialLabels);
  for (const dt of [100, 100, 3000, 100]) step(dt);
  assert.deepEqual(draws, [[0, 0], [200, 0], [400, 0], [0, 100], [0, 0]]
    .map(([x, y]) => [atlas, x, y, 200, 100, 512, 0, 1024, 512]));
  const [late] = frames.values();
  renderer.dispose();
  late(8000);
  assert.equal(draws.length, 5);
  assert.equal(frames.size, 0);
  assert.deepEqual(container.children, []);
});

test('portrait canvas scales both dimensions and anchors a wide atlas cell to its ground line', async t => {
  const { renderer, canvas, images, draws } =
    await spriteHarness(t, { width: 1024, height: 4096, groundYRatio: 0.75 });
  assert.deepEqual([canvas.width, canvas.height], [512, 2048]);
  renderer.play({ clip: { file: 'grid.png', cols: 3, rows: 1 } });
  images[0].onload();
  assert.deepEqual(draws[0], [images[0], 0, 0, 200, 200, 0, 1152, 512, 512]);
  renderer.play({ clip: { file: 'grid.png', cols: 3, rows: 1 } });
  images[1].naturalHeight = 800;
  images[1].onload();
  assert.deepEqual(draws[1], [images[1], 0, 0, 200, 800, 0, 0, 512, 2048]);
});

test('extreme ratios pad the 64px backing canvas without stretching the image', async t => {
  const { renderer, canvas, images, draws } = await spriteHarness(t, { width: 64, height: 4096 });
  assert.deepEqual([canvas.width, canvas.height], [64, 2048]);
  renderer.play({ clip: { frames: ['a.png'] } });
  Object.assign(images[0], { naturalWidth: 64, naturalHeight: 4096 });
  images[0].onload();
  assert.deepEqual(draws[0], [images[0], 16, 0, 32, 2048]);
});

test('non-integral atlas cells fall back without drawing partial frames or leaking animation ticks', async t => {
  const { renderer, images, labels, draws, frames, fire } = await spriteHarness(t);
  let ended = 0;
  for (const [cols, rows] of [[7, 2], [2, 3], [2, 256]]) {
    renderer.play({ clip: { file: 'grid.png', cols, rows }, loop: false, onEnded: () => ended++ });
    images.at(-1).onload();
    assert.match(labels.at(-1), /缺少或无法播放 SpriteSheet/);
    assert.equal(draws.length + frames.size, 0);
    fire(1200);
  }
  assert.equal(ended, 3);
});

test('sprite sequences preload in any order and preserve frame and fractional progress over pause', async t => {
  const { renderer, images, draws, frames, timers, step, advance } = await spriteHarness(t);
  let ended = 0;
  renderer.play({ file: 'a.png', clip: { frames: ['a.png', 'b.webp'], fps: 20 },
    loop: false, onEnded: () => ended++ });
  const [a, b] = images;
  a.naturalWidth = a.naturalHeight;
  Object.assign(b, { naturalWidth: 320, naturalHeight: 180 });
  assert.deepEqual(images.map(image => image.src), ['file:///a.png', 'file:///b.webp']);
  const lateError = b.onerror;
  b.onload();
  lateError();
  assert.equal(draws.length, 0);
  renderer.pause();
  a.onload();
  assert.equal(timers.size + frames.size + draws.length, 0);
  advance(5000);
  renderer.resume();
  assert.deepEqual(draws, [[a, 140, 0, 360, 360]]);
  step(32);
  const [cancelled] = frames.values();
  advance(15); // Pause between animation frames at 47ms of active time.
  renderer.pause();
  assert.equal(frames.size, 0);
  advance(60_000);
  renderer.resume();
  cancelled(60_000);
  step(2);
  assert.equal(draws.length, 1);
  step(1);
  assert.deepEqual(draws.at(-1), [b, 0, 0, 640, 360]);
  assert.equal(ended, 0);
  step(30);
  advance(15); // The last RAF ran at 80ms, but the pause begins at 95ms.
  renderer.pause();
  advance(8000);
  assert.equal(ended, 0);
  renderer.resume();
  step(4);
  assert.equal(ended, 0);
  const finalTick = step(1);
  finalTick(100_000);
  renderer.pause();
  renderer.resume();
  assert.equal(ended, 1);
  assert.equal(frames.size + timers.size, 0);
});

test('pause clamps an unusually long pre-pause interval to one tenth of a second', async t => {
  const { renderer, images, step, advance } = await spriteHarness(t);
  let ended = 0;
  renderer.play({ clip: { frames: ['a.png', 'b.webp'], fps: 10 }, loop: false, onEnded: () => ended++ });
  for (const image of images) image.onload();
  advance(5000);
  renderer.pause();
  advance(8000);
  renderer.resume();
  step(99);
  assert.equal(ended, 0);
  step(1);
  assert.equal(ended, 1);
});

test('sequence preload deduplicates resolved URLs while retaining every repeated frame', async t => {
  const { renderer, images, draws, step, frames } = await spriteHarness(t, undefined, { alias: 'file:///a.png' });
  let ended = 0;
  renderer.play({ clip: { frames: [...Array(99).fill('a.png'), 'alias'] }, loop: false, onEnded: () => ended++ });
  assert.equal(images.length, 1);
  images[0].onload();
  for (let i = 0; i < 99; i++) step(100);
  assert.equal(draws.length, 100);
  assert.ok(draws.every(draw => draw[0] === images[0]));
  assert.equal(ended, 0);
  step(100);
  assert.equal(ended, 1);
  assert.equal(frames.size, 0);
});

test('sprite image loading bounds concurrency and total decoded pixels', async t => {
  const urls = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + '.png', 'file:///' + i + '.png']));
  const { renderer, images, draws, labels, frames, timers } = await spriteHarness(t, undefined, urls);
  renderer.play({ clip: { frames: Object.keys(urls) } });
  assert.equal(images.length, 4);
  Object.assign(images[0], { naturalWidth: 8192, naturalHeight: 8192 });
  images[0].onload();
  assert.equal(images.length, 5);
  images[1].onload();
  assert.equal(images.length, 5);
  assert.ok(images.every(image => !image.onload && !image.onerror));
  assert.match(labels.at(-1), /缺少或无法播放 SpriteSheet/);
  renderer.play({ file: 'grid.png' });
  Object.assign(images.at(-1), { naturalWidth: 100000, naturalHeight: 100000 });
  images.at(-1).onload();
  assert.match(labels.at(-1), /缺少或无法播放 SpriteSheet/);
  assert.equal(draws.length + timers.size + frames.size, 0);
});

test('a file-only sprite plays for one complete frame and can start another clip from onEnded', async t => {
  const { renderer, images, draws, step, frames } = await spriteHarness(t);
  let ended = 0;
  renderer.play({ file: 'grid.png', loop: false, onEnded() {
    ended++;
    renderer.play({ clip: { file: 'grid.png', cols: 3, rows: 2, fps: 30 } });
  } });
  images[0].naturalHeight = 300;
  images[0].onload();
  assert.deepEqual(draws[0], [images[0], 0, 0, 600, 300, 0, 20, 640, 320]);
  step(99);
  assert.equal(ended, 0);
  const late = step(1);
  images[1].onload();
  late(200);
  assert.equal(ended, 1);
  assert.equal(frames.size, 1);
  step(100);
  assert.deepEqual(draws.at(-1).slice(1, 5), [0, 100, 200, 100]);
});

test('pause at the last sprite draw defers completion once, even after a late RAF callback', async t => {
  const { renderer, canvas, images, step, fire, timers, frames } = await spriteHarness(t);
  let ended = 0;
  renderer.play({ clip: { file: 'grid.png', cols: 2, rows: 1, fps: 20, loop: false }, onEnded: () => ended++ });
  images[0].onload();
  canvas.getContext('2d').drawImage = () => renderer.pause();
  const late = step(100);
  assert.equal(ended + timers.size + frames.size, 0);
  renderer.resume();
  late(1000);
  const callback = fire(0);
  callback();
  assert.equal(ended, 1);
  assert.equal(timers.size + frames.size, 0);
});

test('sprite load timeout and fallback completion spend only unpaused time', async t => {
  const { renderer, images, draws, labels, timers, frames, advance, fire } = await spriteHarness(t);
  let ended = 0;
  renderer.play({ file: 'grid.png', loop: false, label: 'bow', onEnded: () => ended++ });
  const [image] = images;
  const late = [image.onload, image.onerror, [...timers][0].fn];
  advance(37);
  renderer.pause();
  assert.equal(timers.size, 0);
  advance(8000);
  renderer.resume();
  late[2]();
  fire(63);
  assert.deepEqual([image.onload, image.onerror], [null, null]);
  assert.match(labels.at(-1), /SpriteSheet.*bow/);
  late.forEach(fn => fn());
  assert.equal(draws.length + frames.size, 0);
  advance(100);
  renderer.pause();
  assert.equal(timers.size, 0);
  advance(5000);
  renderer.resume();
  assert.equal(ended, 0);
  const stale = fire(1100);
  stale();
  assert.equal(ended, 1);
  assert.equal(timers.size, 0);
});

test('missing, failed or undecodable sprite frames fall back for 1200ms without stale images', async t => {
  const { renderer, images, labels, draws, fire } = await spriteHarness(t);
  let ended = 0;
  const play = frames => renderer.play({ clip: { frames }, loop: false, onEnded: () => ended++ });
  play(['a.png', 'missing.png']);
  assert.match(labels.at(-1), /缺少或无法播放/);
  assert.equal(images.length, 0);
  fire(1200);
  play(['a.png', 'b.webp']);
  const late = images[0].onload;
  images[1].onerror();
  late();
  for (const image of images) assert.deepEqual([image.onload, image.onerror], [null, null]);
  fire(1200);
  play(['a.png']);
  images[2].naturalWidth = 0;
  images[2].onload();
  fire(1200);
  assert.equal(ended, 3);
  assert.equal(draws.length, 0);
});

test('superseded sprite loads, animation ticks and disposed requests cannot redraw or complete', async t => {
  const { renderer, images, timers, frames, draws, changes } = await spriteHarness(t);
  const play = () => renderer.play({ clip: { file: 'grid.png', cols: 2, rows: 1 },
    loop: false, onEnded: () => assert.fail('stale completion') });
  play();
  const stale = [images[0].onload, images[0].onerror, [...timers][0].fn];
  play();
  images[1].onload();
  stale.push(...frames.values());
  play();
  stale.forEach(fn => fn(100));
  assert.equal(timers.size, 1);
  assert.equal(frames.size, 0);
  stale.push(images[2].onload, images[2].onerror, [...timers][0].fn);
  renderer.dispose();
  stale.forEach(fn => fn(200));
  play();
  assert.equal(images.length, 3);
  for (const image of images) assert.deepEqual([image.onload, image.onerror], [null, null]);
  assert.equal(draws.length, 1);
  assert.equal(changes.length, 1);
  assert.equal(timers.size + frames.size, 0);
});

test('hit testing samples one alpha pixel from the actual sprite canvas and skips letterboxing', async t => {
  const { createHitZones } = await import('../src/renderer/core/hit-zones.js');
  const { renderer, canvas, images, step } = await spriteHarness(t);
  renderer.play({ clip: { file: 'grid.png', cols: 2, rows: 1 } });
  images[0].onload();
  let alpha = 16;
  const samples = [];
  const sample = { getContext: () => ({
    clearRect() {},
    drawImage: (...args) => samples.push(args),
    getImageData: () => ({ data: [0, 0, 0, alpha] }),
  }) };
  const zones = createHitZones({ renderer, stageWrap: {
    ownerDocument: { createElement: () => sample },
    getBoundingClientRect: () => ({ width: 320, height: 320, left: 0, top: 0 }),
  } });
  assert.deepEqual([sample.width, sample.height], [1, 1]);
  assert.equal(zones.isOpaqueAt(160, 69), false);
  assert.equal(zones.isOpaqueAt(160, 160), false);
  step(100);
  alpha = 17;
  assert.equal(zones.isOpaqueAt(160, 160), true);
  assert.deepEqual(samples, Array(2).fill([canvas, 320, 180, 1, 1, 0, 0, 1, 1]));
  const next = { width: 128, height: 128 };
  zones.setPack({ getActiveMediaElement: () => next }, { hitZones: { tail: { x: [0.4, 0.6], y: [0.4, 0.6] } } });
  assert.equal(zones.detectZone(160, 160), 'tail');
  assert.equal(zones.isOpaqueAt(160, 160), true);
  assert.deepEqual(samples.at(-1), [next, 64, 64, 1, 1, 0, 0, 1, 1]);
});

function packFixture(t) {
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-switch-')));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const packsRoot = path.join(repoRoot, 'pet-packs');
  function writePack(id, data) {
    const dir = path.join(packsRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pack.json'), typeof data === 'string' ? data : JSON.stringify(data));
    return dir;
  }
  return { repoRoot, packsRoot, writePack };
}

function spriteManifest(clip) {
  return { rendererType: 'sprite-sheet', animations: { actions: { wave: clip } } };
}

test('sprite manifests accept atlas and sequence clips in partial idle, action and sleep packs', () => {
  const atlas = { file: 'a.PNG', cols: 256, rows: 1, frames: 256, fps: 120, weight: 0.5, loop: false };
  const sequence = { frames: ['one.png', 'two.webp'], fps: 7.5, loop: true };
  const canvas = { width: 64, height: 4096, groundYRatio: 1 };
  for (const animations of [
    { idle: { B: [atlas, sequence] } }, { actions: { wave: sequence } },
    { sleep: { start: [sequence], loop: [atlas] } },
  ]) {
    const manifest = validateAndNormalizeManifest({ rendererType: 'sprite-sheet', animations, canvas });
    assert.deepEqual(manifest.canvas, canvas);
    for (const [key, value] of Object.entries(animations)) assert.deepEqual(manifest.animations[key], value);
  }
  for (const animations of [{}, { idle: { A: [] } }, { sleep: { end: ['one.png'] } },
    { actions: { wave: sequence }, idle: { A: [atlas, null] } }]) {
    assert.equal(validateAndNormalizeManifest({ rendererType: 'sprite-sheet', animations }), null);
  }
});

test('sprite manifests reject ambiguous clips, invalid frame counts, timing and canvas bounds', () => {
  const atlas = { file: 'atlas.png', cols: 3, rows: 2 };
  for (const changes of [{ cols: 0 }, { cols: 1.5 }, { rows: '1' }, { rows: 257 }, { frames: 0 },
    { frames: 7 }, { frames: 0.1 }, { frames: ['one.png'] }, { file: '' }, { fps: 0 }, { fps: Infinity },
    { fps: 121 }, { loop: 1 }, { weight: -2 }]) {
    assert.equal(validateAndNormalizeManifest(spriteManifest({ ...atlas, ...changes })), null);
  }
  for (const clip of [{ frames: [] }, { frames: ['a', ' '] }, { frames: [1] }, { file: 'a.png' }]) {
    assert.equal(validateAndNormalizeManifest(spriteManifest(clip)), null);
  }
  for (const canvas of [null, [], { width: 63, height: 64 }, { width: 4096, height: 4097 },
    { width: 64.1, height: 64 }, { width: 64, height: 64, groundYRatio: 0 },
    { width: 64, height: 64, groundYRatio: 1.01 }]) {
    assert.equal(validateAndNormalizeManifest({ ...spriteManifest(atlas), canvas }), null);
  }
});

test('sprite and WebM asset lists isolate media, conflicting keys and escaped real paths', t => {
  const { repoRoot, writePack } = packFixture(t);
  const manifest = {
    rendererType: 'sprite-sheet',
    animations: {
      idle: { A: [{ file: '图 #1.PNG', cols: 1, rows: 1, sourceHint: 'ignore.png' }] },
      actions: { wave: { frames: ['b.webp', 'c.webm', '../escape.png', '..\\bad.webp', 'dual.png'] } },
      sleep: { end: [{ frames: ['sleep.png', 'escape.png', 'fake.png', 'bad.jpg'] }] },
    },
    sfx: { bell: 'bell.wav', bad: 'dual.png' },
  };
  const dir = writePack('demo', manifest);
  const allowed = ['图 #1.PNG', 'b.webp', 'sleep.png', 'bell.wav'];
  for (const key of [...allowed, 'c.webm', 'dual.png', 'escape.png', 'fake.png']) {
    fs.writeFileSync(path.join(dir, key), '');
  }
  const realpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', file => {
    if (file === path.join(dir, 'escape.png')) return path.join(repoRoot, 'external.png');
    if (file === path.join(dir, 'fake.png')) return path.join(dir, 'c.webm');
    return realpath(file);
  });
  assert.deepEqual(Object.keys(collectPackAssetUrls(dir, manifest)).sort(), [...allowed, 'escape.png', 'fake.png'].sort());
  const urls = existingAssetUrls(dir, manifest);
  assert.deepEqual(Object.keys(urls).sort(), allowed.sort());
  for (const key of allowed) assert.equal(urls[key], pathToFileURL(path.join(dir, key)).href);
  const webm = { rendererType: 'webm-alpha', animations: { sleep: { start: ['图 #1.PNG', 'b.webp', 'c.webm'] } } };
  assert.deepEqual(Object.keys(existingAssetUrls(dir, webm)), ['c.webm']);
});

test('IPC and tray share valid pack enumeration, switch atomically and reject unsafe pack IDs', async t => {
  const { repoRoot, packsRoot, writePack } = packFixture(t);
  const dir = writePack('chibi', { ...spriteManifest({ frames: ['a.png', 'b.webp'] }), name: 'Q 版' });
  fs.writeFileSync(path.join(dir, 'a.png'), '');
  writePack('bad', spriteManifest({ frames: [] }));
  writePack('broken', '{"secret":');
  writePack('old', { animations: { sleep: { start: ['intro.webm'] } } });
  const config = { pet: { activePack: 'old' } };
  const event = {}, handlers = new Map(), changes = [], resets = [];
  t.after(registerIpcBridge({
    isDevMode: true, repoRoot, config, windowManager: { isPetFrame: sender => sender === event, isPaused: () => false },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
    onPackChanged: id => changes.push([id, config.pet.activePack]),
    rebuildMenu: () => resets.push(config.pet.activePack),
  }));
  const packs = listValidPacks(packsRoot);
  assert.deepEqual(await handlers.get('pet:list-packs')(event), packs);
  assert.deepEqual(packs.map(p => p.id).sort(), ['chibi', 'old']);
  assert.equal(packs.find(p => p.id === 'chibi').name, 'Q 版');
  const invoke = handlers.get('pet:switch-pack');
  assert.equal((await invoke({}, 'chibi')).error, 'forbidden');
  for (const id of [null, '', ' ', '..', 'C:alt', '../chibi', 'chibi\\other', 'chibi.', 'a\0b']) {
    assert.equal((await invoke(event, id)).error, 'invalid_arguments');
    assert.equal(loadPack(packsRoot, id), null);
  }
  const result = await invoke(event, 'chibi');
  assert.equal(result.ok, true);
  assert.equal(result.fallbackPack, false);
  assert.equal(result.packId, 'chibi');
  assert.equal(result.packManifest.rendererType, 'sprite-sheet');
  assert.deepEqual(Object.keys(result.resolvedAssetUrls), ['a.png']);
  assert.equal('packDir' in result, false);
  for (const id of ['missing', 'bad', 'broken']) {
    assert.deepEqual(await invoke(event, id), { ok: false, error: '角色包不存在或清单结构无效' });
    assert.equal(config.pet.activePack, 'chibi');
  }
  assert.deepEqual(changes, [['chibi', 'chibi']]);
  assert.deepEqual(resets, []);
});

test('a failed native menu refresh leaves the main process on the rendered pack', async t => {
  const { repoRoot, writePack } = packFixture(t);
  writePack('valid', spriteManifest({ frames: ['a.png'] }));
  const handlers = new Map();
  const config = { pet: { activePack: 'old' } };
  t.after(registerIpcBridge({
    isDevMode: true, repoRoot, config, windowManager: { isPetFrame: () => true, isPaused: () => false },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
    onPackChanged() { throw new Error('menu failed'); },
  }));
  assert.equal((await handlers.get('pet:switch-pack')({}, 'valid')).ok, false);
  assert.equal(config.pet.activePack, 'old');
});

function packCheck(root, cwd, ...args) {
  const script = path.join(root, 'scripts/validate_pack.mjs');
  const result = spawnSync(process.execPath, [script, '--json', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, report.ok ? 0 : 1);
  return report;
}

test('pack validator finds the shipped manifests from an unrelated cwd with conflicting packs', t => {
  const { repoRoot, writePack } = packFixture(t);
  for (const id of ['femme-official-demo', 'femme-chibi-spritesheet-template']) {
    writePack(id, '{}');
    const report = packCheck(path.resolve(__dirname, '..'), repoRoot, '--pack', id);
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.deepEqual(report.packs.map(pack => pack.id), [id]);
  }
});

test('pack validator distinguishes missing files, strict mode, bad schemas and unsafe paths', t => {
  const { repoRoot, writePack } = packFixture(t);
  for (const file of ['scripts/validate_pack.mjs', 'src/main/pack-inspection.js', 'src/main/runtime-paths.js']) {
    const target = path.join(repoRoot, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, '..', file), target);
  }
  const check = (...args) => packCheck(repoRoot, __dirname, ...args);
  const dir = writePack('partial', spriteManifest({ frames: ['one.webp'] }));
  const report = check();
  assert.equal(report.ok, true);
  assert.deepEqual(report.packs[0].missing, ['one.webp']);
  assert.equal(report.packs[0].warnings.length, 1);
  assert.equal(check('--strict-assets').ok, false);
  fs.writeFileSync(path.join(dir, 'one.webp'), '');
  assert.equal(check('--strict-assets').ok, true);
  writePack('bad', spriteManifest({ frames: [] }));
  writePack('unsafe', spriteManifest({ frames: ['../other.png', 'wrong.webm'] }));
  const all = check();
  assert.equal(all.ok, false);
  assert.deepEqual(all.packs.filter(p => !p.ok).map(p => p.id).sort(), ['bad', 'unsafe']);
  assert.equal(all.packs.find(p => p.id === 'unsafe').errors.length, 2);
  assert.equal(check('--pack', '../partial').ok, false);
});

test('the template keeps official drinks, lines, complete stage coverage and valid agent actions', () => {
  const pack = require('../pet-packs/femme-chibi-spritesheet-template/pack.json');
  const demo = require('../pet-packs/femme-official-demo/pack.json');
  assert.equal(pack.name, '梵·醺儿 · Q版帧序列模板包');
  assert.deepEqual(pack.drinks, demo.drinks);
  assert.deepEqual(pack.lines, demo.lines);
  const { idle, actions, sleep, agentStatus } = pack.animations;
  for (const stage of ['A', 'B', 'C']) {
    assert.ok(idle[stage].length && actions['cheers_' + stage] && actions['drink_' + stage]);
  }
  for (const key of ['puke', 'bow', 'edgePeek', 'focusIdle', ...Object.values(agentStatus)]) assert.ok(actions[key]);
  for (const key of ['start', 'loop', 'end']) assert.ok(sleep[key].length);
});

test('tray rebuilds valid radio choices and tooltip from main-process pack changes', async t => {
  const { repoRoot, writePack } = packFixture(t);
  writePack('first', { name: 'First', animations: { actions: { bow: { file: 'bow.webm' } } } });
  writePack('broken', '{}');
  const config = { features: {}, pet: { activePack: 'first' } };
  const actions = [], handlers = new Map();
  let paused = false, menu, tooltip;
  class Tray extends EventEmitter {
    setToolTip(text) { tooltip = text; }
    setContextMenu(items) { menu = items.find(item => item.label === '切换角色包'); }
    destroy() {}
  }
  const Menu = {
    buildFromTemplate(items) {
      const radios = items.find(item => item.label === '切换角色包').submenu;
      // Model Electron's automatic first selection and native click ordering.
      if (radios.length && !radios.some(item => item.checked)) radios[0].checked = true;
      for (const item of radios) {
        if (item.enabled === false) continue;
        const dispatch = item.click;
        item.click = () => {
          for (const other of radios) other.checked = other === item;
          dispatch(item);
        };
      }
      return items;
    },
  };
  const windowManager = {
    isPetFrame: () => true, isPaused: () => paused, isGamePaused: () => false, isClickThroughLocked: () => false,
  };
  const tray = createTrayManager({
    isDevMode: true,
    repoRoot, config, windowManager, onAction: (...args) => actions.push(args),
    electron: { Tray, Menu, nativeImage: { createFromBitmap: () => ({}) } },
  });
  t.after(tray.dispose);
  t.after(registerIpcBridge({ isDevMode: true, repoRoot, config, windowManager, rebuildMenu: tray.rebuildMenu,
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), removeHandler: id => handlers.delete(id) },
  }));
  assert.match(tooltip, /first/);
  assert.deepEqual(menu.submenu.map(p => [p.label, p.type, p.checked]), [['First', 'radio', true]]);
  writePack('second', { ...spriteManifest({ frames: ['a.webp'] }), name: 'Second' });
  tray.rebuildMenu();
  assert.equal(menu.enabled, true);
  menu.submenu.find(p => p.label === 'Second').click();
  assert.deepEqual(actions, [['switchPack', 'second']]);
  assert.deepEqual(menu.submenu.filter(p => p.checked).map(p => p.label), ['First']);
  assert.equal((await handlers.get('pet:prepare-pack')({}, 'second')).ok, true);
  assert.match(tooltip, /first/);
  assert.deepEqual(menu.submenu.filter(p => p.checked).map(p => p.label), ['First']);
  await handlers.get('pet:switch-pack')({}, actions[0][1]);
  assert.match(tooltip, /second/);
  assert.deepEqual(menu.submenu.filter(p => p.checked).map(p => p.label), ['Second']);
  writePack('second', '{}');
  tray.rebuildMenu();
  assert.deepEqual(menu.submenu[0], { label: '当前不可用 · second', type: 'radio', checked: true, enabled: false });
  assert.equal(menu.submenu[1].checked, false);
  assert.match(tooltip, /当前不可用 · second/);
  menu.submenu[1].click();
  assert.equal(menu.submenu[0].checked, true);
  assert.equal((await handlers.get('pet:switch-pack')({}, 'first')).ok, true);
  assert.deepEqual(menu.submenu.map(p => [p.label, p.checked]), [['First', true]]);
  assert.match(tooltip, /first/);
  assert.doesNotMatch(tooltip, /不可用/);
  paused = true;
  tray.rebuildMenu();
  assert.equal(menu.enabled, false);
});

function sequencePack(prefix) {
  const clip = name => ({ frames: [prefix + name + '.webp', prefix + name + '.png'], fps: 9 });
  return {
    rendererType: 'sprite-sheet', name: prefix,
    animations: {
      idle: { A: [clip('idle')] },
      actions: { focusIdle: clip('focus'), edgePeek: clip('peek'), bow: clip('bow'), cheers_B: clip('cheers') },
      sleep: { start: [clip('start')], loop: [clip('loop')], end: [clip('end')] },
    },
    lines: { sleepRefuse: ['zzz'] }, sfx: { focusEnd: prefix + 'bell.wav' },
    drinks: [{ id: prefix, name: prefix, action: 'bow', delta: 5 }],
  };
}

test('state rebind keeps cooldown, focus time and intoxication, and refreshes optional behavior timers', async t => {
  const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
  const timers = new Map(), sounds = [], plays = [];
  const machine = createPetStateMachine({
    config: { features: { threeStageSleep: true }, intoxication: { initialScore: 42, soberDecayPerMinute: 1 } },
    packManifest: sequencePack('old'), renderer: { play() {} },
    bus: { emit() {} }, audio: { play: (key, { file }) => sounds.push([key, file]) }, now: () => 100,
    setIntervalFn(fn, ms) { timers.set(fn, ms); return fn; }, clearIntervalFn: fn => timers.delete(fn),
  });
  t.after(machine.dispose);
  machine.start();
  for (let i = 0; i < 5; ++i) machine.handlePoke('body');
  machine.toggleFocusMode(3 / 60);
  const tick = [...timers.keys()].find(fn => timers.get(fn) === 1000);
  tick();
  const before = machine.getState();
  assert.equal(before.pokeCooldownUntil, 20100);
  assert.equal(before.focusRemainingSec, 2);
  const renderer = { play: spec => plays.push(spec) };
  const next = sequencePack('new');
  machine.setPack({ ...next, lines: {} }, renderer);
  assert.equal(timers.size, 2);
  for (let i = 0; i < 3; ++i) machine.setPack(next, renderer);
  assert.deepEqual(machine.getState(), before);
  assert.equal(plays.at(-1).clip, next.animations.actions.focusIdle);
  assert.deepEqual([...timers.values()].sort((a, b) => a - b), [1000, 45000, 60000]);
  tick();
  assert.equal(machine.getState().focusRemainingSec, 1);
  machine.setPaused(true);
  machine.setPack(next, renderer);
  tick();
  assert.equal(machine.getState().focusRemainingSec, 1);
  assert.equal(timers.size, 0);
  machine.setPaused(false);
  [...timers.keys()].find(fn => timers.get(fn) === 1000)();
  assert.deepEqual(sounds, [['click', undefined], ['click', undefined], ['focusEnd', 'newbell.wav']]);
  assert.equal(plays.at(-1).file, 'newcheers.webp');
  assert.equal(machine.getState().intoxication, 42);
  assert.equal(machine.getState().stage, 'B');
  machine.dispose();
  assert.equal(timers.size, 0);
});

test('action, sleep and edge modes resolve full replacement clips without replaying effects', async t => {
  const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
  const plays = [];
  let messages = 0;
  const renderer = { play: spec => plays.push(spec) };
  const machine = createPetStateMachine({
    config: { features: {} }, packManifest: sequencePack('a'), renderer,
    bus: { emit(event) { if (event === 'bubble:show') messages++; } }, audio: { play() {} },
  });
  t.after(machine.dispose);
  const expectClip = (name, loop) => {
    const spec = plays.at(-1);
    assert.equal(spec.file, name + '.webp');
    assert.equal(spec.file, spec.clip.frames[0]);
    assert.equal(spec.loop, loop);
  };
  machine.start();
  expectClip('aidle', true);
  machine.feedDrink('a');
  const staleAction = plays.at(-1).onEnded;
  machine.setPack(sequencePack('b'), renderer);
  staleAction();
  expectClip('bbow', false);
  assert.equal(messages, 1);
  assert.equal(machine.getState().intoxication, 5);
  plays.at(-1).onEnded();
  expectClip('bidle', true);
  machine.startSleep();
  const staleStart = plays.at(-1).onEnded;
  machine.setPack(sequencePack('c'), renderer);
  staleStart();
  expectClip('cstart', false);
  plays.at(-1).onEnded();
  expectClip('cloop', true);
  machine.setPack(sequencePack('d'), renderer);
  expectClip('dloop', true);
  machine.wakeUp();
  const staleWake = plays.at(-1).onEnded;
  machine.setPack(sequencePack('e'), renderer);
  staleWake();
  expectClip('eend', false);
  plays.at(-1).onEnded();
  machine.setEdgePeek('left');
  const next = sequencePack('f');
  next.animations.actions.edgePeek.loop = false;
  machine.setPack(next, renderer);
  expectClip('fpeek', false);
  assert.equal(machine.getState().edgeSide, 'left');
});

test('edge peek at stages B and C rebinds to the same A-only idle fallback as ordinary idle', async t => {
  const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
  for (const stage of ['B', 'C']) {
    const plays = [];
    const renderer = { play: spec => plays.push(spec) };
    const machine = createPetStateMachine({
      config: {}, packManifest: sequencePack('old'), renderer, bus: { emit() {} }, audio: {},
    });
    t.after(machine.dispose);
    machine.start();
    machine.forceStage(stage);
    machine.setEdgePeek('right');
    const next = sequencePack('new');
    delete next.animations.actions.edgePeek;
    machine.setPack(next, renderer);
    assert.equal(machine.getState().edgeSide, 'right');
    assert.equal(plays.at(-1).stage, stage);
    assert.equal(plays.at(-1).clip, next.animations.idle.A[0]);
    machine.setEdgePeek(null);
    assert.equal(plays.at(-1).clip, next.animations.idle.A[0]);
  }
});

test('only own action, status, idle and sleep keys can select clips', async t => {
  const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
  const plays = [];
  const renderer = { play: spec => plays.push(spec) };
  const inherited = { file: 'inherited.webm' };
  const actions = Object.assign(Object.create({ edgePeek: inherited, focusIdle: inherited }), {
    bow: { file: 'bow.webm' },
  });
  const packManifest = { animations: {
    actions,
    idle: Object.assign(Object.create({ B: [inherited] }), { A: [{ file: 'idle.webm' }] }),
    sleep: Object.assign(Object.create({ start: ['bad.webm'], end: ['bad.webm'] }), { loop: ['loop.webm'] }),
    agentStatus: Object.assign(Object.create({ inherited: 'bow' }), { bad: 'constructor', ok: 'bow' }),
  } };
  const machine = createPetStateMachine({ config: {}, packManifest, renderer, bus: { emit() {} }, audio: {} });
  t.after(machine.dispose);
  machine.start();
  machine.forceStage('B');
  assert.equal(plays.at(-1).file, 'idle.webm');
  for (const key of ['constructor', 'toString', '__proto__']) {
    assert.equal(machine.playOneShotAction(key), false);
    assert.equal(machine.getState().mode, 'idle');
  }
  const idle = plays.at(-1);
  for (const status of ['inherited', 'bad', 'constructor', 'ok']) {
    machine.handleAgentEvent({ status });
    assert.equal(machine.getState().mode, 'idle');
    assert.equal(plays.at(-1), idle, 'unknown status cannot select even an own pack action');
  }
  machine.setEdgePeek('left');
  assert.equal(plays.at(-1).file, 'idle.webm');
  machine.toggleFocusMode();
  assert.equal(plays.at(-1).file, 'idle.webm');
  machine.startSleep();
  assert.equal(plays.at(-1).file, 'loop.webm');
  machine.wakeUp();
  assert.equal(plays.at(-1).file, 'idle.webm');
  assert.ok(machine.playOneShotAction('bow'));
  machine.setPack({ animations: { actions: Object.create(actions) } }, renderer);
  assert.equal(plays.at(-1).file, '');
});

test('audio asset changes detach old sounds, reset throttling and preserve mute and pause', async t => {
  const { createAudioSfx } = await import('../src/renderer/core/audio-sfx.js');
  const sounds = [];
  const previous = globalThis.Audio;
  globalThis.Audio = class {
    constructor(url) { this.url = url; }
    async play() { sounds.push(this); }
    pause() { this.stopped = true; }
    removeAttribute(name) { assert.equal(name, 'src'); this.detached = true; }
  };
  t.after(() => { if (previous === undefined) delete globalThis.Audio; else globalThis.Audio = previous; });
  const audio = createAudioSfx({ config: { features: { sfxAudio: true } }, resolvedAssetUrls: { bell: 'old' } });
  audio.play('bell');
  audio.setAssets({ click: 'new' });
  assert.ok(sounds[0].stopped && sounds[0].detached);
  assert.equal(sounds[0].onended, null);
  audio.play('bell');
  audio.play('click');
  audio.toggleMute();
  audio.setAssets({ click: 'muted' });
  assert.equal(audio.isMuted(), true);
  audio.play('click');
  audio.toggleMute();
  audio.setPaused(true);
  audio.setAssets({ click: 'resumed' });
  audio.play('click');
  audio.setPaused(false);
  audio.play('click');
  audio.dispose();
  assert.deepEqual(sounds.map(s => s.url), ['old', 'new', 'resumed']);
  assert.ok(sounds.every(s => s.stopped && s.detached));
});

test('preload forwards pack IDs and the renderer CSP admits only local images and media', () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, '../src', file), 'utf8');
  let api;
  require('node:vm').runInNewContext(read('preload/preload.js'), { require: () => ({
    ipcRenderer: { invoke: (...args) => args },
    contextBridge: { exposeInMainWorld: (_, bridge) => { api = bridge; } },
  }) });
  assert.deepEqual(api.preparePack('a'), ['pet:prepare-pack', 'a']);
  assert.deepEqual(api.switchPack('a'), ['pet:switch-pack', 'a']);
  const page = read('renderer/index.html');
  assert.match(page, /img-src file:;/);
  assert.match(page, /media-src file:;/);
});

let appId = 0;
async function appHarness(t) {
  const nodes = new Map(), listeners = new Map(), timers = new Set(), frames = new Set();
  const requests = [], commits = [], moves = [], samples = [], releases = [], canvases = [];
  let contextFault = null;
  const ctx = new Proxy({
    drawImage: media => samples.push(media),
    getImageData: () => ({ data: [0, 0, 0, 255] }),
  }, { get: (obj, key) => obj[key] ?? (() => {}) });
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      if (tag === 'canvas') canvases.push(this);
      this.children = [];
      this.style = {};
      this.dataset = {};
      const classes = new Set(['hidden']);
      this.classList = {
        add: name => classes.add(name), contains: name => classes.has(name),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      };
    }
    pause() {}
    load() {}
    removeAttribute(key) { if (key === 'src') this.unloaded = true; }
    contains(target) { return target === window; }
    releasePointerCapture(id) { releases.push(id); }
    getContext() {
      if (contextFault === 'throw') throw new Error('initialization failed');
      return contextFault === 'null' ? null : ctx;
    }
    getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 320 }; }
    appendChild(child) {
      child.remove();
      child.parentNode = this;
      this.children.push(child);
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this);
      this.parentNode = null;
    }
    replaceChildren(...children) {
      for (const child of this.children) child.remove();
      this.children = [];
      for (const child of children) this.appendChild(child);
    }
  }
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id, new Element(id));
    return nodes.get(id);
  }
  const subscribe = key => fn => { listeners.set(key, fn); return () => listeners.delete(key); };
  let bounds = { x: 100, y: 0, width: 320, height: 320 };
  const config = { pet: Object.freeze({ activePack: 'initial' }),
    features: { drinkFeedBar: true, focusCoasterTimer: true, dragAndToss: true } };
  const petBridge = {
    getBootstrap: async () => ({ isDevMode: true, config, bounds, displays: [], packManifest: { drinks: [{ id: 'old', name: 'old' }] } }),
    getCursorAndDisplays: async () => ({ cursor: { x: bounds.x + 160, y: 160 }, bounds }),
    moveWindow: pos => new Promise(resolve => {
      bounds = { ...bounds, ...pos };
      window.screenX = bounds.x;
      const actual = bounds;
      moves.push({ pos, reply: () => resolve({ bounds: actual }) });
    }),
    setFocusState: async () => {}, setInteractive: async () => {},
    onCommand: subscribe('cmd'), onPauseState: subscribe('pause'), onWeather: subscribe('weather'),
    onSysmonAlert: subscribe('alert'), onAgentEvent: subscribe('agent'),
    preparePack: id => new Promise((resolve, reject) => requests.push({ id, resolve, reject })),
    switchPack: id => new Promise((resolve, reject) => commits.push({ id, resolve, reject })),
  };
  for (const [key, value] of Object.entries({
    document: { documentElement: byId('html'), createElement: tag => new Element(tag),
      getElementById: byId, elementFromPoint: () => null },
    window: Object.assign(new EventTarget(), { innerWidth: 320, innerHeight: 320, screenX: 100, screenY: 0, petBridge }),
    requestAnimationFrame: fn => { frames.add(fn); return fn; },
    cancelAnimationFrame: fn => frames.delete(fn),
  })) {
    const old = globalThis[key];
    globalThis[key] = value;
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
  }
  for (const kind of ['Timeout', 'Interval']) {
    t.mock.method(globalThis, 'set' + kind, (fn, ms) => {
      const task = { fn, ms };
      timers.add(task);
      return task;
    });
    t.mock.method(globalThis, 'clear' + kind, task => timers.delete(task));
  }
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await import('../src/renderer/core/app.js?pack-test-' + ++appId);
  await flush();
  const command = listeners.get('cmd');
  const change = payload => command({ action: 'switchPack', payload });
  async function prepare(id) {
    await flush();
    assert.equal(requests.at(-1).id, id);
    requests.at(-1).resolve({ ok: true, packId: id, packManifest: sequencePack(id),
      resolvedAssetUrls: {}, fallbackPack: false });
    await flush();
  }
  function drag(pointerId, x, dx) {
    for (const [type, screenX] of [['pointerdown', x], ['pointermove', x + dx]]) {
      window.dispatchEvent(Object.assign(new Event(type), {
        button: 0, buttons: 1, pointerId, clientX: 160, clientY: 160, screenX, screenY: 160,
      }));
    }
  }
  const container = byId('stage-container');
  return { container, requests, commits, canvases, byId, command, change, prepare, flush, drag,
    config, moves, releases, samples, timers, frames, listeners, setFault(value) { contextFault = value; } };
}

test('app coalesces prepares, commits a detached renderer, rebinds UI and reconciles the cancelled drag', async t => {
  const { container, requests, commits, canvases, byId, command, change, prepare, flush, drag,
    moves, releases, samples, timers } = await appHarness(t);
  const initialChildren = container.children;
  assert.deepEqual(initialChildren.map(el => el.tag), ['video', 'video', 'canvas']);
  command({ action: 'toggleFocusMode' });
  drag(42, 260, 300);
  assert.deepEqual(moves[0].pos, { x: 400, y: 0, kind: 'drag' });
  const first = change('first');
  assert.deepEqual(releases, [42]);
  await flush();
  command({ action: 'openDrinkMenu' });
  assert.equal(byId('drink-menu').classList.contains('hidden'), false);
  const last = change('last');
  assert.deepEqual(requests.map(r => r.id), ['first']);
  await prepare('first');
  await first;
  assert.equal(container.children, initialChildren);
  assert.deepEqual(requests.map(r => r.id), ['first', 'last']);
  assert.equal(commits.length, 0);
  await prepare('last');
  assert.deepEqual(commits.map(c => c.id), ['last']);
  const staged = canvases.at(-1);
  assert.equal(staged.parentNode.tag, 'div');
  assert.equal(container.children, initialChildren);
  assert.ok(!initialChildren[0].unloaded);
  commits[0].resolve({ ok: true });
  await last;
  await flush();
  const [canvas] = container.children;
  assert.equal(canvas, staged);
  assert.equal(canvas.parentNode, container);
  assert.equal(initialChildren[0].unloaded, true);
  assert.equal(container.children.length, 1);
  assert.equal(samples.at(-1), canvas);
  assert.equal(byId('pet-root').dataset.mode, 'focused');
  assert.equal(byId('drink-menu').classList.contains('hidden'), true);
  assert.equal(byId('drink-list').children[0].children[0].textContent, 'last');
  assert.match(byId('bubble-text').textContent, /last/);
  assert.equal([...timers].filter(task => task.ms === 1000).length, 1);
  moves[0].reply();
  await flush();
  drag(43, 560, 10);
  assert.deepEqual(moves[1].pos, { x: 410, y: 0, kind: 'drag' });
  moves[1].reply();
  await flush();
  window.dispatchEvent(new Event('beforeunload'));
});

test('failed preparation, canvas construction and commit leave the live pack intact without stale retries', async t => {
  const { container, requests, commits, canvases, byId, change, prepare, flush, setFault } = await appHarness(t);
  const original = container.children;
  function assertIntact() {
    assert.equal(container.children, original);
    assert.ok(original.every(node => node.parentNode === container && !node.unloaded));
    assert.equal(byId('drink-list').children[0].children[0].textContent, 'old');
    assert.equal(byId('bubble').classList.contains('hidden'), false);
  }
  for (const fault of ['null', 'throw']) {
    setFault(fault);
    const broken = change(fault);
    await prepare(fault);
    await broken;
    assertIntact();
    assert.equal(commits.length, 0);
    assert.ok(!canvases.at(-1).parentNode);
    assert.match(byId('bubble-text').textContent, /切换失败/);
  }
  setFault(null);
  const count = canvases.length;
  const bad = change('bad');
  await flush();
  requests.at(-1).resolve({ ok: false, error: 'invalid pack' });
  await bad;
  assertIntact();
  assert.equal(canvases.length, count);
  assert.equal(commits.length, 0);
  assert.equal(byId('bubble-text').textContent, 'invalid pack');

  for (const kind of ['reject', 'fail']) {
    const failed = change(kind);
    await prepare(kind);
    const detached = canvases.at(-1).parentNode;
    assert.equal(detached.tag, 'div');
    if (kind === 'reject') commits.at(-1).reject(new Error('IPC unavailable'));
    else commits.at(-1).resolve({ ok: false, error: 'operation_failed' });
    await failed;
    assert.equal(detached.children.length, 0);
    assertIntact();
    assert.match(byId('bubble-text').textContent, /切换失败/);
  }
  const lost = change('lost');
  await flush();
  requests.at(-1).reject(new Error('no reply'));
  await lost;
  assertIntact();
  assert.deepEqual(commits.map(c => c.id), ['reject', 'fail']);
  window.dispatchEvent(new Event('beforeunload'));
});

test('app honors a pending commit, blocks paused requests and disposes detached media on unload', async t => {
  const { container, requests, commits, canvases, byId, command, change, prepare, flush,
    config, timers, frames, listeners } = await appHarness(t);
  command({ action: 'toggleFocusMode' });
  const pending = change('accepted');
  await prepare('accepted');
  const failed = change('deleted');
  assert.equal(requests.length, 1);
  commits[0].resolve({ ok: true, packId: 'accepted' });
  await pending;
  await prepare('deleted');
  const detached = canvases.at(-1).parentNode;
  listeners.get('pause')({ paused: true });
  commits.at(-1).resolve({ ok: false, error: 'paused' });
  await failed;
  assert.equal(detached.children.length, 0);
  assert.equal(byId('drink-list').children[0].children[0].textContent, 'accepted');
  await change('while-paused');
  assert.equal(requests.length, 2);
  assert.equal(timers.size + frames.size, 0);
  listeners.get('pause')({ paused: false });
  assert.match(byId('bubble-text').textContent, /暂停/);
  assert.equal([...timers].filter(task => task.ms === 1000).length, 1);
  const interrupted = change('interrupted');
  await flush();
  listeners.get('pause')({ paused: true });
  listeners.get('pause')({ paused: false });
  await prepare('interrupted');
  await interrupted;
  assert.equal(commits.length, 2);
  const late = change('late');
  await prepare('late');
  const lateStage = canvases.at(-1).parentNode;
  window.dispatchEvent(new Event('beforeunload'));
  assert.equal(lateStage.children.length, 0);
  commits.at(-1).resolve({ ok: true });
  await late;
  await change('disposed');
  assert.equal(config.pet.activePack, 'initial');
  assert.equal(requests.at(-1).id, 'late');
  assert.equal(container.children.length + timers.size + frames.size + listeners.size, 0);
});
