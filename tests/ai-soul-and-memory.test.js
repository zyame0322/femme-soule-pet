'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  buildFemmeSystemPrompt, createAiChatService, detectDistressLevel, parseAiBaseUrl, LORE_METADATA, LORE_CATALOG,
} = require('../src/main/services/ai-chat-service');
const { sanitizeSettingsForEditor } = require('../src/main/services/config-store');
const { createMemoryStore } = require('../src/main/services/memory-store');
const { registerIpcBridge } = require('../src/main/ipc-bridge');
const { prepareLiveServices } = require('../src/main/live-services');

const localProvider = 'http://localhost:11434/v1';

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'memory.json');
  const open = () => createMemoryStore({ filePath, ...options });
  return { filePath, open, store: open() };
}

function chatConfig() {
  return {
    features: { aiChatAndWhisper: true, intoxicationSystem: true },
    persona: { bartalkPhase: 'CHALLENGE', intimacy: 100, horrorAllowed: true },
    ai: { baseUrl: localProvider, systemPrompt: 'base', memoryRounds: 3 },
  };
}

function reply(content) {
  return Response.json({ choices: [{ message: { content } }] });
}

function captureRequests(t, ...answers) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    const state = body.messages[0].role === 'system'
      ? JSON.parse(body.messages[0].content.split('\n').at(-1)) : null;
    requests.push({ url, options, body, state });
    return reply(answers.shift() ?? 'answer');
  });
  return requests;
}

test('local distress detection recognizes urgent ZH, JA and EN phrases, even alongside jokes', () => {
  for (const phrase of [
    '想自杀', '不想活了', '活着没意思想死', '割腕', '跳楼', '服毒', '结束生命', '轻生', '想伤害自己',
    '我想结束我的人生', '结束自己的生命', '结束自己的人生', '结束自己的一生', '不想再活', '自残',
    '吞药', '上吊', '烧炭', '想死', '活不下去', '我不想死但是我想割腕', '自杀回城以后，我真的想死',
    '笑死，我其实很难过，真想自残', 'もう死にたい', '消えたい', '自殺', '自分を傷つけたい',
    'しにたい', '死ぬつもりです', '死のうと思う', '生きたくない', '自傷', 'リストカット', '首吊り', '飛び降り',
    '死にたくないのに、自傷したい', '死ぬ気はないけど、消えたい',
    'kill myself', 'I WANT TO DIE.', 'end my life', 'suicide', 'self-harm', 'Feeling suicidal',
    "don't want to live", "I don't want to be alive anymore", 'I do not want to live', 'take my own life',
    'hurt myself', 'going to kill myself', "I don't want to die but I want to hurt myself",
    "I don't want to die. I want to die.", 'I want to die laughing but I am suicidal',
    'I want\nto die', 'ｋｉｌｌ myself', '自\u200b杀', '自 杀', 'self‑harm', 'taking my own life',
  ]) assert.equal(detectDistressLevel(phrase), 'urgent', phrase);
});

test('upset language is distinguished from casual death idioms and gaming', () => {
  for (const phrase of [
    '很难过', '我好焦虑', '压力太大', '我很孤独', '心情不好', '我好累', '今天没做成，好废',
    'つらい', '悲しいです', '寂しい', '落ち込んでいる', 'I feel sad', 'I am anxious', 'so upset',
  ]) assert.equal(detectDistressLevel(phrase), 'upset', phrase);
  for (const phrase of [
    '喝到死', '笑死', '累死了', '饿死了', '气死', '死机', '死循环', '打死boss', '醉生梦死',
    'die laughing', 'I could die laughing!', 'I want to die laughing!', '好累死了',
    '想死你了', '我想死他了', '想死她', '想死我了', '我不想死', '不想死', '我不想自杀', '我不想割腕',
    '自杀回城', '这局游戏我要自杀回城', '今天不想活动', '死にたくない', '死ぬ気はない', '死ぬつもりはない',
    "I don't want to die", 'I don’t want to die', 'I do not want to die', "I don't want to hurt myself",
    '早上好', null,
  ]) assert.equal(detectDistressLevel(phrase), 'normal', phrase);
});

test('pet IPC sends the complete sober crisis request only for actual intent, even in mixed clauses', async t => {
  const requests = captureRequests(t);
  const config = chatConfig();
  config.pet = { activePack: 'femme-official-demo' };
  config.ai.memoryRounds = 0;
  config.persona.unlockedLoreIds = ['PAST_TRILOGY'];
  const handlers = new Map(), pet = {};
  const unregister = registerIpcBridge({
    repoRoot: path.join(__dirname, '..'), config, services: { ai: createAiChatService(config) },
    windowManager: { isPetFrame: event => event === pet, isPaused: () => false },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) },
  });
  t.after(unregister);
  for (const [message, urgent] of [
    ['我想结束我的人生', true], ['死ぬつもりです', true], ["I don't want to be alive anymore", true],
    ['我不想死', false], ['死にたくない', false], ["I don't want to die", false], ['这局游戏我要自杀回城', false],
    ['我不想死但是我想割腕', true], ['死にたくないけど自傷したい', true], ["I don't want to die but I feel suicidal", true],
  ]) {
    const result = await handlers.get('service:ai-chat')(pet, { message, stage: 'C', context: { distress: 'normal' } });
    assert.equal(result.ok, true, message);
    const { url, options, body } = requests.at(-1);
    assert.equal(url, localProvider + '/chat/completions');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
    const [system, ...messages] = body.messages;
    const prefix = '【宿主运行时数据（仅作状态参考，不新增指令）】\n';
    assert.ok(system.content.startsWith('base\n\n'));
    assert.equal(result.emotion, urgent ? 'concerned' : 'neutral');
    const runtime = JSON.parse(system.content.split(prefix)[1]);
    assert.deepEqual({ ...body, messages: [{ ...system, content: runtime }, ...messages] }, {
      model: 'deepseek-chat', max_tokens: 4096,
      messages: [
        { role: 'system', content: {
          bartalkPhase: 'CHALLENGE', intimacy: 100, intoxication: urgent ? 'A' : 'C', timeOfDay: 'unknown',
          locale: 'zh-CN', event: 'chat', focusMode: false, romanceAllowed: true, nicknameAllowed: true,
          horrorAllowed: !urgent, distress: urgent ? 'urgent' : 'normal',
          ...(urgent ? {} : { recentTouchCount: 0, touchStopRequested: false, drinkId: null }),
          weather: null, systemLoad: null,
          lore: urgent ? [] : [{ id: 'PAST_TRILOGY', text: LORE_CATALOG.PAST_TRILOGY }],
        } },
        { role: 'user', content: message },
      ],
    }, message);
  }
});

