/*
 * Component:    PokerMarshie Sit & Go
 * File:         src/engine/tournament.js   (server: /opt/pokermarshie/src/engine/tournament.js)
 * Purpose:      Sit & Go tournaments: registration with a start timer, AI fill of empty
 *               seats, random seating, blind levels, turn timers, eliminations, table
 *               balancing, final-table merge and finishing places.
 * Version:      1.3.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Formats follow PokerStars Sit & Go: Heads-Up (2), 6-Max (6), 9-Max (9)
 *               and 18 players on two 9-seat tables that are balanced as players bust
 *               and merge into one final table at 9 left.
 *               All timing goes through an injected clock so tests can run whole
 *               tournaments in virtual time.
 *               Play chips only: there is no buy-in, wallet or real-money prize.
 * Dependencies: node:events, node:crypto, ./hand.js, ./bot.js, ./cards.js
 * Change log:   1.3.0 2026-12-18 (review: switching off is always allowed; lines between hands kept) autopilot for a player's own seat (PKG-005b): shared model-turn routine,
 *               autopilot epoch in the stale check, owner presence, daily quotas, AI badge; unused when off
 *               1.2.0 2026-12-18 (review fixes: in-flight call cancelled on close; labels include presence;
 *               applied answers counted; presence per tournament) AI agent seats (PKG-005a): model decisions with settle-once inside the game
 *               guard, stale check, think-time masking, presence gate, live labels; unused when off
 *               1.1.0 2026-12-18 cancel() for drain; fault isolation also on the request path (L-a) (PKG-002)
 *               (review L3: fail() only from registering/running; a failed registering game is replaced)
 *               1.0.2 2026-12-18 fault isolation at timer boundaries: an error ends that game only (review N4)
 *               1.0.1 2026-12-18 review fixes: bot fallback only when the action was refused (L2),
 *               deterministic tie rule for same-hand busts (L3)
 *               1.0.0 2026-12-18 first version
 * Architecture: Created and owned by lobby.js; drives Hand (hand.js) and bot.js;
 *               emits 'update' events that server.js pushes to browsers.
 */
'use strict';

const { EventEmitter } = require('node:events');
const { randomInt, randomUUID } = require('node:crypto');
const { Hand } = require('./hand');
const bot = require('./bot');
const { cardToString } = require('./cards');

const FORMATS = {
  hu:   { key: 'hu',   label: 'Heads-Up',    maxPlayers: 2,  seatsPerTable: 2, payouts: [100] },
  six:  { key: 'six',  label: '6-Max',       maxPlayers: 6,  seatsPerTable: 6, payouts: [65, 35] },
  nine: { key: 'nine', label: '9-Max',       maxPlayers: 9,  seatsPerTable: 9, payouts: [50, 30, 20] },
  e18:  { key: 'e18',  label: '18 Players',  maxPlayers: 18, seatsPerTable: 9, payouts: [40, 30, 20, 10] },
};

// Turbo structure similar to PokerStars Sit & Go (1,500 starting chips).
const BLINDS = [
  [10, 20, 0], [15, 30, 0], [25, 50, 0], [50, 100, 0], [75, 150, 0], [100, 200, 0],
  [100, 200, 25], [200, 400, 25], [300, 600, 50], [400, 800, 50], [600, 1200, 75],
  [1000, 2000, 100], [1500, 3000, 150], [2000, 4000, 200], [3000, 6000, 300],
  [4000, 8000, 400], [6000, 12000, 600], [10000, 20000, 1000],
];

const DEFAULTS = {
  startingStack: 1500,
  levelMs: 180_000,          // 3-minute levels
  actionMs: 20_000,          // human turn timer
  sittingOutMs: 1_500,       // auto-act delay for a human who has timed out twice
  botThinkMs: [700, 2200],
  streetDelayMs: 900,
  runoutDelayMs: 1_400,
  showdownPauseMs: 4_000,
  foldPauseMs: 1_600,
};

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
};

function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

class Table {
  constructor(tournament, no, maxSeats) {
    this.t = tournament;
    this.id = `${tournament.id}-t${no}`;
    this.no = no;
    this.maxSeats = maxSeats;
    this.seats = new Array(maxSeats).fill(null);   // player objects
    this.buttonSeat = -1;
    this.hand = null;
    this.handCount = 0;
    this.phase = 'idle';      // idle | hand | waiting (for merge/balance) | closed
    this.timer = null;
    this.turnEndsAt = null;
    this.turnMs = null;
    this.log = [];            // last hand logs for the UI
    this.lastResults = null;
  }

