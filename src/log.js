/*
 * Component:    PokerMarshie web service
 * File:         src/log.js   (server: /opt/pokermarshie/src/log.js)
 * Purpose:      Structured logging: one JSON object per line on stdout/stderr.
 * Version:      1.2.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Fields: time (ISO, UTC), level, msg, plus event fields. Keys that look like
 *               secrets (token, cookie, password, authorization, secret) are replaced with
 *               "[redacted]" at any depth, so a careless call cannot leak a session token.
 * Dependencies: none
 * Change log:   1.2.0 2026-12-18 review fix M4: values past the depth limit become "[depth]", binary data
 *               "[binary]", Error.cause is followed, and the finished line is scrubbed once more (L7)
 *               1.1.0 2026-12-18 also redacts api_key-style keys and any value that looks like an Anthropic API key,
 *               including inside error messages and stacks (PKG-005a)
 *               1.0.0 2026-12-18 first version (PKG-002)
 * Architecture: Created in server.js and passed to modules.
 */
'use strict';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /token|cookie|password|authorization|secret|api[-_]?key/i;
const SECRET_VALUE = /sk-ant-[A-Za-z0-9_-]+/g;
const scrub = (v) => (typeof v === 'string' ? v.replace(SECRET_VALUE, '[redacted]') : v);

function redact(value, depth = 0) {
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 6) return '[depth]';
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[binary]';
  if (value instanceof Error) {
    const out = { name: value.name, message: scrub(value.message), stack: scrub(value.stack) };
    if (value.cause !== undefined) out.cause = redact(value.cause, depth + 1);
    return out;
  }
  const out = Array.isArray(value) ? [] : {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
  return out;
}

function createLogger({ level = 'info', write = (line, lvl) => (lvl >= LEVELS.warn ? process.stderr : process.stdout).write(line + '\n') } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl, msg, fields) => {
    if (LEVELS[lvl] < min) return;
    const rec = { time: new Date().toISOString(), level: lvl, msg: scrub(msg), ...redact(fields || {}) };
    let line;
    try { line = JSON.stringify(rec); } catch { line = JSON.stringify({ time: rec.time, level: lvl, msg: scrub(msg), note: 'unserialisable fields' }); }
    write(scrub(line), LEVELS[lvl]);   // last line of defence over the whole serialised line
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}

module.exports = { createLogger, redact };
