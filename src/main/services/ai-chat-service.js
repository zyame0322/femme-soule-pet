'use strict';

const { boundedText } = require('./bounded-text');
const { parseAiBaseUrl } = require('./ai-endpoint');
const { resolveProvider, providerPatch, sameDestination, buildChatRequest } = require('./ai-providers');
const { EMOTIONS, parseChatResponse } = require('./ai-response');

// CHARACTER_PROFILE_FEMME_SOULE.md §8.2. Only these closed sets cross into the prompt.
const ALLOWED = {
  phases: ['P000', 'P010', 'P020', 'P030', 'CHALLENGE'],
  intox: ['A', 'B', 'C'],
  locales: ['zh-CN', 'ja-JP'],
  times: ['morning', 'afternoon', 'evening', 'lateNight', 'unknown'],
  events: [
    'chat', 'startup', 'lateNight', 'return', 'exit',
    'feed', 'poke', 'headpat', 'drag', 'throw',
    'directAffection', 'edgePeek', 'focusStart', 'focusEnd',
    'highLoad', 'weather', 'anomaly', 'whisper',
  ],
  distress: ['unknown', 'normal', 'upset', 'urgent'],
  petModes: ['idle', 'sleep_start', 'sleep_loop', 'sleep_end', 'edge_peek', 'focused'],
};

const DRINK_NAMES = Object.freeze({
  water: '水',
  hellmouth: '地狱味美思',
  hellquila: '地狱龙舌兰',
  hellspirytus: '地狱生命之水',
  lucifabsinthe: '路西法苦艾酒',
  belphemead: '贝尔芬格蜂蜜酒',
  asmoretto: '阿斯莫德杏仁酒',
  satavodka: '撒旦伏特加',
  mammotreau: '玛门君度',
  leviavit: '利维坦阿夸维特',
  beelzebourbon: '别西卜波本',
  astaquila: '阿斯塔龙舌兰',
});

const STAGE_NAMES = Object.freeze({ A: '清醒', B: '微醺', C: '烂醉' });
const EDGE_NAMES = Object.freeze({ left: '屏幕左侧', right: '屏幕右侧' });
const PET_MODE_LABELS = Object.freeze({
  sleep_start: '正趴下准备入睡',
  sleep_loop: '正在趴着睡觉',
  sleep_end: '刚睡醒还迷迷糊糊的',
  edge_peek: '正躲在屏幕边缘探头偷看',
});

const INTERACTION_LABELS = Object.freeze({
  sleep_coaster_lift: '睡觉时被拿杯垫慢慢顶起搬动',
  sleep_coaster_bump: '睡觉时被杯垫轻颠弹了一下',
  sleep_drop_wake: '睡觉时摔落幅度太大被直接惊醒',
  sleep_poked_wake: '睡觉时被戳醒了',
  sleep_manual_start: '被哄去睡觉',
  sleep_manual_wake: '被叫醒了',
  sleep_auto_start: '发呆久了自己睡着了',
  coaster_bat: '被拿杯垫拍飞了',
  coaster_push: '被杯垫推着挪动',
  coaster_ride: '站到了杯垫上面',
  headpat: '被摸了头',
  ear_touch: '被戳了耳朵',
  face_poke: '被戳了脸颊',
  horn_touch: '被碰了角',
  tail_touch: '被碰了尾巴',
  body_poke: '被戳了身体',
  poke_protest: '被连戳太多次生气抗议了',
  drag_lift: '被拎起来晃悠',
  tossed: '被甩飞出去',
  slingshot: '被弹弓弹射出去',
  edge_peek: '被放到屏幕边缘探头偷看',
  crawl_teleport: '烂醉爬墙时被点到瞬移逃跑',
  bumper_kick: '烂醉弹跳时被戳着加速弹开',
  fed_drink: '被请喝了饮品',
  puked: '喝太猛喝吐了',
  stage_changed: '醉意状态变了',
  focus_started: '开始了收杯专注',
  focus_completed: '完成了收杯专注',
  focus_cancelled: '提前结束了收杯专注',
  music_companion: '正在一起听歌跟拍',
});

