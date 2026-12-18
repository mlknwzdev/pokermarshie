/*
 * Component:    PokerMarshie tests
 * File:         test/engine.test.js
 * Purpose:      Hand evaluator and single-hand rules (blinds, raises, side pots, refunds).
 * Version:      1.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: node:test, node:assert (standard library only)
 * Change log:   1.1.0 2026-12-18 cumulative short-raise tests (PKG-002)
 *               1.0.0 2026-12-18 first version
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCards, newDeck } = require('../src/engine/cards');
const { evaluate, describe, categoryOf } = require('../src/engine/evaluator');
const { Hand } = require('../src/engine/hand');

const ev = (s) => evaluate(parseCards(s));

test('evaluator categories', () => {
  const cases = [
    ['Ah Kh Qh Jh Th 2c 3d', 8], ['5s 4s 3s 2s As Kd Kc', 8],
    ['9c 9d 9h 9s 2c 3d 4h', 7], ['Kc Kd Kh 2s 2c 7d 8h', 6], ['Kc Kd Kh 2s 2c 2d 8h', 6],
    ['Ah 9h 7h 4h 2h Kd Kc', 5], ['9c Td Jh Qs Kc 2d 2h', 4], ['Ac 2d 3h 4s 5c Kd Kh', 4],
    ['7c 7d 7h As Kc 2d 4h', 3], ['7c 7d 8h 8s Kc 2d 4h', 2], ['7c 7d 9h Js Kc 2d 4h', 1],
    ['2c 5d 9h Js Kc 3d 7h', 0],
  ];
  for (const [h, cat] of cases) assert.equal(categoryOf(ev(h)), cat, h);
});

test('evaluator ordering and kickers', () => {
  assert.ok(ev('Ac 2d 3h 4s 5c') < ev('2c 3d 4h 5s 6c'), 'wheel is lowest straight');
  assert.ok(ev('Ac Ad Kh 4s 5c') > ev('Ac Ad Qh 4s 5c'), 'pair kicker');
  assert.ok(ev('Ac Ad Kh Ks 5c') < ev('Ac Ad Kh Ks 6c'), 'two pair kicker');
  assert.equal(ev('Ac Ad Kh Ks 5c 2d 3c'), ev('Ah As Kd Kc 5h 2s 3d'), 'split');
  assert.ok(ev('Kc Kd Kh As Ac 2d 2c') > ev('Qc Qd Qh As Ac 3d 4c'), 'boat over boat');
  assert.equal(describe(ev('Kc Kd Kh 2s 2c 7d 8h')), 'Full House, Kings full of Deuces');
  assert.equal(describe(ev('Ah Kh Qh Jh Th')), 'Royal Flush');
  assert.equal(categoryOf(ev('Ah 2h 3h 4h 6h 5c 9d')), 5, 'A-6 with 5c is flush + straight -> flush');
});

// Build a deck that deals given hole cards (dealing order: left of button first) and board.
function rigDeck(holesInDealOrder, board) {
  const used = new Set();
  const n = holesInDealOrder.length;
  const holes = holesInDealOrder.map((h) => parseCards(h));
  const deck = [];
  for (let r = 0; r < 2; r++) for (let i = 0; i < n; i++) deck.push(holes[i][r]);
  const b = parseCards(board);
  const rest = () => newDeck().find((c) => !used.has(c) && !deck.includes(c) && !b.includes(c));
  deck.forEach((c) => used.add(c));
  const burn = () => { const c = rest(); used.add(c); return c; };
  deck.push(burn(), b[0], b[1], b[2], burn(), b[3], burn(), b[4]);
  return deck;
}

const P = (seat, stack, name = `P${seat}`) => ({ seat, id: name, name, stack });
const total = (h) => h.players.reduce((s, p) => s + p.stack, 0);

test('heads-up: button posts SB and acts first preflop, BB first postflop', () => {
  const h = new Hand({ players: [P(0, 1000), P(1, 1000)], buttonSeat: 0, sb: 10, bb: 20 }).start();
  assert.equal(h.sbSeat, 0); assert.equal(h.bbSeat, 1);
  assert.equal(h.toAct, 0);
  h.act(0, { type: 'call' });
  assert.equal(h.toAct, 1, 'BB has the option');
  h.act(1, { type: 'check' });
  assert.ok(h.awaitingAdvance);
  h.advance();
  assert.equal(h.board.length, 3);
  assert.equal(h.toAct, 1, 'BB acts first postflop heads-up');
});

test('3-handed: UTG first preflop, min-raise sizes, fold win and refund', () => {
  const h = new Hand({ players: [P(0, 1000), P(3, 1000), P(5, 1000)], buttonSeat: 0, sb: 10, bb: 20 }).start();
  assert.equal(h.sbSeat, 3); assert.equal(h.bbSeat, 5); assert.equal(h.toAct, 0);
  let la = h.legalActions(0);
  assert.equal(la.minRaiseTo, 40); assert.equal(la.toCall, 20);
  h.act(0, { type: 'raise', amount: 70 }); // raise of 50
  la = h.legalActions(3);
  assert.equal(la.minRaiseTo, 120);
  h.act(3, { type: 'fold' });
  h.act(5, { type: 'fold' });
  assert.ok(h.finished);
  const p0 = h.bySeat.get(0);
  assert.equal(p0.stack, 1000 + 10 + 20);
  assert.equal(total(h), 3000);
});

test('short all-in raise does not reopen betting', () => {
  // seat0 button, seat1 SB, seat2 BB, seat3 UTG
  const h = new Hand({ players: [P(0, 1000), P(1, 1000), P(2, 1000), P(3, 130)], buttonSeat: 0, sb: 10, bb: 20 }).start();
  h.act(3, { type: 'call' });                 // UTG limps 20
  h.act(0, { type: 'raise', amount: 100 });   // BTN raises to 100 (raise 80)
  h.act(1, { type: 'fold' });
  h.act(2, { type: 'fold' });
  h.act(3, { type: 'allin' });                // UTG all-in 130: incomplete raise (30 < 80)
  assert.equal(h.toAct, 0);
  const la = h.legalActions(0);
  assert.equal(la.canRaise, false, 'button already acted, may only call or fold');
  assert.equal(la.toCall, 30);
});

test('side pots with three all-ins of different sizes', () => {
  // deal order starts left of button (seat 0): seats 1,2,0
  const deck = rigDeck(['Ah Ad', 'Kh Kd', 'Qh Qd'], '2c 7s 9d 3h 4c');
  const h = new Hand({ players: [P(0, 300, 'Q'), P(1, 100, 'A'), P(2, 200, 'K')], buttonSeat: 0, sb: 10, bb: 20, deck }).start();
  h.act(0, { type: 'allin' });
  h.act(1, { type: 'allin' });
  h.act(2, { type: 'allin' });
  while (!h.finished) h.advance();
  const pots = h.results.pots;
  assert.equal(pots.length, 2, 'Q excess 100 returned as uncalled, so 2 pots');
  assert.deepEqual(pots.map((p) => p.amount), [300, 200]);
  assert.equal(h.bySeat.get(1).stack, 300, 'AA wins main');
  assert.equal(h.bySeat.get(2).stack, 200, 'KK wins side');
  assert.equal(h.bySeat.get(0).stack, 100, 'QQ gets uncalled 100 back');
  assert.equal(total(h), 600);
});

test('split pot with odd chip goes left of the button', () => {
  const deck = rigDeck(['Ah 2d', 'Ad 3c', 'Kc Kd'], 'Ts Js Qs 9h 8h');  // board straight Q-high plays
  // with ante 1 on 3 players: pot odd
  const h = new Hand({ players: [P(0, 100), P(1, 100), P(2, 100)], buttonSeat: 0, sb: 1, bb: 2, ante: 1, deck }).start();
  h.act(0, { type: 'fold' });     // KK folds (button)
  h.act(1, { type: 'call' });
  h.act(2, { type: 'check' });
  while (!h.finished) {
    if (h.awaitingAdvance) h.advance(); else h.act(h.toAct, { type: 'check' });
  }
  // pot: antes 3 + 2 + 2 = 7 -> 4 to seat 1 (left of button), 3 to seat 2
  assert.equal(h.bySeat.get(1).won, 4);
  assert.equal(h.bySeat.get(2).won, 3);
  assert.equal(total(h), 300);
});

test('big blind all-in for less than a full blind', () => {
  const h = new Hand({ players: [P(0, 1000), P(1, 5)], buttonSeat: 0, sb: 10, bb: 20 }).start();
  assert.ok(h.bySeat.get(1).allIn);
  assert.equal(h.toAct, null, 'SB already covers the short BB: nothing to decide');
  assert.ok(h.awaitingAdvance);
  assert.equal(h.bySeat.get(0).bet, 5, 'SB excess refunded');
  while (!h.finished) h.advance();
  assert.equal(total(h), 1005);
});

test('random play keeps chips constant (1000 hands)', () => {
  for (let i = 0; i < 1000; i++) {
    const n = 2 + (i % 8);
    const players = [];
    for (let s = 0; s < n; s++) players.push(P(s, 50 + Math.floor(Math.random() * 500)));
    const sum = players.reduce((a, p) => a + p.stack, 0);
    const h = new Hand({ players, buttonSeat: i % n, sb: 5, bb: 10, ante: i % 3 }).start();
    let guard = 0;
    while (!h.finished && guard++ < 500) {
      if (h.awaitingAdvance) { h.advance(); continue; }
      const la = h.legalActions(h.toAct);
      const r = Math.random();
      if (r < 0.15) h.act(h.toAct, { type: 'fold' });
      else if (r < 0.6 || !la.canRaise) h.act(h.toAct, { type: la.canCheck ? 'check' : 'call' });
      else h.act(h.toAct, { type: 'raise', amount: la.minRaiseTo + Math.floor(Math.random() * (la.maxRaiseTo - la.minRaiseTo + 1)) });
    }
    assert.ok(h.finished, 'hand finished');
    assert.equal(total(h), sum, 'chips conserved');
    assert.ok(h.players.every((p) => p.stack >= 0));
  }
});

test('short all-in raises that add up to a full raise reopen betting', () => {
  // seat0 BTN, seat1 SB, seat2 BB, seat3 UTG(short 130), seat4 (short 170)
  const h = new Hand({ players: [P(0, 1000), P(1, 1000), P(2, 1000), P(3, 130), P(4, 175)], buttonSeat: 0, sb: 10, bb: 20 }).start();
  // UTG is seat 3 (left of BB seat 2)
  assert.equal(h.toAct, 3);
  h.act(3, { type: 'call' });                  // 20
  h.act(4, { type: 'call' });                  // 20
  h.act(0, { type: 'raise', amount: 100 });    // full raise of 80
  h.act(1, { type: 'fold' });
  h.act(2, { type: 'call' });                  // BB stays in with chips behind
  h.act(3, { type: 'allin' });                 // 130: +30, short
  assert.equal(h.toAct, 4);
  assert.equal(h.legalActions(4).canRaise, true, 'seat 4 acted before the full raise, so it may raise');
  h.act(4, { type: 'allin' });                 // 175: +45 more; since button acted at 100, +75 < 80
  assert.equal(h.toAct, 0);
  assert.equal(h.legalActions(0).canRaise, false, '75 more than the button\'s bet is not a full raise');
});

test('cumulative short raises reaching a full raise reopen it', () => {
  const h = new Hand({ players: [P(0, 1000), P(1, 1000), P(2, 1000), P(3, 130), P(4, 200)], buttonSeat: 0, sb: 10, bb: 20 }).start();
  h.act(3, { type: 'call' });
  h.act(4, { type: 'call' });
  h.act(0, { type: 'raise', amount: 100 });
  h.act(1, { type: 'fold' });
  h.act(2, { type: 'call' });                  // BB stays in with chips behind
  h.act(3, { type: 'allin' });                 // 130 (+30)
  h.act(4, { type: 'allin' });                 // 200 (+70): 100 above the button's 100 >= 80
  assert.equal(h.toAct, 0);
  assert.equal(h.legalActions(0).canRaise, true);
});
