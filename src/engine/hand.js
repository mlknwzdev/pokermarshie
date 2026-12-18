/*
 * Component:    PokerMarshie engine
 * File:         src/engine/hand.js   (server: /opt/pokermarshie/src/engine/hand.js)
 * Purpose:      Play one No-Limit Texas Hold'em hand: blinds/antes, betting rounds,
 *               board, uncalled-bet refunds, side pots and showdown.
 * Version:      1.2.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Pure state machine, no timers. The table driver calls act() for the
 *               player in `toAct`, and advance() when `awaitingAdvance` is true
 *               (betting round finished: deal next street or go to showdown).
 *               Rules: heads-up button posts SB and acts first pre-flop; a short
 *               all-in raise does not reopen betting for players who already acted,
 *               unless short raises since their last action add up to a full raise;
 *               uncalled bets are returned at the end of each betting round;
 *               odd chips go to the first winner left of the button.
 * Dependencies: ./cards.js, ./evaluator.js
 * Change log:   1.2.0 2026-12-18 internal structured action history `actions` for AI agents (PKG-005a)
 *               1.1.0 2026-12-18 cumulative short all-in raises reopen betting (PKG-002)
 *               1.0.0 2026-12-18 first version
 * Architecture: Owned by Table in tournament.js (one Hand per dealt hand). No I/O.
 */
'use strict';

const { newDeck, shuffle, cardToString } = require('./cards');
const { evaluate, describe } = require('./evaluator');

const STREETS = ['preflop', 'flop', 'turn', 'river'];

class Hand {
  /**
   * @param {object} o
   * @param {{seat:number,id:string,name:string,stack:number}[]} o.players  seated players with chips
   * @param {number} o.buttonSeat  seat of the dealer button (must be one of the players)
   * @param {number} o.sb @param {number} o.bb @param {number} [o.ante]
   * @param {number[]} [o.deck]  pre-ordered deck for tests (top = index 0)
   * @param {function} [o.rng]   rng(n) -> 0..n-1, for shuffling
   */
  constructor({ players, buttonSeat, sb, bb, ante = 0, deck, rng, handNo = 1 }) {
    if (players.length < 2) throw new Error('need at least 2 players');
    this.handNo = handNo;
    this.sbAmount = sb; this.bbAmount = bb; this.ante = ante;
    this.players = players
      .map((p) => ({
        seat: p.seat, id: p.id, name: p.name,
        startStack: p.stack, stack: p.stack,
        hole: [], bet: 0, total: 0, folded: false, allIn: false, acted: false, actedAt: 0,
        won: 0, shown: false, handName: null,
      }))
      .sort((a, b) => a.seat - b.seat);
    this.bySeat = new Map(this.players.map((p) => [p.seat, p]));
    if (!this.bySeat.has(buttonSeat)) throw new Error('button must be on a player');
    this.buttonSeat = buttonSeat;
    this.deck = deck ? deck.slice() : shuffle(newDeck(), rng);
    this.board = [];
    this.street = 'preflop';
    this.currentBet = 0;
    this.minRaise = bb;
    this.toAct = null;          // seat number or null
    this.awaitingAdvance = false;
    this.finished = false;
    this.results = null;        // filled at the end
    this.log = [];
    this.actionSeq = 0;         // increments on every state change (for clients)
    this.lastAction = null;     // {seat, type, amount}
    this.actions = [];          // internal: [{seat, street, type, amount}] (not sent to browsers)
  }

  // ---------- seat helpers ----------
  nextSeat(fromSeat, pred = () => true) {
    const n = this.players.length;
    let idx = this.players.findIndex((p) => p.seat > fromSeat);
    if (idx < 0) idx = 0;
    for (let k = 0; k < n; k++) {
      const p = this.players[(idx + k) % n];
      if (pred(p)) return p;
    }
    return null;
  }
  get live() { return this.players.filter((p) => !p.folded); }
  get canActCount() { return this.players.filter((p) => !p.folded && !p.allIn).length; }
  potTotal() { return this.players.reduce((s, p) => s + p.total, 0); }
  /** Chips already gathered into the middle (excludes this street's bets). */
  potCollected() { return this.players.reduce((s, p) => s + p.total - p.bet, 0); }