  get players() { return this.seats.filter(Boolean); }
  get clock() { return this.t.clock; }
  emptySeats() { return this.seats.map((p, i) => (p ? -1 : i)).filter((i) => i >= 0); }

  seat(player, seatNo) {
    if (this.seats[seatNo]) throw new Error('seat taken');
    this.seats[seatNo] = player;
    player.tableId = this.id; player.seat = seatNo;
  }
  unseat(player) {
    if (this.seats[player.seat] === player) this.seats[player.seat] = null;
  }

  _clearTimer() { if (this.timer) { this.clock.clearTimeout(this.timer); this.timer = null; } this.turnEndsAt = null; }
  _later(ms, fn) {
    this._clearTimer();
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      try { fn(); } catch (err) { this.t.fail(err); }   // one broken game must not take the server down
    }, ms);
  }

  canStart() { return this.phase === 'idle' && this.players.filter((p) => p.stack > 0).length >= 2; }

  startHand() {
    const live = this.players.filter((p) => p.stack > 0);
    if (live.length < 2) { this.phase = 'idle'; return; }
    // moving button: next occupied seat after the last button
    const seatsLive = live.map((p) => p.seat).sort((a, b) => a - b);
    if (this.buttonSeat < 0) this.buttonSeat = seatsLive[randomInt(seatsLive.length)];
    else this.buttonSeat = seatsLive.find((s) => s > this.buttonSeat) ?? seatsLive[0];
    const [sb, bb, ante] = this.t.blinds;
    this.handCount++;
    this.t.handCounter++;
    this.hand = new Hand({
      players: live.map((p) => ({ seat: p.seat, id: p.id, name: p.name, stack: p.stack })),
      buttonSeat: this.buttonSeat, sb, bb, ante, handNo: this.t.handCounter,
    }).start();
    this.raisesThisStreet = 0;
    if (this.pendingLog) { this.hand.log.unshift(...this.pendingLog); this.pendingLog = null; }
    this.phase = 'hand';
    this.lastResults = null;
    this._afterChange();
  }

  /** Called after any change in the hand: schedule the next step. */
  _afterChange() {
    const h = this.hand;
    this._syncStacks();
    this.t.emit('update', { tournamentId: this.t.id, tableId: this.id });
    if (h.finished) {
      const pause = h.results.showdown ? this.t.opts.showdownPauseMs : this.t.opts.foldPauseMs;
      this.lastResults = h.results;
      this._later(pause, () => this._endHand());
      return;
    }
    if (h.awaitingAdvance) {
      const d = h.isRunout ? this.t.opts.runoutDelayMs : this.t.opts.streetDelayMs;
      this._later(d, () => { this.raisesThisStreet = 0; h.advance(); this._afterChange(); });
      return;
    }
    const p = this.seats[h.toAct];
    if (p.isBot) {
      if (this.t.agents && this._agentTurn(p)) return;   // only when AI_AGENT_MODE=on
      const [a, b] = this.t.opts.botThinkMs;
      this._later(a + randomInt(Math.max(1, b - a)), () => this._botAct(p));
    } else {
      if (p.autopilot && this.t.agents && this._autopilotTurn(p)) return;   // only when AI_AUTOPILOT=on
      const ms = p.sittingOut ? this.t.opts.sittingOutMs : this.t.opts.actionMs;
      this._later(ms, () => this._timeout(p));
      this.turnEndsAt = this.clock.now() + ms;
      this.turnMs = ms;
    }
  }

  // ---------- AI agent seats (PKG-005a) ----------
  /** Start a model decision for bot `p`. Returns false when the built-in strategy must play. */
  _agentTurn(p) {
    const t = this.t, h = this.hand;
    if (!t.agentTier || !t.humanPresent()) return false;
    const call = t.agents.begin({ gameId: t.id, tier: t.agentTier, hand: h, seat: p.seat, info: t.agentInfo() });
    if (!call) return false;
    this._runModelTurn(p, call);
    return true;
  }

  /**
   * Autopilot turn for a human seat (PKG-005b). Returns false when the human turn timer must run
   * instead (owner gone or daily quota used: autopilot switches off).
   */
  _autopilotTurn(p) {
    const t = this.t, h = this.hand;
    // returning false lets _afterChange start the normal human turn timer
    if (!t.presence(p.id, t.id)) { t._endAutopilot(p, 'you left the table', { noReschedule: true }); return false; }
    if (!t.autopilotQuota.take(p)) { t._endAutopilot(p, 'the daily autopilot limit is used up', { noReschedule: true }); return false; }
    const call = t.agents.begin({ gameId: t.id, tier: p.autopilot.tier, hand: h, seat: p.seat, info: t.agentInfo() });
    if (call) { this._runModelTurn(p, call); return true; }
    // Claude paused (breaker, stop file, budget): the built-in strategy plays this decision
    const [a, b] = t.opts.botThinkMs;
    const ctx = { hand: h, seq: h.actionSeq, seat: p.seat, pid: p.id, epoch: p.autopilotEpoch || 0 };
    this._later(a + randomInt(Math.max(1, b - a)), () => { if (this._agentFresh(ctx)) this._botAct(p); });
    return true;
  }

  /** Shared model decision with settle-once, used by AI seats and by autopilot seats. */
  _runModelTurn(p, call) {
    const t = this.t, h = this.hand;
    this._pendingCall = call;
    const ctx = { hand: h, seq: h.actionSeq, seat: p.seat, pid: p.id, epoch: p.autopilotEpoch || 0 };
    const [a, b] = t.opts.botThinkMs;
    const think = a + randomInt(Math.max(1, b - a));
    const startedAt = this.clock.now();
    let settled = false;
    const settle = (fn) => { if (settled) return; settled = true; if (this._pendingCall === call) this._pendingCall = null; fn(); };
    // fallback a little before the request deadline, at a random point (no fixed timing tell)
    const fallbackAt = Math.max(think, t.agentTimeoutMs - 500 - randomInt(500));
    this._later(fallbackAt, () => settle(() => {
      call.cancel();
      if (!this._agentFresh(ctx)) return;   // the turn moved on or the autopilot changed
      t.agents.stats.fallbacks++; this._botAct(p);
    }));
    call.result.then((res) => t._guard(() => {
      if (settled) return;
      if (!this._agentFresh(ctx)) { settled = true; return; }
      const act = () => {
        if (!this._agentFresh(ctx)) return;
        if (res.answer) { t.agents.stats.applied = (t.agents.stats.applied || 0) + 1; this._applyAgent(p, res.answer); }
        else { t.agents.stats.fallbacks++; this._botAct(p); }
      };
      const wait = think - (this.clock.now() - startedAt);
      if (wait > 0) this._later(wait, () => settle(act));   // replaces the fallback timer
      else { this._clearTimer(); settle(act); }
    }));
  }

  /** Cancel a model request in flight for this player's seat (its cost stays charged). */
  _cancelPendingFor(p) {
    const h = this.hand;
    if (this._pendingCall && h && h.toAct === p.seat) { this._pendingCall.cancel(); this._pendingCall = null; }
  }

  /** The autopilot changed while this table may be waiting on it: cancel and reschedule the turn. */
  _autopilotChanged(p) {
    const h = this.hand;
    if (!h || h.finished || h.awaitingAdvance || h.toAct !== p.seat) return;
    if (this._pendingCall) { this._pendingCall.cancel(); this._pendingCall = null; }
    this._clearTimer();
    this._afterChange();   // human timer starts fresh, or the autopilot takes the turn
  }

  _agentFresh(ctx) {
    const h = this.hand;
    return h === ctx.hand && h.actionSeq === ctx.seq && h.toAct === ctx.seat && !h.awaitingAdvance && !h.finished
      && this.t.state === 'running' && !!this.seats[ctx.seat] && this.seats[ctx.seat].id === ctx.pid
      && (this.seats[ctx.seat].autopilotEpoch || 0) === ctx.epoch;
  }

  /** Apply a model's answer with the same legality rules as a human; correct illegal answers. */
  _applyAgent(p, ans) {
    const h = this.hand;
    const la = h.legalActions(p.seat);
    let action = { type: ans.action };
    if (ans.action === 'raise') {
      if (la.canRaise && Number.isSafeInteger(ans.amount)) action.amount = ans.amount;
      else action = { type: la.toCall > 0 ? 'call' : 'check' };
    } else if (ans.action === 'allin' && !la.canRaise) {
      action = { type: la.toCall > 0 ? 'call' : 'check' };
    } else if (ans.action === 'check' && !la.canCheck) {
      action = { type: 'fold' };
    }
    if (action.type !== ans.action) this.t.agents.stats.corrected++;
    try {
      this._apply(p, action);
    } catch (e) {
      if (!e.actionRefused) throw e;
      this.t.agents.stats.corrected++;
      this._apply(p, { type: la.canCheck ? 'check' : 'fold' });
    }
  }

  _syncStacks() {
    for (const hp of this.hand.players) {
      const p = this.seats[hp.seat];
      if (p && p.id === hp.id) p.stack = hp.stack;
    }
  }

  _apply(p, action) {
    const h = this.hand;
    const before = h.currentBet;
    try {
      h.act(p.seat, action);
    } catch (e) {
      e.actionRefused = true;   // the engine refused; nothing changed
      throw e;
    }
    if (h.currentBet > before) this.raisesThisStreet++;
    this._afterChange();
  }

  _botAct(p) {
    const h = this.hand;
    if (!h || h.finished || h.toAct !== p.seat) return;
    const hp = h.bySeat.get(p.seat);
    const legal = h.legalActions(p.seat);
    const order = [];
    let q = h.nextSeat(h.buttonSeat);
    for (let k = 0; k < h.players.length; k++) { order.push(q.seat); q = h.nextSeat(q.seat); }
    const pos = order.length > 1 ? order.indexOf(p.seat) / (order.length - 1) : 1;
    let action;
    try {
      action = bot.decide({
        hole: hp.hole, board: h.board, street: h.street, pot: h.potTotal(), stack: hp.stack, bet: hp.bet,
        legal, bb: h.bbAmount, opponents: h.live.length - 1, playersAtTable: h.players.length,
        position: pos, profile: p.profile, raisesThisStreet: this.raisesThisStreet,
      });
    } catch (e) {
      action = { type: legal.canCheck ? 'check' : 'fold' };
    }
    try {
      this._apply(p, action);
    } catch (e) {
      if (!e.actionRefused) throw e;           // a real fault: let the caller see it
      this._apply(p, { type: legal.canCheck ? 'check' : 'fold' });
    }
  }

  _timeout(p) {
    const h = this.hand;
    if (!h || h.finished || h.toAct !== p.seat) return;
    p.timeouts = (p.timeouts || 0) + 1;
    if (p.timeouts >= 2) p.sittingOut = true;
    const la = h.legalActions(p.seat);
    this._apply(p, { type: la.canCheck ? 'check' : 'fold' });
  }

  /** Human action from the API. Returns an error string or null. */
  humanAct(playerId, action) {
    const h = this.hand;
    if (!h || h.finished || h.awaitingAdvance) return 'No action is expected right now';
    const p = this.seats[h.toAct];
    if (!p || p.id !== playerId) return 'It is not your turn';
    const hadAutopilot = !!p.autopilot;
    if (hadAutopilot) this.t._endAutopilot(p, null, { quiet: true, noReschedule: true });   // acting yourself takes over
    try {
      this._apply(p, action);
    } catch (e) {
      if (e.actionRefused) {
        if (hadAutopilot) { this._clearTimer(); this._afterChange(); }   // the human turn timer takes over
        return e.message;
      }
      this.t.fail(e);   // a fault after the action was accepted: end this game cleanly, never leave it hanging
      return 'This game stopped because of an error on the server.';
    }
    p.timeouts = 0; p.sittingOut = false;
    return null;
  }

  _endHand() {
    const h = this.hand;
    this._syncStacks();
    this.log = h.log.slice(-40);
    this.hand = null;
    this.phase = 'idle';
    this.t._onHandEnd(this, h);
  }

  close() {
    this._clearTimer();
    if (this._pendingCall) { this._pendingCall.cancel(); this._pendingCall = null; }   // free the slot now (its cost stays charged)
    this.phase = 'closed'; this.hand = null;
  }

  /** What a given viewer may see. Hole cards: own always, others only when shown at showdown. */
  view(viewerId) {
    const h = this.hand;
    const seats = this.seats.map((p, i) => {
      if (!p) return { seat: i, empty: true };
      const hp = h && h.bySeat.get(i);
      const inHand = !!(hp && hp.id === p.id);
      const showCards = inHand && (p.id === viewerId || hp.shown);
      return {
        seat: i, name: p.name, isBot: p.isBot, profile: p.isBot ? bot.PROFILES[p.profile].label : null,
        stack: p.stack, isYou: p.id === viewerId, sittingOut: !!p.sittingOut,
        inHand, bet: inHand ? hp.bet : 0, folded: inHand ? hp.folded : false, allIn: inHand ? hp.allIn : false,
        cards: inHand ? (showCards ? hp.hole.map(cardToString) : hp.folded ? [] : ['??', '??']) : [],
        handName: inHand && hp.shown ? hp.handName : null,
        won: inHand ? hp.won : 0,
        isButton: i === (h ? h.buttonSeat : this.buttonSeat),
        isSB: !!h && i === h.sbSeat, isBB: !!h && i === h.bbSeat,
        lastAction: h && h.lastAction && h.lastAction.seat === i ? h.lastAction.type : null,
        ...(p.autopilot ? { autopilot: this.t.agents && this.t.agents.pausedReason(this.t.id, p.autopilot.tier)
          ? 'built-in, Claude paused' : (p.autopilot.tier === 'sonnet' ? 'Claude Sonnet' : 'Claude Haiku') } : {}),
        ...(p.isBot && this.t.agentTier && this.t.agents ? { aiLabel: this.t.agents.labelFor(this.t.agentTier, this.t.id, this.t.humanPresent()) } : {}),
      };
    });
    const mine = this.players.find((p) => p.id === viewerId);
    const legal = h && mine && h.toAct === mine.seat && !h.awaitingAdvance ? h.legalActions(mine.seat) : null;
    return {
      tableId: this.id, tableNo: this.no, tournamentId: this.t.id, maxSeats: this.maxSeats, phase: this.phase,
      seats, board: h ? h.board.map(cardToString) : [], street: h ? h.street : null,
      pot: h ? h.potTotal() : 0, potCollected: h ? h.potCollected() : 0,
      toAct: h ? h.toAct : null, turnEndsAt: this.turnEndsAt, turnMs: this.turnMs, serverNow: this.clock.now(),
      handNo: h ? h.handNo : null, yourSeat: mine ? mine.seat : null, legal,
      results: h && h.results ? h.results.pots.map((pt) => ({ amount: pt.amount, winners: pt.winners, handName: pt.handName || null })) : null,
      log: h ? h.log.slice(-40) : this.log, bb: h ? h.bbAmount : this.t.blinds[1],
    };
  }
}

