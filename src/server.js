/*
 * Component:    PokerMarshie web service
 * File:         src/server.js   (server: /opt/pokermarshie/src/server.js)
 * Purpose:      Entry point: wires configuration, lobby, HTTP routes, live streams and
 *               the process lifecycle (start, health, drain, shutdown).
 * Version:      2.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Standard library only. /healthz reports internal metrics and is for the
 *               container health check only (blocked at Caddy).
 *               Shutdown (SIGTERM/SIGINT):
 *                 DRAIN_ON_SHUTDOWN=0 (default): stop at once, as in 1.0.0.
 *                 DRAIN_ON_SHUTDOWN=1: stop starting games, close registration, end
 *                 bot-only games, let games with a human still playing finish
 *                 (at most DRAIN_MAX_SECONDS), then stop.
 *               Settings: see src/config.js.
 * Dependencies: node:http, node:path, node:perf_hooks, ./config.js, ./log.js, ./lobby.js, ./http/*
 * Change log:   2.1.0 2026-12-18 (review fixes: presence per game) AI agent seats behind AI_AGENT_MODE (default off): start-up checks, key from a
 *               secret file, spend ledger, router, presence; /healthz agent fields only when on (PKG-005a)
 *               2.0.0 2026-12-18 bounded shutdown: connections closed after a 3 s grace (review M1);
 *               failed games logged at error level with the error (L4); includes the PKG-001 review fixes (H1 handler guard); split into modules, limits, structured logs, drain mode (PKG-002)
 *               1.0.0 2026-12-18 first version
 * Architecture: Browser <-> Caddy (TLS) <-> this service (container, no published port).
 */
'use strict';

const http = require('node:http');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { parse, ConfigError } = require('./config');
const { createLogger } = require('./log');
const { Lobby } = require('./lobby');
const { SseHub } = require('./http/sse');
const { createRoutes } = require('./http/routes');
const { createStatic } = require('./http/static');
const { sendJson } = require('./http/util');
const fs = require('node:fs');
const { SpendLedger } = require('./agents/ledger');
const { ClaudeClient } = require('./agents/claude');
const { AgentRouter } = require('./agents/router');

class StartupError extends Error {}

