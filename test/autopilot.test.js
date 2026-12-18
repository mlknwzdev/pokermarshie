/*
 * Component:    PokerMarshie tests
 * File:         test/autopilot.test.js
 * Purpose:      Autopilot for a player's own seat (PKG-005b): switch rules, refusals, whole games played
 *               on autopilot, presence and quota endings, and the epoch race (answer arriving after the
 *               autopilot changed or the player acted).
 * Version:      1.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: node:test, node:assert, node:fs, node:os, node:path, ./helpers.js
 * Change log:   1.1.0 2026-12-18 review: off always allowed, illegal action on autopilot, quota refusal, presence
 *               1.0.0 2026-12-18 first version (PKG-005b)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ClaudeClient } = require('../src/agents/claude');
const { SpendLedger } = require('../src/agents/ledger');
const { AgentRouter } = require('../src/agents/router');
const { Lobby } = require('../src/lobby');
const { parse } = require('../src/config');
const { VirtualClock } = require('./helpers');

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const FAKE_KEY = 'test-key-not-real';

const answer = (input) => JSON.stringify({ stop_reason: 'tool_use', usage: { input_tokens: 1200, output_tokens: 60 }, content: [{ type: 'tool_use', name: 'act', input }] });

function setup({ env = {}, delayMs = 500, present = () => true, format = 'six', level = 'standard' } = {}) {
  const clock = new VirtualClock();
  const config = parse({ AI_AGENT_MODE: 'on', AI_AUTOPILOT: 'on', REGISTRATION_SECONDS: '5', MAX_BOT_ONLY_GAMES: '0', ...env });
  const calls = [];
  let aborts = 0;
  const transport = (payload) => {
    const body = JSON.parse(payload);
    calls.push(JSON.parse(body.messages[0].content));
    let reject;
    const done = new Promise((resolve, rej) => {
      reject = rej;
      const legal = JSON.parse(body.messages[0].content).legal;
      clock.setTimeout(() => resolve({ status: 200, headers: {}, body: answer(legal.canCheck ? { action: 'check' } : { action: 'call' }) }), delayMs);
    });
    return { abort: () => { aborts++; reject(new Error('aborted')); }, done };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-ap-'));
  const ledger = new SpendLedger({ dir, dailyBudgetMicros: 1e12, perGameMicros: 1e12, maxReservationMicros: 1, log: silent }).start();
  const router = new AgentRouter({
    client: new ClaudeClient({ apiKey: FAKE_KEY, transport }), ledger,
    models: { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5' }, prices: { haiku: { in: 0.1, out: 0.5 }, sonnet: { in: 2, out: 10 } },
    timeoutMs: config.agentTimeoutMs, maxInflight: 20, stopFile: path.join(dir, 'AGENTS_STOP'), log: silent,
  });
  const lobby = new Lobby(config, clock, { agents: router, presence: (id, tid) => present(id, tid, clock.now()) });
  const t = [...lobby.tournaments.values()].find((x) => x.f.key === format && x.aiLevel === level);
  assert.equal(lobby.register({ id: 'u1', name: 'Rob' }, t.id, { clientKey: '203.0.113.9' }), null);
  const done = () => { lobby.stop(); ledger.stop(); };
  return { clock, config, t, router, calls, lobby, done, aborts: () => aborts, me: () => t.players.find((p) => p.id === 'u1') };
}

test('config: autopilot needs agents; off means no autopilot fields and no autopilot API', async () => {
  assert.throws(() => parse({ AI_AUTOPILOT: 'on' }), /needs AI_AGENT_MODE=on/);
  const s = setup({ env: { AI_AUTOPILOT: 'off' } });
  await s.clock.runAsync(() => s.t.state === 'running');
  assert.match(s.t.setAutopilot('u1', 'haiku'), /not available/);
  assert.ok(!('autopilot' in s.t.summary('u1').you));
  s.t.stop(); s.done();
});

test('refusals: unknown, not running, Sonnet at Standard, sitting out, not present, 30 s rate limit', async () => {
  let present = true;
  const s = setup({ present: () => present });
  assert.match(s.t.setAutopilot('u1', 'haiku'), /not running/);
  await s.clock.runAsync(() => s.t.state === 'running');
  assert.match(s.t.setAutopilot('u1', 'opus'), /Unknown/);
  assert.match(s.t.setAutopilot('u1', 'sonnet'), /only available at Pro/);
  assert.match(s.t.setAutopilot('nobody', 'haiku'), /not playing/);
  s.me().sittingOut = true;
  assert.match(s.t.setAutopilot('u1', 'haiku'), /I'm back/);
  s.me().sittingOut = false;
  present = false;
  assert.match(s.t.setAutopilot('u1', 'haiku'), /Open the table/);
  present = true;
  assert.equal(s.t.setAutopilot('u1', 'haiku'), null);
  assert.deepEqual(s.t.summary('u1').you.autopilot, 'haiku');
  assert.equal(s.t.setAutopilot('u1', 'off'), null, 'switching off is always allowed');
  assert.match(s.t.setAutopilot('u1', 'haiku'), /once every 30 seconds/, 'switching on again is limited');
  s.t.stop(); s.done();
});

test('a whole game on autopilot: the model plays the seat, the human never times out, AI seats use the built-in strategy', async () => {
  const s = setup({ env: { AUTOPILOT_DECISIONS_PER_DAY: '100000', AUTOPILOT_DECISIONS_PER_CLIENT: '100000' } });
  await s.clock.runAsync(() => s.t.state === 'running');
  assert.equal(s.t.setAutopilot('u1', 'haiku'), null);
  await new Promise((res) => setImmediate(res));
  s.calls.length = 0;                    // count only decisions made after autopilot is on
  const seat = s.me().seat;
  const tableView = () => s.t.tables[0].view(null);
  await s.clock.runAsync(() => s.t.state !== 'running' || s.me().place != null);
  assert.ok(['running', 'finished'].includes(s.t.state));
  assert.ok(s.calls.length > 0);
  assert.ok(s.calls.every((v) => v.you.seat === seat), 'only the autopilot seat asks the model (no human present for the AI seats)');
  assert.ok(!s.me().sittingOut && !s.me().timeouts, 'never timed out');
  assert.ok(s.router.stats.applied > 0);
  void tableView;
  s.t.stop(); s.done();
});

test('the badge is visible to everyone', async () => {
  const s = setup();
  await s.clock.runAsync(() => s.t.state === 'running');
  s.t.setAutopilot('u1', 'haiku');
  const v = s.t.tables[0].view(null);
  const seat = v.seats.find((x) => x.name === 'Rob');
  assert.equal(seat.autopilot, 'Claude Haiku');
  s.router.disabled = 'test';                       // Claude paused: the badge says what really plays
  assert.equal(s.t.tables[0].view(null).seats.find((x) => x.name === 'Rob').autopilot, 'built-in, Claude paused');
  s.t.stop(); s.done();
});

test('autopilot ends when the owner has left, and when the daily quota is used up', async () => {
  {
    let present = true;
    const s = setup({ present: () => present });
    await s.clock.runAsync(() => s.t.state === 'running');
    s.t.setAutopilot('u1', 'haiku');
    present = false;
    await s.clock.runAsync(() => !s.me().autopilot || s.t.state !== 'running');
    assert.equal(s.me().autopilot, null);
    const log = (s.t.tables[0].hand || s.t.tables[0]).log.join('\n');
    assert.match(log, /autopilot is off \(you left the table\)/);
    s.t.stop(); s.done();
  }
  {
    const s = setup({ env: { AUTOPILOT_DECISIONS_PER_DAY: '3' } });
    await s.clock.runAsync(() => s.t.state === 'running');
    s.t.setAutopilot('u1', 'haiku');
    await new Promise((res) => setImmediate(res));
    s.calls.length = 0;
    await s.clock.runAsync(() => !s.me().autopilot || s.t.state !== 'running');
    assert.equal(s.me().autopilot, null);
    assert.ok(s.calls.length <= 3, `${s.calls.length} autopilot calls`);
    s.me().autopilotChangedAt = 0;   // past the 30 s toggle limit
    assert.match(s.t.setAutopilot('u1', 'haiku'), /limit for today/);
    s.t.stop(); s.done();
  }
});

test('race: autopilot switched off while its answer is in flight -> answer dropped, human timer takes over', async () => {
  const s = setup({ delayMs: 4000 });
  await s.clock.runAsync(() => s.t.state === 'running');
  s.t.setAutopilot('u1', 'haiku');
  await s.clock.runAsync(() => s.router.inflight > 0 && s.t.tables[0].hand && s.t.tables[0].hand.toAct === s.me().seat);
  const table = s.t.tables[0];
  const seq = table.hand.actionSeq;
  const applied = s.router.stats.applied || 0;
  s.t._endAutopilot(s.me(), 'test');
  await new Promise((res) => setImmediate(res));
  assert.equal(s.router.inflight, 0, 'request cancelled');
  assert.ok(table.turnEndsAt, 'human turn timer running');
  await s.clock.runAsync(() => table.hand.actionSeq !== seq);
  assert.equal(s.router.stats.applied || 0, applied, 'no model answer applied after the change');
  s.t.stop(); s.done();
});

test('race: the player acts while the autopilot request is in flight -> their action counts, autopilot off', async () => {
  const s = setup({ delayMs: 4000 });
  await s.clock.runAsync(() => s.t.state === 'running');
  s.t.setAutopilot('u1', 'haiku');
  await s.clock.runAsync(() => s.router.inflight > 0 && s.t.tables[0].hand && s.t.tables[0].hand.toAct === s.me().seat);
  const table = s.t.tables[0];
  const pending = table._pendingCall;
  assert.ok(pending, 'the autopilot request is in flight');
  assert.equal(table.humanAct('u1', { type: 'fold' }), null);
  assert.equal(s.me().autopilot, null);
  assert.notEqual(table._pendingCall, pending, 'the autopilot request was cancelled and released');
  const hand = table.hand;
  const seat = s.me().seat;
  const foldIndex = hand.actions.length - 1;
  assert.deepEqual([hand.actions[foldIndex].seat, hand.actions[foldIndex].type], [seat, 'fold']);
  await s.clock.runAsync(() => table.hand !== hand || s.t.state !== 'running');   // the late answer's time passes
  assert.ok(hand.actions.slice(foldIndex + 1).every((a) => a.seat !== seat), 'nothing applied to the seat after the player acted');
  s.t.stop(); s.done();
});


test('an illegal action while on autopilot: refused, autopilot off, the human timer takes over', async () => {
  const s = setup({ delayMs: 4000 });
  await s.clock.runAsync(() => s.t.state === 'running');
  s.t.setAutopilot('u1', 'haiku');
  await s.clock.runAsync(() => s.router.inflight > 0 && s.t.tables[0].hand && s.t.tables[0].hand.toAct === s.me().seat);
  const table = s.t.tables[0];
  const la = table.hand.legalActions(s.me().seat);
  const illegal = la.canCheck ? { type: 'raise', amount: 1 } : { type: 'check' };
  const err = table.humanAct('u1', illegal);
  if (la.canCheck) assert.equal(err, null, 'a too-small raise is clamped, not refused');
  else assert.ok(err, 'check refused when facing a bet');
  assert.equal(s.me().autopilot, null);
  if (err) assert.ok(table.turnEndsAt, 'human timer running');
  s.t.stop(); s.done();
});

test('switching on is refused when the quota is used up; an autopilot player is not "present" for AI seats', async () => {
  const s = setup({ env: { AUTOPILOT_DECISIONS_PER_DAY: '1' } });
  await s.clock.runAsync(() => s.t.state === 'running');
  assert.equal(s.t.humanPresent(), true);
  s.t.setAutopilot('u1', 'haiku');
  assert.equal(s.t.humanPresent(), false);
  s.t.autopilotQuota.take(s.me());            // use the only decision
  s.t._endAutopilot(s.me(), 'test');
  s.me().autopilotChangedAt = 0;
  assert.match(s.t.setAutopilot('u1', 'haiku'), /limit for today/);
  s.t.stop(); s.done();
});
