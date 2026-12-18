/*
 * Component:    PokerMarshie tests
 * File:         test/unit.test.js
 * Purpose:      Configuration validation, rate limiter, log redaction, fault isolation.
 * Version:      1.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: node:test, node:assert
 * Change log:   1.1.0 2026-12-18 L-a, L-b/L-c, N1 tests
 *               1.0.0 2026-12-18 first version (PKG-002)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, ConfigError } = require('../src/config');
const { RateLimiter } = require('../src/http/ratelimit');
const { createLogger } = require('../src/log');
const { Tournament } = require('../src/engine/tournament');
const { VirtualClock } = require('./helpers');

test('config: defaults, valid values, and clear errors for bad ones', () => {
  const d = parse({});
  assert.equal(d.port, 8080); assert.equal(d.registrationMs, 60_000); assert.equal(d.drainOnShutdown, false);
  assert.ok(Object.isFrozen(d));
  assert.equal(parse({ START_WHEN_FULL: '1', LEVEL_SECONDS: '300' }).startWhenFull, true);
  assert.throws(() => parse({ PORT: 'abc' }), ConfigError);
  assert.throws(() => parse({ REGISTRATION_SECONDS: '1' }), /between 5 and 3600/);
  assert.throws(() => parse({ DRAIN_ON_SHUTDOWN: 'yes' }), /0 or 1/);
  assert.throws(() => parse({ LOG_LEVEL: 'loud' }), /one of/);
  assert.throws(() => parse({ PORT: '1.5', MAX_RUNNING: '0' }), (e) => /PORT/.test(e.message) && /MAX_RUNNING/.test(e.message));
});

test('rate limiter: limit per window and bounded key table', () => {
  let now = 0;
  const rl = new RateLimiter({ limit: 2, windowMs: 1000, maxKeys: 100, now: () => now });
  assert.equal(rl.hit('a'), false); assert.equal(rl.hit('a'), false); assert.equal(rl.hit('a'), true);
  now = 1000;
  assert.equal(rl.hit('a'), false, 'new window');
  for (let i = 0; i < 10_000; i++) rl.hit(`k${i}`);
  assert.ok(rl.size <= 100, `table stays bounded (${rl.size})`);
});

test('log: secrets are redacted at any depth', () => {
  const lines = [];
  const log = createLogger({ write: (l) => lines.push(l) });
  log.info('x', { user: { token: 'abc', name: 'Rob' }, cookie: 'pm_session=1', nested: [{ password: 'p' }] });
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.user.token, '[redacted]'); assert.equal(rec.user.name, 'Rob');
  assert.equal(rec.cookie, '[redacted]'); assert.equal(rec.nested[0].password, '[redacted]');
  assert.ok(!lines[0].includes('abc'));
});

test('fault isolation: an error inside one game ends that game, not the process', () => {
  const clock = new VirtualClock();
  const t = new Tournament({ format: 'six', name: 'T', startsInMs: 10, clock });
  let failed = null;
  t.on('failed', (e) => { failed = e; });
  clock.run(() => t.state === 'running');
  const table = t.tables[0];
  table._botAct = () => { throw new Error('boom'); };
  table._timeout = () => { throw new Error('boom'); };
  clock.run(() => t.state !== 'running', 1000);
  assert.equal(t.state, 'failed');
  assert.equal(failed.message, 'boom');
  assert.ok(t.summary(null).endReason);
});

test('L-a: a fault after a human action was accepted ends the game instead of hanging it', () => {
  const clock = new VirtualClock();
  const t = new Tournament({ format: 'hu', name: 'T', startsInMs: 10, clock, opts: { botThinkMs: [5000, 5001] } });
  t.register({ id: 'u1', name: 'Rob' });
  clock.run(() => t.state === 'running');
  const table = t.tables[0];
  const me = t.players.find((p) => p.id === 'u1');
  clock.run(() => table.hand && table.hand.toAct === me.seat);
  table._afterChange = () => { throw new Error('boom'); };
  const err = table.humanAct('u1', { type: 'fold' });
  assert.match(err, /stopped/);
  assert.equal(t.state, 'failed');
});

test('L-b / L-c: name checked before eviction; a failed game still leaves one open game per format', () => {
  const { Lobby } = require('../src/lobby');
  const clock = new VirtualClock();
  const lobby = new Lobby({ registrationMs: 60_000, levelMs: 180_000, actionMs: 20_000, maxBotOnlyGames: 0, maxRunning: 30, keepFinishedMs: 60_000 }, clock);
  try {
    assert.ok(lobby.createSession('Ann', { maxSessions: 1 }).user);
    assert.equal(lobby.createSession('x', { maxSessions: 1 }).error.startsWith('Name must'), true);
    assert.equal(lobby.sessionCount(), 1, 'invalid name evicted nobody');
    assert.ok(lobby.createSession('Bea', { maxSessions: 1 }).user, 'valid name evicts the idle one');
    assert.equal(lobby.sessionCount(), 1);
    const nine = [...lobby.tournaments.values()].find((t) => t.f.key === 'nine');
    nine.fail(new Error('boom'));
    const open = [...lobby.tournaments.values()].filter((t) => t.f.key === 'nine' && t.state === 'registering');
    assert.equal(open.length, 1, 'a new 9-max opened');
  } finally { lobby.stop(); }
});

test('N1: sign-ups at a full session table stay cheap and evictions are capped', () => {
  const { Lobby } = require('../src/lobby');
  const clock = new VirtualClock();
  const lobby = new Lobby({ registrationMs: 60_000, levelMs: 180_000, actionMs: 20_000, maxBotOnlyGames: 0, maxRunning: 30, keepFinishedMs: 60_000 }, clock);
  try {
    const first = lobby.createSession('Keeper', { maxSessions: 20_000 }).user;
    for (let i = 0; i < 19_999; i++) lobby.createSession(`P${i}`, { maxSessions: 20_000 });
    lobby.userByToken(first.token);              // Keeper is recently used, so not evicted first
    const t0 = process.hrtime.bigint();
    let ok = 0, full = 0;
    for (let i = 0; i < 200; i++) {
      const r = lobby.createSession(`New${i}`, { maxSessions: 20_000 });
      if (r.user) ok++; else if (r.status === 503) full++;
    }
    const msEach = Number(process.hrtime.bigint() - t0) / 1e6 / 200;
    assert.ok(msEach < 2, `${msEach.toFixed(3)} ms per sign-up at the cap`);
    assert.equal(ok, 60, 'at most 60 evictions per minute');
    assert.equal(full, 140);
    assert.ok(lobby.userByToken(first.token), 'recently used session kept');
  } finally { lobby.stop(); }
});