/** Standard level = Claude Haiku 5.5, Pro level = Claude Sonnet 5.5 (design v0.3.0 section 1). */
const MODELS = Object.freeze({ haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5' });

/**
 * Build the agent subsystem (AI_AGENT_MODE=on only). The API key is read here from the secret file
 * and handed straight to the client; it never enters `config`, the log or any response.
 * Tests may inject {agentKey, agentTransport} through code only (never through the environment).
 */
function createAgents(config, log, { agentKey, agentTransport, now } = {}) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new StartupError('NODE_TLS_REJECT_UNAUTHORIZED=0 is not allowed with AI agents');
  let key = agentKey;
  if (!key) {
    try { key = fs.readFileSync(config.agentKeyFile, 'utf8').trim(); } catch { key = ''; }
  }
  if (!key) throw new StartupError(`AI_AGENT_MODE=on needs the API key file (${config.agentKeyFile})`);
  const prices = {
    haiku: { in: config.agentPriceHaikuIn, out: config.agentPriceHaikuOut },
    sonnet: { in: config.agentPriceSonnetIn, out: config.agentPriceSonnetOut },
  };
  const daily = Math.round(config.agentDailyBudgetUsd * 1e6);
  const ledger = new SpendLedger({
    dir: config.agentStateDir, dailyBudgetMicros: daily,
    perGameMicros: Math.round((daily * config.agentGameBudgetPercent) / 100),
    // charged for an unreadable ledger line: the largest request we could ever send, at the highest price
    maxReservationMicros: Math.ceil(64 * 1024 * Math.max(prices.haiku.in, prices.sonnet.in) + 300 * Math.max(prices.haiku.out, prices.sonnet.out)),
    now, log,
  }).start();
  const client = new ClaudeClient({ apiKey: key, ...(agentTransport ? { transport: agentTransport } : {}) });
  key = null;
  return new AgentRouter({
    client, ledger, prices, log, now,
    // fixed in code, so a model can never be charged at another model's price
    models: MODELS,
    timeoutMs: config.agentTimeoutMs, maxInflight: config.agentMaxInflight,
    stopFile: path.join(config.agentStateDir, 'AGENTS_STOP'),
  });
}

const SHUTDOWN_GRACE_MS = 3000;

function createApp(config, log, { clock, agentKey, agentTransport } = {}) {
  const realClock = clock || { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h) };
  const agents = config.aiAgentMode === 'on' ? createAgents(config, log, { agentKey, agentTransport }) : null;
  let hub = null;
  const lobby = agents
    ? new Lobby(config, realClock, { agents, presence: (id, tid) => (hub ? hub.isPresent(id, tid) : false) })
    : new Lobby(config, realClock);
  hub = new SseHub({ lobby, log, maxPerIp: config.maxStreamsPerIp, maxTotal: config.maxStreamsTotal });
  const routes = createRoutes({ lobby, hub, config, log });
  const serveStatic = createStatic(path.join(__dirname, '..', 'public'));
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  const startedAt = Date.now();

  lobby.on('tournament', (e) => {
    const fields = { tournamentId: e.id, format: e.format, humans: e.humans };
    if (e.event === 'failed') log.error('tournament failed', { ...fields, err: e.err });
    else log.info(`tournament ${e.event}`, fields);
  });

  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (e) {
      // nothing thrown while handling one request may stop the process (and every game with it)
      log.error('request handler failed', { err: e });
      if (!res.headersSent) sendJson(res, 500, { error: 'Something went wrong on the server' }); else res.destroy();
    }
  });

  function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { error: 'Bad request' }); }
    if (url.pathname === '/healthz') {
      const mem = process.memoryUsage();
      return sendJson(res, 200, {
        ok: true, draining: lobby.draining, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        streams: hub.size, sessions: lobby.sessionCount(), tournaments: lobby.tournaments.size, running: lobby.running().length,
        rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576),
        eventLoopP99Ms: Math.round(loopDelay.percentile(99) / 1e6),
        ...(agents ? { agents: agents.status() } : {}),
      });
    }
    if (url.pathname.startsWith('/api/')) return routes(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
    return serveStatic(req, res, url);
  }
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.on('clientError', (err, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });

  /** Graceful stop. Resolves when the process may exit. */
  async function stop({ drain }) {
    if (drain && config.drainOnShutdown) {
      log.info('draining: no new games, running games with players finish', { maxSeconds: config.drainMaxSeconds });
      lobby.drain();
      hub.setNotice('The server restarts after the games in play finish. New games will open again in a few minutes.');
      const deadline = Date.now() + config.drainMaxMs;
      while (!lobby.drained() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        lobby.drainTick();
      }
      log.info(lobby.drained() ? 'drain complete' : 'drain time limit reached', { running: lobby.running().length });
    }
    lobby.stop();
    if (agents) agents.ledger.stop();
    hub.closeAll();
    loopDelay.disable();
    // Stop accepting, close idle keep-alive sockets, then give in-flight requests a short grace
    // period. After it, every remaining connection is destroyed, so no client (for example one that
    // never finishes sending its request) can hold up a restart.
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(hard); resolve(); } };
      const hard = setTimeout(() => { server.closeAllConnections(); finish(); }, SHUTDOWN_GRACE_MS);
      server.close(finish);
      server.closeIdleConnections();
    });
  }

  return { server, lobby, hub, stop, agents };
}

function main() {
  let config;
  try { config = parse(process.env); } catch (e) {
    if (e instanceof ConfigError) { process.stderr.write(`${e.message}\n`); process.exit(78); }
    throw e;
  }
  const log = createLogger({ level: config.logLevel });
  let app;
  try { app = createApp(config, log); } catch (e) {
    if (e instanceof StartupError) { log.error('cannot start', { reason: e.message }); process.exit(78); }
    throw e;
  }
  app.server.listen(config.port, () => log.info('listening', { port: config.port, config }));

  let stopping = false;
  const onSignal = (sig) => {
    if (stopping) { log.warn('second signal, exiting now', { sig }); process.exit(1); }
    stopping = true;
    log.info('shutdown requested', { sig });
    app.stop({ drain: true }).then(() => process.exit(0), (e) => { log.error('shutdown failed', { err: e }); process.exit(1); });
    // last line of defence: never outlive the drain limit by more than a few seconds
    const limit = (config.drainOnShutdown ? config.drainMaxMs : 0) + SHUTDOWN_GRACE_MS + 5000;
    setTimeout(() => { log.error('shutdown took too long, exiting', { limitMs: limit }); process.exit(1); }, limit).unref();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  process.on('uncaughtException', (e) => { log.error('uncaught exception', { err: e }); process.exit(1); });
  process.on('unhandledRejection', (e) => { log.error('unhandled rejection', { err: e }); });
}

if (require.main === module) main();

module.exports = { createApp, StartupError };