  _put(p, amount) {
    const a = Math.min(amount, p.stack);
    p.stack -= a; p.bet += a; p.total += a;
    if (p.stack === 0) p.allIn = true;
    return a;
  }

  // ---------- start ----------
  start() {
    this.log.push(`Hand #${this.handNo}: blinds ${this.sbAmount}/${this.bbAmount}${this.ante ? ` ante ${this.ante}` : ''}`);
    const headsUp = this.players.length === 2;
    if (this.ante > 0) {
      for (const p of this.players) {
        const a = Math.min(this.ante, p.stack);
        p.stack -= a; p.total += a;           // dead money, not part of `bet`
        if (p.stack === 0) p.allIn = true;
        if (a > 0) this.actions.push({ seat: p.seat, street: 'preflop', type: 'ante', amount: a });
      }
    }
    const button = this.bySeat.get(this.buttonSeat);
    const sbP = headsUp ? button : this.nextSeat(button.seat);
    const bbP = this.nextSeat(sbP.seat);
    this.sbSeat = sbP.seat; this.bbSeat = bbP.seat;
    const sbPaid = this._put(sbP, this.sbAmount);
    const bbPaid = this._put(bbP, this.bbAmount);
    this.log.push(`${sbP.name} posts small blind ${sbPaid}`, `${bbP.name} posts big blind ${bbPaid}`);
    this.actions.push({ seat: sbP.seat, street: 'preflop', type: 'sb', amount: sbPaid }, { seat: bbP.seat, street: 'preflop', type: 'bb', amount: bbPaid });
    this.currentBet = this.bbAmount;
    this.minRaise = this.bbAmount;

    // deal two cards each, starting left of the button
    let p = this.nextSeat(button.seat);
    for (let round = 0; round < 2; round++) {
      for (let k = 0; k < this.players.length; k++) {
        p.hole.push(this.deck.shift());
        p = this.nextSeat(p.seat);
      }
    }
    const first = headsUp ? sbP : this.nextSeat(bbP.seat);
    this._setNextToAct(first.seat, true);
    this.actionSeq++;
    return this;
  }

  // ---------- betting ----------
  _needsAct(p) {
    return !p.folded && !p.allIn && (!p.acted || p.bet < this.currentBet);
  }

  /** Find who acts next starting at `seat` (inclusive if `inclusive`). Ends the round if nobody. */
  _setNextToAct(seat, inclusive = false) {
    if (this.live.length === 1) return this._finishByFold();
    const able = this.players.filter((p) => !p.folded && !p.allIn);
    // nobody can bet against anybody: round is over once the lone actor has matched
    const maxOther = able.length === 1
      ? Math.max(0, ...this.players.filter((p) => p !== able[0] && !p.folded).map((p) => p.bet))
      : 0;
    if (able.length === 0 || (able.length === 1 && able[0].bet >= maxOther)) {
      return this._endRound();
    }
    const start = inclusive ? this.bySeat.get(seat) : this.nextSeat(seat);
    const p = this._needsAct(start) ? start : this.nextSeat(start.seat, (x) => this._needsAct(x));
    if (!p) return this._endRound();
    this.toAct = p.seat;
  }

