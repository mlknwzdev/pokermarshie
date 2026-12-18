/*
 * Component:    PokerMarshie lobby
 * File:         src/lobby.js   (server: /opt/pokermarshie/src/lobby.js)
 * Purpose:      Keeps one open Sit & Go per format registering at all times, tracks
 *               players' sessions, enforces one active tournament per player and
 *               prunes finished tournaments.
 * Version:      2.2.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  When a Sit & Go starts, a fresh one of the same format opens. If its
 *               timer ends with no human registered it only starts when fewer than
 *               MAX_BOT_ONLY_GAMES bot-only games are running; otherwise its countdown
 *               restarts (keeps CPU bounded while still giving the lobby live tables).
 * Dependencies: node:events, node:crypto, ./engine/tournament.js
 * Change log:   2.2.0 2026-12-18 autopilot daily quotas per player and per client, passed to games when
 *               AI_AUTOPILOT=on (PKG-005b)
 *               2.1.0 2026-12-18 (review fix M1: the Pro cap is enforced when a Pro game gets its first human,
 *               counting Pro games with a human still in them; Pro refused when the day's budget is spent)
 *               AI levels (PKG-005a): Standard and Pro game per format when agents are on,
 *               running-Pro cap, Pro registrations per client, reopen on finished, `aiBusy` flag; unchanged when off
 *               2.0.0 2026-12-18 drain mode, per-user lobby rows, session count, lifecycle events, one open
 *               game per format always (L-c), name validated before eviction (L-b), O(1) LRU
 *               eviction capped at 60/min (review N1) (PKG-002)
 *               1.0.2 2026-12-18 evictIdleSession (review N3); failed games pruned and shown (N4)
 *               1.0.1 2026-12-18 review fix M2: name check by index, idle sessions forgotten after 2 h
 *               1.0.0 2026-12-18 first version
 * Architecture: Single instance created by server.js; holds all game state in memory.
 */
'use strict';

const { EventEmitter } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const { Tournament, FORMATS } = require('./engine/tournament');
const { BOT_NAMES } = require('./engine/bot');

const NAME_RE = /^[A-Za-z0-9_\- ]{2,16}$/;
const EVICTIONS_PER_MINUTE = 60;

class Lobby extends EventEmitter {
  /**
   * @param {object} config @param {object} clock
   * @param {object} [agentOpts]  {agents: AgentRouter, presence(userId)} only when AI_AGENT_MODE=on
   */
  constructor(config, clock, agentOpts = {}) {
    super();
    this.config = config;
    this.clock = clock;
    this.agents = agentOpts.agents || null;
    this.presence = agentOpts.presence || (() => false);
    this.levels = this.agents ? ['standard', 'pro'] : [null];
    this.autopilotQuota = this.agents && config.aiAutopilot === 'on' ? this._makeQuota() : null;
    this.tournaments = new Map();
    this.sessions = new Map();   // token -> user
    this.draining = false;
    this.names = new Set();      // lower-case names in use
    this.counters = {};
    for (const key of Object.keys(FORMATS)) for (const lv of this.levels) this.counters[lv ? `${key}:${lv}` : key] = 0;
    for (const key of Object.keys(FORMATS)) for (const lv of this.levels) this._open(key, lv);
    this._pruneTimer = setInterval(() => this._prune(), 60_000);
    this._pruneTimer.unref?.();
  }

  // ---------- sessions ----------
  /**
   * Create a guest session. The name is validated first; only then, if the table is full,
   * the longest-idle session not in a live game is dropped to make room.
   */
  createSession(rawName, { maxSessions = Infinity } = {}) {
    const name = String(rawName || '').trim().replace(/\s+/g, ' ');
    if (!NAME_RE.test(name)) return { error: 'Name must be 2-16 letters, digits, spaces, - or _' };
    const lower = name.toLowerCase();
    if (BOT_NAMES.some((b) => b.toLowerCase() === lower) || lower.startsWith('bot')) return { error: 'That name is reserved for AI players' };
    if (this.names.has(lower)) return { error: 'That name is taken' };
    if (this.sessions.size >= maxSessions && !this.evictIdleSession()) {
      return { error: 'The card room is full right now, please try again later', status: 503 };
    }
    const token = randomBytes(24).toString('hex');
    const user = { id: `u-${randomUUID().slice(0, 12)}`, name, token, createdAt: Date.now(), lastSeen: Date.now() };
    this.sessions.set(token, user);
    this.names.add(lower);
    return { user };
  }
  /** Make room for a new player: drop the longest-idle session not in a live game. */
  /**
   * Drop the least recently used session that is not in a live game.
   * `sessions` is kept in use order (see userByToken), so the victim is normally the first entry:
   * the scan skips at most the players currently in live games. Evictions are capped per minute
   * so a sign-up flood gets "room full" instead of pushing out every real idle player.
   */
  evictIdleSession() {
    const now = Date.now();
    if (!this._evict || now - this._evict.start >= 60_000) this._evict = { start: now, n: 0 };
    if (this._evict.n >= EVICTIONS_PER_MINUTE) return false;
    const live = new Set();
    for (const t of this.tournaments.values()) {
      if (t.state !== 'registering' && t.state !== 'running') continue;
      for (const p of t.players) if (!p.isBot && p.place == null) live.add(p.id);
    }
    for (const [tok, u] of this.sessions) {
      if (live.has(u.id)) continue;
      this.sessions.delete(tok);
      this.names.delete(u.name.toLowerCase());
      this._evict.n++;
      return true;
    }
    return false;
  }

