'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMediaService, parseFallbackTitle } = require('../src/main/services/media-service');

const track = { ok: true, available: true, status: 'playing', title: 'First', playbackType: 'Music' };
const paused = { ...track, status: 'paused' };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, initial = track, pollIntervalMs = 60000, clocks = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  const events = [], requests = [];
  let sample = initial;
  const bridge = { request(op) {
    requests.push([op, Date.now()]);
    return sample;
  } };
  const media = createMediaService({ features: { nowPlayingMusic: true }, music: { pollIntervalMs } },
    { bridge, monotonicNow: Date.now, ...clocks });
  media.start(value => events.push(value));
  t.after(() => media.stop());
  await flush();
  return {
    media, events, requests, current: media.getSnapshot,
    set(value) { sample = value; },
    query(value) { sample = value; return media.queryNow(); },
    async advance(ms) { t.mock.timers.tick(ms); await flush(); },
  };
}

test('稳定播放两秒才开始听歌，切歌只更新标题，暂停满 2.5 秒再主动采样', async t => {
  const f = await fixture(t, track, 1200);
  await f.advance(1200);
  await f.advance(799);
  assert.equal(f.current().listening, false);
  await f.advance(1);
  assert.equal(f.current().listening, true);
  assert.deepEqual(f.requests, [['smtc', 0], ['smtc', 1200], ['smtc', 2000]]);
  await f.query({ ...track, title: 'Next' });
  assert.equal(f.current().title, 'Next');
  await f.query({ ...paused, title: 'Next' });
  await f.advance(400);
  await f.advance(1200);
  await f.advance(899);
  assert.equal(f.current().listening, true);
  await f.advance(1);
  assert.deepEqual(f.requests.at(-1), ['smtc', 4500]);
  assert.deepEqual(f.events.map(e => e.listening), [false, true, true, true, false]);
});

test('短暂播放不会入场，暂停后在确认前恢复不退出，服务关闭时取消再采样', async t => {
  const f = await fixture(t);
  await f.advance(1999);
  await f.query(paused);
  await f.advance(1);
  assert.equal(f.requests.length, 2);
  await f.query(track);
  await f.advance(2000);
  await f.query(paused);
  await f.advance(2499);
  f.set(track);
  await f.advance(1);
  assert.equal(f.current().status, 'playing');
  assert.ok(f.events.slice(4).every(e => e.listening));
  await f.query(paused);
  f.media.stop();
  const count = f.requests.length;
  await f.advance(60000);
  assert.equal(f.requests.length, count);
});

test('排除显式视频和图片，兼容缺少 PlaybackType 的播放器，真实会话结束同样防抖', async t => {
  const f = await fixture(t, { ...track, playbackType: 'Video' });
  await f.advance(2000);
  assert.equal(f.current().available, false);
  assert.equal(f.current().listening, false);
  await f.query({ ...track, playbackType: 'Image' });
  await f.advance(2000);
  assert.equal(f.current().listening, false);
  await f.query({ ...track, playbackType: undefined });
  await f.advance(2000);
  assert.equal(f.current().listening, true);
  await f.query({ ok: true, available: false });
  await f.advance(2499);
  assert.equal(f.current().listening, true);
  await f.advance(1);
  assert.equal(f.current().listening, false);
});

test('桥接失败保留最后一次快照，确认采样失败不能当作暂停', async t => {
  const f = await fixture(t);
  await f.advance(2000);
  const playing = f.current();
  assert.equal(await f.query({ ok: false, reason: 'timeout' }), playing);
  assert.equal(await f.query(Promise.reject(new Error('offline'))), playing);
  const pending = await f.query(paused);
  f.set({ ok: false, reason: 'backoff' });
  await f.advance(2500);
  assert.equal(f.current(), pending);
  assert.equal(f.current().listening, true);
  assert.equal((await f.query(paused)).listening, false);
});

test('超过确认时刻才返回的旧请求不能代替新样本', async t => {
  const f = await fixture(t);
  await f.advance(2000);
  await f.query(paused);
  await f.advance(2400);
  const stale = Promise.withResolvers();
  const late = f.query(stale.promise);
  await f.advance(100);
  f.set(track);
  stale.resolve(paused);
  await late;
  await flush();
  assert.deepEqual(f.requests.slice(-2), [['smtc', 4400], ['smtc', 4500]]);
  assert.ok(f.events.slice(1).every(e => e.listening));
  assert.equal(f.current().status, 'playing');
});