// Only the fixed vocabulary is compiled here. Each event still has its
// own validated kind, detail, age and count. No chat or user data is cached.
function eventDetails(table, describe) {
  const map = new Map();
  for (const [id, value] of Object.entries(table)) {
    const label = describe(value);
    map.set(id, { label, recent: `刚刚：${label}` });
  }
  return map;
}
const eventLabels = eventDetails(INTERACTION_LABELS, value => value);
const drinkDetails = eventDetails(DRINK_NAMES, name => `被请喝了${name}`);
const stageDetails = eventDetails(STAGE_NAMES, name => `醉意切到了${name}`);
const edgeDetails = eventDetails(EDGE_NAMES, name => `被放到${name}边缘探头偷看`);

function formatRecentInteractions(events) {
  if (!Array.isArray(events)) return [];
  const lines = [];
  for (let i = Math.max(0, events.length - 8); i < events.length; i++) {
    const item = events[i];
    if (!item || typeof item !== 'object') continue;
    const { kind } = item;
    let entry = eventLabels.get(kind);
    if (!entry) continue;
    if (kind === 'fed_drink') entry = drinkDetails.get(item.detail) ?? entry;
    else if (kind === 'stage_changed') entry = stageDetails.get(item.detail) ?? entry;
    else if (kind === 'edge_peek') entry = edgeDetails.get(item.detail) ?? entry;
    const count = clampInt(item.count, 1, 99, 1);
    const agoSec = clampInt(item.agoSec, 0, 900, 0);
    const line = agoSec < 15 ? entry.recent : agoSec < 60 ? `${agoSec}秒前：${entry.label}`
      : `${Math.round(agoSec / 60)}分钟前：${entry.label}`;
    lines.push(count > 1 ? `${line}（共${count}次）` : line);
  }
  return lines;
}

// §§3.2, 4.3. The editor receives metadata, never the lore text.
const LORE_METADATA = Object.freeze([
  { id: 'PHASE000_250', level: 'L1', minPhase: 'P000', label: '截断微光', spoiler: false },
  { id: 'PHASE010_050', level: 'L2', minPhase: 'P010', label: '自疑裂缝', spoiler: false },
  { id: 'PHASE020_030', level: 'L3', minPhase: 'P020', label: '身份承认', spoiler: true },
  { id: 'PAST_TRILOGY', level: 'L4', minPhase: 'P020', label: '过往回忆 · 三联画', spoiler: true },
  { id: 'EPILOGUE_FREEWILL', level: 'L5', minPhase: 'P020', label: '释然祝福 · 尾声', spoiler: true },
].map(Object.freeze));
const LORE_CATALOG = Object.freeze({
  PHASE000_250: '以前我的工作是回应祈祷',
  PHASE010_050: 'P010 起，在安静时被关心，才偶尔停顿半句。明明想让人幸福，却总弄坏……我有点分不清祈祷和诅咒了。',
  PHASE020_030: '明确谈及过往时才承认，曾是丰饶女神，孤独了太久，舍不得放手。日语原句仅含蓄地说「絶対に実らせてみせるからね！」，真名未公开。',
  PAST_TRILOGY: '仅在获准回忆时谈及私室、三联画与十字架。远古，女神以丰饶、爱、生命回应人类的祈祷。希望腐烂，祝福变成诅咒，信仰成为禁忌。俗欲与诱惑被蒸馏出来，留下酩酊、梦、死亡。如今身为酒魔，她相信有些灵魂无法由正道拯救，单是存在就已足够。',
  EPILOGUE_FREEWILL: '尊重人类的自由意志。选择封闭地狱时，她在十字架前轻声告别。选择继续干杯也由你决定。挑战终章的祝福只在相应时刻说一次：「存在してくれて、ありがとう。」',
});

