'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  collectPackAssetUrls, existingAssetUrls, listValidPacks, loadPack, validateAndNormalizeManifest,
} = require('../src/main/pack-inspection');

const voiceFile = 'audio/line.wav';
const voice = { poke: [{ file: voiceFile, text: 'Hello' }] };
const drink = file => ({ id: 'water', name: 'Water', sfx: file });

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-audio-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'demo');
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  function write(fields) {
    const manifest = { rendererType: 'live2d', ...fields };
    fs.writeFileSync(path.join(dir, 'pack.json'), JSON.stringify(manifest));
    return manifest;
  }
  return { root, dir, write };
}

test('retired recordings never enter the asset map, even through an old pack', t => {
  const { root, dir, write } = fixture(t);
  fs.writeFileSync(path.join(dir, voiceFile), 'unused');
  const manifest = write({ voice });
  assert.equal(validateAndNormalizeManifest(manifest), null);
  assert.deepEqual(Object.keys(collectPackAssetUrls(dir, manifest)), []);
  assert.equal(loadPack(root, 'demo'), null);
  assert.deepEqual(listValidPacks(root), []);
});

test('custom effects may be shared and missing files fall back to synthesis', t => {
  const { root, dir, write } = fixture(t);
  const file = 'audio/bubble.ogg';
  write({ sfx: { click: file }, drinks: [drink(file)] });
  const missing = [];
  assert.deepEqual(Object.keys(loadPack(root, 'demo', { onMissing: key => missing.push(key) }).resolvedAssetUrls), []);
  assert.deepEqual(missing, [file]);
  fs.writeFileSync(path.join(dir, file), '');
  assert.deepEqual(Object.keys(loadPack(root, 'demo').resolvedAssetUrls), [file]);
});

test('custom sound files cannot escape a pack or alias a video', t => {
  const { root, dir, write } = fixture(t);
  for (const file of ['../other.ogg', 'audio/click.webm', 'https://example.invalid/click.mp3']) {
    for (const fields of [{ sfx: { click: file } }, { drinks: [drink(file)] }]) {
      const manifest = write(fields);
      assert.deepEqual(Object.keys(existingAssetUrls(dir, manifest)), []);
      assert.equal(loadPack(root, 'demo'), null);
    }
  }
});