test('WASAPI 兜底能正确拆分网易云/QQ音乐/酷狗窗口标题并过滤纯品牌占位标题', async t => {
  assert.deepEqual(parseFallbackTitle('REVELATION - Aiobahn +81', 'cloudmusic'), { title: 'REVELATION', artist: 'Aiobahn +81' });
  assert.deepEqual(parseFallbackTitle('A - B - 歌手 - 网易云音乐', 'cloudmusic'), { title: 'A - B', artist: '歌手' });
  assert.deepEqual(parseFallbackTitle('周杰伦 - 夜曲 - 酷狗音乐', 'kugou'), { title: '夜曲', artist: '周杰伦' });
  assert.deepEqual(parseFallbackTitle('网易云音乐', 'cloudmusic'), { title: '', artist: '' });
  assert.deepEqual(parseFallbackTitle('QQ音乐', 'qqmusic'), { title: '', artist: '' });
  assert.deepEqual(parseFallbackTitle('SoloTrack', 'qqmusic'), { title: 'SoloTrack', artist: '' });

  const f = await fixture(t, {
    ok: true, available: true, status: 'playing', playbackType: 'Music',
    appId: 'cloudmusic', title: 'ABSOLUTION - Aiobahn +81', artist: '', source: 'wasapi',
  });
  await f.advance(2000);
  assert.equal(f.current().listening, true);
  assert.equal(f.current().title, 'ABSOLUTION');
  assert.equal(f.current().artist, 'Aiobahn +81');
  assert.equal(f.current().appId, 'cloudmusic');
});

test('持续查询错误仅保留 12 秒，清除旧歌和跟拍，恢复后重新确认', async t => {
  const f = await fixture(t);
  await f.advance(2000);
  const playing = f.current();
  assert.ok(playing.listening);
  for (let i = 0; i < 10; i++) {
    assert.equal(await f.query({ ok: false, reason: 'smtc_timeout' }), playing);
    await f.advance(1000);
  }
  await f.advance(1999);
  assert.equal(f.current(), playing);
  await f.advance(1);
  const expired = f.current();
  assert.deepEqual(expired, { available: false, status: 'unavailable', listening: false,
    title: '', artist: '', album: '', appId: '', updatedAt: null });
  assert.equal(f.events.at(-1), expired);
  const count = f.events.length;
  await f.query({ ok: false, reason: 'query_failed' });
  assert.equal(f.events.length, count);
  assert.equal((await f.query(track)).listening, false);
  await f.advance(2000);
  assert.ok(f.current().listening);
  assert.equal((await f.query({ ok: false, reason: 'smtc_access_denied' })).available, false);
});

test('系统时钟回拨一小时后仍在最后有效播放满 12 秒时清空，展示时间沿用系统时钟', async t => {
  let offset = 3_600_000;
  const f = await fixture(t, track, 1200, { now: () => Date.now() + offset });
  await f.advance(2000);
  assert.equal(f.current().updatedAt, 3_602_000);
  offset = 0;
  f.set({ ok: false, reason: 'smtc_timeout' });
  for (let i = 0; i < 11; i++) await f.advance(1000);
  await f.advance(999);
  assert.ok(f.current().listening);
  await f.advance(1);
  assert.equal(f.current().listening, false);
  assert.equal(f.current().status, 'unavailable');
  assert.equal(f.current().title, '');
  assert.equal((await f.query(track)).updatedAt, 14_000);
  assert.equal(f.current().listening, false);
});

test('10 秒轮询加 9 秒在途超时不延长跟拍，迟到失败不能重复通知', async t => {
  const f = await fixture(t, track, 10_000);
  await f.advance(2000);
  const pending = Promise.withResolvers();
  f.set(pending.promise);
  await f.advance(8000);
  assert.deepEqual(f.requests.at(-1), ['smtc', 10_000]);
  await f.advance(3999);
  assert.equal(f.current().listening, true);
  await f.advance(1);
  assert.equal(f.current().listening, false);
  assert.equal(f.current().title, '');
  const count = f.events.length;
  await f.advance(5000);
  pending.resolve({ ok: false, reason: 'timeout' });
  await flush();
  assert.equal(f.events.length, count);
  assert.equal(f.current().status, 'unavailable');
});

for (const interval of [10_500, 11_999, 12_000]) {
  test(interval + 'ms 轮询遇到 20–500ms 响应抖动不断拍，失败或挂起到 12 秒准时清空', async t => {
    const delays = [20, 20, 20, 45, 20, 500, 20, 500];
    const timers = new Set();
    const starts = [];
    let offline = false;
    const pending = Promise.withResolvers();
    const f = await fixture(t, track, interval, {
      bridge: {
        request() {
          if (offline) return interval === 11_999 ? { ok: false, reason: 'timeout' } : pending.promise;
          const delay = delays[starts.length] ?? 20;
          starts.push(Date.now());
          return new Promise(resolve => setTimeout(() => resolve(track), delay));
        },
      },
      setTimeoutFn(cb, ms) {
        const id = setTimeout(() => { timers.delete(id); cb(); }, ms);
        timers.add(id);
        return id;
      },
      clearTimeoutFn(id) { timers.delete(id); clearTimeout(id); },
      setIntervalFn(cb, ms) {
        const id = setInterval(cb, ms);
        timers.add(id);
        return id;
      },
      clearIntervalFn(id) { timers.delete(id); clearInterval(id); },
    });
    // Advance in short steps so request completions run between polls and expiry.
    for (let elapsed = 0; elapsed < 70_000; elapsed += 5) await f.advance(5);
    assert.ok(starts.length >= delays.length);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 1000, starts.join(', '));
    assert.deepEqual(f.events.map(e => [e.status, e.listening]), [['playing', false], ['playing', true]]);
    offline = true;
    await f.advance(500); // Finish any successful sample already in flight.
    await f.advance(f.current().updatedAt + 11_999 - Date.now());
    assert.ok(f.current().listening);
    await f.advance(1);
    assert.equal(f.current().status, 'unavailable');
    assert.equal(f.current().listening, false);
    assert.equal(f.current().title, '');
    f.media.stop();
    pending.resolve(track);
    await flush();
    assert.equal(timers.size, 0);
    assert.equal(f.events.length, 3);
  });
}

