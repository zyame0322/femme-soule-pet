'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AI_PROVIDERS, resolveProvider, buildChatRequest } = require('../src/main/services/ai-providers');
const { createAiChatService, parseAiBaseUrl } = require('../src/main/services/ai-chat-service');
const { loadConfig, saveLocalConfigPatch, validateConfigPatch } = require('../src/main/services/config-store');
const { createMemoryStore } = require('../src/main/services/memory-store');

const endpoints = {
  deepseek: 'https://api.deepseek.com',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  'minimax-cn': 'https://api.minimax.cn/v1',
  'minimax-io': 'https://api.minimax.io/v1',
  custom: 'http://localhost:11434/v1',
};
const configFor = ai => ({ ai, features: { aiChatAndWhisper: true } });
const envelope = content => ({ choices: [{ message: { reasoning_content: 'private thoughts', content } }] });
const response = json => Response.json(json);
const question = { role: 'user', content: '你好' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-providers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    defaultConfigPath: path.join(__dirname, '..', 'config', 'default.config.jsonc'),
    localConfigPath: path.join(dir, 'preferences.jsonc'),
    filePath: path.join(dir, 'memory.json'),
  };
}

test('six presets share one request and response protocol, with private context excluded from probes', async t => {
  const calls = [];
  const modelReply = '<think>private thoughts</think>{"text":"早啊","emotion":"shy","command":"feed"}';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    return response(envelope(modelReply));
  });
  assert.deepEqual(AI_PROVIDERS.map(entry => entry.id), Object.keys(endpoints));
  for (const { id, model } of AI_PROVIDERS) {
    const ai = id === 'custom' ? { provider: id, baseUrl: endpoints.custom, model: 'local-model' }
      : { provider: id, apiKey: 'fixture-' + id };
    const service = createAiChatService(configFor({ ...ai, systemPrompt: 'private persona', includeWeather: true }), {
      getWeather: () => ({ label: 'private weather' }),
    });
    const ask = () => service.reply({ stage: 'B', message: 'private question' });
    assert.deepEqual(await ask(), { ok: true, text: '早啊', emotion: 'shy' });
    const probe = await service.testConnection();
    assert.equal(probe.ok, true);
    assert.deepEqual(Object.keys(probe).sort(), ['latencyMs', 'ok', 'status']);
    assert.equal((await ask()).ok, true);
    const [first, ping, chat] = calls.splice(0);
    assert.deepEqual(ping.body.messages, [{ role: 'user', content: 'Reply only OK.' }]);
    assert.deepEqual(first.body.messages.map(m => m.role), ['system', 'user']);
    assert.deepEqual(chat.body.messages.map(m => m.role), ['system', 'user', 'assistant', 'user']);
    assert.equal(chat.body.messages[2].content, '早啊');
    assert.match(chat.body.messages[0].content, /private weather/);
    const budget = ['deepseek', 'custom'].includes(id) ? 'max_tokens' : 'max_completion_tokens';
    for (const call of [first, ping, chat]) {
      assert.equal(call.url, endpoints[id] + '/chat/completions');
      assert.equal(call.method, 'POST');
      assert.equal(call.redirect, 'error');
      assert.equal(call.headers.Authorization, ai.apiKey ? 'Bearer ' + ai.apiKey : undefined);
      assert.deepEqual(call.body, { model: model || 'local-model', messages: call.body.messages, [budget]: 4096 });
      assert.doesNotMatch(JSON.stringify(call.body), /private thoughts|fixture-|command/);
    }
  }
});