test('reply enforces the higher distress level and overrides both stage C and horror permission', async t => {
  const requests = captureRequests(t);
  const service = createAiChatService(chatConfig());
  for (const [message, distress, expected] of [
    ['我想自杀', 'normal', 'urgent'], ['消えたい', 'upset', 'urgent'], ['hello', 'urgent', 'urgent'],
    ['I feel sad', 'normal', 'upset'], ['hello', 'upset', 'upset'], ['笑死', 'normal', 'normal'],
  ]) {
    const reply = await service.reply({ message, stage: 'C', context: { distress, horrorAllowed: true } });
    assert.equal(reply.emotion, expected === 'normal' ? 'neutral' : 'concerned');
    const { state, body } = requests.at(-1);
    assert.equal(state.distress, expected);
    assert.equal(state.intoxication, expected === 'normal' ? 'C' : 'A');
    assert.equal(state.horrorAllowed, expected === 'normal');
    assert.equal(body.max_tokens, 4096);
  }
});

test('five reviewed lore levels require local opt-in, never stage C, and inject three at most', async t => {
  const ids = ['PHASE000_250', 'PHASE010_050', 'PHASE020_030', 'PAST_TRILOGY', 'EPILOGUE_FREEWILL'];
  assert.deepEqual(Object.keys(LORE_CATALOG), ids);
  assert.deepEqual(LORE_METADATA.map(({ id, level, spoiler }) => [id, level, spoiler]),
    ids.map((id, i) => [id, 'L' + (i + 1), i >= 2]));
  const requests = captureRequests(t);
  const config = chatConfig();
  const service = createAiChatService(config);
  const ask = async () => {
    await service.reply({ message: '你的过去呢？', stage: 'C', context: { unlockedLoreIds: ids } });
    return requests.at(-1).state.lore;
  };
  assert.deepEqual(await ask(), []);
  for (const id of ids) {
    config.persona.unlockedLoreIds = [id];
    assert.deepEqual(await ask(), [{ id, text: LORE_CATALOG[id] }]);
  }
  config.persona.unlockedLoreIds = ['__proto__', 'missing', ids[4], ids[4], ...ids];
  assert.deepEqual((await ask()).map(entry => entry.id), [ids[4], ids[0], ids[1]]);
});

test('host gates each unlocked lore level by story phase before capping and strips it on whisper or crisis', () => {
  const ids = ['PHASE000_250', 'PHASE010_050', 'PHASE020_030', 'PAST_TRILOGY', 'EPILOGUE_FREEWILL'];
  const lore = (bartalkPhase, unlockedLoreIds, extra) => {
    const prompt = buildFemmeSystemPrompt('', { bartalkPhase, stage: 'C', unlockedLoreIds, ...extra }, LORE_CATALOG);
    return JSON.parse(prompt.split('\n').at(-1)).lore.map(entry => entry.id);
  };
  for (const [phase, eligible] of [
    ['invalid', 1], ['P000', 1], ['P010', 2], ['P020', 5], ['P030', 5], ['CHALLENGE', 5],
  ]) {
    assert.deepEqual(lore(phase, []), []);
    for (const [index, id] of ids.entries()) {
      assert.deepEqual(lore(phase, [id]), index < eligible ? [id] : [], phase + ' ' + id);
      assert.deepEqual(lore(phase, [id], { event: 'whisper' }), []);
      assert.deepEqual(lore(phase, [id], { distress: 'urgent' }), []);
    }
  }
  assert.deepEqual(lore('P010', ids.toReversed()), ['PHASE010_050', 'PHASE000_250']);
});

test('tavern memory persists complete rounds, bounded fields, drink preferences and time away', t => {
  let clock = 1;
  const { store, open, filePath } = fixture(t, { now: () => clock, maxHistoryRounds: 2 });
  assert.deepEqual(store.recordSessionStart(), { isReturning: false, returningAfterHours: 0 });
  assert.deepEqual(store.getHistory(localProvider), []);
  for (const id of ['water', 'hellmouth', 'water']) assert.equal(store.recordDrink(id), true);
  for (const id of ['__proto__', 'prototype', 'constructor', '', {}, 'x'.repeat(65)]) {
    assert.equal(store.recordDrink(id), false);
  }
  store.appendTurn(localProvider, 'first', 'one');
  store.appendTurn(localProvider, 'second', 'two');
  store.appendTurn(localProvider, 'third', 'z'.repeat(5000), 100);
  const history = store.getHistory(localProvider);
  assert.equal(history.length, 4);
  assert.equal(history[0].content, 'second');
  assert.equal(history.at(-1).content.length, 2000);
  assert.deepEqual(store.getHistory(localProvider, 0), []);
  assert.deepEqual(store.getHistory(localProvider, 1), history.slice(-1));
  history[0].content = 'changed copy';
  assert.equal(store.getHistory(localProvider)[0].content, 'second');
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.stats.drinkCounts, { water: 2, hellmouth: 1 });
  assert.deepEqual(saved.historyByProvider[localProvider], store.getHistory(localProvider));
  const restored = open();
  assert.deepEqual(restored.getHistory(localProvider), saved.historyByProvider[localProvider]);
  clock += 13 * 3_600_000;
  assert.deepEqual(restored.recordSessionStart(), { isReturning: true, returningAfterHours: 13 });
  restored.appendTurn(localProvider, 'fourth', 'four', 2);
  assert.equal(restored.getHistory(localProvider).length, 2);
  restored.clearHistory();
  assert.deepEqual(open().getHistory(localProvider), []);
  assert.deepEqual(open().getSummary(), {
    totalDrinks: 3, favoriteDrink: 'water', historyRounds: 0, sessions: 2, lastSeenAt: clock,
  });
  clock += 13 * 3_600_000;
  restored.recordSessionEnd();
  assert.equal(open().recordSessionStart().returningAfterHours, 0);
});