class Tournament extends EventEmitter {
  constructor({ format, name, startsInMs, clock = realClock, opts = {}, botOnlyAllowed = () => true,
    agents = null, agentTier = null, agentTimeoutMs = 6000, presence = () => false, autopilotQuota = null }) {
    super();
    this.f = FORMATS[format];
    if (!this.f) throw new Error(`unknown format ${format}`);
    this.id = randomUUID().slice(0, 8);
    this.name = name;
    this.clock = clock;
    this.opts = { ...DEFAULTS, ...opts };
    this.state = 'registering';
    this.registrationMs = startsInMs;
    this.startsAt = clock.now() + startsInMs;
    this.players = [];         // all entrants (humans + bots)
    this.tables = [];
    this.level = 0;
    this.levelEndsAt = null;
    this.handCounter = 0;
    this.finishedAt = null;
    this.places = [];          // {place, id, name, isBot}
    this.botOnlyAllowed = botOnlyAllowed;
    // AI agent seats (PKG-005a): all unset when AI_AGENT_MODE=off
    if (agents) { this.agents = agents; this.agentTier = agentTier; this.agentTimeoutMs = agentTimeoutMs; this.presence = presence; }
    if (agents && autopilotQuota) this.autopilotQuota = autopilotQuota;   // only when AI_AUTOPILOT=on
    this._startTimer = clock.setTimeout(() => this._guard(() => this._onTimer()), startsInMs);
    this._levelTimer = null;
  }

