'use strict';

const fs = require('node:fs');
const { isDrinkId, isRecord } = require('../pack-inspection');
const { parseAiBaseUrl } = require('./ai-endpoint');
const { writeAtomicUtf8 } = require('./atomic-file');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_COUNT = 1_000_000_000;
const MAX_CHARS = 2000;
const MAX_NOTES = 20;
const MAX_NOTE_CHARS = 80;

function normalizeNote(value) {
  if (typeof value !== 'string' || value.length > MAX_NOTE_CHARS * 2) return '';
  const text = value.trim();
  return text.isWellFormed() && !/[\p{Cc}\u2028\u2029]/u.test(text)
    && Array.from(text).length <= MAX_NOTE_CHARS ? text : '';
}

function emptyStats() {
  return { totalDrinks: 0, drinkCounts: Object.create(null), lastSeenAt: null, sessions: 0 };
}

function boundedInt(value, cap, fallback = 0) {
  return Number.isSafeInteger(value) ? Math.min(cap, Math.max(0, value)) : fallback;
}

function timestamp(value, until = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value > 0 && value <= until ? value : null;
}

function normalizeChatText(text) {
  return typeof text === 'string' ? text.slice(0, MAX_CHARS).toWellFormed().trim() : '';
}

function readHistory(entries, limit, asOf) {
  const history = [];
  if (!Array.isArray(entries)) return history;
  // A locally edited file must never inject a system message or an orphan reply.
  const end = entries.length - entries.length % 2;
  for (let i = Math.max(0, end - limit); i < end; i += 2) {
    const user = entries[i], assistant = entries[i + 1];
    if (user?.role !== 'user' || assistant?.role !== 'assistant') continue;
    const question = normalizeChatText(user.content), reply = normalizeChatText(assistant.content);
    if (!question || !reply) continue;
    history.push({ role: 'user', content: question, ts: timestamp(user.ts, asOf) },
      { role: 'assistant', content: reply, ts: timestamp(assistant.ts, asOf) });
  }
  return history;
}

function readMemory(filePath, limit, now) {
  const historyByProvider = Object.create(null);
  const stats = emptyStats();
  const memory = { version: 1, historyByProvider, stats, notes: [], updatedAt: null };
  let raw;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_BYTES) return { memory, writable: false };
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    // A busy, locked or unreadable file may contain the user's entire history.
    return { memory, writable: error.code === 'ENOENT' };
  }

  let saved;
  try {
    saved = JSON.parse(raw);
  } catch {
    // Malformed JSON and unknown versions follow the same quarantine path.
  }
  const asOf = now();
  if (saved?.version !== 1) {
    try {
      const backup = `${filePath}.corrupt.${asOf}`;
      if (fs.lstatSync(backup, { throwIfNoEntry: false })) return { memory, writable: false };
      fs.renameSync(filePath, backup);
      return { memory, writable: true };
    } catch {
      return { memory, writable: false };
    }
  }

  memory.updatedAt = timestamp(saved.updatedAt, asOf);
  // Notes are optional in v1. Invalid notes must never cost the user their ledger.
  if (Array.isArray(saved.notes)) {
    memory.notes = saved.notes.slice(0, MAX_NOTES).map(normalizeNote).filter(Boolean);
  }
  const data = saved.stats;
  stats.sessions = boundedInt(data?.sessions, MAX_COUNT);
  stats.lastSeenAt = timestamp(data?.lastSeenAt, asOf);
  if (isRecord(data?.drinkCounts)) {
    // The file size already bounds the tally across all installed packs.
    for (const id of Object.keys(data.drinkCounts)) {
      const count = boundedInt(data.drinkCounts[id], MAX_COUNT);
      if (isDrinkId(id) && count) stats.drinkCounts[id] = count;
    }
  }
  const servings = Object.values(stats.drinkCounts).reduce((sum, count) => sum + count, 0);
  stats.totalDrinks = Math.max(boundedInt(data?.totalDrinks, Number.MAX_SAFE_INTEGER), servings);

  // Legacy history has no known destination. Preserve its statistics only.
  if (isRecord(saved.historyByProvider)) {
    for (const [key, entries] of Object.entries(saved.historyByProvider)) {
      if (parseAiBaseUrl(key)?.href !== key) continue;
      const history = readHistory(entries, limit, asOf);
      if (history.length) historyByProvider[key] = history;
    }
  }
  return { memory, writable: true };
}

