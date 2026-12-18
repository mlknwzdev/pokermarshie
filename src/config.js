/*
 * Component:    PokerMarshie web service
 * File:         src/config.js   (server: /opt/pokermarshie/src/config.js)
 * Purpose:      Read, validate and freeze all settings from the environment.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Every setting has a type, a default and allowed bounds. An invalid value
 *               stops the service at start-up with a clear message (fail fast) instead of
 *               running with a surprising value. Values are never logged if marked secret
 *               (none today).
 * Dependencies: none
 * Change log:   1.0.0 2026-12-18 first version (PKG-002)
 * Architecture: Loaded once by server.js; passed to every module that needs settings.
 */
'use strict';

/** [envName, key, kind, default, min, max] — kind: int | bool */
const SPEC = [
  ['PORT', 'port', 'int', 8080, 1, 65535],
  ['REGISTRATION_SECONDS', 'registrationSeconds', 'int', 60, 5, 3600],
  ['LEVEL_SECONDS', 'levelSeconds', 'int', 180, 30, 3600],
  ['ACTION_SECONDS', 'actionSeconds', 'int', 20, 5, 120],
  ['MAX_BOT_ONLY_GAMES', 'maxBotOnlyGames', 'int', 1, 0, 50],
  ['MAX_RUNNING', 'maxRunning', 'int', 30, 1, 1000],
  ['START_WHEN_FULL', 'startWhenFull', 'bool', false],
  ['KEEP_FINISHED_MINUTES', 'keepFinishedMinutes', 'int', 15, 1, 1440],
  ['TRUST_PROXY', 'trustProxy', 'bool', false],
  ['MAX_STREAMS_PER_IP', 'maxStreamsPerIp', 'int', 8, 1, 100000],
  // ~130 KB per stream measured at the cap (PKG-001 review): 2000 stays well under the 512 MB container limit
  ['MAX_STREAMS_TOTAL', 'maxStreamsTotal', 'int', 2000, 10, 100000],
  ['MAX_SESSIONS', 'maxSessions', 'int', 20000, 10, 1000000],
  ['SESSIONS_PER_IP_PER_MINUTE', 'sessionsPerIpPerMinute', 'int', 6, 1, 1000],
  ['REQUESTS_PER_SECOND', 'requestsPerSecond', 'int', 15, 1, 1000],
  ['DRAIN_ON_SHUTDOWN', 'drainOnShutdown', 'bool', false],
  ['DRAIN_MAX_SECONDS', 'drainMaxSeconds', 'int', 1800, 0, 7200],
  ['LOG_LEVEL', 'logLevel', 'enum', 'info', ['debug', 'info', 'warn', 'error']],
];

class ConfigError extends Error {}

function parse(env = process.env) {
  const out = {};
  const errors = [];
  for (const [name, key, kind, def, a, b] of SPEC) {
    const raw = env[name];
    if (raw === undefined || raw === '') { out[key] = def; continue; }
    const v = String(raw).trim();
    if (kind === 'int') {
      if (!/^-?\d+$/.test(v)) { errors.push(`${name} must be a whole number`); continue; }
      const n = Number(v);
      if (n < a || n > b) { errors.push(`${name} must be between ${a} and ${b}`); continue; }
      out[key] = n;
    } else if (kind === 'bool') {
      if (!['0', '1', 'true', 'false'].includes(v.toLowerCase())) { errors.push(`${name} must be 0 or 1`); continue; }
      out[key] = v === '1' || v.toLowerCase() === 'true';
    } else if (kind === 'enum') {
      if (!a.includes(v)) { errors.push(`${name} must be one of ${a.join(', ')}`); continue; }
      out[key] = v;
    }
  }
  if (errors.length) throw new ConfigError(`Invalid configuration: ${errors.join('; ')}`);
  // derived values in milliseconds, used by the engine
  out.registrationMs = out.registrationSeconds * 1000;
  out.levelMs = out.levelSeconds * 1000;
  out.actionMs = out.actionSeconds * 1000;
  out.keepFinishedMs = out.keepFinishedMinutes * 60_000;
  out.drainMaxMs = out.drainMaxSeconds * 1000;
  return Object.freeze(out);
}

module.exports = { parse, ConfigError, SPEC };
