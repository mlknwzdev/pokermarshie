/*
 * Component:    PokerMarshie tests
 * File:         test/agents.test.js
 * Purpose:      AI agent seats (PKG-005a): client parsing and errors, spend ledger, router limits,
 *               whole tournaments with mocked models in virtual time, prompt privacy, key secrecy,
 *               and the switch-off path.
 * Version:      1.2.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: node:test, node:assert, node:fs, node:os, node:path, ./helpers.js
 * Change log:   1.2.0 2026-12-18 review round 2: lock re-take, midnight per-game total, cancel on close
 *               1.1.0 2026-12-18 review round 1: Pro cap, daily stop, stop reasons, usage rules, retry-after,
 *               limits through the router, TLS refusal, prices, switch off via createApp, lock across
 *               containers, ledger read-back, deep redaction, presence per game, applied answers
 *               1.0.0 2026-12-18 first version (PKG-005a)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ClaudeClient, parseAnswer } = require('../src/agents/claude');
const { SpendLedger, utcDay } = require('../src/agents/ledger');
const { AgentRouter } = require('../src/agents/router');
const { agentView } = require('../src/agents/agentview');
const { Hand } = require('../src/engine/hand');
const { cardToString } = require('../src/engine/cards');
const { Lobby } = require('../src/lobby');
const { parse } = require('../src/config');
const { createApp } = require('../src/server');
const { createLogger } = require('../src/log');
const { VirtualClock } = require('./helpers');

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pm-agents-'));
const FAKE_KEY = 'test-key-not-real';
const PRICES = { haiku: { in: 0.10, out: 0.50 }, sonnet: { in: 2, out: 10 } };
const MODELS = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5' };

/** A model answer in the Messages API shape. */
const toolAnswer = (input, usage = { input_tokens: 1200, output_tokens: 60 }) => JSON.stringify({
  type: 'message', stop_reason: 'tool_use', usage,
  content: [{ type: 'tool_use', id: 'tu_1', name: 'act', input }],
});

/** Transport whose responses are produced by `respond(payload)` -> {status, body, headers?, delayMs?, never?}. */
function mockTransport(respond, clock) {
  const t = (payload) => {
    t.calls.push(JSON.parse(payload));
    let reject;
    const done = new Promise((resolve, rej) => {
      reject = rej;
      const r = respond(JSON.parse(payload), t.calls.length);
      if (r.never) return;
      const fire = () => resolve({ status: r.status ?? 200, headers: r.headers || {}, body: r.body ?? '' });
      if (clock) clock.setTimeout(fire, r.delayMs ?? 300); else setTimeout(fire, r.delayMs ?? 1);
    });
    return { abort: () => reject(new Error('aborted')), done };
  };
  t.calls = [];
  return t;
}

// ---------------- client ----------------
test('client: strict parsing of answers', () => {
  const ok = (input) => parseAnswer(JSON.parse(toolAnswer(input)));
  assert.deepEqual(ok({ action: 'call' }), { action: 'call' });
  assert.deepEqual(ok({ action: 'raise', amount: 120 }), { action: 'raise', amount: 120 });
  assert.equal(ok({ action: 'shove' }), null);
  assert.equal(ok({ action: 'raise', amount: 1.5 }), null);
  assert.equal(ok({ action: 'raise', amount: -5 }), null);
  assert.equal(parseAnswer({ stop_reason: 'refusal', content: [] }), null);
  assert.equal(parseAnswer({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'call' }] }), null);
  assert.equal(parseAnswer({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'other', input: { action: 'call' } }] }), null);
  assert.equal(parseAnswer({ stop_reason: 'tool_use', content: [
    { type: 'tool_use', name: 'act', input: { action: 'call' } }, { type: 'tool_use', name: 'act', input: { action: 'fold' } }] }), null);
});