  /** A human is present: still in, not sitting out, and their browser is connected (design 7). */
  humanPresent() {
    return this.players.some((p) => !p.isBot && p.place == null && !p.sittingOut && !p.autopilot && this.presence(p.id, this.id));
  }

  agentInfo() {
    return { entrants: this.f.maxPlayers, playersLeft: this.remaining.length, payouts: this.f.payouts, level: this.level + 1 };
  }

  _guard(fn) { try { fn(); } catch (err) { this.fail(err); } }

  get blinds() { return BLINDS[Math.min(this.level, BLINDS.length - 1)]; }
  get humans() { return this.players.filter((p) => !p.isBot); }
  get remaining() { return this.players.filter((p) => p.place == null); }

  register(user) {
    if (this.state !== 'registering') return 'Registration is closed';
    if (this.players.some((p) => p.id === user.id)) return 'Already registered';
    if (this.players.length >= this.f.maxPlayers) return 'Tournament is full';
    this.players.push({ id: user.id, name: user.name, isBot: false, stack: this.opts.startingStack, place: null });
    this.emit('update', { tournamentId: this.id });
    return null;
  }

  unregister(userId) {
    if (this.state !== 'registering') return 'Tournament already started';
    const before = this.players.length;
    this.players = this.players.filter((p) => p.id !== userId);
    if (this.players.length === before) return 'Not registered';
    this.emit('update', { tournamentId: this.id });
    return null;
  }

