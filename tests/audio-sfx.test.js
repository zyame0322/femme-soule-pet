'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadPack, listValidPacks } = require('../src/main/pack-inspection');
const {
  stripJsonComments, validateConfigPatch, sanitizeConfigForRenderer, sanitizeSettingsForEditor,
} = require('../src/main/services/config-store');
const root = path.resolve(__dirname, '..');
const defaults = JSON.parse(stripJsonComments(fs.readFileSync(path.join(root, 'config/default.config.jsonc'), 'utf8')));

let createAudioSfx, createPetStateMachine;
before(async () => {
  ({ createAudioSfx } = await import('../src/renderer/core/audio-sfx.js'));
  ({ createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js'));
});

function audioFixture(t, playResult = () => Promise.resolve()) {
  const clips = [], contexts = [], notes = [];
  const previous = { Audio: globalThis.Audio, AudioContext: globalThis.AudioContext };
  globalThis.Audio = class {
    constructor(url) { this.src = url; }
    play() { clips.push(this); return playResult(); }
    pause() { this.paused = true; }
    removeAttribute(key) { delete this[key]; }
  };
  function param() {
    return {
      changes: [],
      setValueAtTime(value, time) { this.changes.push(['set', value, time]); },
      exponentialRampToValueAtTime(value, time) { this.changes.push(['exp', value, time]); },
      linearRampToValueAtTime(value, time) { this.changes.push(['linear', value, time]); },
    };
  }
  function node() {
    return { connect(next) { this.next = next; }, disconnect() { this.disconnected = true; } };
  }
  globalThis.AudioContext = class {
    constructor() { contexts.push(this); this.state = 'suspended'; this.currentTime = 2; this.destination = {}; }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createGain() { return { ...node(), gain: param() }; }
    createBiquadFilter() { return { ...node(), Q: {}, frequency: {} }; }
    createOscillator() {
      const osc = {
        ...node(), frequency: param(),
        start(at) { this.startAt = at; },
        stop(at) { this.stopAt = at; },
      };
      notes.push(osc);
      return osc;
    }
  };
  const audio = createAudioSfx({ resolvedAssetUrls: { custom: 'file:///custom.ogg' } });
  t.after(() => {
    audio.dispose();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return { audio, clips, contexts, notes };
}

function detached(clip) {
  assert.equal(clip.paused, true);
  assert.equal(clip.onended, null);
  assert.equal(clip.onerror, null);
  assert.equal(clip.src, undefined);
}

test('all five built-ins use short filtered envelopes, one lazy context and no files', t => {
  const { audio, contexts, notes, clips } = audioFixture(t);
  assert.equal(contexts.length, 0);
  for (const key of ['click', 'drink', 'stageChange', 'focusEnd', 'special']) {
    const start = notes.length;
    assert.ok(audio.play(key, { minGapMs: 0 }));
    const tones = notes.slice(start);
    const elapsed = tones.at(-1).stopAt - tones[0].startAt;
    assert.ok(elapsed >= 0.05 && elapsed <= 0.22);
    if (key === 'drink' || key === 'focusEnd') {
      assert.equal(tones.length, 2);
      assert.ok(tones[0].stopAt <= tones[1].startAt);
    }
    for (const osc of tones) {
      const [[, from], [, to]] = osc.frequency.changes;
      if (key === 'drink') assert.ok(from > to);
      if (key === 'stageChange') assert.ok(from < to);
      assert.ok(['sine', 'triangle'].includes(osc.type));
      const envelope = osc.next;
      const curve = envelope.gain.changes;
      assert.deepEqual(curve[0], ['set', 0, osc.startAt]);
      assert.ok(curve[1][1] > 0 && curve[1][1] < 0.5 && curve[1][2] > osc.startAt);
      assert.deepEqual(curve.at(-1), ['linear', 0, osc.stopAt]);
      const filter = envelope.next;
      assert.equal(filter.type, 'lowpass');
      assert.ok(filter.frequency.value < 2000);
      assert.equal(filter.next.gain.value, 0.2);
      assert.equal(filter.next.next, contexts[0].destination);
    }
    tones.at(-1).onended();
    assert.ok(tones.every(osc => osc.disconnected));
  }
  assert.equal(clips.length, 0);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].state, 'running');
  audio.dispose();
  assert.equal(contexts[0].state, 'closed');
  assert.equal(audio.play('drink', { minGapMs: 0 }), false);
});

test('event and override share a 180 ms throttle, unresolved paths never reach Audio', t => {
  const { audio, clips, notes } = audioFixture(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  assert.equal(audio.play('constructor'), false);
  assert.equal(audio.play('../outside'), false);
  assert.equal(audio.play('click', { file: 'custom' }), true);
  assert.equal(clips[0].volume, 0.2);
  assert.equal(notes.length, 0);
  now = 179;
  assert.equal(audio.play('drink'), false);
  now = 180;
  assert.equal(audio.play('drink', { file: '../outside' }), true);
  assert.equal(notes.length, 2);
  assert.equal(clips.length, 1);
  assert.equal(audio.play('custom'), false);
});

test('a broken override falls back exactly once, with no late sound after cancellation', async t => {
  const attempts = [];
  const { audio, notes, clips } = audioFixture(t, () => {
    const attempt = Promise.withResolvers();
    attempts.push(attempt);
    return attempt.promise;
  });
  const play = () => audio.play('click', { file: 'custom', minGapMs: 0 });
  assert.ok(play());
  clips[0].onerror();
  attempts[0].reject(new Error('also rejected'));
  await Promise.resolve();
  detached(clips[0]);
  assert.equal(notes.length, 1);
  assert.ok(play());
  attempts[1].reject(new Error('decoder failed'));
  await Promise.resolve();
  detached(clips[1]);
  assert.equal(notes.length, 2);
  assert.ok(play());
  audio.setPaused(true);
  audio.setPaused(false);
  attempts[2].reject(new Error('late'));
  await Promise.resolve();
  assert.equal(notes.length, 2);
  t.mock.method(globalThis.Audio.prototype, 'play', () => { throw new Error('unavailable'); });
  assert.ok(play());
  assert.equal(notes.length, 3);
});

test('volume, disable, pause, master mute and pack replacement control both playback paths', t => {
  const { audio, notes, clips } = audioFixture(t);
  const play = key => audio.play(key, { minGapMs: 0 });
  for (const stop of [
    () => audio.toggleMute(),
    () => audio.setPaused(true),
    () => audio.updateConfig({ features: { sfxAudio: false } }),
    () => audio.updateConfig({ audio: { sfxVolume: 0 } }),
  ]) {
    assert.ok(play('drink') && play('custom'));
    audio.updateConfig({ audio: { sfxVolume: 0.65 } });
    assert.equal(notes.at(-1).next.next.next.gain.value, 0.65);
    assert.equal(clips.at(-1).volume, 0.65);
    stop();
    detached(clips.at(-1));
    assert.ok(notes.every(osc => osc.disconnected && osc.stopAt === undefined));
    assert.equal(play('custom'), false);
    assert.equal(play('drink'), false);
    const count = notes.length;
    assert.equal(play('slingshot'), false);
    assert.equal(notes.length, count);
    if (audio.isMasterMuted()) audio.toggleMute();
    audio.setPaused(false);
    audio.updateConfig({});
  }
  assert.ok(play('drink') && play('custom'));
  audio.setAssets({});
  detached(clips.at(-1));
  assert.ok(notes.every(osc => osc.disconnected));
  assert.equal(audio.play('click'), true);
});

test('熟睡轻颠、落地和碰撞保留 0.65 倍音量，文件覆盖与解码回退也跟随基准调整', t => {
  const { audio, notes, clips } = audioFixture(t);
  const update = sfxVolume => audio.updateConfig({ audio: { sfxVolume } });
  const soft = { volume: 0.13, minGapMs: 0 };
  for (const key of ['bounce', 'land', 'click']) assert.ok(audio.play(key, soft));
  assert.ok(audio.play('land', { ...soft, file: 'custom' }));
  assert.ok(audio.play('click', { ...soft, file: 'custom' }));
  assert.ok(audio.play('click', { minGapMs: 0 }));
  const checkVolumes = base => {
    for (const [i, osc] of notes.entries()) {
      assert.equal(osc.next.next.next.gain.value, i === 3 ? base : base * 0.65);
    }
    for (const clip of clips) if (!clip.paused) assert.equal(clip.volume, base * 0.65);
  };
  checkVolumes(0.2);
  update(0.2);
  checkVolumes(0.2);
  update(0.4);
  checkVolumes(0.4);
  clips[0].onerror();
  detached(clips[0]);
  assert.equal(notes.length, 5);
  checkVolumes(0.4);
  update(0.1);
  checkVolumes(0.1);
  const lateFailure = clips[1].onerror;
  update(0);
  detached(clips[1]);
  assert.ok(notes.every(osc => osc.disconnected));
  update(0.2);
  lateFailure();
  assert.equal(notes.length, 5);
});

test('相对增益大于一时热更新限制文件音量，回退合成仍沿用原系数', t => {
  const { audio, notes, clips } = audioFixture(t);
  assert.ok(audio.play('land', { file: 'custom', volume: 0.4 }));
  audio.updateConfig({ audio: { sfxVolume: 0.9 } });
  assert.equal(clips[0].volume, 1);
  clips[0].onerror();
  assert.equal(notes[0].next.next.next.gain.value, 1);
  audio.updateConfig({ audio: { sfxVolume: 0.1 } });
  assert.equal(notes[0].next.next.next.gain.value, 0.2);
});

test('six simultaneous effects release slots after ending or failing', t => {
  const { audio, clips, notes } = audioFixture(t);
  const play = key => audio.play(key, { minGapMs: 0 });
  for (let i = 0; i < 5; i++) assert.equal(play('custom'), true);
  assert.equal(play('click'), true);
  assert.equal(play('drink'), false);
  clips[0].onended();
  clips[1].onerror();
  notes[0].onended();
  assert.ok(play('drink') && play('custom') && play('custom'));
  assert.equal(play('click'), false);
  audio.dispose();
  clips.forEach(detached);
});

test('pack loading, listing and validation check custom sounds even though they are optional', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-sfx-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  for (const file of ['scripts/validate_pack.mjs', 'src/main/pack-inspection.js', 'src/main/runtime-paths.js']) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(dir, file));
  }
  const packs = path.join(dir, 'pet-packs');
  const pack = path.join(packs, 'demo');
  fs.mkdirSync(path.join(pack, 'audio'), { recursive: true });
  fs.writeFileSync(path.join(pack, 'bow.webm'), '');
  const write = file => fs.writeFileSync(path.join(pack, 'pack.json'),
    JSON.stringify({ animations: { actions: { bow: { file: 'bow.webm' } } }, sfx: { click: file } }));
  function check(status, ...flags) {
    const run = spawnSync(process.execPath, ['scripts/validate_pack.mjs', '--json', ...flags], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, status, run.stderr + run.stdout);
    return JSON.parse(run.stdout).packs[0];
  }
  write('audio/custom.ogg');
  const missing = [];
  const loaded = loadPack(packs, 'demo', { onMissing: file => missing.push(file) });
  assert.deepEqual(missing, ['audio/custom.ogg']);
  assert.equal(loaded.resolvedAssetUrls['audio/custom.ogg'], undefined);
  assert.deepEqual(check(0).missing, missing);
  assert.deepEqual(check(1, '--strict-assets').missing, missing);
  for (const ext of ['wav', 'ogg', 'mp3', 'm4a']) {
    const file = 'audio/test.' + ext;
    write(file);
    fs.writeFileSync(path.join(pack, file), '');
    assert.match(loadPack(packs, 'demo').resolvedAssetUrls[file], /^file:/);
  }
  check(0, '--strict-assets');
  for (const file of ['audio/../no.ogg', 'audio/CON.ogg', 'audio/bow.webm', 'audio/file.png']) {
    write(file);
    const rejected = [];
    assert.equal(loadPack(packs, 'demo', { onRejected: f => rejected.push(f) }), null);
    assert.deepEqual(rejected, [file]);
    assert.deepEqual(listValidPacks(packs), []);
  }
  check(1);
});