test('client: request shape, status mapping, timeout', async () => {
  const cases = [
    [{ status: 200, body: toolAnswer({ action: 'fold' }) }, 'ok'],
    [{ status: 200, body: '{not json' }, 'invalid'],
    [{ status: 429, headers: { 'retry-after': '30', 'request-id': 'req_1' }, body: '{}' }, 'rate'],
    [{ status: 529, body: '{}' }, 'rate'],
    [{ status: 500, body: '{}' }, 'server'],
    [{ status: 400, body: '{}' }, 'bad_request'],
    [{ status: 401, body: '{}' }, 'config'],
    [{ status: 404, body: '{}' }, 'config'],
    [{ status: 413, body: '{}' }, 'invalid'],
    [{ never: true }, 'timeout'],
  ];
  for (const [resp, kind] of cases) {
    const transport = mockTransport(() => resp);
    const c = new ClaudeClient({ apiKey: FAKE_KEY, transport });
    const prep = c.prepare({ model: MODELS.haiku, system: 's', user: '{}', timeoutMs: 50 });
    const res = await prep.send().result;
    assert.equal(res.kind, kind, JSON.stringify(resp));
    const body = transport.calls[0];
    assert.deepEqual(body.tool_choice, { type: 'tool', name: 'act' });
    assert.equal(body.max_tokens, 300);
    if (kind === 'rate' && resp.headers) { assert.equal(res.retryAfterMs, 30_000); assert.equal(res.requestId, 'req_1'); }
  }
  const c = new ClaudeClient({ apiKey: FAKE_KEY, transport: mockTransport(() => ({ status: 200, body: '{}' })) });
  assert.ok(!JSON.stringify(c).includes(FAKE_KEY), 'key not serialisable');
});

test('client: host is fixed and TLS verification cannot be turned off from code paths', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agents', 'claude.js'), 'utf8');
  assert.match(src, /const HOST = 'api\.anthropic\.com'/);
  assert.match(src, /rejectUnauthorized: true/);
  assert.doesNotMatch(src, /rejectUnauthorized:\s*false/);
  assert.doesNotMatch(src, /process\.env/);
});

// ---------------- ledger ----------------
test('ledger: reserve, settle, abandon, limits, restart and corrupt lines', () => {
  const dir = tmpDir();
  let now = Date.UTC(2026, 11, 18, 23, 59, 59);
  const mk = () => new SpendLedger({ dir, dailyBudgetMicros: 10_000, perGameMicros: 6_000, maxReservationMicros: 2_000, now: () => now }).start();
  let L = mk();
  const a = L.reserve(1_000, 'g1', 'm');
  assert.ok(a);
  now += 2000;                                    // crosses midnight UTC
  L.settle(a, 400);
  const day1 = utcDay(Date.UTC(2026, 11, 18));
  assert.match(fs.readFileSync(path.join(dir, `spend-${day1}.log`), 'utf8'), /"t":"s"/, 'settlement in the reservation day file');
  const b = L.reserve(3_000, 'g1', 'm');
  L.abandon(b);                                   // no usage: stays charged
  assert.equal(L.spentToday(), 3_000);
  assert.equal(L.reserve(4_000, 'g1', 'm'), null, 'per-game limit 6000 (3000 already)');
  assert.ok(L.reserve(2_900, 'g2', 'm'));
  assert.equal(L.reserve(5_000, 'g3', 'm'), null, 'daily limit');
  L.stop();
  // restart: today's spend is read back; a torn line counts as one maximum reservation
  fs.appendFileSync(path.join(dir, `spend-${utcDay(now)}.log`), '{"t":"r","id":"x","m":');
  L = mk();
  assert.equal(L.spentToday(), 3_000 + 2_900 + 2_000);
  L.stop();
});

test('ledger: write failure fails closed and the probe resumes it; a live second writer is refused', () => {
  const dir = tmpDir();
  const L = new SpendLedger({ dir, dailyBudgetMicros: 1e9, perGameMicros: 1e9, maxReservationMicros: 1, log: silent }).start();
  const file = path.join(dir, `spend-${utcDay(Date.now())}.log`);
  fs.mkdirSync(file);                             // appends now fail (EISDIR)
  assert.equal(L.reserve(10, 'g', 'm'), null);
  assert.ok(L.paused);
  assert.equal(L.reserve(10, 'g', 'm'), null, 'no call while paused');
  fs.rmdirSync(file);
  L._probe();
  assert.equal(L.paused, null);
  assert.ok(L.reserve(10, 'g', 'm'));
  L.stop();
  // another live process holds the lock
  const dir2 = tmpDir();
  fs.writeFileSync(path.join(dir2, 'spend.lock'), `${process.ppid}:abc`);
  const L2 = new SpendLedger({ dir: dir2, dailyBudgetMicros: 1e9, perGameMicros: 1e9, maxReservationMicros: 1, log: silent }).start();
  assert.match(L2.paused, /LOCKED|another process/);
  L2.stop();
});

