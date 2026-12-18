/*
 * Component:    PokerMarshie web service
 * File:         src/server.js   (server: /opt/pokermarshie/src/server.js)
 * Purpose:      HTTP API, live updates (Server-Sent Events) and static web client.
 * Version:      1.0.2
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Standard library only (node:http). Sessions are an HttpOnly, SameSite=Strict
 *               cookie holding a random token; POSTs must be JSON and same-origin.
 *               Live state is pushed over one SSE stream per browser tab, coalesced
 *               so a burst of game events becomes one message.
 *               /healthz is for the container health check only and is blocked at the
 *               reverse proxy.
 * Configuration (environment):
 *               PORT (8080), REGISTRATION_SECONDS (60), LEVEL_SECONDS (180),
 *               ACTION_SECONDS (20), MAX_BOT_ONLY_GAMES (1), MAX_RUNNING (30),
 *               START_WHEN_FULL (0), KEEP_FINISHED_MINUTES (15), TRUST_PROXY (0),
 *               MAX_STREAMS_PER_IP (8), MAX_STREAMS_TOTAL (2000), MAX_SESSIONS (20000),
 *               SESSIONS_PER_IP_PER_MINUTE (6)
 * Dependencies: node:http, node:fs, node:path, node:net, ./lobby.js, ./clientkey.js
 * Change log:   1.0.2 2026-12-18 review round 2: IPv6 clients grouped by /64 (N2, N3), total stream cap 2000
 *               measured against the 512 MB container limit (N2), full session table evicts the
 *               longest-idle session not in a game instead of refusing everyone (N3)
 *               1.0.1 2026-12-18 review fixes: no crash on malformed paths (H1), stream caps (M1),
 *               session cap, per-IP sign-up limit and trusted client IP (M2), JSON object bodies (L1)
 *               1.0.0 2026-12-18 first version
 * Architecture: Entry point. Browser <-> Caddy (TLS) <-> this service (container, no published port).
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { isIP } = require('node:net');
const { Lobby } = require('./lobby');
const { clientKey } = require('./clientkey');

const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const env = process.env;
const config = {
  port: num(env.PORT, 8080),
  registrationMs: num(env.REGISTRATION_SECONDS, 60) * 1000,
  levelMs: num(env.LEVEL_SECONDS, 180) * 1000,
  actionMs: num(env.ACTION_SECONDS, 20) * 1000,
  maxBotOnlyGames: num(env.MAX_BOT_ONLY_GAMES, 1),
  maxRunning: num(env.MAX_RUNNING, 30),
  startWhenFull: env.START_WHEN_FULL === '1',
  keepFinishedMs: num(env.KEEP_FINISHED_MINUTES, 15) * 60_000,
  trustProxy: env.TRUST_PROXY === '1',
  maxStreamsPerIp: num(env.MAX_STREAMS_PER_IP, 8),
  // ~100 KB per stream measured (review N2): 2000 keeps the process well under the 512 MB container limit
  maxStreamsTotal: num(env.MAX_STREAMS_TOTAL, 2000),
  maxSessions: num(env.MAX_SESSIONS, 20000),
  sessionsPerIpPerMinute: num(env.SESSIONS_PER_IP_PER_MINUTE, 6),
};

/**
 * Client key for limits. Behind Caddy (TRUST_PROXY=1) the real client is the last X-Forwarded-For
 * entry, the one Caddy appended; IPv6 is grouped by /64 (see clientkey.js).
 */
function clientIp(req) {
  let ip = req.socket.remoteAddress || 'unknown';
  if (config.trustProxy) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const last = xff[xff.length - 1];
    if (last && isIP(last)) ip = last;
  }
  return clientKey(ip);
}

const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h) };
const lobby = new Lobby(config, clock);

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
};

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(data);
}

function cookieToken(req) {
  const m = /(?:^|;\s*)pm_session=([a-f0-9]{48})/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 4096) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      let v;
      try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(new Error('bad json')); }
      if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new Error('body must be a JSON object'));
      resolve(v);
    });
    req.on('error', reject);
  });
}