  legalActions(seat) {
    const p = this.bySeat.get(seat);
    if (!p || this.toAct !== seat || this.finished) return null;
    const toCall = Math.min(this.currentBet - p.bet, p.stack);
    const othersCanRespond = this.players.some((x) => x !== p && !x.folded && !x.allIn);
    const maxTo = p.bet + p.stack;
    const minTo = Math.min(this.currentBet + this.minRaise, maxTo);
    // betting is open to a player who has not acted, or when the bet has risen by at least a
    // full raise since they last acted (one full raise, or several short all-ins together)
    const reopened = !p.acted || this.currentBet - p.actedAt >= this.minRaise;
    const canRaise = reopened && p.stack > toCall && othersCanRespond && maxTo > this.currentBet;
    return {
      canFold: true,
      canCheck: toCall === 0,
      toCall,
      canRaise,
      minRaiseTo: canRaise ? minTo : null,
      maxRaiseTo: canRaise ? maxTo : null,
      isBet: this.currentBet === 0,
      currentBet: this.currentBet,
      pot: this.potTotal(),
    };
  }

  /** @param {{type:'fold'|'check'|'call'|'bet'|'raise'|'allin', amount?:number}} action  amount = raise TO */
  act(seat, action) {
    if (this.finished || this.awaitingAdvance) throw new Error('no action expected');
    if (seat !== this.toAct) throw new Error('not your turn');
    const p = this.bySeat.get(seat);
    const la = this.legalActions(seat);
    let type = action.type;
    if (type === 'bet') type = 'raise';
    if (type === 'allin') type = la.canRaise ? 'raise' : 'call';
    if (type === 'check' && !la.canCheck) throw new Error('cannot check');
    if (type === 'call' && la.toCall === 0) type = 'check';

    if (type === 'fold') {
      p.folded = true;
      this.log.push(`${p.name} folds`);
    } else if (type === 'check') {
      this.log.push(`${p.name} checks`);
    } else if (type === 'call') {
      const paid = this._put(p, la.toCall);
      this.log.push(`${p.name} calls ${paid}${p.allIn ? ' and is all-in' : ''}`);
    } else if (type === 'raise') {
      if (!la.canRaise) throw new Error('cannot raise');
      let to = action.type === 'allin' ? la.maxRaiseTo : Math.floor(Number(action.amount));
      if (!Number.isFinite(to)) throw new Error('bad amount');
      to = Math.max(la.minRaiseTo, Math.min(to, la.maxRaiseTo));
      const raiseSize = to - this.currentBet;
      const wasBet = this.currentBet === 0;
      this._put(p, to - p.bet);
      if (raiseSize >= this.minRaise) {
        this.minRaise = raiseSize;
        for (const x of this.players) if (x !== p) x.acted = false;   // full raise reopens action
      }
      this.currentBet = to;
      this.log.push(`${p.name} ${wasBet ? 'bets' : 'raises to'} ${to}${p.allIn ? ' and is all-in' : ''}`);
    } else {
      throw new Error(`unknown action ${type}`);
    }
    p.acted = true;
    p.actedAt = this.currentBet;
    this.lastAction = { seat, type: p.allIn && (type === 'raise' || type === 'call') ? 'allin' : type, amount: p.bet };
    this.actions.push({ seat, street: this.street, type: this.lastAction.type, amount: p.bet });
    this.toAct = null;
    this.actionSeq++;
    this._setNextToAct(seat);
    return this;
  }

  /** Return the part of the top bet nobody matched this round. */
  _refundUncalled() {
    const sorted = this.players.slice().sort((a, b) => b.bet - a.bet);
    const top = sorted[0], second = sorted[1];
    const diff = top.bet - (second ? second.bet : 0);
    if (diff > 0) {
      top.bet -= diff; top.total -= diff; top.stack += diff;
      if (top.stack > 0) top.allIn = false;
      this.log.push(`Uncalled bet (${diff}) returned to ${top.name}`);
    }
  }

  _endRound() {
    this._refundUncalled();
    this.toAct = null;
    if (this.live.length === 1) return this._finishByFold(true);
    this.awaitingAdvance = true;
  }

  /** True when the remaining streets will be dealt with no more betting (all-in run-out). */
  get isRunout() {
    return this.awaitingAdvance && this.players.filter((p) => !p.folded && !p.allIn).length <= 1;
  }