// ---------------- router ----------------
function mkRouter({ transport, dir = tmpDir(), daily = 1e9, perGame = 1e9, maxInflight = 2 } = {}) {
  const ledger = new SpendLedger({ dir, dailyBudgetMicros: daily, perGameMicros: perGame, maxReservationMicros: 1, log: silent }).start();
  const router = new AgentRouter({
    client: new ClaudeClient({ apiKey: FAKE_KEY, transport }), ledger, models: MODELS, prices: PRICES,
    timeoutMs: 200, maxInflight, stopFile: path.join(dir, 'AGENTS_STOP'), log: silent,
  });
  return { router, ledger, dir };
}
const dealt = () => new Hand({ players: [0, 1, 2].map((s) => ({ seat: s, id: `p${s}`, name: `Name${s}`, stack: 1000 })), buttonSeat: 0, sb: 10, bb: 20 }).start();
const INFO = { entrants: 3, playersLeft: 3, payouts: [100], level: 1 };

test('router: reservation is on disk before the request is sent; usage settles the cost', async () => {
  let dirRef;
  const transport = mockTransport(() => {
    const text = fs.readFileSync(path.join(dirRef, `spend-${utcDay(Date.now())}.log`), 'utf8');
    assert.match(text, /"t":"r"/, 'reservation written first');
    return { status: 200, body: toolAnswer({ action: 'call' }) };
  });
  const { router, ledger, dir } = mkRouter({ transport });
  dirRef = dir;
  const h = dealt();
  const call = router.begin({ gameId: 'g', tier: 'sonnet', hand: h, seat: h.toAct, info: INFO });
  const res = await call.result;
  assert.deepEqual(res.answer, { action: 'call' });
  assert.equal(ledger.spentToday(), Math.ceil(1200 * 2 + 60 * 10), 'Sonnet: 1200 in, 60 out');
  ledger.stop();
});

test('router: breaker opens on 5 failures in 20, config errors switch off, stop file, in-flight cap', async () => {
  const h = dealt();
  const begin = (router) => router.begin({ gameId: 'g', tier: 'haiku', hand: h, seat: h.toAct, info: INFO });
  // breaker
  {
    const { router, ledger } = mkRouter({ transport: mockTransport(() => ({ status: 529, body: '{}' })) });
    for (let i = 0; i < 5; i++) await begin(router).result;
    assert.equal(router.pausedReason('g'), 'breaker');
    assert.equal(begin(router), null);
    ledger.stop();
  }
  // configuration error
  {
    const { router, ledger } = mkRouter({ transport: mockTransport(() => ({ status: 401, body: '{}' })) });
    await begin(router).result;
    assert.equal(router.pausedReason('g'), 'disabled');
    assert.equal(router.labelFor('haiku', 'g'), 'AI (built-in), Claude paused');
    ledger.stop();
  }
  // stop file and in-flight cap
  {
    const { router, ledger, dir } = mkRouter({ transport: mockTransport(() => ({ never: true })) });
    const c1 = begin(router), c2 = begin(router);
    assert.ok(c1 && c2);
    assert.equal(begin(router), null, 'in-flight cap 2');
    c1.cancel(); c2.cancel();
    await Promise.all([c1.result, c2.result]);
    fs.writeFileSync(path.join(dir, 'AGENTS_STOP'), '');
    router._stopCache.at = -Infinity;
    assert.equal(router.pausedReason('g'), 'stopped');
    assert.equal(begin(router), null);
    ledger.stop();
  }
});

// ---------------- prompt privacy ----------------
test('prompt: never contains player names or other players\' cards (2,000 random hands)', () => {
  for (let i = 0; i < 2000; i++) {
    const n = 2 + (i % 8);
    const players = [];
    for (let s = 0; s < n; s++) players.push({ seat: s, id: `id-${i}-${s}`, name: `Zq${i}x${s}Name`, stack: 100 + ((i * 37 + s * 91) % 900) });
    const h = new Hand({ players, buttonSeat: i % n, sb: 5, bb: 10 }).start();
    let guard = 0;
    while (!h.finished && guard++ < 6 && Math.random() < 0.8) {
      if (h.awaitingAdvance) { h.advance(); continue; }
      const la = h.legalActions(h.toAct);
      h.act(h.toAct, { type: la.canCheck ? 'check' : 'call' });
    }
    if (h.finished || h.awaitingAdvance || h.toAct == null) continue;
    const seat = h.toAct;
    const text = JSON.stringify(agentView(h, seat, INFO));
    for (const p of h.players) {
      assert.ok(!text.includes(p.name), 'no names');
      assert.ok(!text.includes(p.id), 'no ids');
      if (p.seat !== seat) for (const c of p.hole) if (!h.board.includes(c)) assert.ok(!text.includes(`"${cardToString(c)}"`), 'no other hole cards');
    }
  }
});

