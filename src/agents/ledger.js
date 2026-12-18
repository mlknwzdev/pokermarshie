/*
 * Component:    PokerMarshie AI agents
 * File:         src/agents/ledger.js   (server: /opt/pokermarshie/src/agents/ledger.js)
 * Purpose:      Crash-safe record of API spend, with daily and per-game limits.
 * Version:      1.0.0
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
 * Change log:   1.0.0 2026-12-18 first version (PKG-005a; design v0.3.0 section 6, notes P1, P4)
 * Architecture: Owned by agents/router.js. One instance per process.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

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
    this.games = new Map();     // gameId -> spent micros (this process + recovered from today's file)
    this.paused = null;         // reason string when writes are not possible
    this.lockPath = path.join(dir, 'spend.lock');
    this._probeTimer = null;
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
    try {
      const held = fs.readFileSync(this.lockPath, 'utf8');
      if (held === this._lockToken) fs.unlinkSync(this.lockPath);
    } catch { /* not ours or gone */ }
  }

  _takeLock() {
    this._lockToken = `${process.pid}:${randomBytes(8).toString('hex')}`;
    try {
      fs.writeFileSync(this.lockPath, this._lockToken, { flag: 'wx' });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    // A lock exists. It is stale if its pid is ours (container restart: we are pid 1 again)
    // or no longer running; otherwise another writer holds it.
    const held = String(fs.readFileSync(this.lockPath, 'utf8'));
    const pid = Number(held.split(':')[0]);
    let alive = false;
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); alive = true; } catch (err) { alive = err.code === 'EPERM'; }
    }
    if (alive) { const e = new Error('another process holds the spend ledger'); e.code = 'LOCKED'; throw e; }
    fs.writeFileSync(this.lockPath, this._lockToken);
  }

  _file(day) { return path.join(this.dir, `spend-${day}.log`); }

  _loadDay(day) {
    let text = '';
    try { text = fs.readFileSync(this._file(day), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    let total = 0;
    const reserved = new Map();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { total += this.maxRes; continue; }   // torn or corrupt line
      if (!rec || typeof rec !== 'object') { total += this.maxRes; continue; }
      if (rec.t === 'r' && Number.isSafeInteger(rec.m)) { reserved.set(rec.id, rec); total += rec.m; this._addGame(rec.g, rec.m); }
      else if (rec.t === 's' && Number.isSafeInteger(rec.m) && reserved.has(rec.id)) {
        const r = reserved.get(rec.id);
        const delta = rec.m - r.m;          // settlement replaces the reservation
        total += delta; this._addGame(r.g, delta);
      } else total += this.maxRes;
    }
    this.days.set(day, total);
  }

  _addGame(gameId, micros) { if (gameId) this.games.set(gameId, (this.games.get(gameId) || 0) + micros); }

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
      if (this.paused && this.paused.startsWith('ledger unavailable')) {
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
    if (!this.days.has(day)) { try { this._loadDay(day); } catch { this.days.set(day, 0); } }
    return this.days.get(day) || 0;
  }
  spentForGame(gameId) { return this.games.get(gameId) || 0; }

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
    this._addGame(gameId, micros);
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
    this._addGame(r.gameId, delta);
  }

  /** Close a reservation without usage (timeout, error, dropped answer): it stays charged. */
  abandon(id) { this.open.delete(id); }
}

module.exports = { SpendLedger, utcDay };
