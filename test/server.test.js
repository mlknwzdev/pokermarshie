/*
 * Component:    PokerMarshie tests
 * File:         test/server.test.js
 * Purpose:      Regression tests for review findings H1, M1, M2, L1 against the real server process.
 * Version:      1.0.2
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: node:test, node:assert, node:child_process, node:http
 * Change log:   1.0.2 2026-12-18 N1-N3 tests (PKG-001 round 2)
 *               1.0.1 2026-12-18 H1 expectations for the in-memory static server (PKG-002)
 *               1.0.0 2026-12-18 first version (PKG-001 fix round)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

function startServer(env) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: String(port), MAX_BOT_ONLY_GAMES: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve({ child, base: `http://127.0.0.1:${port}` }); });
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
}

function req(base, p, { method = 'GET', headers = {}, body, keep = false } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(base + p, { method, headers }, (res) => {
      if (keep) return resolve({ status: res.statusCode, res, r });
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}
const json = (body, extra = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...extra }, body });

test('H1: malformed paths do not crash the server', async () => {
  const { child, base } = await startServer({});
  try {
    // since PKG-002 static files are served from memory without decoding: unknown paths get the app page or 404
    for (const p of ['/%FF', '/%E0%A4%A']) assert.ok((await req(base, p)).status < 500, p);
    assert.equal((await req(base, '/a%00.js')).status, 404);
    assert.equal((await req(base, '/healthz')).status, 200, 'still alive');
    assert.equal(child.exitCode, null);
  } finally { child.kill(); }
});

test('M1: live streams are capped per IP', async () => {
  const { child, base } = await startServer({ MAX_STREAMS_PER_IP: '3' });
  try {
    const open = [];
    for (let i = 0; i < 3; i++) open.push(await req(base, '/api/stream', { keep: true }));
    assert.ok(open.every((o) => o.status === 200));
    assert.equal((await req(base, '/api/stream')).status, 429);
    for (const o of open) o.r.destroy();
  } finally { child.kill(); }
});

test('M2: new sessions limited per client IP (trusted proxy), sessions capped', async () => {
  const { child, base } = await startServer({ TRUST_PROXY: '1', SESSIONS_PER_IP_PER_MINUTE: '2', MAX_SESSIONS: '10' });
  try {
    const mk = (name, ip) => req(base, '/api/session', json(JSON.stringify({ name }), { 'X-Forwarded-For': ip }));
    assert.equal((await mk('Ann', '203.0.113.1')).status, 200);
    assert.equal((await mk('Bob', '203.0.113.1')).status, 200);
    assert.equal((await mk('Cat', '1.2.3.4, 203.0.113.1')).status, 429, 'forged first entry ignored');
    assert.equal((await mk('Dan', '203.0.113.2')).status, 200, 'another visitor is not blocked');
    let last;
    for (let i = 0; i < 12; i++) last = await mk(`P ${i}`, `198.51.100.${i}`);
    assert.equal(last.status, 200, 'at the cap the longest-idle player not in a game makes room (N3)');
  } finally { child.kill(); }
});

test('L1: JSON body must be an object', async () => {
  const { child, base } = await startServer({});
  try {
    assert.equal((await req(base, '/api/session', json('null'))).status, 400);
    assert.equal((await req(base, '/api/session', json('[1]'))).status, 400);
  } finally { child.kill(); }
});

test('N1: the shipped compose file trusts Caddy for client IPs', () => {
  const fs = require('node:fs');
  const compose = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8');
  assert.match(compose, /TRUST_PROXY:\s*"1"/);
  assert.doesNotMatch(compose, /^\s*ports:/m, 'no published ports');
});

test('N1: with the shipped settings, many viewers behind Caddy each get a stream', async () => {
  const { child, base } = await startServer({ TRUST_PROXY: '1' });
  try {
    const open = [];
    for (let i = 0; i < 20; i++) open.push(await req(base, '/api/stream', { keep: true, headers: { 'X-Forwarded-For': `198.51.100.${i}` } }));
    assert.ok(open.every((o) => o.status === 200));
    for (const o of open) o.r.destroy();
  } finally { child.kill(); }
});

test('N2/N3: IPv6 clients are grouped by /64', () => {
  const { clientKey } = require('../src/clientkey');
  assert.equal(clientKey('2001:db8:1:2:aaaa::1'), clientKey('2001:db8:1:2:bbbb:cccc:dddd:eeee'));
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'));
  assert.equal(clientKey('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(clientKey('203.0.113.9'), '203.0.113.9');
});

test('N3: a full session table drops the longest-idle player not in a game', async () => {
  const { child, base } = await startServer({ TRUST_PROXY: '1', MAX_SESSIONS: '10', SESSIONS_PER_IP_PER_MINUTE: '100' });
  try {
    for (let i = 0; i < 10; i++) assert.equal((await req(base, '/api/session', json(JSON.stringify({ name: `Old ${i}` }), { 'X-Forwarded-For': '203.0.113.1' }))).status, 200);
    assert.equal((await req(base, '/api/session', json(JSON.stringify({ name: 'Newcomer' }), { 'X-Forwarded-For': '203.0.113.2' }))).status, 200);
  } finally { child.kill(); }
});