// ---------------- whole tournaments ----------------
async function runAgentTournament({ format, tier, respond, present = true }) {
  const clock = new VirtualClock();
  const config = parse({ AI_AGENT_MODE: 'on', REGISTRATION_SECONDS: '5', MAX_BOT_ONLY_GAMES: '0' });
  const transport = mockTransport(respond, clock);
  const { router, ledger } = mkRouter({ transport });
  router.timeoutMs = config.agentTimeoutMs;
  const lobby = new Lobby(config, clock, { agents: router, presence: (id) => present && id === 'u1' });
  const level = tier === 'sonnet' ? 'pro' : 'standard';
  const t = [...lobby.tournaments.values()].find((x) => x.f.key === format && x.aiLevel === level);
  assert.equal(lobby.register({ id: 'u1', name: 'Rob' }, t.id, { clientKey: '203.0.113.1' }), null);
  let chipErrors = 0;
  t.on('update', () => {
    if (t.state === 'running' && t.tables.every((tb) => !tb.hand)) {
      if (t.players.reduce((s, p) => s + p.stack, 0) !== t.f.maxPlayers * t.opts.startingStack) chipErrors++;
    }
  });
  await clock.runAsync(() => t.state === 'finished' || t.state === 'failed');
  lobby.stop(); ledger.stop();
  return { t, transport, router, chipErrors };
}

const scenarios = {
  good: (body) => {
    const legal = JSON.parse(body.messages[0].content).legal;
    return { status: 200, body: toolAnswer(legal.canCheck ? { action: 'check' } : legal.toCall < 200 ? { action: 'call' } : { action: 'fold' }), delayMs: 800 };
  },
  never: () => ({ never: true }),
  illegal: () => ({ status: 200, body: toolAnswer({ action: 'raise', amount: 999999999 }), delayMs: 300 }),
  late: () => ({ status: 200, body: toolAnswer({ action: 'call' }), delayMs: 9000 }),
  mixed: (body, n) => (n % 7 === 0 ? { status: 529, body: '{}', delayMs: 100 } : n % 5 === 0 ? { never: true } : scenarios.good(body)),
};

for (const [name, respond] of Object.entries(scenarios)) {
  test(`tournament with model seats (${name}) finishes, conserves chips, places 1..N`, async () => {
    const { t, transport, chipErrors, router } = await runAgentTournament({ format: name === 'mixed' ? 'e18' : 'six', tier: name === 'good' ? 'sonnet' : 'haiku', respond });
    const st = router.stats;
    if (name === 'good') assert.ok(st.applied > 0 && st.applied >= st.calls * 0.8, `answers applied: ${JSON.stringify(st)}`);
    if (name === 'never' || name === 'late') assert.ok(st.fallbacks >= st.calls * 0.9, `fallback acted: ${JSON.stringify(st)}`);
    if (name === 'illegal') assert.ok(st.corrected > 0, `illegal raises corrected: ${JSON.stringify(st)}`);
    if (name === 'mixed') assert.ok(st.ok > 0 && st.fallbacks > 0, JSON.stringify(st));
    assert.equal(t.state, 'finished', `state ${t.state} ${t.failure ? t.failure.stack : ''}`);
    assert.equal(chipErrors, 0);
    assert.deepEqual(t.places.map((p) => p.place).sort((a, b) => a - b), Array.from({ length: t.f.maxPlayers }, (_, i) => i + 1));
    assert.ok(transport.calls.length > 0, 'models were asked');
  });
}

test('no present human: no model calls at all', async () => {
  const { t, transport } = await runAgentTournament({ format: 'six', tier: 'haiku', respond: scenarios.good, present: false });
  assert.equal(t.state, 'finished');
  assert.equal(transport.calls.length, 0);
});

