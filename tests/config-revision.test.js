'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  loadConfigSnapshot, prepareLocalConfigPatch, saveLocalConfigPatch,
  sanitizeSettingsForEditor, validateConfigPatch,
} = require('../src/main/services/config-store');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-revision-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'config');
  fs.mkdirSync(dir);
  return { root, dir, file: path.join(dir, 'local.config.jsonc') };
}

test('revisions include BOM, comments and whitespace, including edits during preparation and temporary writes', t => {
  const { root, dir, file } = fixture(t);
  assert.equal(loadConfigSnapshot(root).revision, 'none');
  const original = '\uFEFF// 场景一\r\n{"pet":{"scale":1}}';
  fs.writeFileSync(file, original);
  const { revision } = loadConfigSnapshot(root);
  assert.equal(revision, createHash('sha256').update(original).digest('hex'));
  const prepare = expectedRevision => prepareLocalConfigPatch(root, { pet: { scale: 2 } }, { expectedRevision });
  assert.throws(() => prepare('none'), { code: 'conflict' });
  const prepared = prepare(revision);
  const changed = original.replace('一', '二');
  fs.writeFileSync(file, changed);
  assert.throws(() => prepared.commit(), { code: 'conflict' });
  assert.throws(() => prepare(revision), { code: 'conflict' });
  assert.equal(fs.readFileSync(file, 'utf8'), changed);

  const second = prepare(loadConfigSnapshot(root).revision);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (...args) => {
    write(...args);
    if (typeof args[0] === 'number') write(file, changed + '\n');
  });
  assert.throws(() => second.commit(), { code: 'conflict' });
  assert.equal(fs.readFileSync(file, 'utf8'), changed + '\n');
  assert.deepEqual(fs.readdirSync(dir), ['local.config.jsonc']);
});

test('credentials require a validated explicit endpoint, and saved keys stay bound to the disk provider', t => {
  const { root } = fixture(t);
  const baseUrl = 'https://a.example/v1';
  const apiKey = 'sk-private-test';
  for (const key of [apiKey, '']) assert.throws(() => validateConfigPatch({ ai: { apiKey: key } }), TypeError);
  for (const suffix of ['?api_key=private', '#private']) {
    const ai = { baseUrl: baseUrl + suffix, apiKey };
    assert.throws(() => validateConfigPatch({ ai }), TypeError);
    assert.equal(sanitizeSettingsForEditor({ ai }).ai.baseUrl, undefined);
  }
  const save = ai => saveLocalConfigPatch(root, { ai });
  const { revision } = save({ baseUrl, apiKey });
  assert.throws(() => save({ baseUrl: 'https://b.example/v1' }), { code: 'api_key_required' });
  assert.equal(loadConfigSnapshot(root).revision, revision);
  assert.equal(save({ baseUrl: 'https://A.example:443/v1/' }).config.ai.apiKey, apiKey);
  assert.equal(save({ baseUrl: 'https://b.example/v1', clearApiKey: true }).config.ai.apiKey, undefined);
});

test('rewritten comments retain notes without keeping copies of cleared credentials', t => {
  const { root, file } = fixture(t);
  const key = 'sk-abc//secret', token = 'demo-"token"';
  fs.writeFileSync(file, '// retain\n// ' + key + '\n/* copied ' + JSON.stringify(token) + ' */\n' +
    JSON.stringify({ ai: { apiKey: key }, agentHook: { token } }));
  saveLocalConfigPatch(root, { ai: { clearApiKey: true }, agentHook: { clearToken: true } });
  const saved = fs.readFileSync(file, 'utf8');
  assert.match(saved, /\/\/ retain/);
  assert.doesNotMatch(saved, /secret|token/);
});

test('a committed save returns its prepared config and byte revision without a post-rename read', t => {
  const { root, file } = fixture(t);
  fs.writeFileSync(file, '// retain\n{"nested":"/*literal*/", /* note */ "pet":{"scale":1}}');
  const prepared = prepareLocalConfigPatch(root, { pet: { scale: 2 } });
  const read = fs.readFileSync, rename = fs.renameSync;
  let replaced = false;
  t.mock.method(fs, 'renameSync', (...args) => {
    rename(...args);
    replaced = true;
  });
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (replaced) throw Object.assign(new Error(), { code: 'EPERM' });
    return read(...args);
  });
  const result = prepared.commit();
  assert.equal(result.ok, true);
  assert.equal(result.config, prepared.config);
  assert.equal(result.localConfig.pet.scale, 2);
  assert.equal(replaced, true);
  const saved = read(file, 'utf8');
  assert.equal(result.revision, createHash('sha256').update(saved).digest('hex'));
  assert.match(saved, /\/\/ retain\n\/\* note \*\//);
  assert.equal(saved.split('/*literal*/').length, 2);
  replaced = false;
  assert.deepEqual(loadConfigSnapshot(root), { config: result.config, revision: result.revision });
  saveLocalConfigPatch(root, {}, { expectedRevision: result.revision });
  assert.equal(read(file, 'utf8'), saved);
});