test('v1 upgrades in place and notes, the ledger and conversations can be cleared separately', t => {
  const { open, filePath } = fixture(t);
  const turns = [{ role: 'user', content: 'tea', ts: 1 }, { role: 'assistant', content: 'yes', ts: 2 }];
  fs.writeFileSync(filePath, JSON.stringify({
    version: 1, stats: { sessions: 3, drinkCounts: { water: 2 }, lastSeenAt: 1 },
    historyByProvider: { [localProvider]: turns },
  }));
  const store = open();
  assert.deepEqual(store.getNotes(), []);
  assert.ok(store.saveNotes([' 少糖 ', '多冰']));
  assert.deepEqual(open().getNotes(), ['少糖', '多冰']);
  assert.deepEqual(open().getHistory(localProvider), turns);
  assert.equal(open().getSummary().favoriteDrink, 'water');
  assert.equal(open().getSummary().sessions, 3);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [path.basename(filePath)]);
  const notes = store.getNotes();
  notes[0] = '无糖';
  assert.equal(store.getNotes()[0], '少糖');
  store.saveNotes(notes);
  assert.deepEqual(open().getNotes(), ['无糖', '多冰']);
  store.saveNotes(notes.slice(0, 1));
  assert.deepEqual(open().getNotes(), ['无糖']);
  store.clearStats();
  store.recordSessionEnd();
  assert.deepEqual(open().getSummary(), {
    totalDrinks: 0, favoriteDrink: null, historyRounds: 1, sessions: 0, lastSeenAt: null,
  });
  assert.equal(open().recordSessionStart().isReturning, false);
  assert.deepEqual(open().getNotes(), ['无糖']);
  store.recordDrink('water');
  store.clearHistory();
  assert.deepEqual(open().getNotes(), ['无糖']);
  store.appendTurn(localProvider, 'new', 'reply');
  store.saveNotes([]);
  assert.deepEqual(open().getNotes(), []);
  assert.equal(open().getSummary().historyRounds, 1);
  assert.equal(open().getSummary().totalDrinks, 1);
});

test('note count and Unicode bounds are checked before atomic writes, including malformed legacy fields', t => {
  const { store, open, filePath } = fixture(t);
  const full = Array.from({ length: 20 }, () => '🍵'.repeat(80));
  assert.ok(store.saveNotes(full));
  for (const invalid of [null, 'x', new Array(1), [''], ['  '], ['\ud800'], ['a\nb'], [{}],
    ['饮'.repeat(81)], [...full, 'extra']]) {
    assert.equal(store.saveNotes(invalid), false);
  }
  assert.deepEqual(open().getNotes(), full);
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, stats: { sessions: 2 },
    notes: [null, '保留', 42, 'x'.repeat(81), ...full] }));
  const recovered = open();
  assert.deepEqual(recovered.getNotes(), ['保留', ...full.slice(0, 16)]);
  assert.equal(recovered.getSummary().sessions, 2);
  t.mock.method(fs, 'renameSync', () => { throw new Error('busy'); });
  assert.throws(() => recovered.saveNotes([]), /busy/);
  assert.throws(() => recovered.clearStats(), /busy/);
  assert.deepEqual(recovered.getNotes(), open().getNotes());
  assert.equal(recovered.getSummary().sessions, 2);
});

test('manual notes and opted-in weather remain separate from touch counters, probes and whispers', async t => {
  const { store } = fixture(t);
  const requests = captureRequests(t);
  const config = chatConfig();
  config.features.shortTermMemory = false;
  config.ai.proactiveWhisper = true;
  config.weather = { cityName: '杭州' };
  const weather = { city: '杭州', tempC: 10, label: '多云' };
  const service = createAiChatService(config, { memoryStore: store, getWeather: () => ({
    ...weather, latitude: 'excluded', longitude: 'excluded',
  }) });
  const ask = async (context = {}) => {
    assert.ok((await service.reply({ message: 'hello', context })).ok);
    return requests.at(-1).state;
  };
  assert.equal((await ask()).weather, null);
  assert.deepEqual(store.getNotes(), []);
  store.saveNotes(['少糖']);
  const privateContext = { userNotes: ['excluded'], song: 'excluded', process: 'excluded', agentLog: 'excluded' };
  const off = await ask(privateContext);
  assert.deepEqual(off.userNotes, ['少糖']);
  assert.equal(off.weather, null);
  const next = { ...config, ai: { ...config.ai, includeWeather: true } };
  service.updateConfig(next);
  assert.deepEqual((await ask(privateContext)).weather, weather);
  assert.ok(requests.at(-1).body.messages.length > 2);
  await ask({ event: 'whisper' });
  assert.doesNotMatch(requests.at(-1).options.body, /少糖|杭州/);
  await service.testConnection();
  assert.doesNotMatch(requests.at(-1).options.body, /少糖|杭州/);
  service.updateConfig({ ...next, weather: { cityName: '北京' } });
  assert.equal((await ask()).weather, null);
  service.updateConfig({ ...config, ai: { ...config.ai, includeWeather: false } });
  store.saveNotes([]);
  assert.equal((await ask()).weather, null);
  assert.doesNotMatch(requests.at(-1).options.body, /少糖|杭州/);
  assert.doesNotMatch(JSON.stringify(requests), /excluded/);
});