test('editable models, exact Gemini path and paired history are enforced without guessing custom models', () => {
  for (const [id, baseUrl] of Object.entries(endpoints)) {
    const provider = resolveProvider({ baseUrl: baseUrl + '///', model: ' edited ' });
    assert.equal(provider.id, id);
    assert.equal(provider.model, 'edited');
    assert.equal(provider.baseUrl, baseUrl);
  }
  assert.equal(resolveProvider({ baseUrl: 'https://api.deepseek.com/v1' }).id, 'deepseek');
  assert.equal(resolveProvider({ provider: 'custom', baseUrl: endpoints.custom }).reason, 'invalid_arguments');
  assert.equal(resolveProvider({ provider: 'constructor' }).reason, 'invalid_arguments');
  const gemini = resolveProvider({ provider: 'gemini' });
  assert.equal(gemini.model, 'gemini-2.5-flash');
  assert.equal(resolveProvider({ provider: 'openai' }).model, 'gpt-4.1-mini');
  assert.equal(buildChatRequest(gemini, [question]).reason, 'missing_api_key');
  for (const messages of [[], [question, question], [question, { role: 'system', content: 'unsafe' }, question],
    [{ role: 'assistant', content: 'orphan' }]]) {
    assert.equal(buildChatRequest(gemini, messages, { apiKey: 'fixture' }).reason, 'invalid_arguments');
  }
  const custom = resolveProvider({ provider: 'custom', baseUrl: 'https://proxy.example/v1', model: 'my-model' });
  assert.equal(buildChatRequest(custom, [question], { apiKey: 'fixture' }).headers.Authorization, 'Bearer fixture');
});

test('reject a full chat path, native Gemini and mismatched vendors before probing, chatting or saving', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('no requests allowed'));
  const source = fixture(t);
  for (const [baseUrl, reason, provider = 'custom'] of [
    [endpoints.openai + '/chat/completions', 'full_chat_url'],
    [endpoints.custom + '/CHAT/completions///', 'full_chat_url'],
    [endpoints.custom + '/chat%2Fcompletions', 'full_chat_url'],
    ['https://generativelanguage.googleapis.com/v1beta/models/x:generateContent', 'native_gemini_url'],
    ['https://generativelanguage.googleapis.com/v1beta', 'native_gemini_url'],
    ['https://proxy.example/v1/models/x:streamGenerateContent', 'native_gemini_url'],
    [endpoints['minimax-io'], 'provider_url_mismatch', 'minimax-cn'],
    [endpoints.openai, 'provider_url_mismatch', 'gemini'],
  ]) {
    const ai = { provider, baseUrl, model: 'demo', apiKey: 'fixture' };
    const service = createAiChatService(configFor(ai));
    if (provider === 'custom') {
      assert.equal(parseAiBaseUrl(baseUrl), null);
      assert.throws(() => validateConfigPatch({ ai }), { code: reason });
    }
    assert.throws(() => saveLocalConfigPatch(source, { ai }), { code: reason });
    assert.equal((await service.testConnection()).reason, reason);
    assert.equal((await service.reply({ message: 'hello' })).reason, reason);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('HTTP 200 failures, empty thoughts and malformed transports cannot succeed or enter memory', async t => {
  const source = fixture(t);
  const memoryStore = createMemoryStore(source);
  const service = createAiChatService(configFor({ provider: 'openai', apiKey: 'fixture' }), { memoryStore });
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const [res, reason] of [
    [response({ ...envelope('ignored'), error: { message: 'private' } }), 'provider_error'],
    [response({ base_resp: { status_code: 1004 } }), 'provider_error'],
    [response({ choices: [] }), 'invalid_response'],
    [response(envelope(null)), 'empty_response'],
    [response(envelope('  ')), 'empty_response'],
    [response(envelope('<think>private')), 'empty_response'],
    [new Response('private'), 'invalid_response'],
  ]) {
    fetch.mock.mockImplementation(async () => res.clone());
    const probe = await service.testConnection();
    assert.equal(probe.status, 200);
    assert.equal(probe.ok, false);
    assert.equal(probe.reason, reason);
    assert.doesNotMatch(JSON.stringify(probe), /private|fixture/);
    assert.deepEqual(await service.reply({ message: 'hello' }), { ok: false, reason, text: '' });
  }
  assert.equal(memoryStore.getSummary().historyRounds, 0);
});

test('local distress overrides model playfulness and only visible prose is replayed', async t => {
  const source = fixture(t);
  const config = loadConfig(source);
  const memoryStore = createMemoryStore(source);
  const ai = { ...config.ai, apiKey: 'fixture', maxReplyChars: 4 };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    calls.push(JSON.parse(body).messages);
    return response(envelope('{"text":"<think>private</think>我在这里。","emotion":"playful","file":"clip.webm"}'));
  });
  const service = createAiChatService(configFor(ai), { memoryStore });
  for (const message of ['我很难过，撑不住了', '不想活了']) {
    const reply = await service.reply({ message, stage: 'C', context: { distress: 'normal' } });
    assert.deepEqual(reply, { ok: true, text: '我在这里。', emotion: 'concerned' });
    assert.equal(JSON.parse(calls.at(-1)[0].content.split('\n').at(-1)).intoxication, 'A');
  }
  assert.deepEqual(await service.reply({ message: '早安' }), { ok: true, text: '我在这…', emotion: 'playful' });
  assert.equal(calls.at(-1)[2].content, '我在这里。');
  assert.doesNotMatch(fs.readFileSync(source.filePath, 'utf8'), /think|private|clip.webm|playful/);
});

