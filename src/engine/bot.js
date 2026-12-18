/*
 * Component:    PokerMarshie AI agents
 * File:         src/engine/bot.js   (server: /opt/pokermarshie/src/engine/bot.js)
 * Purpose:      Decide an action for an AI seat from what that seat can legally see.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Bots never see other players' hole cards. Pre-flop they use a Chen-formula
 *               hand score adjusted for position, table size and stack depth (push/fold
 *               under 12 big blinds). Post-flop they estimate equity by Monte Carlo
 *               against random hands for each live opponent and compare it with pot odds.
 *               Each bot has a profile (tightness, aggression, bluff rate) so tables mix styles.
 * Dependencies: ./cards.js, ./evaluator.js, node:crypto
 * Change log:   1.0.0 2026-12-18 first version
 * Architecture: Called by tournament.js Table when an AI seat is to act.
 */
'use strict';

const { randomInt } = require('node:crypto');
const { rankOf, suitOf } = require('./cards');
const { evaluate } = require('./evaluator');

const rnd = () => randomInt(1_000_000) / 1_000_000;

const PROFILES = {
  rock:    { label: 'Tight-passive',    tight: 1.25, aggr: 0.35, bluff: 0.02 },
  tag:     { label: 'Tight-aggressive', tight: 1.1,  aggr: 0.75, bluff: 0.08 },
  lag:     { label: 'Loose-aggressive', tight: 0.85, aggr: 0.85, bluff: 0.16 },
  station: { label: 'Calling station',  tight: 0.8,  aggr: 0.2,  bluff: 0.03 },
  maniac:  { label: 'Maniac',           tight: 0.7,  aggr: 0.95, bluff: 0.25 },
};

const BOT_NAMES = [
  'AceBot', 'RiverRat', 'FoldMaster', 'ChipLeader', 'BluffBot', 'NutHunter', 'TiltProof', 'GTO_Gary',
  'PocketRockets', 'SuitedSally', 'CheckRaiser', 'ColdDeck', 'DonkSlayer', 'FishFinder', 'StackShark',
  'BigBlindBen', 'ButtonBella', 'GutshotGus', 'SetMiner', 'TurnTiger', 'FlopFiona', 'AllInAlice',
  'KickerKev', 'MuckMaven', 'OverbetOlly', 'PotOddsPam', 'RunnerRita', 'ShoveSteve', 'ValueVic', 'WheelWendy',
];

function randomProfileKey() {
  const keys = Object.keys(PROFILES);
  return keys[randomInt(keys.length)];
}

/** Chen formula score for two hole cards (roughly -1 .. 20). */
function chen(c1, c2) {
  let r1 = rankOf(c1), r2 = rankOf(c2);
  if (r2 > r1) [r1, r2] = [r2, r1];
  const base = [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 7, 8, 10];
  let s = base[r1];
  if (r1 === r2) return Math.max(5, s * 2);
  if (suitOf(c1) === suitOf(c2)) s += 2;
  const gap = r1 - r2 - 1;
  s -= [0, 1, 2, 4, 5, 5, 5, 5, 5, 5, 5, 5][gap] ?? 5;
  if (gap <= 1 && r1 < 11) s += 1;
  return Math.ceil(s);
}

/** Monte Carlo win probability (ties count half) against `opponents` random hands. */
function equity(hole, board, opponents, iterations = 300) {
  const known = new Set([...hole, ...board]);
  const rest = [];
  for (let c = 0; c < 52; c++) if (!known.has(c)) rest.push(c);
  let score = 0;
  for (let it = 0; it < iterations; it++) {
    // partial Fisher-Yates: draw what we need
    const need = opponents * 2 + (5 - board.length);
    for (let i = 0; i < need; i++) {
      const j = i + randomInt(rest.length - i);
      const t = rest[i]; rest[i] = rest[j]; rest[j] = t;
    }
    let k = 0;
    const fullBoard = board.slice();
    while (fullBoard.length < 5) fullBoard.push(rest[k++]);
    const mine = evaluate([...hole, ...fullBoard]);
    let best = 0, ties = 0, lost = false;
    for (let o = 0; o < opponents; o++) {
      const s = evaluate([rest[k++], rest[k++], ...fullBoard]);
      if (s > mine) { lost = true; break; }
      if (s === mine) ties++;
      best = Math.max(best, s);
    }
    if (!lost) score += ties ? 1 / (ties + 1) : 1;
  }
  return score / iterations;
}