  _onTimer() {
    this._startTimer = null;
    if (this.humans.length === 0 && !this.botOnlyAllowed(this)) {
      // nobody took a seat and the server is not running more bot-only games: restart the countdown
      this.startsAt = this.clock.now() + this.registrationMs;
      this._startTimer = this.clock.setTimeout(() => this._guard(() => this._onTimer()), this.registrationMs);
      this.emit('update', { tournamentId: this.id });
      return;
    }
    this.start();
  }

  start() {
    if (this.state !== 'registering') return;
    if (this._startTimer) { this.clock.clearTimeout(this._startTimer); this._startTimer = null; }
    // fill every empty seat with an AI agent
    const used = new Set(this.players.map((p) => p.name));
    const names = shuffled(bot.BOT_NAMES).filter((n) => !used.has(n));
    while (this.players.length < this.f.maxPlayers) {
      const name = names.shift() || `Bot${this.players.length + 1}`;
      this.players.push({ id: `bot-${this.id}-${this.players.length}`, name, isBot: true, profile: bot.randomProfileKey(), stack: this.opts.startingStack, place: null });
    }
    this.state = 'running';
    this.startedAt = this.clock.now();
    const tableCount = Math.ceil(this.f.maxPlayers / this.f.seatsPerTable);
    for (let i = 0; i < tableCount; i++) this.tables.push(new Table(this, i + 1, this.f.seatsPerTable));
    // random seating, spread evenly over the tables
    shuffled(this.players).forEach((p, i) => {
      const t = this.tables[i % tableCount];
      const free = t.emptySeats();
      t.seat(p, free[randomInt(free.length)]);
    });
    this._scheduleLevel();
    this.emit('started', this);
    this.emit('update', { tournamentId: this.id });
    for (const t of this.tables) t.startHand();
  }