test('config editor and renderer expose only valid effect levels and accept the full unit interval', () => {
  for (const value of [0, 0.2, 1]) {
    const patch = { audio: { sfxVolume: value } };
    assert.deepEqual(validateConfigPatch(patch), patch);
  }
  for (const value of [-0.01, 1.01, Infinity, NaN, '0.5', null]) {
    assert.throws(() => validateConfigPatch({ audio: { sfxVolume: value } }), TypeError);
  }
  for (const project of [sanitizeSettingsForEditor, sanitizeConfigForRenderer]) {
    assert.deepEqual(project(defaults).audio, { sfxVolume: 0.2 });
    assert.deepEqual(project({ audio: { sfxVolume: 0, private: true } }).audio, { sfxVolume: 0 });
  }
});

test('touch and serving use pack or per-drink overrides and keep one bubble when a file is missing', t => {
  const { audio, notes, clips } = audioFixture(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const bubbles = [];
  const machine = createPetStateMachine({
    packManifest: {
      sfx: { click: 'custom', drink: 'custom' },
      drinks: [
        { id: 'tea', line: '茶泡好啦。', delta: 1 },
        { id: 'water', line: '清水也好。', delta: -1, sfx: 'unresolved' },
      ],
    },
    config: defaults, audio, renderer: { play() {} },
    bus: { emit(name, data) { if (name === 'bubble:show') bubbles.push(data.text); } },
  });
  t.after(machine.dispose);
  machine.handlePoke('head');
  assert.equal(clips.length, 1);
  now += 200;
  machine.feedDrink('tea');
  assert.equal(clips.length, 2);
  now += 200;
  machine.feedDrink('water');
  assert.equal(clips.length, 2);
  assert.equal(notes.length, 2);
  assert.deepEqual(bubbles.slice(1), ['茶泡好啦。', '清水也好。']);
});

test('focus blocks interactions until the timer resumes audio and plays the completion chime once', t => {
  const { audio, notes } = audioFixture(t);
  const events = [];
  let tick;
  const machine = createPetStateMachine({
    packManifest: {}, config: defaults, audio, renderer: { play() {} },
    bus: { emit(name, data) {
      if (name !== 'focus:tick') return;
      events.push(data.active);
      audio.setPaused(data.active);
    } },
    setIntervalFn(fn) { tick = fn; return 1; }, clearIntervalFn() {},
  });
  t.after(machine.dispose);
  machine.toggleFocusMode(1 / 60);
  machine.handlePoke('head');
  assert.equal(audio.play('click'), false);
  assert.equal(audio.play('slingshot'), false);
  assert.equal(notes.length, 0);
  tick();
  assert.deepEqual(events, [true, false]);
  assert.equal(notes.length, 2);
  assert.ok(notes[0].frequency.changes[0][1] < notes[1].frequency.changes[0][1]);
});

test('built-in bounce, land and slingshot physics tones stay short, soft and filtered', t => {
  const { audio, notes, clips } = audioFixture(t);
  for (const key of ['bounce', 'land', 'slingshot']) {
    const start = notes.length;
    assert.ok(audio.play(key, { minGapMs: 0 }));
    const tones = notes.slice(start);
    const elapsed = tones.at(-1).stopAt - tones[0].startAt;
    assert.ok(elapsed >= 0.05 && elapsed <= 0.22);
    for (const osc of tones) {
      assert.ok(['sine', 'triangle'].includes(osc.type));
      assert.equal(osc.next.next.type, 'lowpass');
    }
    tones.at(-1).onended();
  }
  assert.equal(clips.length, 0);
});
