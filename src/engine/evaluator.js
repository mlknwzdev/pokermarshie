/*
 * Component:    PokerMarshie engine
 * File:         src/engine/evaluator.js   (server: /opt/pokermarshie/src/engine/evaluator.js)
 * Purpose:      Rank the best 5-card poker hand from 5, 6 or 7 cards.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Direct evaluation (no lookup tables). Returns a comparable integer
 *               score: category << 20 | five kicker ranks (4 bits each). Higher wins,
 *               equal scores split. Categories: 0 high card .. 8 straight flush.
 * Dependencies: ./cards.js
 * Change log:   1.0.0 2026-12-18 first version
 * Architecture: Used by hand.js at showdown and by bot.js for equity simulation.
 */
'use strict';

const { rankOf, suitOf, RANKS } = require('./cards');

const CATEGORY_NAMES = [
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight',
  'Flush', 'Full House', 'Four of a Kind', 'Straight Flush',
];

const RANK_NAMES = ['Deuce', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Jack', 'Queen', 'King', 'Ace'];
const PLURAL = (r) => (r === 4 ? 'Sixes' : RANK_NAMES[r] + 's');

function pack(cat, ranks) {
  let s = cat;
  for (let i = 0; i < 5; i++) s = (s << 4) | (ranks[i] ?? 0);
  return s;
}

/** Highest straight top-card in a 13-bit rank mask, or -1. Wheel (A-5) returns 3. */
function straightHigh(mask) {
  for (let hi = 12; hi >= 4; hi--) {
    const need = 0b11111 << (hi - 4);
    if ((mask & need) === need) return hi;
  }
  const wheel = (1 << 12) | 0b1111;
  return (mask & wheel) === wheel ? 3 : -1;
}

function topBits(mask, n) {
  const out = [];
  for (let r = 12; r >= 0 && out.length < n; r--) if (mask & (1 << r)) out.push(r);
  return out;
}

function evaluate(cards) {
  const counts = new Array(13).fill(0);
  const suitMask = [0, 0, 0, 0];
  const suitCount = [0, 0, 0, 0];
  let mask = 0;
  for (const c of cards) {
    const r = rankOf(c), s = suitOf(c);
    counts[r]++;
    suitMask[s] |= 1 << r;
    suitCount[s]++;
    mask |= 1 << r;
  }

  let flushSuit = -1;
  for (let s = 0; s < 4; s++) if (suitCount[s] >= 5) flushSuit = s;
  if (flushSuit >= 0) {
    const sh = straightHigh(suitMask[flushSuit]);
    if (sh >= 0) return pack(8, [sh]);
  }

  const quads = [], trips = [], pairs = [];
  for (let r = 12; r >= 0; r--) {
    if (counts[r] === 4) quads.push(r);
    else if (counts[r] === 3) trips.push(r);
    else if (counts[r] === 2) pairs.push(r);
  }

  if (quads.length) {
    const q = quads[0];
    return pack(7, [q, topBits(mask & ~(1 << q), 1)[0]]);
  }
  if (trips.length && (trips.length > 1 || pairs.length)) {
    const t = trips[0];
    const p = trips.length > 1 ? Math.max(trips[1], pairs[0] ?? -1) : pairs[0];
    return pack(6, [t, p]);
  }
  if (flushSuit >= 0) return pack(5, topBits(suitMask[flushSuit], 5));
  const sh = straightHigh(mask);
  if (sh >= 0) return pack(4, [sh]);
  if (trips.length) {
    const t = trips[0];
    return pack(3, [t, ...topBits(mask & ~(1 << t), 2)]);
  }
  if (pairs.length >= 2) {
    const [a, b] = pairs;
    return pack(2, [a, b, topBits(mask & ~(1 << a) & ~(1 << b), 1)[0]]);
  }
  if (pairs.length === 1) {
    const p = pairs[0];
    return pack(1, [p, ...topBits(mask & ~(1 << p), 3)]);
  }
  return pack(0, topBits(mask, 5));
}

const categoryOf = (score) => score >> 20;

function describe(score) {
  const cat = categoryOf(score);
  const r = [16, 12, 8, 4, 0].map((sh) => (score >> sh) & 15);
  switch (cat) {
    case 8: return r[0] === 12 ? 'Royal Flush' : `Straight Flush, ${RANK_NAMES[r[0]]} high`;
    case 7: return `Four of a Kind, ${PLURAL(r[0])}`;
    case 6: return `Full House, ${PLURAL(r[0])} full of ${PLURAL(r[1])}`;
    case 5: return `Flush, ${RANK_NAMES[r[0]]} high`;
    case 4: return `Straight, ${RANK_NAMES[r[0]]} high`;
    case 3: return `Three of a Kind, ${PLURAL(r[0])}`;
    case 2: return `Two Pair, ${PLURAL(r[0])} and ${PLURAL(r[1])}`;
    case 1: return `Pair of ${PLURAL(r[0])}`;
    default: return `High Card, ${RANK_NAMES[r[0]]}`;
  }
}

module.exports = { evaluate, describe, categoryOf, CATEGORY_NAMES, RANKS };
