/**
 * Optional localhost-only HTTP hook server (inspired by PC2005-cloud/dsh-pet & seawhilt/dafeiyu, MIT).
 * Allows external local coding agents (Antigravity / Codex / Claude Code / DSH) or scripts to drive
 * Femme Soule's reactions:
 *   POST http://127.0.0.1:17340/event   { version?, source, sessionId?, eventId?, status, text }
 *   POST http://127.0.0.1:17340/say     { "text": "...", "thought": false }
 *   GET  http://127.0.0.1:17340/health
 */
'use strict';

const http = require('node:http');

const STATUSES = new Set(['thinking', 'working', 'waiting_choice', 'resumed', 'done', 'error', 'cancelled']);
const SESSION_TTL_MS = 30 * 60_000;

function boundedText(value, limit) {
  if (typeof value !== 'string') return '';
  // A UTF-16 limit can cut an emoji in half. Drop the dangling high surrogate.
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').toWellFormed();
}

function agentEvent(endpoint, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid payload');
  const event = {
    endpoint,
    source: boundedText(payload.source, 64),
    status: STATUSES.has(payload.status) ? payload.status : '',
    text: boundedText(payload.text, 512),
    thought: payload.thought === true,
    ts: Date.now(),
  };
  if (Number.isSafeInteger(payload.version)) event.version = payload.version;
  else if (typeof payload.version === 'string') event.version = boundedText(payload.version, 16);
  for (const key of ['sessionId', 'eventId']) {
    const value = payload[key];
    if (value == null || value === '') continue;
    // Never merge distinct session IDs by truncating them to the same prefix.
    if (Number.isSafeInteger(value)) event[key] = String(value);
    else if (typeof value === 'string' && value.length <= 128 && value.isWellFormed()) event[key] = value;
    else throw new Error('invalid id');
  }
  return event;
}

function createAgentLifecycle(onEvent) {
  const sessions = new Map();

  function deliver(event) {
    const { source, sessionId, eventId } = event;
    const status = event.endpoint === '/event' ? event.status : '';
    if (status || eventId) {
      const key = JSON.stringify([source, sessionId || '']);
      const session = sessions.get(key) || { ids: new Set(), status: '' };
      if (!session.timer && sessions.size >= 256) return false;
      if (eventId) {
        if (session.ids.has(eventId)) return true;
        session.ids.add(eventId);
        if (session.ids.size > 64) session.ids.delete(session.ids.values().next().value);
      }
      if (status && status === session.status) return true;
      // Neither duplicate events nor /say messages extend a pending choice.
      if (status || !session.timer) {
        clearTimeout(session.timer);
        session.status = status;
        session.timer = setTimeout(() => {
          sessions.delete(key);
          if (status === 'waiting_choice') {
            onEvent({
              endpoint: '/event', source, sessionId, status: 'cancelled', text: '', thought: false, ts: Date.now(),
            });
          }
        }, SESSION_TTL_MS);
        session.timer.unref?.();
        sessions.set(key, session);
      }
    }
    onEvent(event);
    return true;
  }

  function clear() {
    for (const session of sessions.values()) clearTimeout(session.timer);
    sessions.clear();
  }
  return { deliver, clear };
}

function createAgentHookServer(config) {
  let server = null;
  let lifecycle = null;
  let token = config.agentHook?.token || '';

  function setToken(nextToken) {
    token = nextToken || '';
    server?.closeAllConnections?.();
  }

  function start(onEvent, onError, onListening) {
    if (server) return;
    const { port = 17340 } = config.agentHook || {};
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      onError?.(Object.assign(new Error('Invalid port'), { code: 'ERR_SOCKET_BAD_PORT' }));
      return;
    }
    lifecycle = createAgentLifecycle(onEvent);
    let windowStart = -Infinity;
    let requests = 0;

    const instance = http.createServer((req, res) => {
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }

      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, app: 'femme-soule-pet' }));
        return;
      }

      if (req.method === 'POST' && (req.url === '/event' || req.url === '/say')) {
        function rateLimited() {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'rate_limited' }));
        }
        const now = Date.now();
        if (now < windowStart || now - windowStart >= 10_000) {
          windowStart = now;
          requests = 0;
        }
        if (++requests > 30) {
          req.resume();
          return rateLimited();
        }
        let raw = '';
        let bytes = 0;
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          if (bytes > 32768) return;
          bytes += Buffer.byteLength(chunk);
          if (bytes > 32768) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'payload_too_large' }));
          }
          raw += chunk;
        });
        req.on('end', () => {
          if (bytes > 32768) return;
          if (server !== instance) return req.destroy();
          try {
            const payload = JSON.parse(raw || '{}');
            if (!lifecycle.deliver(agentEvent(req.url, payload))) return rateLimited();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
          }
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });

    server = instance;
    // Bind failures (e.g. a busy port) arrive asynchronously, after start returns.
    instance.on('error', error => {
      if (server !== instance) return;
      stop();
      if (onError) onError(error);
      else console.error('Agent Hook 启动失败', error.code || 'unknown');
    });
    if (onListening) instance.once('listening', onListening);
    try {
      instance.listen(port, '127.0.0.1');
    } catch (error) {
      stop();
      if (onError) onError(error);
      else throw error;
    }
  }

  function stop() {
    const instance = server;
    server = null;
    lifecycle?.clear();
    lifecycle = null;
    instance?.close();
    instance?.closeAllConnections?.();
  }

  return { start, stop, setToken };
}

module.exports = { createAgentHookServer };
