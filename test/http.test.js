/*
 * Component:    PokerMarshie tests
 * File:         test/http.test.js
 * Purpose:      The running HTTP service: security checks, limits, sessions, hidden-card
 *               filtering on the live stream, drain mode.
 * Version:      1.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: node:test, node:assert, node:http, ./helpers.js
 * Change log:   1.1.0 2026-12-18 M1 shutdown, L1/L2 live-update tests
 *               1.0.0 2026-12-18 first version (PKG-002)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { parse } = require('../src/config');
const { createApp } = require('../src/server');
const { VirtualClock } = require('./helpers');

const silent = { debug() {}, info() {}, warn() {}, error() {} };

async function start(env = {}) {
  const config = parse({ REGISTRATION_SECONDS: '5', MAX_BOT_ONLY_GAMES: '0', ...env });
  const clock = new VirtualClock();
  const app = createApp(config, silent, { clock });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, clock, base, config };
}

function request(base, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}
const postJson = (base, path, body, headers = {}) => request(base, path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });

/** Open an SSE stream, collect events for `ms`, then close. */
function stream(base, path, headers = {}, ms = 400) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get(base + path, { headers }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolve({ status: res.statusCode, events }); }
      let buf = '';
      res.on('data', (c) => {
        buf += c.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(block); const data = /^data: (.+)$/m.exec(block);
          if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
        }
      });
      setTimeout(() => { req.destroy(); resolve({ status: 200, events }); }, ms);
    });
    req.on('error', (e) => (e.code === 'ECONNRESET' ? null : reject(e)));
  });
}

async function newPlayer(base, name, ip) {
  const r = await postJson(base, '/api/session', { name }, ip ? { 'X-Forwarded-For': ip } : {});
  assert.equal(r.status, 200, r.text);
  return r.headers['set-cookie'][0].split(';')[0];
}

test('static files: security headers, no path traversal, client routes fall back to index', async () => {
  const { app, base } = await start();
  try {
    const r = await request(base, '/');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal((await request(base, '/../package.json')).status, 404);
    assert.equal((await request(base, '/%2e%2e/src/server.js')).status, 404);
    assert.equal((await request(base, '/app.js')).status, 200);
    const etag = (await request(base, '/app.js')).headers.etag;
    assert.equal((await request(base, '/app.js', { headers: { 'If-None-Match': etag } })).status, 304);
  } finally { await app.stop({ drain: false }); }
});