  userByToken(token) {
    const u = token ? this.sessions.get(token) : null;
    if (!u) return null;
    u.lastSeen = Date.now();
    // keep the map in least-recently-used order: move this session to the end
    this.sessions.delete(token);
    this.sessions.set(token, u);
    return u;
  }

  // ---------- tournaments ----------
  /** Autopilot decisions per UTC day, per player and per client (in memory; spend itself is capped by the ledger). */
  _makeQuota() {
    const counts = new Map();
    let day = null;
    const roll = () => { const d = new Date().toISOString().slice(0, 10); if (d !== day) { day = d; counts.clear(); } };
    const used = (k) => counts.get(k) || 0;
    const cfg = this.config;
    return {
      available: (p, clientKey) => {
        roll();
        const ck = clientKey || (p.autopilot && p.autopilot.clientKey);
        return used(`p:${p.id}`) < cfg.autopilotPerPlayer && (!ck || used(`c:${ck}`) < cfg.autopilotPerClient);
      },
      take: (p) => {
        roll();
        const ck = p.autopilot && p.autopilot.clientKey;
        if (used(`p:${p.id}`) >= cfg.autopilotPerPlayer || (ck && used(`c:${ck}`) >= cfg.autopilotPerClient)) return false;
        counts.set(`p:${p.id}`, used(`p:${p.id}`) + 1);
        if (ck) counts.set(`c:${ck}`, used(`c:${ck}`) + 1);
        return true;
      },
    };
  }

  /** Pro games that can spend: registering or running with a human still in them. */
  _proWithHumans(except) {
    let n = 0;
    for (const t of this.tournaments.values()) {
      if (t === except || t.aiLevel !== 'pro' || (t.state !== 'registering' && t.state !== 'running')) continue;
      if (t.players.some((p) => !p.isBot && p.place == null)) n++;
    }
    return n;
  }

  _open(format, level = null) {
    if (this.draining) return null;
    const f = FORMATS[format];
    const ck = level ? `${format}:${level}` : format;
    const n = ++this.counters[ck];
    const label = level ? `${f.label} ${level === 'pro' ? 'Pro' : 'Standard'}` : f.label;
    const t = new Tournament({
      format, name: `${label} Sit & Go #${n}`, startsInMs: this.config.registrationMs, clock: this.clock,
      opts: { levelMs: this.config.levelMs, actionMs: this.config.actionMs },
      botOnlyAllowed: () => this.botOnlyRunning() < this.config.maxBotOnlyGames && this.running().length < this.config.maxRunning,
      ...(level ? {
        agents: this.agents, agentTier: level === 'pro' ? 'sonnet' : 'haiku',
        agentTimeoutMs: this.config.agentTimeoutMs, presence: this.presence,
        ...(this.autopilotQuota ? { autopilotQuota: this.autopilotQuota } : {}),
      } : {}),
    });
    if (level) t.aiLevel = level;
    t.on('update', (e) => this.emit('update', e));
    const life = (event) => this.emit('tournament', { event, id: t.id, format, humans: t.humans.length });
    t.on('started', () => { life('started'); this._open(format, level); this.emit('update', { lobby: true }); });
    t.on('finished', () => { life('finished'); this._ensureOpen(); this.emit('update', { lobby: true }); });
    t.on('cancelled', () => { life('cancelled'); this._ensureOpen(); this.emit('update', { lobby: true }); });
    t.on('failed', (err) => { this.emit('tournament', { event: 'failed', id: t.id, format, humans: t.humans.length, err }); this._ensureOpen(); this.emit('update', { lobby: true }); });
    this.tournaments.set(t.id, t);
    this.emit('update', { lobby: true });
    return t;
  }

  sessionCount() { return this.sessions.size; }

  /** Ids of every tournament (any state) the user has an entry in. */
  entriesOf(userId) {
    const out = [];
    for (const t of this.tournaments.values()) if (t.players.some((p) => p.id === userId)) out.push(t.id);
    return out;
  }

  /** One lobby row personalised for a user. */
  row(id, viewerId) {
    const t = this.tournaments.get(id);
    if (!t) return null;
    const s = t.summary(viewerId);
    delete s.leaderboard; delete s.places;
    if (this._proBusy(t)) s.aiBusy = true;
    return s;
  }

  // ---------- drain (graceful restart) ----------
  /** Stop opening and starting games; let games with a human still playing finish. */
  drain() {
    if (this.draining) return;
    this.draining = true;
    for (const t of this.tournaments.values()) {
      if (t.state === 'registering') t.cancel('The server is restarting. Registration will open again in a few minutes.');
    }
    this.drainTick();
    this.emit('update', { lobby: true });
  }

