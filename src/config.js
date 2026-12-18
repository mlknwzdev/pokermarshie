/*
 * Component:    PokerMarshie web service
 * File:         src/config.js   (server: /opt/pokermarshie/src/config.js)
 * Purpose:      Read, validate and freeze all settings from the environment.
 * Version:      1.2.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Every setting has a type, a default and allowed bounds. An invalid value
 *               stops the service at start-up with a clear message (fail fast) instead of
 *               running with a surprising value. Values are never logged if marked secret
 *               (none today).
 * Dependencies: none
 * Change log:   1.2.0 2026-12-18 AI_AUTOPILOT switch and daily limits; needs AI_AGENT_MODE=on (PKG-005b)
 *               1.1.0 2026-12-18 (review fix M3: with agents on, every price must be > 0 and output >= input)
 *               AI agent settings (PKG-005a); `num` kind for prices; cross-field checks
 *               1.0.0 2026-12-18 first version (PKG-002)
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
  // AI agent seats (PKG-005a). The switch and every limit are PM decisions. The API key is NOT a setting:
  // it is read from AGENT_KEY_FILE by the agent module only, and never enters this object.
  ['AI_AGENT_MODE', 'aiAgentMode', 'enum', 'off', ['off', 'on']],
  ['AGENT_KEY_FILE', 'agentKeyFile', 'path', '/run/secrets/anthropic_api_key'],
  ['AGENT_STATE_DIR', 'agentStateDir', 'path', '/var/lib/pokermarshie'],
  ['AGENT_PRICE_HAIKU_IN', 'agentPriceHaikuIn', 'num', 0.10, 0, 100],      // USD per million tokens
  ['AGENT_PRICE_HAIKU_OUT', 'agentPriceHaikuOut', 'num', 0.50, 0, 100],
  ['AGENT_PRICE_SONNET_IN', 'agentPriceSonnetIn', 'num', 2.00, 0, 100],
  ['AGENT_PRICE_SONNET_OUT', 'agentPriceSonnetOut', 'num', 10.00, 0, 100],
  ['AGENT_DAILY_BUDGET_USD', 'agentDailyBudgetUsd', 'num', 20, 0, 100000],
  ['AGENT_GAME_BUDGET_PERCENT', 'agentGameBudgetPercent', 'int', 40, 1, 100],
  ['AGENT_TIMEOUT_MS', 'agentTimeoutMs', 'int', 6000, 1000, 60000],
  ['AGENT_MAX_INFLIGHT', 'agentMaxInflight', 'int', 8, 1, 100],
  ['AGENT_MAX_PRO_RUNNING', 'maxProRunning', 'int', 2, 0, 100],
  ['PRO_REGISTRATIONS_PER_CLIENT', 'proRegistrationsPerClient', 'int', 3, 1, 100],
  // autopilot for a player's own seat (PKG-005b); PM switch, needs AI_AGENT_MODE=on
  ['AI_AUTOPILOT', 'aiAutopilot', 'enum', 'off', ['off', 'on']],
  ['AUTOPILOT_DECISIONS_PER_DAY', 'autopilotPerPlayer', 'int', 300, 1, 100000],
  ['AUTOPILOT_DECISIONS_PER_CLIENT', 'autopilotPerClient', 'int', 600, 1, 1000000],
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
    } else if (kind === 'num') {
      if (!/^\d+(\.\d+)?$/.test(v)) { errors.push(`${name} must be a number`); continue; }
      const n = Number(v);
      if (n < a || n > b) { errors.push(`${name} must be between ${a} and ${b}`); continue; }
      out[key] = n;
    } else if (kind === 'path') {
      if (!v.startsWith('/') || v.includes('\0')) { errors.push(`${name} must be an absolute path`); continue; }
      out[key] = v;
    } else if (kind === 'enum') {
      if (!a.includes(v)) { errors.push(`${name} must be one of ${a.join(', ')}`); continue; }
      out[key] = v;
    }
  }
  if (out.aiAutopilot === 'on' && out.aiAgentMode !== 'on') errors.push('AI_AUTOPILOT=on needs AI_AGENT_MODE=on');
  if (out.aiAgentMode === 'on') {
    if (out.agentTimeoutMs > out.actionSeconds * 1000 - 2000) errors.push('AGENT_TIMEOUT_MS must be at least 2000 below ACTION_SECONDS x 1000');
    // a zero or tiny price would make every spend limit count nothing
    for (const m of ['Haiku', 'Sonnet']) {
      const pin = out[`agentPrice${m}In`], pout = out[`agentPrice${m}Out`];
      if (!(pin >= 0.01)) errors.push(`AGENT_PRICE_${m.toUpperCase()}_IN must be at least 0.01 (USD per million tokens)`);
      if (!(pout >= pin)) errors.push(`AGENT_PRICE_${m.toUpperCase()}_OUT must be at least the input price`);
    }
    if (!(out.agentDailyBudgetUsd > 0)) errors.push('AGENT_DAILY_BUDGET_USD must be above 0');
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