  /** Deal the next street, or run the showdown after the river. */
  advance() {
    if (!this.awaitingAdvance) throw new Error('nothing to advance');
    this.awaitingAdvance = false;
    for (const p of this.players) { p.bet = 0; p.acted = false; p.actedAt = 0; }
    this.currentBet = 0;
    this.minRaise = this.bbAmount;
    this.lastAction = null;
    const i = STREETS.indexOf(this.street);
    if (i === 3) return this._showdown();
    this.street = STREETS[i + 1];
    this.deck.shift(); // burn
    const n = this.street === 'flop' ? 3 : 1;
    for (let k = 0; k < n; k++) this.board.push(this.deck.shift());
    this.log.push(`*** ${this.street.toUpperCase()} *** [${this.board.map(cardToString).join(' ')}]`);
    this.actionSeq++;
    this._setNextToAct(this.buttonSeat);
    return this;
  }

  _finishByFold(alreadyRefunded = false) {
    if (!alreadyRefunded) this._refundUncalled();
    const w = this.live[0];
    const amount = this.potTotal();
    w.stack += amount; w.won = amount;
    this.log.push(`${w.name} wins ${amount} (no showdown)`);
    this.toAct = null; this.awaitingAdvance = false;
    this.results = { showdown: false, pots: [{ amount, winners: [w.seat], eligible: [w.seat] }] };
    this.finished = true;
    this.actionSeq++;
  }

  /** Main pot + side pots from each player's total contribution. Folded chips stay in, folded players can't win. */
  buildPots() {
    const levels = [...new Set(this.players.filter((p) => !p.folded).map((p) => p.total))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const level of levels) {
      let amount = 0;
      for (const p of this.players) amount += Math.max(0, Math.min(p.total, level) - prev);
      const eligible = this.players.filter((p) => !p.folded && p.total >= level).map((p) => p.seat);
      if (amount > 0) {
        const last = pots[pots.length - 1];
        if (last && last.eligible.join() === eligible.join()) last.amount += amount;
        else pots.push({ amount, eligible });
      }
      prev = level;
    }
    // chips from folded players above the highest live level (cannot happen after refunds, kept for safety)
    let extra = 0;
    for (const p of this.players) extra += Math.max(0, p.total - prev);
    if (extra > 0 && pots.length) pots[pots.length - 1].amount += extra;
    return pots;
  }

  _showdown() {
    this.street = 'showdown';
    const scores = new Map();
    for (const p of this.live) {
      const s = evaluate([...p.hole, ...this.board]);
      scores.set(p.seat, s);
      p.shown = true;
      p.handName = describe(s);
      this.log.push(`${p.name} shows [${p.hole.map(cardToString).join(' ')}] (${p.handName})`);
    }
    const pots = this.buildPots();
    // order for odd chips: clockwise starting left of the button
    const order = [];
    let q = this.nextSeat(this.buttonSeat);
    for (let k = 0; k < this.players.length; k++) { order.push(q.seat); q = this.nextSeat(q.seat); }
    pots.forEach((pot, i) => {
      let best = -1;
      for (const s of pot.eligible) best = Math.max(best, scores.get(s));
      const winners = pot.eligible.filter((s) => scores.get(s) === best)
        .sort((a, b) => order.indexOf(a) - order.indexOf(b));
      const share = Math.floor(pot.amount / winners.length);
      let rem = pot.amount - share * winners.length;
      for (const s of winners) {
        const p = this.bySeat.get(s);
        const amt = share + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        p.stack += amt; p.won += amt;
        this.log.push(`${p.name} wins ${amt} from ${pots.length > 1 ? (i === 0 ? 'the main pot' : `side pot ${i}`) : 'the pot'}`);
      }
      pot.winners = winners;
      pot.handName = this.bySeat.get(winners[0]).handName;
    });
    this.results = { showdown: true, pots };
    this.finished = true;
    this.toAct = null;
    this.actionSeq++;
  }
}

module.exports = { Hand, STREETS };