  /** End running games in which no human is still playing. */
  drainTick() {
    for (const t of this.running()) {
      if (!t.players.some((p) => !p.isBot && p.place == null)) t.cancel('Stopped for a server restart.');
    }
  }

  drained() { return this.running().length === 0; }

  /** Every format keeps exactly one game open for registration (unless draining). */
  _ensureOpen() {
    if (this.draining) return;
    for (const key of Object.keys(FORMATS)) {
      for (const lv of this.levels) {
        const open = [...this.tournaments.values()].some((t) => t.f.key === key && (t.aiLevel || null) === lv && t.state === 'registering');
        if (!open) this._open(key, lv);
      }
    }
  }

  running() { return [...this.tournaments.values()].filter((t) => t.state === 'running'); }
  botOnlyRunning() { return this.running().filter((t) => t.humans.length === 0).length; }

  activeEntryOf(userId) {
    for (const t of this.tournaments.values()) {
      if (t.state !== 'registering' && t.state !== 'running') continue;
      const p = t.players.find((x) => x.id === userId);
      if (p && p.place == null) return t;
    }
    return null;
  }

  register(user, tournamentId, { clientKey = null } = {}) {
    const t = this.tournaments.get(tournamentId);
    if (!t) return 'Tournament not found';
    if (t.aiLevel === 'pro' && t.state === 'registering') {
      if (this.agents.dailyBudgetSpent('sonnet')) return 'Pro games are paused for today. Try a Standard game.';
      const hasHuman = t.players.some((p) => !p.isBot);
      if (!hasHuman && this._proWithHumans(t) >= this.config.maxProRunning) return 'All Pro tables are busy right now. Try again shortly or join a Standard game.';
    }
    if (t.aiLevel === 'pro' && clientKey) {
      let mine = 0;
      for (const x of this.tournaments.values()) {
        if (x.aiLevel !== 'pro' || (x.state !== 'registering' && x.state !== 'running')) continue;
        mine += x.players.filter((p) => !p.isBot && p.place == null && p.clientKey === clientKey).length;
      }
      if (mine >= this.config.proRegistrationsPerClient) return 'Too many Pro seats from your network right now';
    }
    const active = this.activeEntryOf(user.id);
    if (active && active !== t) return `You are already in ${active.name}`;
    if (t.state === 'registering' && t.players.length + 1 > t.f.maxPlayers) return 'Tournament is full';
    if (t.state === 'registering' && this.running().length >= this.config.maxRunning) return 'The server is at capacity, please try again shortly';
    const err = t.register(user);
    if (!err && clientKey) { const p = t.players.find((x) => x.id === user.id); if (p) p.clientKey = clientKey; }
    // a full Sit & Go may start early if configured; otherwise it still waits for its timer
    if (!err && this.config.startWhenFull && t.players.length === t.f.maxPlayers) t._guard(() => t.start());
    return err;
  }

  unregister(user, tournamentId) {
    const t = this.tournaments.get(tournamentId);
    if (!t) return 'Tournament not found';
    return t.unregister(user.id);
  }

  get(id) { return this.tournaments.get(id) || null; }

  tableById(tableId) {
    const tid = String(tableId).split('-t')[0];
    const t = this.tournaments.get(tid);
    return t ? t.tables.find((x) => x.id === tableId) || null : null;
  }

  /** A Pro game that cannot take its first human now because the Pro cap is reached (review N3). */
  _proBusy(t) {
    return t.aiLevel === 'pro' && t.state === 'registering' && !t.players.some((p) => !p.isBot)
      && this._proWithHumans(t) >= this.config.maxProRunning;
  }

  list(viewerId) {
    const order = { registering: 0, running: 1, finished: 2, cancelled: 3, failed: 3 };
    return [...this.tournaments.values()]
      .sort((a, b) => order[a.state] - order[b.state] || a.f.maxPlayers - b.f.maxPlayers || a.startsAt - b.startsAt)
      .map((t) => {
        const s = t.summary(viewerId);
        // lobby rows are light: no per-player lists
        delete s.leaderboard; delete s.places;
        if (this._proBusy(t)) s.aiBusy = true;
        return s;
      });
  }

  _prune() {
    this._ensureOpen();
    const keepMs = this.config.keepFinishedMs;
    for (const [id, t] of this.tournaments) {
      if (['finished', 'cancelled', 'failed'].includes(t.state) && this.clock.now() - t.finishedAt > keepMs) this.tournaments.delete(id);
    }
    // forget sessions idle for 2 h that are not in a live tournament
    const cutoff = Date.now() - 2 * 3600_000;
    for (const [tok, u] of this.sessions) {
      if (u.lastSeen < cutoff && !this.activeEntryOf(u.id)) { this.sessions.delete(tok); this.names.delete(u.name.toLowerCase()); }
    }
  }

  stop() {
    clearInterval(this._pruneTimer);
    for (const t of this.tournaments.values()) t.stop();
  }
}

module.exports = { Lobby };