// ---------------- lobby levels and caps ----------------
test('lobby: Standard and Pro per format, Pro registrations per client', () => {
  const clock = new VirtualClock();
  const config = parse({ AI_AGENT_MODE: 'on', PRO_REGISTRATIONS_PER_CLIENT: '1' });
  const { router, ledger } = mkRouter({ transport: mockTransport(() => ({ never: true })) });
  const lobby = new Lobby(config, clock, { agents: router });
  const open = [...lobby.tournaments.values()];
  assert.equal(open.length, 8);
  assert.deepEqual([...new Set(open.map((x) => x.aiLevel))].sort(), ['pro', 'standard']);
  const pros = open.filter((x) => x.aiLevel === 'pro');
  assert.equal(lobby.register({ id: 'a', name: 'Ann' }, pros[0].id, { clientKey: 'k1' }), null);
  assert.match(lobby.register({ id: 'b', name: 'Bob' }, pros[1].id, { clientKey: 'k1' }), /Too many Pro seats/);
  assert.equal(lobby.register({ id: 'c', name: 'Cat' }, pros[1].id, { clientKey: 'k2' }), null);
  assert.match(pros[0].name, /Pro Sit & Go/);
  lobby.stop(); ledger.stop();
});

// ---------------- key secrecy and switch ----------------
test('the API key never appears in logs, health output or errors', async () => {
  const SENTINEL = `sk-ant-sentinel${'Q'.repeat(30)}`;
  const lines = [];
  const log = createLogger({ level: 'debug', write: (l) => lines.push(l) });
  const dir = tmpDir();
  const config = parse({ AI_AGENT_MODE: 'on', AGENT_STATE_DIR: dir, REGISTRATION_SECONDS: '5' });
  const transport = mockTransport(() => ({ status: 401, headers: { 'request-id': 'req_x' }, body: '{}' }));
  const app = createApp(config, log, { agentKey: SENTINEL, agentTransport: transport });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const h = dealt();
  await app.agents.begin({ gameId: 'g', tier: 'haiku', hand: h, seat: h.toAct, info: INFO }).result;
  log.error('boom', { err: new Error(`failed with ${SENTINEL}`), api_key: SENTINEL });
  const health = await fetch(`http://127.0.0.1:${app.server.address().port}/healthz`).then((r) => r.text());
  await app.stop({ drain: false });
  const all = lines.join('\n') + health + JSON.stringify(config);
  assert.ok(!all.includes(SENTINEL), 'sentinel key leaked');
  assert.match(health, /"agents"/);
});

test('switch off: no agents, no key read, no AI fields, one game per format as before', () => {
  const clock = new VirtualClock();
  const config = parse({ AGENT_KEY_FILE: '/nonexistent/key' });
  assert.equal(config.aiAgentMode, 'off');
  const lobby = new Lobby(config, clock);
  const games = [...lobby.tournaments.values()];
  assert.equal(games.length, 4);
  for (const g of games) {
    assert.equal(g.agents, undefined);
    const s = g.summary(null);
    assert.ok(!('aiLevel' in s) && !('aiLabel' in s));
    assert.doesNotMatch(g.name, /Standard|Pro/);
  }
  lobby.stop();
  assert.throws(() => parse({ AI_AGENT_MODE: 'on', ACTION_SECONDS: '6', AGENT_TIMEOUT_MS: '6000' }), /AGENT_TIMEOUT_MS/);
});