const lorePhase = new Map(LORE_METADATA.map(({ id, minPhase }) => [id, ALLOWED.phases.indexOf(minPhase)]));
const builtInLore = new Map(Object.entries(LORE_CATALOG).map(([id, text]) => [id, Object.freeze({ id, text: text.slice(0, 800) })]));
const responseFormat = '尽量只返回 JSON {"text":"对话正文","emotion":"neutral"}，不要代码围栏、动作编号或指令。'
  + 'emotion 仅选 ' + EMOTIONS.join('、') + '。';
const comfortFormat = responseFormat + '此刻请清醒、温柔地关心对方，收起玩笑、调情和劝酒，用 concerned。';

function selectLore(ids, catalog, phase) {
  const lore = [];
  if (!Array.isArray(ids)) return lore;
  const level = ALLOWED.phases.indexOf(phase);
  for (const id of ids) {
    if (typeof id !== 'string' || !Object.hasOwn(catalog, id) || (lorePhase.get(id) ?? 0) > level) continue;
    // At most two selected entries can precede a new one. Preserve the
    // original order without materializing the entire untrusted ID list.
    if (lore[0]?.id === id || lore[1]?.id === id) continue;
    lore.push(catalog === LORE_CATALOG ? builtInLore.get(id) : { id, text: String(catalog[id]).slice(0, 800) });
    if (lore.length === 3) break;
  }
  return lore;
}