function createMemoryStore({ filePath, maxHistoryRounds = 12, now = () => Date.now() }) {
  const limit = boundedInt(maxHistoryRounds, 50, 12) * 2;
  const currentTime = () => timestamp(now());
  const { memory, writable } = readMemory(filePath, limit, currentTime);

  // An unreadable store stays session-only. Otherwise publish changes after the rename.
  function commit(changes, updatedAt = currentTime()) {
    const next = { ...memory, ...changes, updatedAt };
    if (writable) {
      const raw = JSON.stringify(next) + '\n';
      if (Buffer.byteLength(raw) > MAX_BYTES) throw new RangeError('Memory file too large');
      writeAtomicUtf8(filePath, raw);
    }
    Object.assign(memory, next);
  }

  function getHistory(providerKey, maxMessages = limit) {
    const key = parseAiBaseUrl(providerKey)?.href;
    const history = key && memory.historyByProvider[key];
    const n = boundedInt(maxMessages, limit);
    return history && n ? history.slice(-n).map(entry => ({ ...entry })) : [];
  }

  function appendTurn(providerKey, userText, assistantText, maxMessages = limit) {
    const key = parseAiBaseUrl(providerKey)?.href;
    const user = normalizeChatText(userText), assistant = normalizeChatText(assistantText);
    if (!key || !user || !assistant) return false;
    const ts = currentTime();
    const rounds = Math.floor(boundedInt(maxMessages, limit) / 2);
    const historyByProvider = Object.assign(Object.create(null), memory.historyByProvider);
    const history = [...(historyByProvider[key] ?? []),
      { role: 'user', content: user, ts }, { role: 'assistant', content: assistant, ts }];
    if (rounds) historyByProvider[key] = history.slice(-rounds * 2);
    else delete historyByProvider[key];
    commit({ historyByProvider, stats: { ...memory.stats, lastSeenAt: ts } }, ts);
    return true;
  }

  function clearHistory(providerKey) {
    // Never acknowledge a persistent wipe if we could not read the backing file.
    if (!writable) throw new Error('Memory unavailable');
    const historyByProvider = Object.create(null);
    if (providerKey !== undefined) {
      const key = parseAiBaseUrl(providerKey)?.href;
      if (!key) return false;
      Object.assign(historyByProvider, memory.historyByProvider);
      delete historyByProvider[key];
    }
    commit({ historyByProvider });
    return true;
  }

  function getNotes() { return memory.notes.slice(); }

  // Only an explicit Settings action may change the notes, including an empty list.
  function saveNotes(values) {
    if (!writable) throw new Error('Memory unavailable');
    if (!Array.isArray(values) || values.length > MAX_NOTES) return false;
    const notes = [];
    for (let i = 0; i < values.length; i++) {
      const text = normalizeNote(Object.getOwnPropertyDescriptor(values, i)?.value);
      if (!text) return false;
      notes.push(text);
    }
    commit({ notes });
    return true;
  }

  function clearStats() {
    if (!writable) throw new Error('Memory unavailable');
    commit({ stats: emptyStats() });
  }

  function recordDrink(drinkId) {
    if (!isDrinkId(drinkId)) return false;
    const { totalDrinks, drinkCounts } = memory.stats;
    const count = drinkCounts[drinkId] ?? 0;
    const ts = currentTime();
    const counts = Object.assign(Object.create(null), drinkCounts);
    counts[drinkId] = Math.min(count + 1, MAX_COUNT);
    commit({ stats: {
      ...memory.stats, lastSeenAt: ts, drinkCounts: counts,
      totalDrinks: Math.min(totalDrinks + 1, Number.MAX_SAFE_INTEGER),
    } }, ts);
    return true;
  }

  function recordSessionStart() {
    const ts = currentTime();
    const { lastSeenAt, sessions } = memory.stats;
    const isReturning = lastSeenAt !== null && ts !== null && ts >= lastSeenAt;
    const returningAfterHours = isReturning ? (ts - lastSeenAt) / 3_600_000 : 0;
    commit({ stats: { ...memory.stats, lastSeenAt: ts, sessions: Math.min(sessions + 1, MAX_COUNT) } }, ts);
    return { returningAfterHours, isReturning };
  }

  function recordSessionEnd() {
    if (memory.stats.lastSeenAt === null) return; // Don't recreate a cleared visit on shutdown.
    const ts = currentTime();
    commit({ stats: { ...memory.stats, lastSeenAt: ts } }, ts);
  }

  function getSummary() {
    const { totalDrinks, drinkCounts, sessions, lastSeenAt } = memory.stats;
    let favoriteDrink = null;
    for (const id of Object.keys(drinkCounts)) {
      if (favoriteDrink === null || drinkCounts[id] > drinkCounts[favoriteDrink]) favoriteDrink = id;
    }
    const historyRounds = Object.values(memory.historyByProvider).reduce((n, history) => n + history.length / 2, 0);
    return { totalDrinks, favoriteDrink, historyRounds, sessions, lastSeenAt };
  }

  return { writable, getHistory, appendTurn, clearHistory, getNotes, saveNotes, clearStats,
    recordDrink, recordSessionStart, recordSessionEnd, getSummary };
}

module.exports = { createMemoryStore, normalizeChatText };
