/*
 * Component:    PokerMarshie web service
 * File:         src/http/routes.js   (server: /opt/pokermarshie/src/http/routes.js)
 * Purpose:      The JSON API and the live stream endpoint.
 * Version:      1.2.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  GET  /api/me, /api/lobby, /api/stream
 *               POST /api/session, /api/tournaments/:id/(register|unregister|sitin|autopilot),
 *                    /api/tables/:id/action
 *               Every POST: same origin, JSON body (max 4 KiB), per-user/IP rate limit.
 *               Session creation has its own per-IP limit and a global cap.
 *               Errors are plain messages for players; internal details go to the log only.
 * Dependencies: ./util.js, ./ratelimit.js
 * Change log:   1.2.0 2026-12-18 POST /api/tournaments/:id/autopilot {model: haiku|sonnet|off} (PKG-005b)
 *               1.1.0 2026-12-18 client key passed to registration (Pro seats per client); user id on streams (PKG-005a)
 *               1.0.1 2026-12-18 full session table: validate the name first, then evict the longest-idle
 *               player not in a game (PKG-001 review N3, L-b)
 *               1.0.0 2026-12-18 first version (PKG-002, moved out of server.js)
 * Architecture: Called by server.js for /api/*; uses Lobby and SseHub.
 */
'use strict';

const { sendJson, sessionToken, sessionCookie, readJson, isSameOrigin, clientIp, isHttps, HttpError } = require('./util');
const { RateLimiter } = require('./ratelimit');

const ACTIONS = new Set(['fold', 'check', 'call', 'bet', 'raise', 'allin']);
const T_ID = '([a-f0-9]{8})';

function createRoutes({ lobby, hub, config, log }) {
  const requestLimiter = new RateLimiter({ limit: config.requestsPerSecond, windowMs: 1000 });
  const sessionLimiter = new RateLimiter({ limit: config.sessionsPerIpPerMinute, windowMs: 60_000 });
  const ipOf = (req) => clientIp(req, config.trustProxy);

  const publicConfig = Object.freeze({
    registrationSeconds: config.registrationSeconds, levelSeconds: config.levelSeconds, actionSeconds: config.actionSeconds,
  });

  async function handle(req, res, url) {
    const p = url.pathname;
    const ip = ipOf(req);
    const user = lobby.userByToken(sessionToken(req));

    if (req.method === 'GET') {
      if (p === '/api/stream') {
        const refused = hub.canAccept(ip);
        if (refused) return sendJson(res, 429, { error: refused }, { 'Retry-After': '10' });
        const tournamentId = /^[a-f0-9]{8}$/.test(url.searchParams.get('tournament') || '') ? url.searchParams.get('tournament') : null;
        const tableId = /^[a-f0-9]{8}-t\d{1,2}$/.test(url.searchParams.get('table') || '') ? url.searchParams.get('table') : null;
        return hub.open(req, res, { ip, token: user ? user.token : null, userId: user ? user.id : null, tournamentId, tableId });
      }
      if (p === '/api/me') return sendJson(res, 200, { user: user ? { name: user.name } : null, config: publicConfig, notice: hub.notice });
      if (p === '/api/lobby') return sendJson(res, 200, { tournaments: lobby.list(null) });
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
    if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin request refused' });
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return sendJson(res, 415, { error: 'Send JSON (Content-Type: application/json)' });
    if (requestLimiter.hit(user ? `u:${user.id}` : `ip:${ip}`)) return sendJson(res, 429, { error: 'Too many requests, slow down' }, { 'Retry-After': '1' });

    const body = await readJson(req);

    if (p === '/api/session') {
      if (user) return sendJson(res, 200, { user: { name: user.name } });
      if (sessionLimiter.hit(ip)) return sendJson(res, 429, { error: 'Too many new players from your network, try again in a minute' }, { 'Retry-After': '60' });
      const r = lobby.createSession(body.name, { maxSessions: config.maxSessions });
      if (r.error) return sendJson(res, r.status || 400, { error: r.error });
      log.info('session created', { ip, userId: r.user.id });
      return sendJson(res, 200, { user: { name: r.user.name } }, { 'Set-Cookie': sessionCookie(r.user.token, isHttps(req, config.trustProxy)) });
    }

    if (!user) return sendJson(res, 401, { error: 'Pick a name first' });

    let m = new RegExp(`^/api/tournaments/${T_ID}/autopilot$`).exec(p);
    if (m) {
      const t = lobby.get(m[1]);
      if (!t) return sendJson(res, 404, { error: 'That game no longer exists' });
      if (!t.autopilotQuota) return sendJson(res, 404, { error: 'Not found' });   // as before PKG-005b when switched off
      const model = typeof body.model === 'string' ? body.model : '';
      const err = t.setAutopilot(user.id, model, { clientKey: ip });
      if (err) return sendJson(res, 400, { error: err });
      log.info('autopilot changed', { userId: user.id, tournamentId: m[1], model });
      return sendJson(res, 200, { ok: true });
    }

    m = new RegExp(`^/api/tournaments/${T_ID}/(register|unregister|sitin)$`).exec(p);
    if (m) {
      const t = lobby.get(m[1]);
      if (!t) return sendJson(res, 404, { error: 'That game no longer exists' });
      const err = m[2] === 'register' ? lobby.register(user, m[1], { clientKey: ip }) : m[2] === 'unregister' ? lobby.unregister(user, m[1]) : t.sitIn(user.id);
      if (err) return sendJson(res, 400, { error: err });
      log.info(`tournament ${m[2]}`, { userId: user.id, tournamentId: m[1] });
      return sendJson(res, 200, { ok: true });
    }

    m = new RegExp(`^/api/tables/(${T_ID.slice(1, -1)}-t\\d{1,2})/action$`).exec(p);
    if (m) {
      const table = lobby.tableById(m[1]);
      if (!table) return sendJson(res, 404, { error: 'That table no longer exists' });
      const type = typeof body.type === 'string' ? body.type : '';
      if (!ACTIONS.has(type)) return sendJson(res, 400, { error: 'Unknown action' });
      const action = { type };
      if (type === 'bet' || type === 'raise') {
        if (!Number.isSafeInteger(body.amount) || body.amount <= 0) return sendJson(res, 400, { error: 'Amount must be a whole number of chips' });
        action.amount = body.amount;
      }
      const err = table.humanAct(user.id, action);
      return err ? sendJson(res, 409, { error: err }) : sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  return async function routes(req, res, url) {
    try {
      await handle(req, res, url);
    } catch (e) {
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
      log.error('request failed', { path: url.pathname, err: e });
      sendJson(res, 500, { error: 'Something went wrong on the server' });
    }
  };
}

module.exports = { createRoutes };