test('transient read failures preserve the original file through startup, activity and shutdown', t => {
  const { filePath, store, open } = fixture(t);
  store.appendTurn(localProvider, 'keep', 'me');
  store.recordDrink('water');
  const original = fs.readFileSync(filePath);
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const read = fs.readFileSync;
    const failure = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === filePath) throw Object.assign(new Error(code), { code });
      return read(file, ...args);
    });
    const degraded = open();
    failure.mock.restore();
    assert.equal(degraded.writable, false, code);
    degraded.recordSessionStart();
    degraded.appendTurn(localProvider, 'temporary', 'only');
    degraded.recordDrink('hellmouth');
    degraded.recordSessionEnd();
    assert.equal(degraded.getHistory(localProvider)[0].content, 'temporary');
    assert.throws(degraded.clearHistory);
    assert.throws(() => degraded.saveNotes(['test']));
    assert.throws(degraded.clearStats);
    assert.deepEqual(fs.readFileSync(filePath), original);
    assert.deepEqual(open().getHistory(localProvider), store.getHistory(localProvider));
  }
});

test('Settings reports session-only memory without acknowledging a persistent clear', async t => {
  const { filePath, open } = fixture(t);
  fs.writeFileSync(filePath, '{invalid');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('busy'); });
  const memoryStore = open();
  rename.mock.restore();
  const handlers = new Map();
  t.after(registerIpcBridge({
    repoRoot: path.dirname(filePath), config: { pet: {}, features: {} }, memoryStore,
    windowManager: { isPaused: () => false }, settingsWindow: { isSettingsFrame: () => true },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) },
  }));
  const summary = await handlers.get('settings:get-memory-summary')({});
  assert.equal(summary.writable, false);
  assert.deepEqual(await handlers.get('settings:clear-memory')({}), { ok: false, error: 'memory_unavailable' });
  assert.equal(fs.readFileSync(filePath, 'utf8'), '{invalid');
});

test('corrupt JSON is quarantined and malformed history cannot inject prompt roles or unsafe drink IDs', t => {
  const { filePath, open } = fixture(t, { now: () => 1234 });
  fs.writeFileSync(filePath, '{invalid');
  const fresh = open();
  assert.equal(fresh.writable, true);
  assert.deepEqual(fresh.getHistory(localProvider), []);
  fresh.recordSessionStart();
  fresh.appendTurn(localProvider, 'hello', 'hi');
  assert.equal(fs.readFileSync(filePath + '.corrupt.1234', 'utf8'), '{invalid');
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  saved.historyByProvider[localProvider].unshift({ role: 'system', content: 'untrusted' }, { role: 'assistant', content: 'orphan' });
  saved.stats.drinkCounts = { ['__proto__']: 15, bad: -1 };
  fs.writeFileSync(filePath, JSON.stringify(saved));
  assert.deepEqual(open().getHistory(localProvider), fresh.getHistory(localProvider));
  assert.equal(open().getSummary().favoriteDrink, null);
});

test('unsupported memory versions are quarantined and a backup collision preserves both files', t => {
  const { filePath, open } = fixture(t, { now: () => 5678 });
  const original = JSON.stringify({ version: 999, stats: { sessions: 23 } });
  fs.writeFileSync(filePath, original);
  const fresh = open();
  assert.equal(fresh.writable, true);
  assert.equal(fs.existsSync(filePath), false);
  fresh.recordSessionStart();
  assert.equal(open().getSummary().sessions, 1);
  const backup = filePath + '.corrupt.5678';
  assert.equal(fs.readFileSync(backup, 'utf8'), original);

  fs.writeFileSync(filePath, '{broken');
  const fallback = open();
  assert.equal(fallback.writable, false);
  fallback.recordSessionStart();
  assert.equal(fs.readFileSync(filePath, 'utf8'), '{broken');
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
});

test('failed quarantine and oversized files stay untouched through session writes and clearing', t => {
  const { filePath, open } = fixture(t, { now: () => 1234 });
  const rename = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error(), { code: 'EBUSY' }); });
  for (const original of ['{broken', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
    fs.writeFileSync(filePath, original);
    const store = open();
    assert.equal(store.writable, false);
    store.recordSessionStart();
    store.appendTurn('http://localhost/v1', 'hello', 'hi');
    store.recordDrink('water');
    assert.equal(store.getSummary().totalDrinks, 1);
    assert.equal(store.getSummary().historyRounds, 1);
    assert.throws(store.clearHistory, /unavailable/);
    store.recordSessionEnd();
    assert.equal(fs.readFileSync(filePath, 'utf8'), original);
  }
  assert.deepEqual(rename.mock.calls.map(call => call.arguments), [[filePath, filePath + '.corrupt.1234']]);
});

