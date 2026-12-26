/**
 * JSONC config loader merging config/default.config.jsonc + optional config/local.config.jsonc.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isRecord, isPackId } = require('../pack-inspection');
const { LORE_CATALOG } = require('./ai-chat-service');
const { inspectAiBaseUrl, parseAiBaseUrl, loopback } = require('./ai-endpoint');
const { AI_PROVIDERS, inferProvider, providerPatch, resolveProvider, sameDestination } = require('./ai-providers');
const { writeAtomicUtf8 } = require('./atomic-file');
const { resolveRuntimePaths } = require('../runtime-paths');

const settingsHeader = '// 桌宠偏好设置 · 本地覆盖项（UTF-8）。可能包含密钥，请勿分享或提交。';
const credentials = [['ai', 'apiKey', 'clearApiKey'], ['agentHook', 'token', 'clearToken']];

function credentialStorage(source) {
  const storage = source.safeStorage ?? (process.type === 'browser' && require('electron').safeStorage);
  if (!storage || !storage.isEncryptionAvailable?.()) return null;
  if (process.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text') return null;
  return storage;
}

function configForDisk(local, storage) {
  if (!storage) return local;
  const disk = { ...local };
  for (const [section, key] of credentials) {
    const value = local[section]?.[key];
    if (typeof value !== 'string' || !value) continue;
    const safeStorage = storage.encryptString(value).toString('base64');
    disk[section] = { ...local[section], [key]: { safeStorage } };
  }
  return disk;
}

function runtimeConfig(defaults, local) {
  const config = local ? deepMerge(defaults, local) : defaults;
  // An unavailable OS vault must not send ciphertext or start a tokenless hook.
  if (isRecord(config.ai?.apiKey)) {
    config.ai.apiKeyLocked = true;
    config.ai.apiKey = '';
  }
  if (isRecord(config.agentHook?.token)) {
    config.agentHook.tokenLocked = true;
    config.agentHook.token = '';
    config.features = { ...config.features, agentHookServer: false };
  }
  return config;
}

function stripJsonComments(text, comments) {
  // Move forward by whole spans. Inside a string, a backslash consumes just
  // the next code unit. Slashes, including URL separators, are ordinary text.
  const token = /["/]/g;
  let from = 0, out = '';
  while (token.test(text)) {
    const start = token.lastIndex - 1;
    if (text[start] === '"') {
      // Only a run of backslashes immediately before a quote affects it.
      // The runs are disjoint, even for malformed input. Never rescan a span.
      let end = start;
      while ((end = text.indexOf('"', end + 1)) >= 0) {
        let escape = end;
        while (text.charCodeAt(escape - 1) === 92) escape--;
        if ((end - escape) % 2 === 0) break;
      }
      if (end < 0) break;
      token.lastIndex = end + 1;
    } else if (text[start + 1] === '/') {
      const end = text.indexOf('\n', start + 2);
      if (comments) {
        const comment = text.slice(start, end < 0 ? text.length : end).trimEnd();
        if (comment !== settingsHeader) comments.push(comment);
      }
      out += text.slice(from, start);
      if (end < 0) return out + '\n';
      from = end; // Keep exactly the original newline (even for CRLF).
      token.lastIndex = end + 1;
    } else if (text[start + 1] === '*') {
      const end = text.indexOf('*/', start + 2);
      if (end < 0) throw new SyntaxError('Unterminated comment');
      comments?.push(text.slice(start, end + 2));
      out += text.slice(from, start);
      from = token.lastIndex = end + 2;
    }
  }
  return from ? out + text.slice(from) : text;
}

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return override ?? base;
  const result = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (['__proto__', 'prototype', 'constructor'].includes(k)) throw new TypeError('Unsafe config key');
    if (isRecord(v)) {
      result[k] = deepMerge(isRecord(base[k]) ? base[k] : {}, v);
    } else {
      result[k] = v;
    }
  }
  return result;
}