  _scheduleLevel() {
    this.levelEndsAt = this.clock.now() + this.opts.levelMs;
    this._levelTimer = this.clock.setTimeout(() => this._guard(() => {
      this.level++;
      this._scheduleLevel();
      this.emit('update', { tournamentId: this.id });
    }), this.opts.levelMs);
  }

  tableOf(playerId) {
    return this.tables.find((t) => t.phase !== 'closed' && t.players.some((p) => p.id === playerId)) || null;
  }

  // ---------- autopilot (PKG-005b) ----------
  /** Switch autopilot for a player's own seat. tier: 'haiku' | 'sonnet' | 'off'. Returns an error or null. */
  setAutopilot(playerId, tier, { clientKey = null } = {}) {
    if (!this.autopilotQuota) return 'Autopilot is not available in this game';
    if (!['haiku', 'sonnet', 'off'].includes(tier)) return 'Unknown autopilot setting';
    if (this.state !== 'running') return 'This game is not running';
    const p = this.players.find((x) => x.id === playerId && !x.isBot);
    if (!p || p.place != null) return 'You are not playing in this game';
    const now = this.clock.now();
    if (tier === 'off') {                       // always allowed: it can only reduce spend
      if (!p.autopilot) return null;
      p.autopilotChangedAt = now;
      this._endAutopilot(p, null);
      return null;
    }
    if (p.autopilotChangedAt && now - p.autopilotChangedAt < 30_000) return 'You can switch autopilot on once every 30 seconds';
    if (tier === 'sonnet' && this.agentTier !== 'sonnet') return 'Claude Sonnet autopilot is only available at Pro tables';
    if (p.sittingOut) return 'Press "I\'m back" first';
    if (!this.presence(p.id, this.id)) return 'Open the table to use autopilot';
    if (!this.autopilotQuota.available(p, clientKey)) return 'Your autopilot limit for today is used up';
    p.autopilotChangedAt = now;
    p.autopilot = { tier, clientKey };
    p.autopilotEpoch = (p.autopilotEpoch || 0) + 1;
    this._autopilotLog(p, `${p.name} switched autopilot on (${tier === 'sonnet' ? 'Claude Sonnet' : 'Claude Haiku'})`);
    const table = this.tables.find((tb) => tb.id === p.tableId);
    if (table) table._autopilotChanged(p);
    this.emit('update', { tournamentId: this.id, tableId: p.tableId });
    return null;
  }