/** Same-origin check for state-changing requests (cookie is SameSite=Strict as well). */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// fixed-window rate limits with bounded tables (oldest keys evicted when full)
function makeLimiter(limit, windowMs, maxKeys = 50_000) {
  const map = new Map();
  return function hit(key) {
    const now = Date.now();
    let e = map.get(key);
    if (!e || now - e.t >= windowMs) {
      if (e) map.delete(key);
      while (map.size >= maxKeys) map.delete(map.keys().next().value);
      e = { t: now, n: 0 };
      map.set(key, e);
    }
    e.n++;
    return e.n > limit;
  };
}
const rateLimited = makeLimiter(15, 1000);
const sessionLimited = makeLimiter(config.sessionsPerIpPerMinute, 60_000);
const streamsPerIp = new Map();

// ---------- live updates ----------
const clients = new Set();

function pushClient(c) {
  c.timer = null;
  const user = c.token ? lobby.userByToken(c.token) : null;
  const uid = user ? user.id : null;
  const write = (event, data) => c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  if (c.dirty.lobby) write('lobby', { serverNow: Date.now(), tournaments: lobby.list(uid), me: user ? { name: user.name, activeTournament: lobby.activeEntryOf(uid)?.id || null } : null });
  if (c.dirty.tournament && c.tournamentId) {
    const t = lobby.get(c.tournamentId);
    if (t) {
      const s = t.summary(uid);
      write('tournament', s);
      // follow the player's own seat (table moves, final-table merge)
      if (s.you && s.you.tableId && s.you.tableId !== c.tableId) { c.tableId = s.you.tableId; c.dirty.table = true; }
      if (!c.tableId && s.tables.length) { c.tableId = s.tables[0].id; c.dirty.table = true; }
      if (c.tableId && !s.tables.some((x) => x.id === c.tableId) && s.tables.length && t.state === 'running') {
        c.tableId = s.tables[0].id; c.dirty.table = true;
      }
    }
  }
  if (c.dirty.table && c.tableId) {
    const table = lobby.tableById(c.tableId);
    if (table) write('table', table.view(uid));
  }
  c.dirty = {};
}

function markDirty(c, what) {
  Object.assign(c.dirty, what);
  if (!c.timer) c.timer = setTimeout(() => pushClient(c), what.table ? 40 : 250);
}

lobby.on('update', (e) => {
  for (const c of clients) {
    const d = { lobby: true };
    if (e.tournamentId && e.tournamentId === c.tournamentId) d.tournament = true;
    if (e.tableId && e.tableId === c.tableId) d.table = true;
    if (e.tournamentId === c.tournamentId && !e.tableId) d.table = true;
    markDirty(c, d);
  }
});

function openStream(req, res, url) {
  const ip = clientIp(req);
  if (clients.size >= config.maxStreamsTotal) return send(res, 429, { error: 'Server is busy, please try again shortly' }, { 'Retry-After': '10' });
  if ((streamsPerIp.get(ip) || 0) >= config.maxStreamsPerIp) return send(res, 429, { error: 'Too many open game windows from your network' }, { 'Retry-After': '10' });
  streamsPerIp.set(ip, (streamsPerIp.get(ip) || 0) + 1);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', ...SECURITY_HEADERS,
  });
  res.write('retry: 2000\n\n');
  const c = {
    res, token: cookieToken(req), dirty: {}, timer: null,
    tournamentId: url.searchParams.get('tournament') || null,
    tableId: url.searchParams.get('table') || null,
  };
  clients.add(c);
  markDirty(c, { lobby: true, tournament: true, table: true });
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => {
    clearInterval(ping); if (c.timer) clearTimeout(c.timer); clients.delete(c);
    const n = (streamsPerIp.get(ip) || 1) - 1;
    if (n <= 0) streamsPerIp.delete(ip); else streamsPerIp.set(ip, n);
  });
}