// ---------------- review round 1 regressions ----------------
test('client: stop reasons other than tool_use, usage only from a valid 200, capped body, reset', async () => {
  const { usageOf, readCapped, MAX_BODY } = require('../src/agents/claude');
  for (const sr of ['max_tokens', 'pause_turn', 'model_context_window_exceeded', 'refusal', 'end_turn']) {
    assert.equal(parseAnswer({ stop_reason: sr, content: [{ type: 'tool_use', name: 'act', input: { action: 'call' } }] }), null, sr);
  }
  assert.equal(usageOf({ usage: {} }), null);
  assert.equal(usageOf({ usage: { input_tokens: '1200', output_tokens: 60 } }), null);
  assert.equal(usageOf({ usage: { input_tokens: -5, output_tokens: 60 } }), null);
  assert.equal(usageOf({ usage: { input_tokens: 1.5, output_tokens: 60 } }), null);
  assert.deepEqual(usageOf({ usage: { input_tokens: 100, output_tokens: 7, cache_read_input_tokens: 50 } }), { input: 150, output: 7 });
  // usage in a 500 body is ignored
  const c = new ClaudeClient({ apiKey: FAKE_KEY, transport: mockTransport(() => ({ status: 500, body: JSON.stringify({ usage: { input_tokens: 0, output_tokens: 0 } }) })) });
  assert.equal((await c.prepare({ model: 'm', system: 's', user: '{}', timeoutMs: 100 }).send().result).usage, null);
  // connection reset
  const reset = new ClaudeClient({ apiKey: FAKE_KEY, transport: () => ({ abort() {}, done: Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' })) }) });
  assert.equal((await reset.prepare({ model: 'm', system: 's', user: '{}', timeoutMs: 100 }).send().result).kind, 'network');
  // oversized body
  const { PassThrough } = require('node:stream');
  const st = new PassThrough();
  let tooLarge = false;
  const p = readCapped(st, () => { tooLarge = true; });
  st.write(Buffer.alloc(MAX_BODY)); st.write(Buffer.alloc(10)); st.end();
  await assert.rejects(p, /too large/);
  assert.ok(tooLarge);
});

test('router: missing usage keeps the reservation charged; retry-after stretches the breaker; game and daily limits', async () => {
  const h = dealt();
  {
    const { router, ledger } = mkRouter({ transport: mockTransport(() => ({ status: 200, body: JSON.stringify({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'act', input: { action: 'fold' } }] }) })) });
    const call = router.begin({ gameId: 'g', tier: 'sonnet', hand: h, seat: h.toAct, info: INFO });
    await call.result;
    assert.ok(ledger.spentToday() > 6000, `reservation stays charged: ${ledger.spentToday()}`);
    ledger.stop();
  }
  {
    const { router, ledger } = mkRouter({ transport: mockTransport(() => ({ status: 429, headers: { 'retry-after': '600' }, body: '{}' })) });
    for (let i = 0; i < 5; i++) await router.begin({ gameId: 'g', tier: 'haiku', hand: h, seat: h.toAct, info: INFO }).result;
    assert.ok(router.breakerUntil - Date.now() > 500_000, 'breaker follows retry-after (600 s)');
    ledger.stop();
  }
  {
    // per game: room for exactly 2 Sonnet reservations of this hand; daily: room for 3
    const probe = mkRouter({ transport: mockTransport(() => ({ never: true })) });
    const one = probe.router.client.prepare({ model: MODELS.sonnet, system: require('../src/agents/agentview').systemPrompt('sonnet'), user: JSON.stringify(agentView(h, h.toAct, INFO)), timeoutMs: 1 }).bytes;
    probe.ledger.stop();
    const res = Math.ceil(one * 2 + 300 * 10);
    const { router, ledger } = mkRouter({ transport: mockTransport(() => ({ never: true })), daily: res * 3 + 10, perGame: res * 2 + 10, maxInflight: 10 });
    const b = () => router.begin({ gameId: 'g1', tier: 'sonnet', hand: h, seat: h.toAct, info: INFO });
    assert.ok(b()); assert.ok(b());
    assert.equal(b(), null, 'per-game limit');
    assert.ok(router.begin({ gameId: 'g2', tier: 'sonnet', hand: h, seat: h.toAct, info: INFO }));
    assert.equal(router.begin({ gameId: 'g3', tier: 'sonnet', hand: h, seat: h.toAct, info: INFO }), null, 'daily limit');
    assert.equal(router.dailyBudgetSpent('sonnet'), true);
    ledger.stop();
  }
});

test('lobby: Pro cap holds at registration; Pro refused when the day budget is spent', () => {
  const clock = new VirtualClock();
  const config = parse({ AI_AGENT_MODE: 'on', AGENT_MAX_PRO_RUNNING: '2' });
  const { router, ledger } = mkRouter({ transport: mockTransport(() => ({ never: true })) });
  const lobby = new Lobby(config, clock, { agents: router });
  const pros = [...lobby.tournaments.values()].filter((x) => x.aiLevel === 'pro');
  assert.equal(pros.length, 4);
  assert.equal(lobby.register({ id: 'a', name: 'Ann' }, pros[0].id, { clientKey: 'k1' }), null);
  assert.equal(lobby.register({ id: 'b', name: 'Bob' }, pros[1].id, { clientKey: 'k2' }), null);
  assert.match(lobby.register({ id: 'c', name: 'Cat' }, pros[2].id, { clientKey: 'k3' }), /All Pro tables are busy/);
  assert.equal(lobby.register({ id: 'd', name: 'Dan' }, pros[0].id, { clientKey: 'k4' }), null, 'joining a Pro game that already has a human is fine');
  router.dailyBudgetSpent = () => true;
  assert.match(lobby.register({ id: 'e', name: 'Eve' }, pros[1].id, { clientKey: 'k5' }), /paused for today/);
  lobby.stop(); ledger.stop();
});

test('ledger: a second container cannot share the volume; read-back is strict', () => {
  const dir = tmpDir();
  // another host's fresh lock
  fs.writeFileSync(path.join(dir, 'spend.lock'), `other-container:1:abc`);
  const L = new SpendLedger({ dir, dailyBudgetMicros: 1e9, perGameMicros: 1e9, maxReservationMicros: 1000, log: silent }).start();
  assert.match(String(L.paused), /LOCKED|another process/);
  L.stop();
  // our own previous life (same host and pid) is stale
  fs.writeFileSync(path.join(dir, 'spend.lock'), `${os.hostname()}:${process.pid}:old`);
  const L2 = new SpendLedger({ dir, dailyBudgetMicros: 1e9, perGameMicros: 1e9, maxReservationMicros: 1000, log: silent }).start();
  assert.equal(L2.paused, null);
  L2.stop();
  // strict read-back
  const day = utcDay(Date.now());
  fs.writeFileSync(path.join(dir, `spend-${day}.log`), [
    '{"t":"p","at":1}',                                    // probe: free
    '{"t":"r","id":"a","g":"g","m":5400}',
    '{"t":"s","id":"a","m":3000}',
    '{"t":"s","id":"a","m":3000}',                         // duplicate settlement: maximum
    '{"t":"r","id":"b","g":"g","m":-1000000000000}',       // negative: maximum
  ].join('\n') + '\n');
  const L3 = new SpendLedger({ dir, dailyBudgetMicros: 1e9, perGameMicros: 1e9, maxReservationMicros: 1000, log: silent }).start();
  assert.equal(L3.spentToday(), 3000 + 1000 + 1000);
  assert.equal(L3.spentForGame('g'), 3000);
  L3._probe(); L3._probe();
  assert.equal(L3.spentForGame('g'), 3000, 'probe reloads never double-count games');
  L3.stop();
});

test('config: prices must be positive and output >= input when agents are on', () => {
  assert.throws(() => parse({ AI_AGENT_MODE: 'on', AGENT_PRICE_SONNET_IN: '0' }), /AGENT_PRICE_SONNET_IN/);
  assert.throws(() => parse({ AI_AGENT_MODE: 'on', AGENT_PRICE_HAIKU_OUT: '0.05' }), /AGENT_PRICE_HAIKU_OUT/);
  assert.throws(() => parse({ AI_AGENT_MODE: 'on', AGENT_DAILY_BUDGET_USD: '0' }), /AGENT_DAILY_BUDGET_USD/);
  assert.doesNotThrow(() => parse({ AGENT_PRICE_SONNET_IN: '0' }), 'not checked while off');
});

test('log: deep values, binary data and error causes are redacted', () => {
  const lines = [];
  const log = createLogger({ write: (l) => lines.push(l) });
  const K = `sk-ant-deep${'Z'.repeat(30)}`;
  log.info('x', { a: { b: { c: { d: { e: { f: { g: K } } } } } }, arr: [[[[[[[K]]]]]]], buf: Buffer.from(K), deep: { a: { b: { c: { d: { api_key: ['plain', 'secret'].join('') } } } } } });
  log.error('y', { err: new Error('outer', { cause: new Error(`inner ${K}`) }) });
  const all = lines.join('\n');
  assert.ok(!all.includes(K) && !all.includes('plainsecret'));
  assert.ok(!all.includes('"0":115'), 'Buffer not dumped as bytes');
});

test('createApp: TLS verification cannot be off; switch off reads no key and makes no request', async () => {
  const dir = tmpDir();
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    assert.throws(() => createApp(parse({ AI_AGENT_MODE: 'on', AGENT_STATE_DIR: dir }), silent, { agentKey: FAKE_KEY, agentTransport: mockTransport(() => ({ never: true })) }), /NODE_TLS_REJECT_UNAUTHORIZED/);
  } finally { delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; }
  const https = require('node:https');
  const keyFile = path.join(dir, 'key-should-not-be-read');
  fs.writeFileSync(keyFile, 'x');
  const origRead = fs.readFileSync, origReq = https.request;
  let readKey = false, requested = false;
  fs.readFileSync = function (p, ...rest) { if (String(p) === keyFile) readKey = true; return origRead.call(fs, p, ...rest); };
  https.request = function (...a) { requested = true; return origReq.apply(https, a); };
  try {
    const app = createApp(parse({ AGENT_KEY_FILE: keyFile, REGISTRATION_SECONDS: '5' }), silent);
    assert.equal(app.agents, null);
    await app.stop({ drain: false });
  } finally { fs.readFileSync = origRead; https.request = origReq; }
  assert.equal(readKey, false); assert.equal(requested, false);
});

test('presence is per game', () => {
  const { SseHub } = require('../src/http/sse');
  const { EventEmitter } = require('node:events');
  const lobby = Object.assign(new EventEmitter(), { get: () => null, tableById: () => null, userByToken: () => null, list: () => [], activeEntryOf: () => null, entriesOf: () => [] });
  const hub = new SseHub({ lobby, log: silent, maxPerIp: 5, maxTotal: 5 });
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), { writeHead() {}, write() {}, writableLength: 0 });
  hub.open(req, res, { ip: '1.1.1.1', token: null, userId: 'u1', tournamentId: 'aaaaaaaa', tableId: null });
  assert.equal(hub.isPresent('u1', 'aaaaaaaa'), true);
  assert.equal(hub.isPresent('u1', 'bbbbbbbb'), false, 'another game is not present');
  req.emit('close');
  assert.equal(hub.isPresent('u1', 'aaaaaaaa'), true, 'still present for 60 s');
  hub.closeAll();
});


