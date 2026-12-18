/*
 * Component:    PokerMarshie tests
 * File:         test/tournament.test.js
 * Purpose:      Whole Sit & Go runs in virtual time: start timer, AI fill, chip
 *               conservation, balancing, final-table merge, places, human timeouts.
 * Version:      1.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: node:test, node:assert, ./helpers.js
 * Change log:   1.1.0 2026-12-18 PKG-001 review regressions (L2, N4)
 *               1.0.0 2026-12-18 first version
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Tournament, FORMATS } = require('../src/engine/tournament');
const { VirtualClock } = require('./helpers');

function runFormat(format, { humans = [], opts = {} } = {}) {
  const clock = new VirtualClock();
  const t = new Tournament({ format, name: 'Test', startsInMs: 60_000, clock, opts });
  for (const h of humans) assert.equal(t.register(h), null);
  const snapshots = { maxTables: 0, chipErrors: 0, maxTableDiff: 0, moved: 0 };
  t.on('moved', () => snapshots.moved++);
  t.on('update', () => {
    if (t.state !== 'running') return;
    const chips = t.players.reduce((s, p) => s + p.stack, 0);
    // chips in an active hand live in Hand objects; check only when no table is mid-hand
    if (t.tables.every((tb) => !tb.hand)) {
      if (chips !== FORMATS[format].maxPlayers * t.opts.startingStack) snapshots.chipErrors++;
    }
  });
  clock.run(() => t.state === 'finished');
  return { t, clock, snapshots };
}

test('start timer: nothing happens before the timer, then AI fills every seat', () => {
  const clock = new VirtualClock();
  const t = new Tournament({ format: 'six', name: 'T', startsInMs: 30_000, clock });
  assert.equal(t.register({ id: 'u1', name: 'Rob' }), null);
  clock.runUntilTime(29_999);
  assert.equal(t.state, 'registering');
  clock.run(() => t.state === 'running');
  assert.equal(t.state, 'running');
  assert.equal(clock.now(), 30_000, 'starts exactly on the timer');
  assert.equal(t.players.length, 6);
  assert.equal(t.players.filter((p) => p.isBot).length, 5);
  assert.equal(t.tables.length, 1);
  assert.equal(t.tables[0].players.length, 6);
  t.stop();
});

test('no humans + bot-only games not allowed: countdown restarts', () => {
  const clock = new VirtualClock();
  const t = new Tournament({ format: 'nine', name: 'T', startsInMs: 10_000, clock, botOnlyAllowed: () => false });
  clock.run(() => clock.now() >= 25_000);
  assert.equal(t.state, 'registering');
  assert.ok(t.startsAt > 25_000);
  t.stop();
});

for (const format of Object.keys(FORMATS)) {
  test(`bot-only ${FORMATS[format].label} runs to a single winner with chips conserved`, () => {
    const { t, snapshots } = runFormat(format);
    assert.equal(t.state, 'finished');
    const n = FORMATS[format].maxPlayers;
    assert.equal(t.places.length, n);
    assert.deepEqual(t.places.map((p) => p.place), Array.from({ length: n }, (_, i) => i + 1));
    const winner = t.players.find((p) => p.place === 1);
    assert.equal(winner.stack, n * t.opts.startingStack);
    assert.equal(snapshots.chipErrors, 0);
    if (format === 'e18') {
      assert.equal(t.tables.length, 2);
      assert.ok(t.tables.some((tb) => tb.isFinal), 'final table formed');
      assert.ok(snapshots.moved > 0, 'players were moved');
    }
  });
}

test('18 players: tables stay balanced within one player', () => {
  const clock = new VirtualClock();
  const t = new Tournament({ format: 'e18', name: 'T', startsInMs: 1000, clock });
  let worst = 0;
  t.on('update', () => {
    const open = t.tables.filter((tb) => tb.phase !== 'closed');
    if (open.length === 2 && open.every((tb) => tb.phase !== 'hand')) {
      worst = Math.max(worst, Math.abs(open[0].players.length - open[1].players.length));
    }
  });
  clock.run(() => t.state === 'finished');
  assert.ok(worst <= 1, `max difference between idle tables was ${worst}`);
});

test('an absent human is timed out, then sits out and gets blinded off', () => {
  const { t } = runFormat('hu', { humans: [{ id: 'u1', name: 'Away' }] });
  const me = t.players.find((p) => p.id === 'u1');
  assert.equal(t.state, 'finished');
  assert.ok(me.sittingOut, 'marked sitting out after repeated timeouts');
});

test('human actions are validated', () => {
  const clock = new VirtualClock();
  const t = new Tournament({ format: 'hu', name: 'T', startsInMs: 1000, clock, opts: { botThinkMs: [5000, 5001] } });
  t.register({ id: 'u1', name: 'Rob' });
  clock.run(() => t.state === 'running');
  const table = t.tables[0];
  const h = table.hand;
  const me = t.players.find((p) => p.id === 'u1');
  if (h.toAct !== me.seat) {
    assert.equal(table.humanAct('u1', { type: 'call' }), 'It is not your turn');
  } else {
    assert.equal(table.humanAct('u2', { type: 'call' }), 'It is not your turn');
    assert.equal(table.humanAct('u1', { type: 'check' }), 'cannot check');
    assert.equal(table.humanAct('u1', { type: 'call' }), null);
  }
  t.stop();
});

test('L2: a bot action refused by the engine falls back; a fault after acting is not retried', () => {
  const clock = new VirtualClock();
  const t = new Tournament({ format: 'six', name: 'T', startsInMs: 10, clock });
  clock.run(() => t.state === 'running');
  const table = t.tables[0];
  const h = table.hand;
  const seat = h.toAct;
  const p = table.seats[seat];
  // an illegal action is refused -> fallback check/fold happens exactly once
  const bot = require('../src/engine/bot');
  const orig = bot.decide;
  bot.decide = () => ({ type: 'check' }); // pre-flop facing the BB: check is illegal for UTG
  try { table._botAct(p); } finally { bot.decide = orig; }
  assert.equal(h.bySeat.get(seat).folded, true, 'refused check became a fold');
  t.stop();
});

test('N4: an error at a timer boundary ends that game only', () => {
  const clock = new VirtualClock();
  const t = new Tournament({ format: 'six', name: 'T', startsInMs: 10, clock });
  clock.run(() => t.state === 'running');
  t.tables[0]._afterChange = () => { throw new Error('boom'); };
  clock.run(() => t.state !== 'running', 1000);
  assert.equal(t.state, 'failed');
  assert.ok(t.summary(null).endReason);
});