function readBytes(filePath) {
  try {
    return fs.readFileSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function parseJsonc(filePath, raw, comments) {
  if (raw === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(stripJsonComments(raw.toString('utf8').replace(/^\uFEFF/, ''), comments));
  } catch {
    // SyntaxError messages can include part of a credential on the offending line.
    throw new SyntaxError('Invalid JSONC in ' + path.basename(filePath));
  }
  if (!isRecord(parsed)) throw new TypeError('Expected config object');
  return parsed;
}

function revisionOf(bytes) {
  return bytes === null ? 'none' : createHash('sha256').update(bytes).digest('hex');
}

function checkRevision(actual, expected) {
  if (expected !== undefined && actual !== expected) {
    throw Object.assign(new Error('Local config changed'), { code: 'conflict' });
  }
}

function migratePetSize(pet) {
  if (!isRecord(pet) || Object.hasOwn(pet, 'scaleVersion')) return;
  const explicitSize = Object.hasOwn(pet, 'baseWidth') || Object.hasOwn(pet, 'baseHeight');
  if (!explicitSize && !Number.isFinite(pet.scale)) return;
  // 682d49b 仅内部提交未公开发行，纯无版本 scale 统一归属旧 320×440 基准。
  // 显式新尺寸可识别内部配置，若另一轴明确写了旧基准则保留旧版规则。
  // 读取时立即标记版本，随首次保存落盘，避免只读加载改写用户文件。
  const newBase = (pet.baseWidth === 208 || pet.baseHeight === 286)
    && pet.baseWidth !== 320 && pet.baseHeight !== 440;
  if (newBase) {
    pet.baseWidth ??= 208;
    pet.baseHeight ??= 286;
    pet.scale ??= 1;
  } else if (explicitSize || (pet.scale > 1.3 && pet.scale <= 2)) {
    // A valid old scale above 1.3 would exceed the v2 slider on a 208×286 base.
    pet.baseWidth ??= 320;
    pet.baseHeight ??= 440;
    pet.scale ??= 0.65;
  } else {
    pet.scale = Math.max(0.5, Math.min(2, pet.scale / 0.65));
  }
  pet.scaleVersion = 2;
}

// Never pair the contents of one version with a revision from another read.
function readConfigFiles(source, expectedRevision, comments) {
  const { localConfigPath: file, defaultConfigPath: defaultFile } =
    typeof source === 'string' ? resolveRuntimePaths({ repoRoot: source }) : source;
  const raw = readBytes(file);
  const revision = revisionOf(raw);
  checkRevision(revision, expectedRevision);
  const defaults = parseJsonc(defaultFile, readBytes(defaultFile)) || {};
  const local = parseJsonc(file, raw, comments);
  const storage = credentialStorage(source);
  // Migrate in memory only. A read must not rewrite the user's preferences.
  if (local?.pet?.activePack === 'femme-official-demo') local.pet.activePack = 'femme-chibi-webm';
  if (local) {
    migratePetSize(local.pet);
    if (isRecord(local.ai)) local.ai = providerPatch(defaults.ai, local.ai);
    for (const [section, key] of credentials) {
      const encoded = local[section]?.[key]?.safeStorage;
      if (!storage || typeof encoded !== 'string') continue;
      try {
        local[section][key] = storage.decryptString(Buffer.from(encoded, 'base64'));
      } catch {
        // Keep the sealed value across unrelated saves, including on another machine.
        console.warn('[femme-soule-pet] 无法解密本地凭据，请在偏好设置中重新填写');
      }
    }
    delete local.features?.voiceLines;
    delete local.features?.clockBadge;
    delete local.features?.hydrationReminder;
    delete local.audio?.voiceVolume;
    delete local.hydration;
  }
  return { file, defaults, local, revision, storage };
}

function loadConfigSnapshot(source) {
  const { defaults, local, revision } = readConfigFiles(source);
  return { config: runtimeConfig(defaults, local), revision };
}

function loadConfig(source) {
  return loadConfigSnapshot(source).config;
}

const featureKeys = [
  'roaming', 'dragAndToss', 'rightClickSlingshot', 'edgePeek', 'bodyHitZones',
  'shortTermMemory', 'threeStageSleep', 'intoxicationSystem', 'drinkFeedBar', 'sfxAudio',
  'focusCoasterTimer', 'actionDebugBadge', 'weatherBubble', 'systemMonitor',
  'nowPlayingMusic', 'autoGamePause', 'aiChatAndWhisper', 'chatHotkey', 'innerThoughtBubble', 'agentHookServer',
];

const bool = value => typeof value === 'boolean';
const range = (min, max) => value => Number.isFinite(value) && min <= value && value <= max;
const integer = (min, max) => value => Number.isInteger(value) && min <= value && value <= max;
const text = max => value => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const secret = max => value => typeof value === 'string' && value.length <= max;
const choice = (...values) => value => values.includes(value);

function validLore(ids, allowed) {
  if (!Array.isArray(ids) || Object.getPrototypeOf(ids) !== Array.prototype || ids.length > allowed.size
      || Reflect.ownKeys(ids).length !== ids.length + 1) return false;
  const seen = new Set();
  for (let i = 0; i < ids.length; i++) {
    const id = Object.getOwnPropertyDescriptor(ids, i)?.value;
    if (typeof id !== 'string' || !allowed.has(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

// Only read/write settings belong here. Credentials and clearing commands are input-only.
const editable = {
  pet: {
    activePack: isPackId, scale: range(0.5, 2), alwaysOnTop: bool, skipTaskbar: bool,
    autoLaunch: bool, confineToCurrentDisplay: bool,
  },
  features: Object.fromEntries(featureKeys.map(key => [key, bool])),
  audio: { sfxVolume: range(0, 1) },
  intoxication: { soberDecayPerMinute: range(0, 20), sleepIdleMinutes: range(0, 240), circadianMoodBias: bool },
  physics: {
    motionMode: choice('roam', 'stay', 'follow'), roamStyle: choice('free2d', 'horizontal'),
    bounceDamping: range(0.2, 0.92),
  },
  music: { pollIntervalMs: integer(1000, 60000), showBubbleOnTrackChange: bool },
  autoGamePause: { pollIntervalMs: integer(1000, 30000), confirmPolls: integer(1, 10) },
  weather: {
    cityName: text(40), latitude: range(-90, 90), longitude: range(-180, 180), refreshMinutes: range(5, 360),
  },
  focusTimer: { defaultMinutes: range(1, 180) },
  persona: {
    bartalkPhase: choice('P000', 'P010', 'P020', 'P030', 'CHALLENGE'), intimacy: integer(0, 100),
    locale: choice('zh-CN', 'ja-JP'), romanceAllowed: bool, nicknameAllowed: bool, horrorAllowed: bool,
    unlockedLoreIds: validLore,
  },
  ai: {
    provider: choice(...AI_PROVIDERS.map(item => item.id)),
    baseUrl: value => Boolean(parseAiBaseUrl(value)), model: text(120),
    memoryRounds: integer(0, 50), includeWeather: bool, proactiveWhisper: bool,
  },
  agentHook: { port: integer(1024, 65535) },
};
const writable = {
  ...editable,
  ai: { ...editable.ai, apiKey: secret(512), clearApiKey: bool },
  agentHook: { ...editable.agentHook, token: secret(256), clearToken: bool },
};

function mask(value) {
  if (!value || typeof value !== 'string') return '';
  if (value.length <= 7) return '***';
  return (value.startsWith('sk-') ? 'sk-' : '') + '***' + value.slice(-4);
}

const apiKeyText = ai => typeof ai?.apiKey === 'string' ? ai.apiKey.trim() : '';

function sanitizeSettingsForEditor(config) {
  const result = {};
  const allowed = new Set(Object.keys(LORE_CATALOG));
  for (const [section, fields] of Object.entries(editable)) {
    const group = result[section] = {};
    for (const [key, valid] of Object.entries(fields)) {
      const value = config[section]?.[key];
      if (key === 'unlockedLoreIds') {
        group[key] = Array.isArray(value) ? [...new Set(value.filter(id => allowed.has(id)))] : [];
      } else if (valid(value)) group[key] = value;
    }
  }
  result.ai.provider ??= inferProvider(config.ai?.baseUrl);
  result.ai.apiKeyMasked = mask(apiKeyText(config.ai));
  result.ai.hasApiKey = Boolean(result.ai.apiKeyMasked);
  result.ai.apiKeyLocked = config.ai?.apiKeyLocked === true;
  result.agentHook.tokenMasked = mask(config.agentHook?.token);
  result.agentHook.hasToken = Boolean(result.agentHook.tokenMasked);
  result.agentHook.tokenLocked = config.agentHook?.tokenLocked === true;
  return result;
}

function checkedEntries(value, schema) {
  if (!isRecord(value)) throw new TypeError('Expected plain settings object');
  return Reflect.ownKeys(value).map(key => {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!Object.hasOwn(schema, key) || !desc.enumerable || !Object.hasOwn(desc, 'value')) {
      throw new TypeError('Unknown or unsafe settings field');
    }
    return [key, desc.value];
  });
}

// Return a detached patch, or throw without echoing any supplied values.
function validateConfigPatch(patch, { allowedLoreIds = [] } = {}) {
  const allowed = new Set(allowedLoreIds);
  const result = {};
  for (const [section, fields] of checkedEntries(patch, writable)) {
    const group = result[section] = {};
    for (const [key, value] of checkedEntries(fields, writable[section])) {
      if (!writable[section][key](value, allowed)) {
        const error = new TypeError('Invalid setting ' + section + '.' + key);
        if (section === 'ai' && key === 'baseUrl') error.code = inspectAiBaseUrl(value).reason;
        throw error;
      }
      group[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  if (result.ai && Object.hasOwn(result.ai, 'apiKey') && !Object.hasOwn(result.ai, 'baseUrl')) {
    throw new TypeError('An API key requires its endpoint');
  }
  return result;
}

function isLocalEndpoint(baseUrl) {
  const url = parseAiBaseUrl(baseUrl);
  return Boolean(url && loopback(url));
}

// Allow live services to prepare (especially a new listener) before replacing the file.
function prepareLocalConfigPatch(source, patch, options) {
  const changes = validateConfigPatch(patch, options);
  let comments = [];
  const { file, defaults, local, revision: before, storage } = readConfigFiles(source, options?.expectedRevision, comments);
  const previous = deepMerge(defaults.ai || {}, local?.ai);
  if (changes.ai) {
    const ai = changes.ai = providerPatch(previous, changes.ai);
    const newKey = !ai.clearApiKey && apiKeyText(ai);
    const changedLocal = ['provider', 'baseUrl', 'model'].some(key => ai[key] !== undefined && ai[key] !== previous[key])
      && isLocalEndpoint(ai.baseUrl ?? previous.baseUrl);
    if (changes.features?.aiChatAndWhisper === undefined && (newKey || changedLocal)) {
      changes.features = { ...changes.features, aiChatAndWhisper: true };
    }
  }
  const localConfig = deepMerge(local || {}, changes);
  if (changes.pet?.scale !== undefined) localConfig.pet.scaleVersion = 2;
  for (const [section, key, flag] of credentials) {
    if (!isRecord(localConfig[section])) continue;
    delete localConfig[section][flag];
    if (changes[section]?.[flag]) {
      if (defaults[section]?.[key]) localConfig[section][key] = '';
      else delete localConfig[section][key];
    }
    // Do not leave a plaintext copy of a cleared or encrypted credential in a note.
    const old = local?.[section]?.[key];
    if (typeof old === 'string' && old && (storage || old !== localConfig[section][key])) {
      const escaped = JSON.stringify(old).slice(1, -1);
      comments = comments.filter(note => !note.includes(old) && !note.includes(escaped));
    }
  }
  // Clearing a locked token must not silently re-enable an unauthenticated listener.
  if (changes.agentHook?.clearToken && isRecord(local?.agentHook?.token) && changes.features?.agentHookServer === undefined) {
    localConfig.features = { ...localConfig.features, agentHookServer: false };
  }
  const config = runtimeConfig(defaults, localConfig);
  if (changes.ai?.baseUrl !== undefined || changes.ai?.provider !== undefined) {
    const { reason } = resolveProvider(config.ai);
    if (reason) throw Object.assign(new TypeError('Invalid AI destination'), { code: reason });
    if ((localConfig.ai.apiKey || config.ai.apiKey) && !changes.ai.apiKey && !sameDestination(previous, config.ai)) {
      throw Object.assign(new Error('An endpoint change requires a new key'), { code: 'api_key_required' });
    }
  }
  function commit() {
    // The editor rewrites the JSON body. Keep user-authored notes in a preamble.
    const content = [settingsHeader, ...comments, JSON.stringify(configForDisk(localConfig, storage), null, 2), ''].join('\n');
    const revision = revisionOf(content);
    // Include edits made while preparing services or writing the temporary file.
    writeAtomicUtf8(file, content, () => checkRevision(revisionOf(readBytes(file)), before));
    return { ok: true, config, localConfig, revision };
  }
  return { config, commit };
}

function saveLocalConfigPatch(source, patch, options) {
  return prepareLocalConfigPatch(source, patch, options).commit();
}

// Project only explicitly shared scalar fields. A future nested object, even under
// an existing key, must never implicitly become part of the renderer API.
function rendererFields(schema, validated = {}) {
  const groups = Object.entries(schema);
  const checks = Object.entries(validated);
  return source => {
    const result = {};
    for (const [key, valid] of checks) {
      const value = source?.[key];
      if (valid(value)) result[key] = value;
    }
    for (const [type, keys] of groups) {
      for (const key of keys) {
        const value = source?.[key];
        if (typeof value === type && (type !== 'number' || Number.isFinite(value))) result[key] = value;
      }
    }
    return result;
  };
}

// Compile the allowlists, never the values. Every projection still validates
// each current scalar and owns its result and any returned list.
const forRenderer = {
  pet: rendererFields({
    string: ['activePack'],
    number: ['scale', 'baseWidth', 'baseHeight'],
    boolean: ['clickThrough', 'confineToCurrentDisplay'],
  }),
  features: rendererFields({ boolean: featureKeys }),
  audio: rendererFields({}, editable.audio),
  intoxication: rendererFields({
    boolean: ['circadianMoodBias'],
    number: ['initialScore', 'thresholdB', 'thresholdC', 'dropThresholdB', 'dropThresholdC',
      'soberDecayPerMinute', 'sleepIdleMinutes'],
  }),
  physics: rendererFields({
    number: ['walkSpeedPxPerSec', 'gravityPxPerSec2', 'friction', 'edgePeekSnapPx', 'edgePeekRevealMs',
      'roamPauseMinMs', 'roamPauseMaxMs', 'roamWalkMinMs', 'roamWalkMaxMs'],
  }, editable.physics),
  weather: rendererFields({ string: ['cityName'] }),
  music: rendererFields({ boolean: ['showBubbleOnTrackChange'] }),
  focusTimer: rendererFields({ number: ['defaultMinutes'] }),
  persona: rendererFields({
    string: ['bartalkPhase', 'locale'],
    number: ['intimacy'],
    boolean: ['romanceAllowed', 'nicknameAllowed', 'horrorAllowed'],
  }),
  ai: rendererFields({ boolean: ['proactiveWhisper'], number: ['whisperIntervalSec'] }),
};

function sanitizeConfigForRenderer(config) {
  const loreIds = config.persona?.unlockedLoreIds;
  return {
    pet: forRenderer.pet(config.pet),
    features: forRenderer.features(config.features),
    ...(config.audio && { audio: forRenderer.audio(config.audio) }),
    intoxication: forRenderer.intoxication(config.intoxication),
    physics: forRenderer.physics(config.physics),
    weather: forRenderer.weather(config.weather),
    ...(config.music && { music: forRenderer.music(config.music) }),
    focusTimer: forRenderer.focusTimer(config.focusTimer),
    persona: {
      ...forRenderer.persona(config.persona),
      unlockedLoreIds: Array.isArray(loreIds) ? loreIds.filter(id => typeof id === 'string') : [],
    },
    ai: {
      ...forRenderer.ai(config.ai),
      hasApiKey: Boolean(apiKeyText(config.ai)),
      ...(isLocalEndpoint(config.ai?.baseUrl) && { localEndpoint: true }),
    },
    agentHook: { hasToken: Boolean(config.agentHook?.token) },
  };
}

module.exports = {
  loadConfig, loadConfigSnapshot, stripJsonComments, deepMerge, sanitizeConfigForRenderer, sanitizeSettingsForEditor,
  validateConfigPatch, prepareLocalConfigPatch, saveLocalConfigPatch,
};
