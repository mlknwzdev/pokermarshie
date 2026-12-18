/*
 * Component:    PokerMarshie web service
 * File:         src/log.js   (server: /opt/pokermarshie/src/log.js)
 * Purpose:      Structured logging: one JSON object per line on stdout/stderr.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Fields: time (ISO, UTC), level, msg, plus event fields. Keys that look like
 *               secrets (token, cookie, password, authorization, secret) are replaced with
 *               "[redacted]" at any depth, so a careless call cannot leak a session token.
 * Dependencies: none
 * Change log:   1.0.0 2026-12-18 first version (PKG-002)
 * Architecture: Created in server.js and passed to modules.
 */
'use strict';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /token|cookie|password|authorization|secret/i;

function redact(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  const out = Array.isArray(value) ? [] : {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
  return out;
}

function createLogger({ level = 'info', write = (line, lvl) => (lvl >= LEVELS.warn ? process.stderr : process.stdout).write(line + '\n') } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl, msg, fields) => {
    if (LEVELS[lvl] < min) return;
    const rec = { time: new Date().toISOString(), level: lvl, msg, ...redact(fields || {}) };
    let line;
    try { line = JSON.stringify(rec); } catch { line = JSON.stringify({ time: rec.time, level: lvl, msg, note: 'unserialisable fields' }); }
    write(line, LEVELS[lvl]);
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}

module.exports = { createLogger, redact };
