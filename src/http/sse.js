/*
 * Component:    PokerMarshie web service
 * File:         src/http/sse.js   (server: /opt/pokermarshie/src/http/sse.js)
 * Purpose:      Live-update hub: one Server-Sent Events stream per browser tab.
 * Version:      1.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Game events only mark a stream "dirty"; each stream is flushed on its own
 *               short timer, so a burst of events becomes one message (table 40 ms,
 *               tournament 250 ms, lobby 1 s). Work shared by many viewers is done once per
 *               change: the lobby list and the spectator view of each table are serialised
 *               once and reused for every stream that has no personal data in them.
 *               Seated players get their own view (their hole cards). Streams are capped
 *               per client IP and in total. Slow clients whose socket buffer fills are dropped.
 * Dependencies: ./util.js
 * Change log:   1.1.0 2026-12-18 (review fixes: presence per game; old entries pruned) presence: which signed-in players have a live stream, or had one in the last
 *               60 s (used only by AI agent seats, PKG-005a)
 *               1.0.1 2026-12-18 review fixes: an urgent update re-arms a slower pending flush (L1);
 *               tournament-level events refresh the spectator cache of all its tables (L2);
 *               version maps pruned with the lobby (L5)
 *               1.0.0 2026-12-18 first version (PKG-002, moved out of server.js)
 * Architecture: Created by server.js; listens to Lobby 'update' events.
 */
'use strict';

const { SECURITY_HEADERS } = require('./util');

const FLUSH_MS = { table: 40, tournament: 250, lobby: 1000 };
const MAX_BUFFERED = 1 << 20; // 1 MiB pending output: the client is not reading, drop it

class SseHub {
  constructor({ lobby, log, maxPerIp, maxTotal }) {
    this.lobby = lobby; this.log = log; this.maxPerIp = maxPerIp; this.maxTotal = maxTotal;
    this.clients = new Set();
    this.liveUsers = new Map();   // userId -> open streams
    this.lastSeen = new Map();    // userId -> time the last stream closed
    this.perIp = new Map();
    this.notice = null;
    this.version = { lobby: 0, table: new Map(), tournament: new Map() };
    this.cache = { lobby: null, spectator: new Map() };
    this._onUpdate = (e) => this._update(e);
    lobby.on('update', this._onUpdate);
    this._pruneTimer = setInterval(() => this._prune(), 60_000);
    this._pruneTimer.unref?.();
  }

  get size() { return this.clients.size; }

  /** Returns an error reason string, or null when the stream was accepted. */
  canAccept(ip) {
    if (this.clients.size >= this.maxTotal) return 'Server is busy, please try again shortly';
    if ((this.perIp.get(ip) || 0) >= this.maxPerIp) return 'Too many open game windows from your network';
    return null;
  }