  _endAutopilot(p, reason, { quiet = false, noReschedule = false } = {}) {
    if (!p.autopilot) return;
    p.autopilot = null;
    p.autopilotEpoch = (p.autopilotEpoch || 0) + 1;
    if (!quiet) this._autopilotLog(p, `${p.name}'s autopilot is off${reason ? ` (${reason})` : ''}`);
    const table = this.tables.find((tb) => tb.id === p.tableId);
    if (table) {
      if (noReschedule) table._cancelPendingFor(p); else table._autopilotChanged(p);
    }
    this.emit('update', { tournamentId: this.id, tableId: p.tableId });
  }

  _autopilotLog(p, line) {
    const table = this.tables.find((tb) => tb.id === p.tableId);
    if (!table) return;
    if (table.hand) table.hand.log.push(line);
    else (table.pendingLog || (table.pendingLog = [])).push(line);   // shown at the start of the next hand
  }

  sitIn(playerId) {
    if (this.state !== 'running') return 'This game is not running';
    const p = this.players.find((x) => x.id === playerId);
    if (!p) return 'Not in this tournament';
    p.sittingOut = false; p.timeouts = 0;
    this.emit('update', { tournamentId: this.id, tableId: p.tableId });
    return null;
  }

  _onHandEnd(table, hand) {
    // eliminations: bigger stack at the start of the hand finishes higher; on equal stacks,
    // the player closer to the button's left (the earlier position in the hand) finishes lower
    const order = [];
    let q = hand.nextSeat(hand.buttonSeat);
    for (let k = 0; k < hand.players.length; k++) { order.push(q.seat); q = hand.nextSeat(q.seat); }
    const busted = table.players.filter((p) => p.stack === 0)
      .map((p) => ({ p, start: hand.bySeat.get(p.seat)?.startStack ?? 0, pos: order.indexOf(p.seat) }))
      .sort((a, b) => a.start - b.start || a.pos - b.pos);
    for (const { p } of busted) {
      p.place = this.remaining.length;
      table.unseat(p);
      this.places.push({ place: p.place, id: p.id, name: p.name, isBot: p.isBot });
      this.emit('busted', { tournament: this, player: p });
    }

    if (this.remaining.length <= 1) return this._finish();

    const open = this.tables.filter((t) => t.phase !== 'closed');
    const total = this.remaining.length;
    const tablesNeeded = Math.ceil(total / this.f.seatsPerTable);

    if (open.length > tablesNeeded) {
      // break tables: wait until every open table is between hands, then redistribute
      table.phase = 'waiting';
      if (open.every((t) => t.phase === 'waiting' || t.phase === 'idle' && !t.hand)) this._breakTables(open, tablesNeeded);
      this.emit('update', { tournamentId: this.id });
      return;
    }

    if (open.length > 1) this._balanceFrom(table, open);
    this.emit('update', { tournamentId: this.id });
    for (const t of open) if (t.canStart()) t.startHand();
  }

  /** Move players away from `table` (which is between hands) while it has 2+ more than the smallest table. */
  _balanceFrom(table, open) {
    for (;;) {
      const others = open.filter((t) => t !== table);
      const smallest = others.reduce((a, b) => (b.players.length < a.players.length ? b : a));
      if (table.players.length - smallest.players.length < 2 || !smallest.emptySeats().length) return;
      // move a player who is not on the button (they have just paid their blinds at this table)
      const live = table.players.slice().sort((a, b) => a.seat - b.seat);
      const afterBtn = live.filter((p) => p.seat > table.buttonSeat).concat(live.filter((p) => p.seat <= table.buttonSeat));
      const mover = afterBtn[Math.min(1, afterBtn.length - 1)];
      table.unseat(mover);
      const free = smallest.emptySeats();
      smallest.seat(mover, free[randomInt(free.length)]);
      this.emit('moved', { tournament: this, player: mover, from: table, to: smallest });
    }
  }

  _breakTables(open, keepCount) {
    const keep = open.slice().sort((a, b) => b.players.length - a.players.length).slice(0, keepCount);
    const broken = open.filter((t) => !keep.includes(t));
    const movers = shuffled(broken.flatMap((t) => t.players));
    for (const t of broken) { for (const p of t.players) t.unseat(p); t.close(); }
    for (const p of movers) {
      const target = keep.reduce((a, b) => (b.players.length < a.players.length ? b : a));
      const free = target.emptySeats();
      target.seat(p, free[randomInt(free.length)]);
      this.emit('moved', { tournament: this, player: p, from: null, to: target });
    }
    for (const t of keep) {
      if (keep.length === 1) { t.isFinal = true; t.buttonSeat = -1; } // new draw for the button at the final table
      t.phase = 'idle';
    }
    this.emit('update', { tournamentId: this.id });
    for (const t of keep) if (t.canStart()) t.startHand();
  }