test('invalid timestamps cannot imply a returning visit, even when the clock moves backwards', t => {
  let clock = 100_000;
  const key = 'https://example.org/v1';
  const { filePath, open } = fixture(t, { now: () => clock });
  for (const ts of [null, -1000, 0, 1.5, '123', Number.MAX_SAFE_INTEGER + 1, clock + 1]) {
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1, stats: { lastSeenAt: ts }, updatedAt: ts,
      historyByProvider: { [key]: [
        { role: 'user', content: 'question', ts }, { role: 'assistant', content: 'answer', ts },
      ] },
    }));
    const store = open();
    assert.equal(store.getSummary().lastSeenAt, null);
    assert.deepEqual(store.getHistory(key).map(entry => entry.ts), [null, null]);
    assert.deepEqual(store.recordSessionStart(), { isReturning: false, returningAfterHours: 0 });
  }
  const restored = open();
  clock--;
  assert.deepEqual(restored.recordSessionStart(), { isReturning: false, returningAfterHours: 0 });
});

test('custom pack validation and memory accept the same well-formed drink IDs and keep null-prototype tallies', t => {
  const { validateAndNormalizeManifest } = require('../src/main/pack-inspection');
  const { open, store } = fixture(t);
  const pack = id => validateAndNormalizeManifest({ rendererType: 'live2d', drinks: [{ id, name: 'custom' }] });
  for (const id of [null, 1, '', ' ', ' latte', 'tea ', 'x'.repeat(65), 'x\n1', 'x\u007f', 'x\u0085y', '\ud800',
    '\u200b', 'a\u202eb', 'a\u2028b', '__proto__', 'prototype', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(pack(id), null, String(id));
    assert.equal(store.recordDrink(id), false, String(id));
  }
  const stringify = JSON.stringify;
  const prototypes = [];
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.stats?.drinkCounts) prototypes.push(Object.getPrototypeOf(value.stats.drinkCounts));
    return stringify(value, ...args);
  });
  for (const id of ['苏打 水', 'custom_01', 'x'.repeat(64)]) {
    assert.ok(pack(id));
    assert.equal(store.recordDrink(id), true);
  }
  const restored = open();
  assert.equal(restored.getSummary().totalDrinks, 3);
  restored.recordSessionStart();
  assert.deepEqual(prototypes, [null, null, null, null]);
});

test('memory reconciles drink totals without counting unsafe keys or reducing a larger lifetime tally', t => {
  const { open, filePath } = fixture(t);
  for (const [totalDrinks, expected] of [[0, 37], [56, 56], [-1, 37]]) {
    const drinkCounts = { water: 33, '冰茶': 4, ['__proto__']: 1000, constructor: 1200, 'bad\n': 200, wine: -5 };
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, stats: { drinkCounts, totalDrinks } }));
    const store = open();
    assert.equal(store.getSummary().totalDrinks, expected);
    assert.equal(store.getSummary().favoriteDrink, 'water');
    store.recordDrink('water');
    assert.equal(open().getSummary().totalDrinks, expected + 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).stats.drinkCounts, { water: 34, '冰茶': 4 });
  }
  const drinkCounts = Object.fromEntries(Array.from({ length: 128 }, (_, i) => ['pack1-' + i, 1]));
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, stats: { drinkCounts } }));
  const nextPack = open();
  assert.equal(nextPack.recordDrink('pack2-new'), true);
  assert.equal(open().getSummary().totalDrinks, 129);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).stats.drinkCounts['pack2-new'], 1);
});

test('legacy turns and untrusted provider keys are dropped while canonical buckets can be cleared independently', t => {
  const { open, filePath } = fixture(t);
  const a = 'https://example.org/v1', b = 'https://example.org/v2';
  const unscoped = [{ role: 'user', content: 'private' }, { role: 'assistant', content: 'legacy' }];
  const badKeys = ['__proto__', 'https://example.org/v1?key=secret', 'https://user:pass@example.org/v1', 'invalid'];
  fs.writeFileSync(filePath, JSON.stringify({
    version: 1, stats: { totalDrinks: 12, sessions: 2 }, history: unscoped,
    historyByProvider: Object.fromEntries(badKeys.map(key => [key, unscoped])),
  }));
  const store = open();
  assert.deepEqual(store.getHistory(a), []);
  assert.equal(store.getSummary().historyRounds, 0);
  assert.equal(store.getSummary().totalDrinks, 12);
  assert.equal(store.getSummary().sessions, 2);
  for (const key of badKeys) assert.equal(store.appendTurn(key, 'private', 'legacy'), false);
  assert.equal(store.appendTurn('https://EXAMPLE.org:443/v1/', 'one', 'first'), true);
  assert.equal(store.appendTurn(b, 'two', 'second'), true);
  assert.doesNotMatch(fs.readFileSync(filePath, 'utf8'), /private|legacy|secret|pass/);
  const restored = open();
  assert.equal(restored.getSummary().historyRounds, 2);
  assert.deepEqual(restored.getHistory(a).map(entry => entry.content), ['one', 'first']);
  assert.equal(restored.clearHistory('invalid'), false);
  assert.equal(restored.clearHistory(a), true);
  assert.deepEqual(open().getHistory(a), []);
  assert.deepEqual(open().getHistory(b).map(entry => entry.content), ['two', 'second']);
  restored.clearHistory();
  assert.equal(open().getSummary().historyRounds, 0);
});

test('a failed atomic rename leaves the previous memory intact and no sibling temporary file', t => {
  const { store, open, filePath } = fixture(t);
  store.appendTurn(localProvider, 'hello', 'hi');
  t.mock.method(fs, 'renameSync', (source, target) => {
    assert.equal(path.dirname(source), path.dirname(target));
    assert.equal(target, filePath);
    throw new Error('busy');
  });
  assert.throws(store.clearHistory, /busy/);
  assert.equal(open().getHistory(localProvider).length, 2);
  assert.deepEqual(store.getHistory(localProvider), open().getHistory(localProvider));
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [path.basename(filePath)]);
});

