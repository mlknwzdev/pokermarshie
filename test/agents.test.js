/*
 * Component:    PokerMarshie tests
 * File:         test/agents.test.js
 * Purpose:      AI agent seats (PKG-005a): client parsing and errors, spend ledger, router limits,
 *               whole tournaments with mocked models in virtual time, prompt privacy, key secrecy,
 *               and the switch-off path.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: node:test, node:assert, node:fs, node:os, node:path, ./helpers.js
 * Change log:   1.0.0 2026-12-18 first version (PKG-005a)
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
function mkRouter({ transport, dir = tmpDir(), daily = 1e9, perGame = 1e9 } = {}) {
  const ledger = new SpendLedger({ dir, dailyBudgetMicros: daily, perGameMicros: perGame, maxReservationMicros: 1, log: silent }).start();
  const router = new AgentRouter({
    client: new ClaudeClient({ apiKey: FAKE_KEY, transport }), ledger, models: MODELS, prices: PRICES,
    timeoutMs: 200, maxInflight: 2, stopFile: path.join(dir, 'AGENTS_STOP'), log: silent,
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
    if (name === 'good') assert.ok(st.ok > 0 && st.ok >= st.calls * 0.9, `answers applied: ${JSON.stringify(st)}`);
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
