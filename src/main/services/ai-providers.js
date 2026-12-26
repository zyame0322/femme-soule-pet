'use strict';

const { inspectAiBaseUrl, parseAiBaseUrl, loopback } = require('./ai-endpoint');

// Only these public values go to the editor. A saved credential never belongs to a preset.
function preset(id, label, baseUrl, ...models) {
  return Object.freeze({ id, label, baseUrl, model: models[0] ?? '', models: Object.freeze(models) });
}

const AI_PROVIDERS = Object.freeze([
  preset('deepseek', 'DeepSeek', 'https://api.deepseek.com', 'deepseek-flash', 'deepseek-chat'),
  preset('openai', 'OpenAI / GPT', 'https://api.openai.com/v1', 'gpt-4.1-mini'),
  preset('gemini', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai',
    'gemini-2.5-flash', 'gemini-3.5-flash-lite'),
  preset('minimax-cn', 'MiniMax 国内', 'https://api.minimax.cn/v1', 'MiniMax-M3.1-Flash', 'MiniMax-M4-Highspeed'),
  preset('minimax-io', 'MiniMax 国际', 'https://api.minimax.io/v1', 'MiniMax-M3.1-Flash', 'MiniMax-M4-Highspeed'),
  preset('custom', '自定义兼容端 / Ollama', ''),
]);
const byId = new Map(AI_PROVIDERS.map(item => [item.id, item]));
const byUrl = new Map(AI_PROVIDERS.filter(item => item.baseUrl).map(item => [new URL(item.baseUrl).href, item.id]));
byUrl.set('https://api.deepseek.com/v1', 'deepseek'); // Previously shipped default.

function inferProvider(baseUrl) {
  return byUrl.get(parseAiBaseUrl(baseUrl)?.href) ?? 'custom';
}

// Apply before merging with defaults. Otherwise an old local URL inherits the default vendor.
function providerPatch(previous, patch) {
  const next = { ...patch };
  if (next.baseUrl !== undefined && next.provider === undefined) {
    next.provider = parseAiBaseUrl(next.baseUrl)?.href === parseAiBaseUrl(previous?.baseUrl)?.href
      ? previous?.provider ?? inferProvider(next.baseUrl) : inferProvider(next.baseUrl);
  }
  const selected = byId.get(next.provider);
  if (selected && selected.id !== previous?.provider) {
    if (next.baseUrl === undefined) next.baseUrl = selected.baseUrl;
    if (next.model === undefined) {
      next.model = selected.model || (patch.provider === undefined ? previous?.model || 'deepseek-chat' : '');
    }
  }
  return next;
}

function resolveProvider(config = {}) {
  const ai = config?.ai ?? config ?? {};
  const id = ai.provider === undefined
    ? (ai.baseUrl === undefined ? 'deepseek' : inferProvider(ai.baseUrl)) : ai.provider;
  const selected = byId.get(id);
  if (!selected) return { reason: 'invalid_arguments' };
  const { url, reason } = inspectAiBaseUrl(ai.baseUrl === undefined ? selected.baseUrl : ai.baseUrl);
  if (reason) return { reason };
  if (id !== 'custom' && byUrl.get(url.href) !== id) return { reason: 'provider_url_mismatch' };
  // Legacy clients could supply a URL without a model. New custom presets require both.
  const fallback = selected.model || (ai.provider === undefined ? 'deepseek-chat' : '');
  const model = ai.model === undefined ? fallback : ai.model;
  if (typeof model !== 'string' || !model.trim() || model.length > 120) return { reason: 'invalid_arguments' };
  return { id, baseUrl: url.href.replace(/\/$/, ''), providerKey: url.href, model: model.trim() };
}

function sameDestination(a, b) {
  const left = resolveProvider(a), right = resolveProvider(b);
  return Boolean(left.providerKey && left.id === right.id && left.providerKey === right.providerKey);
}

function buildChatRequest(provider, messages, { apiKey = '', maxTokens = 4096 } = {}) {
  if (provider.reason) return { reason: provider.reason };
  if (typeof apiKey !== 'string' || apiKey.length > 512 || /[\r\n]/.test(apiKey)
      || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || !Array.isArray(messages) || !messages.length) {
    return { reason: 'invalid_arguments' };
  }
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey.trim()) headers.Authorization = 'Bearer ' + apiKey.trim();
  else if (!loopback(new URL(provider.baseUrl))) return { reason: 'missing_api_key' };

  // A standalone user probe needs no system message. For chat, allow one leading
  // system turn followed by complete pairs and the new user question.
  const start = messages[0]?.role === 'system' ? 1 : 0;
  if ((messages.length - start) % 2 !== 1 || messages.some((message, i) =>
    typeof message?.content !== 'string' || !message.content.trim()
      || (i >= start && message.role !== ((i - start) % 2 ? 'assistant' : 'user')))) {
    return { reason: 'invalid_arguments' };
  }
  const budget = ['deepseek', 'custom'].includes(provider.id) ? 'max_tokens' : 'max_completion_tokens';
  return {
    url: provider.baseUrl + '/chat/completions', method: 'POST', redirect: 'error', headers,
    body: { model: provider.model, messages, [budget]: maxTokens },
  };
}

module.exports = { AI_PROVIDERS, inferProvider, providerPatch, resolveProvider, sameDestination, buildChatRequest };