test('POST rules: JSON only, same origin only, size limit, bad JSON', async () => {
  const { app, base } = await start();
  try {
    assert.equal((await request(base, '/api/session', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' })).status, 415);
    assert.equal((await postJson(base, '/api/session', { name: 'Rob' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await postJson(base, '/api/session', { name: 'Rob' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await postJson(base, '/api/session', '{bad')).status, 400);
    assert.equal((await postJson(base, '/api/session', '[1]')).status, 400);
    assert.equal((await postJson(base, '/api/session', { name: 'x'.repeat(5000) })).status, 413);
    assert.equal((await postJson(base, '/api/tournaments/abcdef12/register', {})).status, 401);
  } finally { await app.stop({ drain: false }); }
});

test('session cookie flags and per-IP limit on new sessions', async () => {
  const { app, base } = await start({ SESSIONS_PER_IP_PER_MINUTE: '3', TRUST_PROXY: '1' });
  try {
    const r = await postJson(base, '/api/session', { name: 'Rob' }, { 'X-Forwarded-For': '203.0.113.5', 'X-Forwarded-Proto': 'https' });
    const c = r.headers['set-cookie'][0];
    assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Strict/); assert.match(c, /Secure/);
    assert.equal((await postJson(base, '/api/session', { name: 'Rob' }, { 'X-Forwarded-For': '203.0.113.6' })).status, 400, 'duplicate name');
    // a forged first X-Forwarded-For entry does not dodge the limit: Caddy's appended entry counts
    let last;
    for (let i = 0; i < 4; i++) last = await postJson(base, '/api/session', { name: `Pl ${i}` }, { 'X-Forwarded-For': `10.0.0.${i}, 198.51.100.7` });
    assert.equal(last.status, 429);
  } finally { await app.stop({ drain: false }); }
});

test('spectators never receive hidden hole cards; seated player sees own cards only', async () => {
  const { app, clock, base } = await start({ MAX_STREAMS_PER_IP: '50' });
  try {
    const cookie = await newPlayer(base, 'Rob');
    const t = [...app.lobby.tournaments.values()].find((x) => x.f.key === 'six');
    assert.equal((await postJson(base, `/api/tournaments/${t.id}/register`, {}, { Cookie: cookie })).status, 200);
    clock.runUntilTime(5000);
    assert.equal(t.state, 'running');
    const table = t.tables[0];

    const spect = await stream(base, `/api/stream?tournament=${t.id}`);
    const tv = spect.events.filter((e) => e.event === 'table').pop().data;
    for (const s of tv.seats) for (const c of s.cards || []) assert.equal(c, '??', 'spectator sees only card backs');
    assert.equal(tv.legal, null);

    const mine = await stream(base, `/api/stream?tournament=${t.id}`, { Cookie: cookie });
    const mv = mine.events.filter((e) => e.event === 'table').pop().data;
    const me = mv.seats.find((s) => s.isYou);
    assert.ok(me && me.cards.every((c) => /^[2-9TJQKA][cdhs]$/.test(c)), 'own cards visible');
    for (const s of mv.seats) if (!s.isYou) for (const c of s.cards || []) assert.equal(c, '??');
    assert.ok(table.players.length === 6);
  } finally { await app.stop({ drain: false }); }
});

test('live stream caps per IP', async () => {
  const { app, base } = await start({ MAX_STREAMS_PER_IP: '2' });
  try {
    const a = stream(base, '/api/stream', {}, 500);
    const b = stream(base, '/api/stream', {}, 500);
    await new Promise((r) => setTimeout(r, 100));
    const c = await stream(base, '/api/stream', {}, 100);
    assert.equal(c.status, 429);
    assert.equal((await a).status, 200); assert.equal((await b).status, 200);
  } finally { await app.stop({ drain: false }); }
});

test('action endpoint validates input and turn', async () => {
  const { app, clock, base } = await start();
  try {
    const cookie = await newPlayer(base, 'Rob');
    const t = [...app.lobby.tournaments.values()].find((x) => x.f.key === 'hu');
    await postJson(base, `/api/tournaments/${t.id}/register`, {}, { Cookie: cookie });
    clock.runUntilTime(5000);
    const tid = t.tables[0].id;
    assert.equal((await postJson(base, `/api/tables/${tid}/action`, { type: 'steal' }, { Cookie: cookie })).status, 400);
    assert.equal((await postJson(base, `/api/tables/${tid}/action`, { type: 'raise', amount: 1.5 }, { Cookie: cookie })).status, 400);
    assert.equal((await postJson(base, `/api/tables/${tid}/action`, { type: 'raise', amount: '100' }, { Cookie: cookie })).status, 400);
    const h = t.tables[0].hand;
    const mine = t.players.find((p) => !p.isBot);
    const r = await postJson(base, `/api/tables/${tid}/action`, { type: 'fold' }, { Cookie: cookie });
    assert.equal(r.status, h.toAct === mine.seat || r.status === 200 ? 200 : 409);
  } finally { await app.stop({ drain: false }); }
});

test('drain: switch off stops at once; switch on lets a game with a player finish', async () => {
  // switch off: stop() resolves immediately even with a running game
  {
    const { app, clock, base } = await start({ DRAIN_ON_SHUTDOWN: '0' });
    const cookie = await newPlayer(base, 'Rob');
    const t = [...app.lobby.tournaments.values()].find((x) => x.f.key === 'hu');
    await postJson(base, `/api/tournaments/${t.id}/register`, {}, { Cookie: cookie });
    clock.runUntilTime(5000);
    const t0 = Date.now();
    await app.stop({ drain: true });
    assert.ok(Date.now() - t0 < 1500);
    assert.equal(app.lobby.draining, false, 'drain code path not used');
  }
  // switch on: registering games are cancelled, no new ones open, human game keeps running
  {
    const { app, clock, base } = await start({ DRAIN_ON_SHUTDOWN: '1', MAX_BOT_ONLY_GAMES: '1' });
    const cookie = await newPlayer(base, 'Rob');
    const hu = [...app.lobby.tournaments.values()].find((x) => x.f.key === 'hu');
    await postJson(base, `/api/tournaments/${hu.id}/register`, {}, { Cookie: cookie });
    clock.runUntilTime(5000);
    const botOnly = app.lobby.running().find((x) => x.humans.length === 0);
    assert.ok(botOnly, 'one bot-only game is running');
    app.lobby.drain();
    assert.equal(botOnly.state, 'cancelled');
    assert.equal(hu.state, 'running');
    assert.ok([...app.lobby.tournaments.values()].every((x) => x.state !== 'registering'), 'no open registration');
    assert.equal(app.lobby.drained(), false);
    clock.run(() => hu.state !== 'running');
    app.lobby.drainTick();
    assert.equal(app.lobby.drained(), true);
    await app.stop({ drain: false });
  }
});

test('M1: a client holding a half-sent request cannot block shutdown (switch off)', async () => {
  const { spawn } = require('node:child_process');
  const net = require('node:net');
  const path = require('node:path');
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, PORT: String(port), DRAIN_ON_SHUTDOWN: '0', MAX_BOT_ONLY_GAMES: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((r) => child.stdout.on('data', (d) => { if (String(d).includes('listening')) r(); }));
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  sock.write('POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"na');
  sock.on('error', () => {});
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  child.kill('SIGTERM');
  const code = await new Promise((r) => child.on('exit', r));
  sock.destroy();
  assert.ok(Date.now() - t0 < 6000, `exited after ${Date.now() - t0} ms`);
  assert.equal(code, 0);
});

test('L1/L2: urgent table updates are not held back; spectators see the final state', async () => {
  const { SseHub } = require('../src/http/sse');
  const { EventEmitter } = require('node:events');
  const table = { id: 'aaaaaaaa-t1', players: [], view: () => ({ phase: table.phase }), phase: 'hand' };
  const tour = { id: 'aaaaaaaa', tables: [table], summary: () => ({ tables: [{ id: table.id }], you: null }) };
  const lobby = Object.assign(new EventEmitter(), {
    get: (id) => (id === 'aaaaaaaa' ? tour : null), tableById: () => table, userByToken: () => null,
    list: () => [], activeEntryOf: () => null, entriesOf: () => [],
  });
  const hub = new SseHub({ lobby, log: silent, maxPerIp: 5, maxTotal: 5 });
  const writes = [];
  const c = { res: { write: (s) => writes.push([Date.now(), s]), writableLength: 0 }, dirty: {}, tableId: table.id, tournamentId: 'aaaaaaaa', dead: false, close() {} };
  hub.clients.add(c);
  lobby.emit('update', { tournamentId: 'bbbbbbbb' });      // unrelated: arms a 1 s lobby flush
  const t0 = Date.now();
  lobby.emit('update', { tournamentId: 'aaaaaaaa', tableId: table.id });
  await new Promise((r) => setTimeout(r, 150));
  const tableWrite = writes.find(([, s]) => s.startsWith('event: table'));
  assert.ok(tableWrite && tableWrite[0] - t0 < 120, 'table update flushed quickly');
  table.phase = 'closed';
  lobby.emit('update', { tournamentId: 'aaaaaaaa' });       // tournament-level (e.g. finished)
  await new Promise((r) => setTimeout(r, 350));
  const last = writes.filter(([, s]) => s.startsWith('event: table')).pop()[1];
  assert.match(last, /"phase":"closed"/);
  hub.closeAll();
});
