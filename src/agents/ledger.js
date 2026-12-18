/*
 * Component:    PokerMarshie AI agents
 * File:         src/agents/ledger.js   (server: /opt/pokermarshie/src/agents/ledger.js)
 * Purpose:      Crash-safe record of API spend, with daily and per-game limits.
 * Version:      1.2.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Money is in micro-dollars (1 USD = 1,000,000). Before every model call the worst
 *               case is reserved with a synchronous append to `spend-YYYY-MM-DD.log` (UTC day of the
 *               reservation); only after the append returns may the call be sent. The settlement
 *               (real usage) is appended to the same day file under the reservation id. A call
 *               with no usage keeps its reservation charged, so the ledger can only over-count.
 *               At start-up today's file is summed; a malformed or truncated line counts as one
 *               maximum reservation and never throws. If the ledger cannot be written, it pauses
 *               (no calls: fails closed) and a probe write every 60 s clears the pause.
 *               An exclusive lock file guards against a second writer on the same volume.
 *               The files hold no prompts, cards or names.
 * Dependencies: node:fs, node:path, node:crypto
 * Change log:   1.2.0 2026-12-18 review round 2: a lost or taken lock is only cleared by taking the lock again
 *               (N1); per-game totals kept per day so games crossing midnight keep their spend (N2)
 *               1.1.0 2026-12-18 review fixes: lock keyed by host + heartbeat, never 'same pid = stale' (M2);
 *               strict read-back: probe lines skipped, m >= 0, one settlement per id (L2); per-game totals
 *               rebuilt on load; daily prune on day rollover (L4/L6); 80% warning (L1)
 *               1.0.0 2026-12-18 first version (PKG-005a; design v0.3.0 section 6, notes P1, P4)
 * Architecture: Owned by agents/router.js. One instance per process.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const os = require('node:os');

const LOCK_HEARTBEAT_MS = 20_000;
const LOCK_STALE_MS = 90_000;

const DAY_MS = 86_400_000;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

class SpendLedger {
  /**
   * @param {object} o
   * @param {string} o.dir                 writable directory (the state volume)
   * @param {number} o.dailyBudgetMicros
   * @param {number} o.perGameMicros
   * @param {number} o.maxReservationMicros value charged for an unreadable line
   * @param {function} [o.now]
   * @param {object} [o.log]
   */
  constructor({ dir, dailyBudgetMicros, perGameMicros, maxReservationMicros, now = Date.now, log }) {
    this.dir = dir; this.daily = dailyBudgetMicros; this.perGame = perGameMicros;
    this.maxRes = maxReservationMicros; this.now = now; this.log = log;
    this.open = new Map();      // id -> {day, micros, gameId}
    this.days = new Map();      // day -> spent micros (reserved + settled)
    this.gamesByDay = new Map(); // day -> Map(gameId -> micros); a game's total is the sum over kept days
    this.paused = null;         // reason string when writes are not possible
    this.lockPath = path.join(dir, 'spend.lock');
    this._probeTimer = null;
    this._heartbeat = null;
    this._warnedDay = null;
    this._lastDay = null;
  }

  /** Take the lock and read today's spend. Never throws: problems pause the ledger. */
  start() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this._takeLock();
      this._loadDay(utcDay(this.now()));
      this._pruneOldFiles();
    } catch (e) {
      this._pause(`ledger unavailable: ${e.code || e.message}`);
    }
    return this;
  }

  stop() {
    if (this._probeTimer) clearInterval(this._probeTimer);
    if (this._heartbeat) clearInterval(this._heartbeat);
    try {
      const held = fs.readFileSync(this.lockPath, 'utf8');
      if (held === this._lockToken) fs.unlinkSync(this.lockPath);
    } catch { /* not ours or gone */ }
  }

  /**
   * Exclusive writer lock on the volume (M2). The token holds this container's host name, pid and a
   * random nonce; the holder refreshes the file's mtime every 20 s. A lock counts as stale only if
   * its heartbeat is older than 90 s, or it names this same host and pid (our own previous life,
   * e.g. the container restarted). Pids alone mean nothing across containers (all are pid 1).
   */
  _takeLock() {
    this._lockToken = `${os.hostname()}:${process.pid}:${randomBytes(8).toString('hex')}`;
    try {
      fs.writeFileSync(this.lockPath, this._lockToken, { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const held = String(fs.readFileSync(this.lockPath, 'utf8'));
      const [host, pid] = held.split(':');
      const age = Date.now() - fs.statSync(this.lockPath).mtimeMs;
      const ourOldSelf = host === os.hostname() && Number(pid) === process.pid;
      if (!ourOldSelf && age < LOCK_STALE_MS) {
        const err = new Error(`another process holds the spend ledger (${host})`); err.code = 'LOCKED'; throw err;
      }
      fs.writeFileSync(this.lockPath, this._lockToken);
    }
    if (!this._heartbeat) {
      this._heartbeat = setInterval(() => this._checkLock(), LOCK_HEARTBEAT_MS);
      this._heartbeat.unref?.();
    }
  }

  /** Heartbeat: refresh our lock, or pause if it was taken or removed. */
  _checkLock() {
    try {
      if (fs.readFileSync(this.lockPath, 'utf8') !== this._lockToken) { this._pause('lock taken by another process'); return; }
      const t = new Date(); fs.utimesSync(this.lockPath, t, t);
    } catch (e) { this._pause(`lock lost: ${e.code || e.message}`); }
  }

  _file(day) { return path.join(this.dir, `spend-${day}.log`); }

  _loadDay(day) {
    let text = '';
    try { text = fs.readFileSync(this._file(day), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    let total = 0;
    const reserved = new Map();
    const settled = new Set();
    const games = new Map();
    const addGame = (g, m) => { if (g) games.set(g, (games.get(g) || 0) + m); };
    const valid = (m) => Number.isSafeInteger(m) && m >= 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { total += this.maxRes; continue; }   // torn or corrupt line
      if (!rec || typeof rec !== 'object') { total += this.maxRes; continue; }
      if (rec.t === 'p') continue;                                                  // probe write: no money
      if (rec.t === 'r' && valid(rec.m) && typeof rec.id === 'string' && !reserved.has(rec.id)) {
        reserved.set(rec.id, rec); total += rec.m; addGame(rec.g, rec.m);
      } else if (rec.t === 's' && valid(rec.m) && reserved.has(rec.id) && !settled.has(rec.id)) {
        settled.add(rec.id);
        const r = reserved.get(rec.id);
        const delta = rec.m - r.m;          // settlement replaces the reservation
        total += delta; addGame(r.g, delta);
      } else total += this.maxRes;          // anything else (duplicate, negative, unknown) costs the maximum
    }
    this.days.set(day, total);
    // per-game totals for this day are rebuilt, never added twice (L2)
    this.gamesByDay.set(day, games);   // replaces this day's part only; earlier days are kept
  }

  _addGame(gameId, micros, day = utcDay(this.now())) {
    if (!gameId) return;
    if (!this.gamesByDay.has(day)) this.gamesByDay.set(day, new Map());
    const m = this.gamesByDay.get(day);
    m.set(gameId, (m.get(gameId) || 0) + micros);
  }

  _pruneOldFiles() {
    const cutoff = utcDay(this.now() - 35 * DAY_MS);
    for (const f of fs.readdirSync(this.dir)) {
      const m = /^spend-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
      if (m && m[1] < cutoff) { try { fs.unlinkSync(path.join(this.dir, f)); } catch { /* ignore */ } }
    }
  }

  _append(day, rec) {
    fs.appendFileSync(this._file(day), JSON.stringify(rec) + '\n');
  }

  _pause(reason) {
    if (this.paused === reason) return;
    this.paused = reason;
    if (this.log) this.log.error('spend ledger paused, agents use the built-in strategy', { reason });
    if (!this._probeTimer) {
      this._probeTimer = setInterval(() => this._probe(), 60_000);
      this._probeTimer.unref?.();
    }
  }

  /** P1: a periodic probe write clears the pause once the volume works again. */
  _probe() {
    try {
      if (this.paused && !this.paused.startsWith('write failed')) {
        // unavailable at start, lock lost or lock taken: only taking the lock again may resume (N1).
        // A live lock held by another writer throws LOCKED here, so the ledger stays paused.
        fs.mkdirSync(this.dir, { recursive: true });
        this._takeLock();
        this._loadDay(utcDay(this.now()));
      }
      this._append(utcDay(this.now()), { t: 'p', at: this.now() });
      this.paused = null;
      clearInterval(this._probeTimer); this._probeTimer = null;
      if (this.log) this.log.info('spend ledger resumed');
    } catch { /* still paused */ }
  }

  spentToday() {
    const day = utcDay(this.now());
    if (day !== this._lastDay) {
      // day rollover: drop old totals and prune old files daily, not only at start-up (L4/L6)
      if (this._lastDay) {
        for (const d of [...this.days.keys()]) if (d < day && !this._hasOpen(d)) this.days.delete(d);
        try { this._pruneOldFiles(); } catch { /* best effort */ }
        // keep per-game parts for today and yesterday (a Sit & Go never lasts a full day)
        const yesterday = utcDay(this.now() - DAY_MS);
        for (const d of [...this.gamesByDay.keys()]) if (d < yesterday) this.gamesByDay.delete(d);
      }
      this._lastDay = day;
    }
    if (!this.days.has(day)) { try { this._loadDay(day); } catch { this.days.set(day, 0); } }
    return this.days.get(day) || 0;
  }

  _hasOpen(day) { for (const r of this.open.values()) if (r.day === day) return true; return false; }
  spentForGame(gameId) {
    let n = 0;
    for (const m of this.gamesByDay.values()) n += m.get(gameId) || 0;
    return n;
  }

  /** Why a reservation of `micros` for `gameId` may not be made, or null. */
  refusal(micros, gameId) {
    if (this.paused) return 'ledger';
    if (this.spentToday() + micros > this.daily) return 'daily';
    if (this.spentForGame(gameId) + micros > this.perGame) return 'game';
    return null;
  }

  /**
   * Reserve before a call. Returns a reservation id, or null if refused (limit or write failure).
   * The append is synchronous: when this returns an id, the reservation is on disk.
   */
  reserve(micros, gameId, model) {
    if (this.refusal(micros, gameId)) return null;
    const day = utcDay(this.now());
    const id = randomBytes(8).toString('hex');
    try {
      this._append(day, { t: 'r', id, g: gameId, model, m: micros, at: this.now() });
    } catch (e) {
      this._pause(`write failed: ${e.code || e.message}`);
      return null;
    }
    this.open.set(id, { day, micros, gameId });
    this.days.set(day, (this.days.get(day) || 0) + micros);
    this._addGame(gameId, micros, day);
    if (this.days.get(day) >= this.daily * 0.8 && this._warnedDay !== day) {
      this._warnedDay = day;
      if (this.log) this.log.warn('AI spend reached 80% of the daily budget', { spentUsd: +(this.days.get(day) / 1e6).toFixed(4), budgetUsd: this.daily / 1e6 });
    }
    return id;
  }

  /** Replace a reservation with the real cost. With no usage, do nothing: the reservation stays charged. */
  settle(id, actualMicros) {
    const r = this.open.get(id);
    if (!r) return;
    this.open.delete(id);
    if (!Number.isSafeInteger(actualMicros) || actualMicros < 0) return;
    try {
      this._append(r.day, { t: 's', id, m: actualMicros, at: this.now() });
    } catch (e) {
      this._pause(`write failed: ${e.code || e.message}`);
      return;                                  // keep the higher reserved amount
    }
    const delta = actualMicros - r.micros;
    this.days.set(r.day, (this.days.get(r.day) || 0) + delta);
    this._addGame(r.gameId, delta, r.day);
  }

  /** Close a reservation without usage (timeout, error, dropped answer): it stays charged. */
  abandon(id) { this.open.delete(id); }
}

module.exports = { SpendLedger, utcDay };