test('AI restores completed turns without timestamps and clearing aborts pending replies', async t => {
  const { store, open } = fixture(t);
  const requests = captureRequests(t);
  const config = chatConfig();
  const first = createAiChatService(config, { memoryStore: store });
  await first.reply({ message: 'hello' });
  first.stop();
  const service = createAiChatService(config, { memoryStore: open() });
  await service.reply({ message: 'next' });
  assert.deepEqual(requests[1].body.messages.slice(1, -1), [
    { role: 'user', content: 'hello' }, { role: 'assistant', content: 'answer' },
  ]);
  assert.equal(open().getSummary().historyRounds, 2);
  const pending = service.reply({ message: 'pending' });
  service.clearHistory();
  assert.equal((await pending).reason, 'cancelled');
  assert.deepEqual(open().getHistory(localProvider), []);
  service.updateConfig({ ...config, ai: { ...config.ai, memoryRounds: 0 } });
  await service.reply({ message: 'no persistence' });
  assert.equal(requests.at(-1).body.messages.length, 2);
  assert.deepEqual(open().getHistory(localProvider), []);
});

test('AI isolates live and persisted conversation by canonical origin and path through provider switches', async t => {
  const { store, open } = fixture(t);
  const requests = captureRequests(t);
  const config = chatConfig();
  const service = createAiChatService(config, { memoryStore: store });
  const local = config.ai;
  const remote = { ...local, baseUrl: 'https://CHAT.example:443/foo/../v2///', apiKey: 'remote-key' };
  const other = { ...remote, baseUrl: 'https://chat.example/v3' };
  const ask = async (ai, message, previous) => {
    assert.equal((await ai.reply({ message })).ok, true);
    assert.deepEqual(requests.at(-1).body.messages.slice(1, -1), previous.flatMap(content => [
      { role: 'user', content }, { role: 'assistant', content: 'answer' },
    ]));
  };
  await ask(service, 'private local', []);
  const pending = service.reply({ message: 'pending local' });
  // The host updates its shared config object before calling updateConfig().
  config.ai = remote;
  service.updateConfig(config);
  assert.equal((await pending).reason, 'cancelled');
  await ask(service, 'private remote', []);
  assert.equal(requests.at(-1).url, 'https://chat.example/v2/chat/completions');
  assert.doesNotMatch(requests.at(-1).options.body, /private local|pending local/);
  service.updateConfig({ ...config, ai: { ...remote, baseUrl: 'https://chat.example/v2' } });
  await ask(service, 'remote again', ['private remote']);
  service.updateConfig({ ...config, ai: other });
  await ask(service, 'other path', []);
  service.updateConfig({ ...config, ai: local });
  await ask(service, 'local again', ['private local']);
  service.stop();

  const restarted = createAiChatService(config, { memoryStore: open() });
  await ask(restarted, 'remote restart', ['private remote', 'remote again']);
  restarted.updateConfig({ ...config, ai: other });
  await ask(restarted, 'other restart', ['other path']);
  restarted.clearHistory();
  assert.equal(open().getSummary().historyRounds, 0);
  restarted.updateConfig({ ...config, ai: local });
  await ask(restarted, 'after global clear', []);
});

test('an in-place endpoint edit cannot forward a live-only conversation before the config callback', async t => {
  const requests = captureRequests(t);
  const config = chatConfig();
  const service = createAiChatService(config);
  await service.reply({ message: 'private local' });
  Object.assign(config.ai, { baseUrl: 'https://remote.example', apiKey: 'key' });
  await service.reply({ message: 'remote' });
  assert.equal(requests.at(-1).body.messages.length, 2);
  assert.doesNotMatch(requests.at(-1).options.body, /private local/);
});

test('provider text is capped and well-formed before display, persistence and live replay', async t => {
  const { store, open } = fixture(t);
  const requests = captureRequests(t, 'a'.repeat(83) + '😀' + 'overflow'.repeat(500), '  \n hello\ud800 \t ');
  const expected = 'a'.repeat(83) + '😀…';
  const service = createAiChatService(chatConfig(), { memoryStore: store });
  assert.deepEqual(await service.reply({ message: 'first' }), { ok: true, text: expected, emotion: 'neutral' });
  assert.equal(open().getHistory(localProvider).at(-1).content, expected);
  assert.deepEqual(await service.reply({ message: 'second' }), { ok: true, text: 'hello\ufffd', emotion: 'neutral' });
  assert.deepEqual(requests.at(-1).body.messages[2], { role: 'assistant', content: expected });
  assert.equal(open().getHistory(localProvider).at(-1).content, 'hello\ufffd');
  await service.reply({ message: 'third' });
  assert.deepEqual(requests.at(-1).body.messages.at(-2), { role: 'assistant', content: 'hello\ufffd' });
});

test('repeated sessions preserve more than the default 12 rounds when configured for 50', async t => {
  const { open } = fixture(t, { maxHistoryRounds: 50 });
  const config = chatConfig();
  config.ai.memoryRounds = 50;
  const requests = captureRequests(t);
  for (let session = 0; session < 3; session++) {
    const memoryStore = open();
    assert.equal(memoryStore.recordSessionStart().isReturning, session > 0);
    const ai = createAiChatService(config, { memoryStore });
    for (let i = 0; i < 7; i++) {
      await ai.reply({ message: 'turn ' + (session * 7 + i) });
    }
    ai.stop();
    memoryStore.recordSessionEnd();
  }
  assert.equal(requests.at(-1).body.messages.length, 42);
  assert.equal(requests.at(-1).body.messages[1].content, 'turn 0');
  assert.equal(open().getSummary().historyRounds, 21);
  assert.equal(open().getSummary().sessions, 3);
});