test('legacy overrides and MiniMax region switches bind saved keys and history to their destination', async t => {
  const source = fixture(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { body, headers }) => {
    calls.push({ url, key: headers.Authorization, messages: JSON.parse(body).messages });
    return response(envelope('answer'));
  });
  const cn = { baseUrl: endpoints['minimax-cn'], apiKey: 'fixture-cn' };
  const io = { provider: 'minimax-io', baseUrl: endpoints['minimax-io'] };
  fs.writeFileSync(source.localConfigPath, JSON.stringify({ ai: cn }));
  const config = configFor(loadConfig(source).ai);
  assert.equal(config.ai.provider, 'minimax-cn');
  const service = createAiChatService(config, { memoryStore: createMemoryStore(source) });
  await service.reply({ message: 'domestic only' });
  assert.equal((await service.testConnection(io)).reason, 'missing_api_key');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, 'Bearer fixture-cn');
  assert.throws(() => saveLocalConfigPatch(source, { ai: io }), { code: 'api_key_required' });
  const next = saveLocalConfigPatch(source, { ai: { ...io, apiKey: 'fixture-io' } });
  service.updateConfig(configFor(next.config.ai));
  await service.reply({ message: 'overseas only' });
  assert.equal(calls[1].key, 'Bearer fixture-io');
  assert.equal(calls[1].messages.length, 2);
  const store = createMemoryStore(source);
  assert.equal(store.getHistory(cn.baseUrl)[0].content, 'domestic only');
  assert.equal(store.getHistory(io.baseUrl)[0].content, 'overseas only');
});

test('safeStorage migrates both plaintext secrets on save and preserves sealed values when unavailable', t => {
  const source = fixture(t);
  const values = new Map();
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const handle = String(values.size);
      values.set(handle, value);
      return Buffer.from(handle);
    },
    decryptString: bytes => values.get(bytes.toString()),
  };
  const enabled = { ...source, safeStorage: storage };
  const old = {
    ai: { apiKey: 'private-ai' }, agentHook: { token: 'private-hook' }, features: { agentHookServer: true },
  };
  const read = () => fs.readFileSync(source.localConfigPath, 'utf8');
  fs.writeFileSync(source.localConfigPath, '// private-ai\n' + JSON.stringify(old));
  assert.equal(loadConfig(enabled).ai.apiKey, old.ai.apiKey);
  assert.match(read(), /private-ai/); // No startup write.
  const { config } = saveLocalConfigPatch(enabled, { pet: { scale: 1.5 } });
  assert.doesNotMatch(read(), /private-ai|private-hook/);
  assert.equal(values.size, 2);
  assert.equal(config.agentHook.token, old.agentHook.token);
  assert.deepEqual(loadConfig(enabled), config);
  const locked = saveLocalConfigPatch(source, { pet: { scale: 1 } }).config;
  assert.equal(locked.ai.apiKey, '');
  assert.equal(locked.features.agentHookServer, false);
  assert.throws(() => saveLocalConfigPatch(source, { ai: { provider: 'openai' } }), { code: 'api_key_required' });
  assert.equal(loadConfig(enabled).ai.apiKey, old.ai.apiKey);
  assert.equal(loadConfig(enabled).agentHook.token, old.agentHook.token);
  const before = read();
  storage.encryptString = () => { throw new Error('vault unavailable'); };
  assert.throws(() => saveLocalConfigPatch(enabled, { pet: { scale: 2 } }));
  assert.equal(read(), before);
  saveLocalConfigPatch(enabled, { ai: { clearApiKey: true }, agentHook: { clearToken: true } });
  assert.doesNotMatch(read(), /safeStorage|private-ai|private-hook/);
});