  _finish() {
    const winner = this.remaining[0];
    if (winner) {
      winner.place = 1;
      this.places.push({ place: 1, id: winner.id, name: winner.name, isBot: winner.isBot });
    }
    this.places.sort((a, b) => a.place - b.place);
    this.state = 'finished';
    this.finishedAt = this.clock.now();
    for (const t of this.tables) t.close();
    if (this._levelTimer) this.clock.clearTimeout(this._levelTimer);
    this.emit('finished', this);
    this.emit('update', { tournamentId: this.id });
  }

  /** End the game early (server drain). Places already decided are kept. */
  cancel(reason) {
    if (this.state !== 'registering' && this.state !== 'running') return;
    this.stop();
    this.state = 'cancelled';
    this.endReason = reason;
    this.finishedAt = this.clock.now();
    this.emit('cancelled', this);
    this.emit('update', { tournamentId: this.id });
  }

  /** An unexpected error inside this game: stop it, keep the rest of the server running. */
  fail(err) {
    if (this.state !== 'registering' && this.state !== 'running') return;   // already ended: keep its outcome
    this.stop();
    this.state = 'failed';
    this.endReason = 'This game stopped because of an error on the server. We are sorry for the interruption.';
    this.failure = err;
    this.finishedAt = this.clock.now();
    this.emit('failed', err);
    this.emit('update', { tournamentId: this.id });
  }

  /** Cancel timers (server shutdown or tests). */
  stop() {
    if (this._startTimer) this.clock.clearTimeout(this._startTimer);
    if (this._levelTimer) this.clock.clearTimeout(this._levelTimer);
    for (const t of this.tables) t.close();
  }

  summary(viewerId) {
    const me = this.players.find((p) => p.id === viewerId);
    const [sb, bb, ante] = this.blinds;
    const stacks = this.remaining.map((p) => p.stack);
    return {
      id: this.id, name: this.name, format: this.f.key, formatLabel: this.f.label,
      maxPlayers: this.f.maxPlayers, seatsPerTable: this.f.seatsPerTable, state: this.state,
      registered: this.players.length, humans: this.humans.map((p) => p.name),
      startsAt: this.startsAt, serverNow: this.clock.now(),
      level: this.level + 1, sb, bb, ante, levelEndsAt: this.levelEndsAt, levelMs: this.opts.levelMs,
      startingStack: this.opts.startingStack, payouts: this.f.payouts,
      playersLeft: this.remaining.length,
      avgStack: stacks.length ? Math.round(stacks.reduce((a, b) => a + b, 0) / stacks.length) : 0,
      tables: this.tables.filter((t) => t.phase !== 'closed').map((t) => ({ id: t.id, no: t.no, players: t.players.length, isFinal: !!t.isFinal })),
      places: this.places.map((x) => ({ place: x.place, name: x.name, isBot: x.isBot, isYou: x.id === viewerId, pct: this.f.payouts[x.place - 1] || 0 })),
      leaderboard: this.remaining.slice().sort((a, b) => b.stack - a.stack).map((p) => ({ name: p.name, stack: p.stack, isBot: p.isBot, isYou: p.id === viewerId, tableNo: this.tables.find((t) => t.id === p.tableId)?.no })),
      you: me ? {
        registered: true, place: me.place, stack: me.stack, tableId: me.place == null ? me.tableId || null : null, sittingOut: !!me.sittingOut,
        ...(this.autopilotQuota ? { autopilot: me.autopilot ? me.autopilot.tier : 'off', autopilotTiers: this.agentTier === 'sonnet' ? ['haiku', 'sonnet'] : ['haiku'] } : {}),
      } : null,
      finishedAt: this.finishedAt, endReason: this.endReason || null,
      ...(this.agents ? {
        aiLevel: this.agentTier === 'sonnet' ? 'pro' : 'standard',
        aiLabel: this.agents.labelFor(this.agentTier, this.id, this.state !== 'running' || this.humanPresent()),
        aiAvailable: !this.agents.dailyBudgetSpent(this.agentTier),
      } : {}),
    };
  }
}

module.exports = { Tournament, Table, FORMATS, BLINDS, DEFAULTS };
