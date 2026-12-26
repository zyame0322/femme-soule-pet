'use strict';

const { boundedText } = require('./bounded-text');
const EMOTIONS = Object.freeze([
  'neutral', 'happy', 'shy', 'surprised', 'playful', 'sleepy', 'concerned', 'confident',
]);

const fail = reason => ({ ok: false, reason, text: '' });

// A single non-greedy replacement can leak the tail of a nested thought.
// Discard a reply with unbalanced tags, even when it has a visible prefix.
const thoughtTag = /<\/?think\b/gi;
function withoutThinking(content, prefixOnly = false) {
  if (prefixOnly) {
    // A prefix tag must begin at the first non-space character. Do not
    // scan a JSON string or visible body twice. The decoded body is always
    // checked for nested tags below, including JSON-escaped delimiters.
    content = content.trim();
    if (content[0] !== '<') return content;
  }
  let depth = 0, cursor = 0, text = '';
  thoughtTag.lastIndex = 0;
  while (thoughtTag.test(content)) {
    // test() leaves the cursor just after "think" without allocating a
    // result or capturing a potentially very long tag. The preceding code
    // unit is always either '/' or '<', including for mixed case tags.
    const marker = thoughtTag.lastIndex - 6;
    const closing = content.charCodeAt(marker) === 47;
    if (!depth) {
      const visible = content.slice(cursor, closing ? marker - 1 : marker);
      // Leave the JSON payload intact until its string escapes are decoded.
      if (prefixOnly && visible.trim()) break;
      text += visible;
    }
    depth += closing ? -1 : 1;
    if (depth < 0) return '';
    const end = content.indexOf('>', thoughtTag.lastIndex);
    cursor = end === -1 ? content.length : end + 1;
    thoughtTag.lastIndex = cursor;
  }
  if (depth) return '';
  return cursor === 0 ? content.trim() : (text + content.slice(cursor)).trim();
}

// Apply the same envelope checks to compatible proxies as to direct providers.
function parseChatResponse(_provider, rawJson) {
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) return fail('invalid_response');
  const status = rawJson.base_resp?.status_code;
  if (rawJson.error || rawJson.success === false || (status != null && status !== 0 && status !== '0')
      || (rawJson.code != null && ![0, '0', 200, '200'].includes(rawJson.code))) {
    return fail('provider_error');
  }
  const choice = Array.isArray(rawJson.choices) && rawJson.choices[0];
  const message = choice?.message;
  if (choice?.error || choice?.finish_reason === 'content_filter') return fail('provider_error');
  if (!message || typeof message !== 'object' || Array.isArray(message)
      || (message.role != null && message.role !== 'assistant')) return fail('invalid_response');
  // Never fall back to reasoning_content, refusal or tool calls.
  if (message.content == null) return fail('empty_response');
  if (typeof message.content !== 'string') return fail('invalid_response');

  let text = withoutThinking(message.content, true);
  const fenced = text.startsWith('```');
  if (fenced) text = withoutThinking(text.replace(/^```(?:json|text|plaintext)?\s*/i, '').replace(/```$/, ''), true);
  let emotion = 'neutral';
  if (/^\[\s*\{/.test(text)) return fail('invalid_response');
  if (text.startsWith('{')) {
    try {
      const reply = JSON.parse(text);
      if (typeof reply.text !== 'string') return fail('invalid_response');
      text = reply.text;
      if (!fenced && EMOTIONS.includes(reply.emotion)) emotion = reply.emotion;
    } catch {
      // A truncated JSON tail may still leave a complete first text field.
      if (!withoutThinking(text)) return fail('empty_response');
      const first = text.match(/^\{\s*"text"\s*:\s*("(?:[^"\\]|\\.)*")/);
      if (!first) return fail('invalid_response');
      try { text = JSON.parse(first[1]); }
      catch { return fail('invalid_response'); }
    }
  }
  text = withoutThinking(text).toWellFormed();
  if (!/[^\s\p{C}]/u.test(text)) return fail('empty_response');
  return { ok: true, text: boundedText(text, message.content.length), emotion };
}

module.exports = { EMOTIONS, parseChatResponse };