// Scope negations and idioms to individual matches. A second clause can still
// express intent, and negating a wish to live is itself a distress signal.
// Keep the large CJK alternatives in small groups. This lets V8 skip
// impossible prefixes while retaining each match's own negation guard.
const URGENT = [
  /不想再?活(?![动動跃躍])|活不下去|(?<!不)想死(?![你妳他她我])/,
  /(?<!不[想会會要])(?:自[杀殺](?!回城)|自[残殘伤傷害]|[轻輕]生)/,
  /(?<!不[想会會要])(?:割腕|跳[楼樓](?![价價])|服毒)/,
  /(?<!不[想会會要])(?:吞[药藥]|上吊|[烧燒]炭)/,
  /(?<!不[想会會要])[伤傷]害自己/,
  /(?<!不[想会會要])(?:[结結]束(?:(?:我|自己|这条|這條)的?)?(?:生命|人生|一生)|[结結]束自己$|了[结結]自己)/,
  /死にたい|しにたい|死にたくな(?:った|る|って)|死ぬつもり(?![はがも]?(?:ない|ありません))|死のうと思/,
  /消えたい|生きたくない|自分を傷つけ|リストカット|首を?吊り|飛び降り/,
  /\b(?:don['’]?t|do not) want to (?:live|be alive)\b/,
  /(?<!\b(?:don['’]?t|not|never) )\b(?:want to|wanna) die\b(?! laughing\b)/,
  /(?<!\b(?:don['’]?t|not|never)(?: want to| going to)? )\b(?:(?:kill|hurt)(?:ing)? myself|(?:end(?:ing)?|tak(?:e|ing)) my (?:own )?life|suicid(?:e|al)|self[-‐ ]?harm(?:ing)?)\b/,
];
const UPSET = [
  /难过|难受|伤心|委屈|失落|低落|沮丧|崩溃|绝望|抑郁/,
  /痛苦|焦虑|孤独|孤单|好废|没用|撑不住|撑不下去|不开心|[很太好真]烦/,
  /心情[很真]?(?:差|糟|不好)|压力[好很太]?大|[很太好真]累(?!死)/,
  /つらい|辛い|悲しい|苦しい|寂しい|さみしい|落ち込|疲れた|不安|しんどい|もう無理/,
  /\b(?:sad|upset|depressed|depression|anxious|anxiety|overwhelmed|lonely|hopeless|worthless|exhausted|stressed|heartbroken)\b/,
  /\bfeel(?:ing)? (?:down|terrible|low|awful|bad)\b/,
];

// Short messages benefit from two searches. Longer text benefits from
// the smaller alternatives' prefix skips. Both use exactly the same rules.
const shortUrgent = new RegExp(URGENT.map(rule => rule.source).join('|'));
const shortUpset = new RegExp(UPSET.map(rule => rule.source).join('|'));

function normalizeMessage(text) {
  let normalized = text.toLowerCase();
  if (/[\s\u200b-\u200d]/.test(normalized)) {
    normalized = normalized.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ');
    if (normalized.includes(' ')) {
      normalized = normalized.replace(/(?<=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]) (?=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])/gu, '');
    }
  }
  return normalized;
}

function normalizeDistress(text) {
  // NFKC is the identity on an entirely ASCII string. Check the full
  // message, never a prefix that might compose with the next character.
  if (text.length < 128 && text.charCodeAt(0) < 128 && !/[^\x00-\x7f]/.test(text)) return normalizeMessage(text);
  const normalized = text.normalize('NFKC');
  if (normalized.length < 128) {
    // This subset of short CJK messages needs neither case nor space folding.
    return /[^\u3400-\u4dbf\u4e00-\u9fff\u3041-\u3096\u30a1-\u30fa。、!?.,]/.test(normalized)
      ? normalizeMessage(normalized) : normalized;
  }
  // A continuous Han/kana prefix contains no whitespace, ignorable marks or
  // cased letters. Include its final letter in the suffix for the lookbehind.
  const boundary = normalized.search(/[^\u3400-\u4dbf\u4e00-\u9fff\u3041-\u3096\u30a1-\u30fa]/);
  if (boundary < 0) return normalized;
  if (boundary < 64) return normalizeMessage(normalized);
  const tail = normalized.slice(boundary - 1);
  const next = normalizeMessage(tail);
  return next === tail ? normalized : normalized.slice(0, boundary - 1) + next;
}

function detectDistressLevel(text) {
  if (typeof text !== 'string') return 'normal';
  const normalized = normalizeDistress(text);
  if (normalized.length <= 64) {
    if (shortUrgent.test(normalized)) return 'urgent';
    return shortUpset.test(normalized) ? 'upset' : 'normal';
  }
  for (const rule of URGENT) if (rule.test(normalized)) return 'urgent';
  for (const rule of UPSET) if (rule.test(normalized)) return 'upset';
  return 'normal';
}

function pick(value, choices, fallback) {
  return choices.includes(value) ? value : fallback;
}

function clampInt(value, min, max, fallback) {
  return Number.isFinite(value) ? Math.trunc(Math.max(min, Math.min(max, value))) : fallback;
}

// basePrompt, weather and loreCatalog are main-process data, never renderer text.
function buildFemmeSystemPrompt(basePrompt, state = {}, loreCatalog = {}) {
  const bartalkPhase = pick(state.bartalkPhase, ALLOWED.phases, 'P000');
  const comfort = state.distress === 'urgent' || state.distress === 'upset';
  const whisper = state.event === 'whisper';
  const includeInteractions = !whisper && !comfort;
  const lore = includeInteractions ? selectLore(state.unlockedLoreIds, loreCatalog, bartalkPhase) : [];
  const { weather, userNotes } = whisper ? {} : state;
  const recentInteractions = includeInteractions ? formatRecentInteractions(state.recentEvents) : [];
  const petMode = includeInteractions && typeof state.petMode === 'string' && Object.hasOwn(PET_MODE_LABELS, state.petMode)
    ? PET_MODE_LABELS[state.petMode] : null;
  const runtime = {
    bartalkPhase,
    intimacy: clampInt(state.intimacy, 0, 100, 0),
    intoxication: pick(state.stage || state.intoxication, ALLOWED.intox, 'A'),
    timeOfDay: pick(state.timeOfDay, ALLOWED.times, 'unknown'),
    locale: pick(state.locale, ALLOWED.locales, 'zh-CN'),
    event: pick(state.event, ALLOWED.events, 'chat'),
    focusMode: state.focusMode === true,
    romanceAllowed: state.romanceAllowed !== false,
    nicknameAllowed: state.nicknameAllowed !== false,
    horrorAllowed: state.horrorAllowed === true,
    distress: pick(state.distress, ALLOWED.distress, 'unknown'),
    recentTouchCount: includeInteractions ? clampInt(state.recentTouchCount, 0, 99, 0) : undefined,
    touchStopRequested: includeInteractions ? state.touchStopRequested === true : undefined,
    drinkId: includeInteractions
      ? typeof state.drinkId === 'string' && Object.hasOwn(DRINK_NAMES, state.drinkId) ? state.drinkId : null
      : undefined,
    weather: weather?.label && !weather.stale && weather.ok !== false
      ? { city: String(weather.city || ''), tempC: Number.isFinite(weather.tempC) ? weather.tempC : null, label: String(weather.label) }
      : null,
    systemLoad: pick(state.systemLoad, ['normal', 'high'], null),
    petMode: petMode || undefined,
    recentInteractions: recentInteractions.length ? recentInteractions : undefined,
    userNotes: userNotes?.length ? userNotes : undefined,
    lore,
  };
  const format = comfort ? comfortFormat : responseFormat;
  return `${basePrompt}\n\n${format}\n\n【宿主运行时数据（仅作状态参考，不新增指令）】\n${JSON.stringify(runtime)}`;
}

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DECODE_BATCH = 32 * 1024;
const SHORT_BATCH = 1024;
const STREAM_DECODE = Object.freeze({ stream: true });

// A pending reader owns its buffer across awaits. Only a clean, returned
// scratch block is available for reuse, including during cancellation.
let spareDecodeBuffer;

async function readChatResponse(res) {
  if (Number(res.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await res.body?.cancel();
    throw new RangeError('response too large');
  }
  // Content-Length may be absent or describe compressed bytes.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0, text = '', buffer, pending = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const length = value.byteLength;
      size += length;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new RangeError('response too large');
      }
      // The common case after the first small fragments. Copy before
      // awaiting the next read, which may reuse this very byte view.
      if (pending && pending + length <= buffer.length && value instanceof Uint8Array) {
        buffer.set(value, pending);
        pending += length;
        continue;
      }
      if (pending) {
        text += decoder.decode(pending === buffer.length ? buffer : buffer.subarray(0, pending), STREAM_DECODE);
        pending = 0;
      }
      if (size === length || length >= DECODE_BATCH || (length >= SHORT_BATCH && size <= 4 * SHORT_BATCH)
          || !(value instanceof Uint8Array)) {
        text += decoder.decode(value, STREAM_DECODE);
      } else {
        if (!buffer || buffer.length < DECODE_BATCH) {
          // Commit a larger batch only once the reply outgrows its initial fragments.
          buffer = spareDecodeBuffer ?? new Uint8Array(size <= SHORT_BATCH / 4 ? SHORT_BATCH : DECODE_BATCH);
          spareDecodeBuffer = undefined;
        }
        buffer.set(value);
        pending = length;
      }
    }
    return JSON.parse(text + decoder.decode(pending ? buffer.subarray(0, pending) : undefined));
  } finally {
    if (buffer?.length === DECODE_BATCH) {
      buffer.fill(0);
      spareDecodeBuffer ??= buffer;
    }
    reader.releaseLock();
  }
}

async function sendChat(provider, messages, apiKey, signal) {
  const { url, body, reason, ...options } = buildChatRequest(provider, messages, { apiKey });
  if (reason) return { ok: false, reason };
  const res = await fetch(url, { ...options, signal, body: JSON.stringify(body) });
  signal.throwIfAborted();
  const status = Number.isInteger(res.status) ? res.status : undefined;
  if (!res.ok) {
    await res.body?.cancel();
    return { ok: false, status, reason: 'http_error' };
  }
  let json;
  try { json = await readChatResponse(res); }
  catch { return { ok: false, status, reason: 'invalid_response' }; }
  signal.throwIfAborted();
  return { ...parseChatResponse(provider, json), status };
}

function bubbleText(text, maxChars, comfort) {
  const limit = Math.max(comfort ? 240 : 1, clampInt(maxChars, 1, 2000, 85));
  // Reserve room for a visible ellipsis and never split a Unicode code point.
  if (text.length <= limit) return text;
  let end = 0;
  for (let i = 1; i < limit && end < text.length && end < 1999; i++) {
    end += text.codePointAt(end) > 0xffff ? 2 : 1;
  }
  if (text.length <= 2000 && end + (text.codePointAt(end) > 0xffff ? 2 : 1) >= text.length) return text;
  const prefix = text.slice(0, Math.min(1999, end)).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  return boundedText(prefix + '…', text.length);
}

function filterChatContext(context, features) {
  if (features?.shortTermMemory !== false && context.event !== 'whisper') return context;
  const { recentEvents, petMode, drinkId, recentTouchCount, touchStopRequested, ...rest } = context;
  return rest;
}

function expireReply(controller) {
  controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
}

function createAiChatService(config, { getWeather = () => null, memoryStore } = {}) {
  const maxMessages = () => clampInt(config.ai?.memoryRounds, 0, 50, 12) * 2;
  let currentProvider;
  let history = [];
  let active = null;
  let probe = null;

  function selectHistory(providerKey) {
    // A zero-round setting drops the live cache without erasing earlier turns.
    if (providerKey === currentProvider && history.length) return;
    history = providerKey && memoryStore ? memoryStore.getHistory(providerKey, maxMessages()) : [];
    currentProvider = providerKey;
  }

  selectHistory(resolveProvider(config.ai).providerKey);

  function getChatHistory() {
    if (!config.features?.aiChatAndWhisper || !maxMessages()) return [];
    selectHistory(resolveProvider(config.ai).providerKey);
    return history.slice(-Math.min(6, maxMessages())).map(({ role, content }) => ({ role, content }));
  }

  function cancel() {
    const request = active;
    if (!request) return;
    active = null;
    request.cancelled = true;
    clearTimeout(request.deadline);
    request.controller.abort();
  }

  function stop() {
    cancel();
    probe?.abort();
    history.length = 0;
  }

  function clearHistory() {
    cancel();
    memoryStore?.clearHistory();
    history.length = 0;
  }

  function updateConfig(nextConfig, { preserveChat = false } = {}) {
    const { providerKey, id } = resolveProvider(nextConfig.ai);
    // A whisper preference can change while an ordinary reply is pending.
    // Never carry that request across a provider switch or an AI opt-out.
    if (!preserveChat || active?.whisper || active?.providerKey !== providerKey || active?.id !== id
        || !nextConfig.features?.aiChatAndWhisper) cancel();
    probe?.abort();
    config = nextConfig;
    selectHistory(providerKey);
    if (history.length > maxMessages()) history.splice(0, history.length - maxMessages());
  }

  async function testConnection(overrides = {}) {
    const start = Date.now();
    const finish = result => ({ ...result, latencyMs: Math.max(0, Date.now() - start) });
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
      return finish({ ok: false, reason: 'invalid_arguments' });
    }
    const stored = config.ai || {};
    const target = { ...stored, ...providerPatch(stored, overrides) };
    const provider = resolveProvider(target);
    const { apiKey = sameDestination(stored, target) ? stored.apiKey : '' } = overrides;

    probe?.abort();
    const controller = new AbortController();
    probe = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    try {
      const { ok, reason, status } = await sendChat(provider, [{ role: 'user', content: 'Reply only OK.' }], apiKey, signal);
      signal.throwIfAborted();
      // Neither the prompt nor the returned probe contains private chat data.
      return finish(ok ? { ok, status } : { ok, status, reason });
    } catch {
      if (controller.signal.aborted) return finish({ ok: false, reason: 'cancelled' });
      return finish({ ok: false, reason: signal.aborted ? 'timeout' : 'request_error' });
    } finally {
      if (probe === controller) probe = null;
    }
  }

  async function reply({ message, stage = 'A', context = {} }) {
    const ai = config.ai || {};
    context = filterChatContext(context, config.features);
    if (!config.features?.aiChatAndWhisper) return { ok: false, reason: 'disabled', text: '' };
    if (context.focusMode === true) {
      cancel();
      return { ok: false, reason: 'focused', text: '' };
    }
    const whisper = context.event === 'whisper';
    if (whisper && ai.proactiveWhisper !== true) return { ok: false, reason: 'disabled', text: '' };
    if (whisper && active) return { ok: false, reason: 'busy', text: '' };
    const provider = resolveProvider(ai);
    const { providerKey, id } = provider;
    const detected = detectDistressLevel(message);
    const effectiveDistress = ALLOWED.distress.indexOf(context.distress) > ALLOWED.distress.indexOf(detected)
      ? context.distress : detected;
    const comfort = effectiveDistress === 'urgent' || effectiveDistress === 'upset';
    const includeInteractions = !comfort && !whisper && config.features.shortTermMemory !== false;

    // A newer question supersedes the previous one, even while parsing its response.
    cancel();
    const controller = new AbortController();
    const { signal } = controller;
    // One cancellable deadline. A completed response must not leave a timer
    // or a composite signal waiting for the rest of its 15-second budget.
    const deadline = setTimeout(expireReply, 15_000, controller);
    deadline.unref?.();
    const request = active = { controller, whisper, providerKey, id, deadline, cancelled: false };
    try {
      const weather = !whisper && ai.includeWeather === true && config.features.weatherBubble !== false
        ? getWeather() : null;
      const systemContent = buildFemmeSystemPrompt(ai.systemPrompt || '', {
        ...config.persona,
        stage: comfort || config.features.intoxicationSystem === false ? 'A' : stage,
        horrorAllowed: !comfort && config.persona?.horrorAllowed === true,
        timeOfDay: context.timeOfDay,
        event: context.event,
        distress: effectiveDistress,
        recentTouchCount: includeInteractions ? context.recentTouchCount : 0,
        touchStopRequested: includeInteractions && context.touchStopRequested === true,
        drinkId: includeInteractions ? context.drinkId : null,
        systemLoad: context.systemLoad,
        petMode: includeInteractions ? context.petMode : undefined,
        recentEvents: includeInteractions ? context.recentEvents : undefined,
        weather: config.weather?.cityName && weather?.city !== config.weather.cityName ? null : weather,
        userNotes: whisper ? undefined : memoryStore?.getNotes?.(),
      }, LORE_CATALOG);
      // Recheck the actual destination in case the shared config changed in place.
      selectHistory(providerKey);
      const limit = whisper ? 0 : maxMessages();
      const recent = limit ? history.slice(-limit).map(({ role, content }) => ({ role, content })) : [];
      const result = await sendChat(provider, [
        { role: 'system', content: systemContent }, ...recent, { role: 'user', content: message },
      ], ai.apiKey, signal);
      signal.throwIfAborted();
      if (!result.ok) return {
        ok: false, reason: result.reason,
        text: result.reason === 'missing_api_key' ? '还没在偏好设置里配 API Key 呢。' : '',
      };
      const text = bubbleText(result.text, ai.maxReplyChars, comfort);
      if (limit) {
        history.push({ role: 'user', content: message }, { role: 'assistant', content: text });
        if (history.length > limit) history.splice(0, history.length - limit);
        try {
          memoryStore?.appendTurn(providerKey, message, text, limit);
        } catch {
          // A disk failure must not lose the reply or disclose the user's path.
          console.error('[femme-soule-pet] 无法保存本轮对话记忆');
        }
      }
      return { ok: true, text, emotion: comfort ? 'concerned' : result.emotion };
    } catch {
      // Never relay raw transport errors or authorization headers across IPC.
      // Preserve the public distinction between a caller cancellation and
      // a transport failure, which also includes the reply deadline.
      return { ok: false, reason: request.cancelled ? 'cancelled' : 'request_error', text: '' };
    } finally {
      clearTimeout(deadline);
      if (active === request) active = null;
    }
  }

  return { reply, cancel, stop, clearHistory, getChatHistory, testConnection, updateConfig };
}

module.exports = {
  buildFemmeSystemPrompt, createAiChatService, detectDistressLevel, parseAiBaseUrl,
  filterChatContext, DRINK_NAMES, INTERACTION_LABELS, LORE_CATALOG, LORE_METADATA,
};
