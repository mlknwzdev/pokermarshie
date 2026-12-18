/*
 * Component:    PokerMarshie tooling
 * File:         scripts/loadtest.js   (server: /opt/pokermarshie/scripts/loadtest.js, run from a client machine)
 * Purpose:      Load test: many live streams watching games plus API traffic, measuring
 *               latency percentiles and the server's own health metrics.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Usage: node scripts/loadtest.js http://127.0.0.1:8080 [streams=1000] [seconds=30] [rps=200]
 *               Opens `streams` SSE connections (spread over the running games and the lobby)
 *               and sends `rps` GET /api/lobby requests per second. The server must allow that
 *               many streams from one IP (MAX_STREAMS_PER_IP). Reports p50/p95/p99 request latency,
 *               stream events received, errors, and /healthz before and after.
 * Dependencies: node:http (standard library only)
 * Change log:   1.0.0 2026-12-18 first version (PKG-002)
 * Architecture: Tool outside the service; talks to it over HTTP like a browser would.
 */
'use strict';

const http = require('node:http');

const [base = 'http://127.0.0.1:8080', streamsArg = '1000', secondsArg = '30', rpsArg = '200'] = process.argv.slice(2);
const STREAMS = Number(streamsArg), SECONDS = Number(secondsArg), RPS = Number(rpsArg);
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });

const getJson = (path) => new Promise((resolve, reject) => {
  const t0 = process.hrtime.bigint();
  http.get(base + path, { agent }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - t0) / 1e6, body: Buffer.concat(chunks).toString() }));
  }).on('error', reject);
});

const pct = (arr, p) => { if (!arr.length) return 0; const s = arr.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

(async () => {
  const before = JSON.parse((await getJson('/healthz')).body);
  const lobby = JSON.parse((await getJson('/api/lobby')).body).tournaments;
  const running = lobby.filter((t) => t.state === 'running').map((t) => t.id);
  console.log(`target ${base}: ${running.length} running games, opening ${STREAMS} streams, ${RPS} req/s for ${SECONDS}s`);

  let events = 0, bytes = 0, streamErrors = 0, refused = 0;
  const reqs = [];
  for (let i = 0; i < STREAMS; i++) {
    const t = running.length ? running[i % running.length] : null;
    const path = t && i % 4 ? `/api/stream?tournament=${t}` : '/api/stream';
    const r = http.get(base + path, (res) => {
      if (res.statusCode !== 200) { refused++; res.resume(); return; }
      res.on('data', (c) => { bytes += c.length; events += (c.toString().match(/\nevent: |^event: /g) || []).length; });
    });
    r.on('error', () => streamErrors++);
    reqs.push(r);
    if (i % 100 === 99) await new Promise((x) => setTimeout(x, 50));
  }

  const lat = []; let errors = 0, non200 = 0;
  const end = Date.now() + SECONDS * 1000;
  const interval = 1000 / RPS;
  let next = Date.now();
  const inflight = new Set();
  while (Date.now() < end) {
    const p = getJson('/api/lobby').then((r) => { lat.push(r.ms); if (r.status !== 200) non200++; }, () => errors++);
    inflight.add(p); p.finally(() => inflight.delete(p));
    next += interval;
    const wait = next - Date.now();
    if (wait > 0) await new Promise((x) => setTimeout(x, wait));
  }
  await Promise.all(inflight);
  const after = JSON.parse((await getJson('/healthz')).body);
  for (const r of reqs) r.destroy();

  const result = {
    streamsRequested: STREAMS, streamsRefused: refused, streamErrors,
    streamEvents: events, streamMB: +(bytes / 1048576).toFixed(1),
    requests: lat.length, errors, non200,
    latencyMs: { p50: +pct(lat, 50).toFixed(1), p95: +pct(lat, 95).toFixed(1), p99: +pct(lat, 99).toFixed(1), max: +Math.max(0, ...lat).toFixed(1) },
    serverBefore: { rssMb: before.rssMb, streams: before.streams, eventLoopP99Ms: before.eventLoopP99Ms },
    serverAfter: { rssMb: after.rssMb, streams: after.streams, eventLoopP99Ms: after.eventLoopP99Ms, running: after.running },
  };
  console.log(JSON.stringify(result, null, 2));
  agent.destroy();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