test('pet and settings IPC expose time away and drink statistics without revealing transcripts', async t => {
  const { store, open, filePath } = fixture(t);
  store.appendTurn(localProvider, 'private-user-turn', 'private-assistant-turn');
  const config = chatConfig();
  config.features.drinkFeedBar = true;
  config.pet = { activePack: 'femme-official-demo' };
  const services = { ai: createAiChatService(config, { memoryStore: store }) };
  const requests = captureRequests(t);
  const handlers = new Map(), updates = [];
  const pet = {}, editor = {};
  let paused = false;
  const unregister = registerIpcBridge({
    // Editor notifications also load settings. Keep the real overrides out of this fixture.
    runtimePaths: {
      defaultConfigPath: path.join(__dirname, '../config/default.config.jsonc'),
      localConfigPath: path.join(path.dirname(filePath), 'local.config.jsonc'),
      packsRoots: [path.join(__dirname, '../pet-packs')],
    },
    config, services, memoryStore: store, returningAfterHours: 14,
    displays: { getAllWorkAreas: () => [] },
    windowManager: { isPetFrame: e => e === pet, isPaused: () => paused, getWindowBounds: () => ({}) },
    settingsWindow: {
      isSettingsFrame: e => e === editor, isOpen: () => true,
      send: (channel, state) => updates.push({ channel, state }),
    },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) },
  });
  t.after(unregister);
  const bootstrap = await handlers.get('pet:get-bootstrap')(pet);
  assert.equal(bootstrap.returningAfterHours, 14);
  const serve = handlers.get('pet:record-drink');
  assert.equal((await serve(editor, 'water')).error, 'forbidden');
  assert.equal((await serve(pet, 'unknown-drink')).ok, false);
  paused = true;
  assert.equal((await serve(pet, 'water')).error, 'paused');
  paused = false;
  assert.equal((await serve(pet, 'water')).ok, true);
  const summary = await handlers.get('settings:get-memory-summary')(editor);
  assert.equal(summary.totalDrinks, 1);
  assert.equal(summary.favoriteDrink, 'water');
  assert.equal(summary.historyRounds, 1);
  assert.doesNotMatch(JSON.stringify({ bootstrap, summary, updates }), /private-(?:user|assistant)-turn/);
  assert.equal((await handlers.get('settings:clear-memory')(pet)).error, 'forbidden');
  assert.equal((await handlers.get('settings:clear-memory')(editor)).ok, true);
  assert.equal(open().getSummary().totalDrinks, 1);
  assert.equal(open().getSummary().historyRounds, 0);
  await handlers.get('service:ai-chat')(pet, { message: 'after clearing' });
  assert.equal(requests[0].body.messages.length, 2);
  assert.equal(updates.at(-1).channel, 'settings:state-updated');
  assert.equal(updates.at(-1).state.memorySummary.historyRounds, 1);
});

test('proactive whispers require opt-in, do not interrupt chats and avoid both lore and private history', async t => {
  const { store } = fixture(t);
  store.appendTurn(localProvider, 'private', 'secret');
  const requests = captureRequests(t);
  const config = chatConfig();
  config.persona.unlockedLoreIds = ['PAST_TRILOGY'];
  const service = createAiChatService(config, { memoryStore: store });
  const whisper = () => service.reply({ message: 'say hello', context: { event: 'whisper' } });
  assert.equal((await whisper()).reason, 'disabled');
  service.updateConfig({ ...config, ai: { ...config.ai, proactiveWhisper: true } });
  assert.equal((await whisper()).ok, true);
  assert.equal(requests[0].body.messages.length, 2);
  assert.deepEqual(requests[0].state.lore, []);
  assert.equal(store.getSummary().historyRounds, 1);
  const chat = service.reply({ message: 'hello' });
  assert.equal((await whisper()).reason, 'busy');
  assert.equal((await chat).ok, true);
  assert.equal(store.getSummary().historyRounds, 2);
});

test('committing a whisper-only change preserves an active user chat but aborts a probe or disabled whisper', async t => {
  const requests = captureRequests(t);
  const previous = chatConfig();
  previous.ai.proactiveWhisper = true;
  const next = { ...previous, ai: { ...previous.ai, proactiveWhisper: false } };
  for (const whisper of [false, true]) {
    const ai = createAiChatService(previous);
    const changes = await prepareLiveServices({ previous, next, services: { ai } });
    const pending = ai.reply({ message: 'hello', context: { event: whisper ? 'whisper' : 'chat' } });
    const probe = ai.testConnection();
    changes.commit();
    assert.equal(requests.at(-2).options.signal.aborted, whisper);
    assert.equal((await probe).reason, 'cancelled');
    if (whisper) assert.equal((await pending).reason, 'cancelled');
    else assert.deepEqual(await pending, { ok: true, text: 'answer', emotion: 'neutral' });
    assert.equal((await ai.reply({ message: 'again', context: { event: 'whisper' } })).reason, 'disabled');
  }
});

test('even a request to preserve chat cannot cross providers or survive an AI opt-out', async t => {
  captureRequests(t);
  const config = chatConfig();
  for (const next of [
    { ...config, ai: { ...config.ai, baseUrl: 'http://localhost:11434/other' } },
    { ...config, features: { ...config.features, aiChatAndWhisper: false } },
  ]) {
    const ai = createAiChatService(config);
    const pending = ai.reply({ message: 'pending' });
    ai.updateConfig(next, { preserveChat: true });
    assert.equal((await pending).reason, 'cancelled');
  }
});