const roundTo = (x, step) => Math.max(step, Math.round(x / step) * step);

/**
 * @param {object} v  view of the acting seat
 *   hole, board, street, pot (incl. current bets), stack, bet, legal (from Hand.legalActions),
 *   bb, opponents (live, excluding self), playersAtTable, position (0 = earliest .. 1 = button),
 *   profile (key of PROFILES), raisesThisStreet
 */
function decide(v) {
  const prof = PROFILES[v.profile] || PROFILES.tag;
  const la = v.legal;
  const potAfterCall = v.pot + la.toCall;
  const potOdds = la.toCall > 0 ? la.toCall / potAfterCall : 0;
  const effBB = (v.stack + v.bet) / v.bb;

  const raiseTo = (to) => {
    if (!la.canRaise) return la.canCheck ? { type: 'check' } : { type: 'call' };
    const amt = Math.max(la.minRaiseTo, Math.min(la.maxRaiseTo, roundTo(to, Math.max(1, v.bb / 2))));
    if (amt >= la.maxRaiseTo * 0.8) return { type: 'allin' };
    return { type: 'raise', amount: amt };
  };
  const passive = () => (la.canCheck ? { type: 'check' } : { type: 'fold' });

  if (v.street === 'preflop') {
    let s = chen(v.hole[0], v.hole[1]);
    // fewer players -> wider ranges; late position -> wider
    const tableAdj = v.playersAtTable <= 2 ? 3 : v.playersAtTable <= 4 ? 1.8 : v.playersAtTable <= 6 ? 0.8 : 0;
    s += tableAdj + v.position * 1.5;
    const openNeed = 8.5 * prof.tight;
    const facingRaise = la.toCall > v.bb;

    // short stack: push or fold
    if (effBB <= 12) {
      const pushNeed = (facingRaise ? 9.5 : 7) * prof.tight - (12 - effBB) * 0.25;
      if (s >= pushNeed || (rnd() < prof.bluff && !facingRaise)) return la.canRaise ? { type: 'allin' } : { type: 'call' };
      return passive();
    }
    if (!facingRaise) {
      if (s >= openNeed + 3 || (s >= openNeed && rnd() < prof.aggr) || rnd() < prof.bluff * 0.5) {
        return raiseTo(v.bb * (2.2 + (v.raisesThisStreet ? 1 : 0)) + la.toCall);
      }
      if (la.canCheck) return { type: 'check' };
      if (s >= openNeed - 1.5 && la.toCall <= v.bb) return { type: 'call' };
      return { type: 'fold' };
    }
    // facing a raise
    const raiseBB = la.toCall / v.bb;
    const need3bet = 11.5 * prof.tight;
    const needCall = (8.5 + Math.min(raiseBB, 15) * 0.25) * prof.tight;
    if (s >= need3bet && rnd() < 0.5 + prof.aggr / 2) return raiseTo(la.currentBet * 3);
    if (s >= needCall || (la.toCall <= v.stack * 0.05 && s >= needCall - 2)) return { type: 'call' };
    return { type: 'fold' };
  }

  // post-flop
  const opp = Math.max(1, v.opponents);
  const eq = equity(v.hole, v.board, Math.min(opp, 5), opp > 3 ? 200 : 300);
  const strong = eq > 0.62 + 0.04 * opp * prof.tight * 0.25;
  const decent = eq > potOdds + 0.05;

  if (la.toCall === 0) {
    if (strong && rnd() < 0.55 + prof.aggr * 0.45) return raiseTo(v.pot * (0.5 + rnd() * 0.4));
    if (eq > 0.5 && rnd() < prof.aggr * 0.5) return raiseTo(v.pot * 0.5);
    if (rnd() < prof.bluff && opp <= 2) return raiseTo(v.pot * 0.6);
    return { type: 'check' };
  }
  if (strong && la.canRaise && rnd() < prof.aggr * 0.7) {
    return raiseTo(la.currentBet * 2.5 + v.pot * 0.3);
  }
  if (decent || (prof.label === 'Calling station' && eq > potOdds * 0.8)) return { type: 'call' };
  if (rnd() < prof.bluff * 0.4 && la.canRaise && opp === 1) return raiseTo(la.currentBet * 2.5);
  return { type: 'fold' };
}

module.exports = { decide, equity, chen, PROFILES, BOT_NAMES, randomProfileKey };