// ---------------- review round 2 regressions ----------------
test('ledger: a taken lock is never resumed by the probe; a removed lock is re-taken', () => {
  const dir = tmpDir();
  const A = new SpendLedger({ dir, dailyBudgetMicros: 1e9, perGameMicros: 1e9, maxReservationMicros: 1, log: silent }).start();
  assert.equal(A.paused, null);
  fs.writeFileSync(path.join(dir, 'spend.lock'), 'other-container:1:B');   // B takes over (fresh heartbeat)
  A._checkLock();
  assert.match(A.paused, /taken/);
  A._probe();
  assert.match(String(A.paused), /taken/, 'probe must not resume without the lock');
  assert.equal(A.reserve(10, 'g', 'm'), null);
  fs.unlinkSync(path.join(dir, 'spend.lock'));                              // lock removed, nobody holds it
  A._probe();
  assert.equal(A.paused, null);
  assert.ok(A.reserve(10, 'g', 'm'));
  A.stop();
});

test('ledger: a game crossing midnight keeps its per-game total', () => {
  const dir = tmpDir();
  let now = Date.UTC(2026, 11, 18, 23, 59, 0);
  const L = new SpendLedger({ dir, dailyBudgetMicros: 1e9, perGameMicros: 10_000, maxReservationMicros: 1, now: () => now, log: silent }).start();
  assert.ok(L.reserve(6_000, 'g', 'm'));
  L.spentToday();
  now += 120_000;                                // next UTC day
  L.spentToday();                                // rollover
  L._loadDay(utcDay(now));                       // a probe-style reload of today's file
  assert.equal(L.spentForGame('g'), 6_000);
  assert.equal(L.reserve(6_000, 'g', 'm'), null, 'per-game cap still binds after midnight');
  L.stop();
});

test('closing a table cancels its in-flight model call at once', async () => {
  const clock = new VirtualClock();
  const config = parse({ AI_AGENT_MODE: 'on', REGISTRATION_SECONDS: '5', MAX_BOT_ONLY_GAMES: '0' });
  const transport = mockTransport(() => ({ never: true }), clock);
  const { router, ledger } = mkRouter({ transport, maxInflight: 10 });
  router.timeoutMs = config.agentTimeoutMs;
  const lobby = new Lobby(config, clock, { agents: router, presence: () => true });
  const t = [...lobby.tournaments.values()].find((x) => x.f.key === 'nine' && x.aiLevel === 'standard');
  lobby.register({ id: 'u1', name: 'Rob' }, t.id, { clientKey: 'k' });
  await clock.runAsync(() => router.inflight > 0);
  assert.ok(router.inflight > 0);
  t.cancel('test');
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.equal(router.inflight, 0);
  lobby.stop(); ledger.stop();
});