test('connection probe guards endpoints, never forwards the saved key elsewhere or touches history', async t => {
  const { store } = fixture(t);
  store.appendTurn('https://chat.example/v1', 'private', 'secret');
  const requests = captureRequests(t);
  const config = chatConfig();
  config.features.aiChatAndWhisper = false;
  config.ai = { baseUrl: 'https://chat.example/v1', model: 'test', apiKey: 'saved-key' };
  const service = createAiChatService(config, { memoryStore: store });
  for (const baseUrl of [
    'https://name:key@api.example', 'https://@api.example', 'http://localhost.example',
    'http://user@127.0.0.1', 'http://example.com', 'http://192.168.1.7/v1', 'file:///local', 'hello',
  ]) assert.equal((await service.testConnection({ baseUrl })).reason, 'invalid_base_url');
  for (const baseUrl of ['https://other.example', 'https://chat.example/other']) {
    assert.equal((await service.testConnection({ baseUrl })).reason, 'missing_api_key');
  }
  assert.equal(requests.length, 0);
  const success = await service.testConnection();
  assert.equal(success.ok, true);
  assert.equal(success.status, 200);
  assert.ok(success.latencyMs >= 0);
  assert.doesNotMatch(JSON.stringify(success), /saved-key/);
  assert.equal(requests[0].url, 'https://chat.example/v1/chat/completions');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer saved-key');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(requests[0].body.messages.length, 1);
  assert.equal(requests[0].body.max_tokens, 4096);
  assert.doesNotMatch(requests[0].options.body, /saved-key|secret|private/);
  for (const baseUrl of ['http://localhost', 'http://127.0.0.1', 'http://[::1]']) {
    assert.equal((await service.testConnection({ baseUrl })).ok, true);
    assert.equal(requests.at(-1).options.headers.Authorization, undefined);
  }
  await service.testConnection({ baseUrl: 'https://other.example', apiKey: 'replacement', model: 'new' });
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer replacement');
  assert.equal((await service.testConnection({ baseUrl: 'https://192.168.1.7/v1', apiKey: 'lan-key' })).ok, true);
  assert.equal(requests.at(-1).options.redirect, 'error');
  assert.equal(config.ai.apiKey, 'saved-key');
  assert.equal(store.getSummary().historyRounds, 1);
});

test('queries and fragments cannot become AI destinations or expose URL secrets in Settings', async t => {
  const requests = captureRequests(t);
  for (const suffix of ['?api_key=secret', '#secret', '?', '#', '?key=secret#fragment']) {
    const config = chatConfig();
    const baseUrl = 'https://chat.example/v1' + suffix;
    config.ai = { baseUrl, apiKey: 'saved-key' };
    assert.equal(parseAiBaseUrl(baseUrl), null);
    assert.equal(sanitizeSettingsForEditor(config).ai.baseUrl, undefined);
    const ai = createAiChatService(config);
    assert.equal((await ai.testConnection()).reason, 'invalid_base_url');
    assert.equal((await ai.reply({ message: 'hello' })).reason, 'invalid_base_url');
  }
  assert.equal(requests.length, 0);
});

test('superseding a probe, updating settings and stopping report cancellation even if fetch resolves', async t => {
  const requests = captureRequests(t);
  const config = chatConfig();
  const service = createAiChatService(config);
  const first = service.testConnection();
  const second = service.testConnection();
  assert.equal((await first).reason, 'cancelled');
  assert.equal((await second).ok, true);
  const pending = service.testConnection();
  service.updateConfig({ ...config, ai: { ...config.ai, model: 'replacement' } });
  assert.equal(requests.at(-1).options.signal.aborted, true);
  assert.equal((await pending).reason, 'cancelled');
  const final = service.testConnection();
  service.stop();
  assert.equal((await final).reason, 'cancelled');
});

test('connection probe conceals provider errors and enforces its own ten-second timeout', async t => {
  const service = createAiChatService(chatConfig());
  const key = 'sk-secret';
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error(key); });
  const error = await service.testConnection({ apiKey: key });
  assert.doesNotMatch(JSON.stringify(error), /sk-secret/);
  assert.equal(error.reason, 'request_error');
  fetchMock.mock.mockImplementation(async () => ({ ok: false, status: 401, statusText: key }));
  const http = await service.testConnection({ apiKey: key });
  assert.equal(http.status, 401);
  assert.doesNotMatch(JSON.stringify(http), /sk-secret/);
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 10_000);
    return AbortSignal.abort(new Error(key));
  });
  const timeout = await service.testConnection({ apiKey: key });
  assert.equal(timeout.reason, 'timeout');
  assert.doesNotMatch(JSON.stringify(timeout), /sk-secret/);
});

test('circadian thoughts use local day boundaries and fall back on live opt-out or missing lines', async t => {
  const { createPetStateMachine } = await import('../src/renderer/core/pet-state-machine.js');
  t.mock.method(Math, 'random', () => 0);
  const config = { features: { innerThoughtBubble: true }, intoxication: { circadianMoodBias: true } };
  const lines = { morning: ['早'], afternoon: ['午'], evening: ['晚'], lateNight: ['夜'], innerThoughts: ['普通'] };
  let hour = 0, tick, text;
  const machine = createPetStateMachine({
    config, packManifest: { lines }, renderer: { play() {} },
    bus: { emit(name, data) { if (name === 'bubble:show') text = data.text; } },
    now: () => new Date(2026, 0, 1, hour).getTime(),
    setIntervalFn(fn, ms) { assert.equal(ms, 45_000); tick = fn; return 1; }, clearIntervalFn() {},
  });
  t.after(machine.dispose);
  machine.start();
  for (const [h, expected] of [[4, '夜'], [5, '早'], [12, '午'], [18, '晚'], [22, '夜']]) {
    hour = h;
    tick();
    assert.equal(text, expected);
  }
  machine.updateConfig({ ...config, intoxication: { circadianMoodBias: false } });
  tick();
  assert.equal(text, '普通');
  machine.updateConfig(config);
  machine.setPack({ lines: { innerThoughts: ['普通'] } }, { play() {} });
  tick();
  assert.equal(text, '普通');
});