test('长轮询播放会在截止前复查，单调时钟到期后迟到的成功样本也须重新确认', async t => {
  let elapsed = 0;
  const f = await fixture(t, track, 60_000, { monotonicNow: () => Date.now() + elapsed });
  await f.advance(2000);
  await f.advance(10_000);
  assert.deepEqual(f.requests.at(-1), ['smtc', 12_000]);
  await f.advance(2000);
  assert.ok(f.current().listening);
  elapsed = 10_000; // The deadline passed before the timer was dispatched.
  assert.equal((await f.query(track)).listening, false);
  assert.equal(f.events.at(-2).status, 'unavailable');
  await f.advance(2000);
  assert.ok(f.current().listening);
});

test('时间戳为零的首样本同样适用宽限期，恢复和停服都会取消失效定时器', async t => {
  const f = await fixture(t);
  const failure = { ok: false, reason: 'query_failed' };
  const first = f.current();
  assert.equal(await f.query(failure), first);
  await f.advance(2000);
  await f.query(track);
  await f.advance(10_000);
  assert.ok(f.current().listening);
  await f.query(failure);
  f.media.stop();
  const count = f.events.length;
  await f.advance(60_000);
  assert.equal(f.events.length, count);
});

test('静音 WASAPI 品牌窗口不能覆盖暂停状态，有峰值或有效歌名可以恢复', async t => {
  const f = await fixture(t, paused);
  const silent = { ...track, source: 'wasapi', peak: 0, title: '网易云音乐', appId: 'cloudmusic' };
  for (const title of ['', '网易云音乐', 'Spotify Premium', 'QQ音乐']) {
    await f.query({ ...silent, title });
    await f.advance(2500);
    assert.equal(f.current().status, 'paused');
    assert.equal(f.current().title, paused.title);
    assert.equal(f.current().listening, false);
  }
  await f.query({ ...silent, title: 'Title - Singer' });
  await f.advance(2000);
  assert.equal(f.current().listening, true);
  assert.equal((await f.query({ ...silent, peak: 0.01 })).status, 'playing');
});

test('WASAPI 先去品牌再拆分长标题，歌名歌手分别保留 160 个完整码点', async t => {
  const title = '🎵'.repeat(146);
  const f = await fixture(t, { ...track, source: 'wasapi', title: title + ' - Singer - MusicBee' });
  assert.equal(f.current().title, title);
  assert.equal(f.current().artist, 'Singer');
  for (const prefix of ['🎵'.repeat(510), 'a'.repeat(1025), 'a' + '🎵'.repeat(32_000)]) {
    const next = await f.query({ ...track, source: 'wasapi', title: prefix + ' - Singer - MusicBee' });
    assert.equal(next.title, Array.from(prefix).slice(0, 160).join(''));
    assert.equal(next.artist, 'Singer');
  }
  const artist = '🎧'.repeat(170);
  const long = '歌'.repeat(180);
  for (const [appId, raw] of [['kugou', artist + ' - ' + long + ' - 酷狗音乐'],
    ['qqmusic', long + ' - ' + artist + ' - QQ音乐']]) {
    const snapshot = await f.query({ ...track, source: 'wasapi', title: raw, appId });
    assert.equal(snapshot.title, '歌'.repeat(160));
    assert.equal(snapshot.artist, '🎧'.repeat(160));
  }
});

test('双边超长的窗口标题保留歌名和歌手分隔，兼容歌手在前及多段歌名', () => {
  const title = 'A'.repeat(513), artist = '🎤'.repeat(257);
  for (const [app, raw, expectedTitle, expectedArtist] of [
    ['musicbee', title + ' - ' + artist + ' - MusicBee', title, artist],
    ['musicbee', artist + ' - ' + title + ' - MusicBee', artist, title],
    ['foobar2000', 'A - ' + title + ' – ' + artist + ' [foobar2000]', 'A - ' + title, artist],
    ['kugou', artist + ' - ' + title + ' - B - 酷狗音乐', title, artist],
    ['spotify', '🎵'.repeat(20_000) + ' — ' + artist + ' - Spotify Premium', '🎵'.repeat(160), artist],
  ]) {
    assert.deepEqual(parseFallbackTitle(raw, app), {
      title: Array.from(expectedTitle).slice(0, 160).join(''),
      artist: Array.from(expectedArtist).slice(0, 160).join(''),
    });
  }
});