// ---------- routes ----------
async function api(req, res, url) {
  const p = url.pathname;
  const user = lobby.userByToken(cookieToken(req));

  if (req.method === 'GET' && p === '/api/stream') return openStream(req, res, url);
  if (req.method === 'GET' && p === '/api/me') return send(res, 200, { user: user ? { name: user.name } : null, config: { registrationSeconds: config.registrationMs / 1000, levelSeconds: config.levelMs / 1000, actionSeconds: config.actionMs / 1000 } });
  if (req.method === 'GET' && p === '/api/lobby') return send(res, 200, { tournaments: lobby.list(user?.id) });

  if (req.method !== 'POST') return send(res, 404, { error: 'Not found' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Cross-origin request refused' });
  if (!(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'JSON required' });
  const ip = clientIp(req);
  if (rateLimited(user ? `u:${user.id}` : `ip:${ip}`)) return send(res, 429, { error: 'Slow down' });
  let body;
  try { body = await readJson(req); } catch (e) { return send(res, 400, { error: e.message }); }

  if (p === '/api/session') {
    if (user) return send(res, 200, { user: { name: user.name } });
    if (sessionLimited(ip)) return send(res, 429, { error: 'Too many new players from your network, try again in a minute' }, { 'Retry-After': '60' });
    if (lobby.sessions.size >= config.maxSessions && !lobby.evictIdleSession()) {
      return send(res, 503, { error: 'The card room is full right now, please try again later' });
    }
    const r = lobby.createSession(body.name);
    if (r.error) return send(res, 400, { error: r.error });
    const secure = config.trustProxy && (req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : '';
    return send(res, 200, { user: { name: r.user.name } }, {
      'Set-Cookie': `pm_session=${r.user.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${secure}`,
    });
  }

  if (!user) return send(res, 401, { error: 'Choose a name first' });

  let m;
  if ((m = /^\/api\/tournaments\/([a-f0-9]{8})\/(register|unregister|sitin)$/.exec(p))) {
    const t = lobby.get(m[1]);
    if (!t) return send(res, 404, { error: 'Tournament not found' });
    const err = m[2] === 'register' ? lobby.register(user, m[1]) : m[2] === 'unregister' ? lobby.unregister(user, m[1]) : t.sitIn(user.id);
    return err ? send(res, 400, { error: err }) : send(res, 200, { ok: true });
  }
  if ((m = /^\/api\/tables\/([a-f0-9]{8}-t\d{1,2})\/action$/.exec(p))) {
    const table = lobby.tableById(m[1]);
    if (!table) return send(res, 404, { error: 'Table not found' });
    const type = String(body.type || '');
    if (!['fold', 'check', 'call', 'bet', 'raise', 'allin'].includes(type)) return send(res, 400, { error: 'Unknown action' });
    const action = { type };
    if (type === 'bet' || type === 'raise') {
      const amount = Number(body.amount);
      if (!Number.isInteger(amount) || amount <= 0) return send(res, 400, { error: 'Amount must be a whole number' });
      action.amount = amount;
    }
    const err = table.humanAct(user.id, action);
    return err ? send(res, 400, { error: err }) : send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'Bad request' }); }
  if (rel.includes('\0')) return send(res, 404, { error: 'Not found' });
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'Not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': rel === '/index.html' ? 'no-cache' : 'public, max-age=300',
      ...SECURITY_HEADERS,
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  try {
    handle(req, res);
  } catch (e) {
    // nothing thrown while handling one request may stop the process (and every game with it)
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Server error' }); else res.destroy();
  }
});

function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, { error: 'Bad request' }); }
  if (url.pathname === '/healthz') {
    return send(res, 200, { ok: true, tournaments: lobby.tournaments.size, running: lobby.running().length, streams: clients.size });
  }
  if (url.pathname.startsWith('/api/')) {
    return api(req, res, url).catch((e) => { console.error(e); if (!res.headersSent) send(res, 500, { error: 'Server error' }); });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
  return serveStatic(req, res, url);
}

server.keepAliveTimeout = 65_000;
server.listen(config.port, () => console.log(`PokerMarshie listening on :${config.port}`, JSON.stringify(config)));

function shutdown() { lobby.stop(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
