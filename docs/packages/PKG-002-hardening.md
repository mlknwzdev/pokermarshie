# PKG-002 hardening

<!--
  Component:    PokerMarshie docs
  File:         docs/packages/PKG-002-hardening.md
  Purpose:      Work-package instruction for PKG-002
  Version:      1.0.1
  Last updated: 2026-12-18
  Author:       Claude (architect)
  Change log:   1.0.1 2026-12-18 full header (review L6); 1.0.0 2026-12-18 first version
  Architecture: Documentation only.
-->

Mode: code only. Base: claude/sng-holdem-v1 (PKG-001). Money review: not needed (no money, pricing, auth or migrations; play chips only).

## Scope
1. Split `src/server.js` into modules: `config.js` (validated, frozen settings), `log.js` (JSON lines), `http/util.js`, `http/static.js`, `http/ratelimit.js`, `http/sse.js` (live-update hub), `http/routes.js` (API). `server.js` only wires them and owns the lifecycle.
2. Abuse limits: live streams per client IP and in total, sessions in total, new sessions per IP per minute, bounded rate-limit tables. Client IP from `X-Forwarded-For` only when `TRUST_PROXY=1` (Caddy in front), using the entry Caddy appended.
3. Drain mode behind the switch `DRAIN_ON_SHUTDOWN` (default 0). On SIGTERM with the switch on: no new games start, open registrations close with a notice, bot-only games stop, games with a human still in them play to the end (cap `DRAIN_MAX_SECONDS`), then exit. With the switch off, shutdown is unchanged.
4. Rule fix: several short all-in raises that together reach a full raise reopen betting for players who already acted.
5. Internal metrics on `/healthz` (still blocked at Caddy): streams, sessions, games, memory, event-loop delay.
6. `scripts/loadtest.js` (standard library) and recorded results.

## Must not change
Game rules other than item 4; API paths and payloads used by the web client; no new dependencies; no published ports.

## Tests required
Config validation, rate limiter, stream caps, drain with switch on and off, cumulative short raises, HTTP-level tests (cross-origin refused, JSON required, cookie flags, spectators never receive hidden hole cards).
