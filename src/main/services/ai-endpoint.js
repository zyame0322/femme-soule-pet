'use strict';

const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

// The same canonical href identifies both a credential's destination and a history bucket.
function inspectAiBaseUrl(value) {
  const invalid = { reason: 'invalid_base_url' };
  if (typeof value !== 'string' || /[\s\\?#\x00-\x1f\x7f]/.test(value)
      || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(value) || !URL.canParse(value)) return invalid;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash
      || (url.protocol !== 'https:' && !loopback(url))) return invalid;
  url.pathname = url.pathname.replace(/\/+$/, '');
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { return invalid; }
  if (/\/chat\/+completions(?:\/|$)/i.test(path)) return { reason: 'full_chat_url' };
  if (/(?:[:/])(?:stream)?generateContent(?:\/|$)/i.test(path)
      || (url.hostname === 'generativelanguage.googleapis.com' && url.pathname !== '/v1beta/openai')) {
    return { reason: 'native_gemini_url' };
  }
  return { url };
}

function parseAiBaseUrl(value) {
  return inspectAiBaseUrl(value).url ?? null;
}

module.exports = { inspectAiBaseUrl, parseAiBaseUrl, loopback };