  open(req, res, { ip, token, userId = null, tournamentId, tableId }) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', ...SECURITY_HEADERS,
    });
    res.write('retry: 2000\n\n');
    const c = { res, ip, token, userId, tournamentId, tableId, dirty: {}, timer: null, dead: false };
    this.clients.add(c);
    const pkey = userId && tournamentId ? `${userId}|${tournamentId}` : null;   // presence is per game
    if (pkey) this.liveUsers.set(pkey, (this.liveUsers.get(pkey) || 0) + 1);
    this.perIp.set(ip, (this.perIp.get(ip) || 0) + 1);
    this._mark(c, { lobby: true, tournament: true, table: true }, 0);
    const ping = setInterval(() => this._write(c, ': ping\n\n'), 20_000);
    const close = () => {
      if (c.dead) return;
      c.dead = true;
      clearInterval(ping);
      if (c.timer) clearTimeout(c.timer);
      this.clients.delete(c);
      if (pkey) {
        const k = (this.liveUsers.get(pkey) || 1) - 1;
        if (k <= 0) { this.liveUsers.delete(pkey); this.lastSeen.set(pkey, Date.now()); } else this.liveUsers.set(pkey, k);
      }
      const n = (this.perIp.get(ip) || 1) - 1;
      if (n <= 0) this.perIp.delete(ip); else this.perIp.set(ip, n);
    };
    req.on('close', close);
    res.on('error', close);
    c.close = close;
  }

  /** Show a message to everyone (used while draining for a restart). */
  setNotice(text) {
    this.notice = text;
    this.version.lobby++;
    for (const c of this.clients) this._mark(c, { lobby: true });
  }

  closeAll() {
    clearInterval(this._pruneTimer);
    for (const c of [...this.clients]) { try { c.res.end(); } catch { /* ignore */ } c.close(); }
  }

  /** Forget versions and cached views of tournaments the lobby no longer holds. */
  _prune() {
    const cut = Date.now() - 60_000;
    for (const [k, t] of this.lastSeen) if (t < cut) this.lastSeen.delete(k);
    for (const id of this.version.tournament.keys()) if (!this.lobby.get(id)) this.version.tournament.delete(id);
    for (const id of [...this.version.table.keys(), ...this.cache.spectator.keys()]) {
      if (!this.lobby.get(id.split('-t')[0])) { this.version.table.delete(id); this.cache.spectator.delete(id); }
    }
  }

  /** A player is present in a game when they have that game open, or closed it less than 60 s ago. */
  isPresent(userId, tournamentId) {
    const pkey = `${userId}|${tournamentId}`;
    if (this.liveUsers.has(pkey)) return true;
    const t = this.lastSeen.get(pkey);
    if (t === undefined) return false;
    if (Date.now() - t < 60_000) return true;
    this.lastSeen.delete(pkey);
    return false;
  }

  _bumpTable(id) { this.version.table.set(id, (this.version.table.get(id) || 0) + 1); }

  // ---------- internals ----------
  _update(e) {
    this.version.lobby++;
    if (e.tournamentId) this.version.tournament.set(e.tournamentId, (this.version.tournament.get(e.tournamentId) || 0) + 1);
    if (e.tableId) this._bumpTable(e.tableId);
    else if (e.tournamentId) {
      // tournament-level change (finish, bust, merge, cancel): every table view of it may be stale
      const t = this.lobby.get(e.tournamentId);
      if (t) for (const tb of t.tables) this._bumpTable(tb.id);
    }
    for (const c of this.clients) {
      const d = { lobby: true };
      if (e.tournamentId && e.tournamentId === c.tournamentId) { d.tournament = true; if (!e.tableId) d.table = true; }
      if (e.tableId && e.tableId === c.tableId) d.table = true;
      this._mark(c, d);
    }
  }

  _mark(c, what, delay) {
    Object.assign(c.dirty, what);
    const ms = delay ?? (c.dirty.table ? FLUSH_MS.table : c.dirty.tournament ? FLUSH_MS.tournament : FLUSH_MS.lobby);
    const due = Date.now() + ms;
    if (c.timer) {
      if (c.due <= due) return;          // the pending flush is soon enough
      clearTimeout(c.timer);             // a more urgent update: bring the flush forward
    }
    c.due = due;
    c.timer = setTimeout(() => { c.timer = null; this._flush(c); }, ms);
  }

  _write(c, text) {
    if (c.dead) return;
    if (c.res.writableLength > MAX_BUFFERED) {
      this.log.warn('sse client too slow, dropped', { ip: c.ip });
      try { c.res.destroy(); } catch { /* ignore */ }
      c.close();
      return;
    }
    c.res.write(text);
  }

  _lobbyJson() {
    const v = this.version.lobby;
    if (this.cache.lobby && this.cache.lobby.v === v) return this.cache.lobby;
    const tournaments = this.lobby.list(null);
    this.cache.lobby = { v, tournaments, json: null };
    return this.cache.lobby;
  }

  _spectatorJson(table) {
    const v = this.version.table.get(table.id) || 0;
    const hit = this.cache.spectator.get(table.id);
    if (hit && hit.v === v) return hit.json;
    const json = JSON.stringify(table.view(null));
    this.cache.spectator.set(table.id, { v, json });
    if (this.cache.spectator.size > 2000) this.cache.spectator.clear();
    return json;
  }

  _flush(c) {
    if (c.dead) return;
    const dirty = c.dirty; c.dirty = {};
    const user = c.token ? this.lobby.userByToken(c.token) : null;
    const uid = user ? user.id : null;
    const send = (event, json) => this._write(c, `event: ${event}\ndata: ${json}\n\n`);

    if (dirty.lobby) {
      const base = this._lobbyJson();
      const active = uid ? this.lobby.activeEntryOf(uid) : null;
      const mine = uid ? this.lobby.entriesOf(uid) : [];
      const tournaments = mine.length
        ? base.tournaments.map((row) => (mine.includes(row.id) ? this.lobby.row(row.id, uid) : row))
        : base.tournaments;
      const payload = { serverNow: Date.now(), notice: this.notice, tournaments, me: user ? { name: user.name, activeTournament: active ? active.id : null } : null };
      send('lobby', JSON.stringify(payload));
    }
    if (dirty.tournament && c.tournamentId) {
      const t = this.lobby.get(c.tournamentId);
      if (t) {
        const s = t.summary(uid);
        send('tournament', JSON.stringify(s));
        // follow the player's own seat through table moves and the final-table merge
        if (s.you && s.you.tableId && s.you.tableId !== c.tableId) { c.tableId = s.you.tableId; dirty.table = true; }
        const open = s.tables.map((x) => x.id);
        if (open.length && (!c.tableId || !open.includes(c.tableId))) { c.tableId = open[0]; dirty.table = true; }
      }
    }
    if (dirty.table && c.tableId) {
      const table = this.lobby.tableById(c.tableId);
      if (table) {
        const seated = uid && table.players.some((p) => p.id === uid);
        send('table', seated ? JSON.stringify(table.view(uid)) : this._spectatorJson(table));
      }
    }
  }
}

module.exports = { SseHub, FLUSH_MS };
