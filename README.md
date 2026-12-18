# PokerMarshie

<!--
  Component: PokerMarshie · File: README.md · Version: 1.2.0 · Last updated: 2026-12-18 · Author: Claude (architect)
  Change log: 1.2.0 2026-12-18 Claude AI levels and autopilot (PKG-005a/b); 1.1.0 2026-12-18 limits, drain mode, load test (PKG-002); 1.0.0 2026-12-18 first version
-->

No-Limit Texas Hold'em **Sit & Go** tournaments in the browser, modelled on PokerStars Sit & Go:

| Format | Tables | Paid places (share of prize) |
|---|---|---|
| Heads-Up | 1 table, 2 seats | 1st 100% |
| 6-Max | 1 table, 6 seats | 65 / 35 |
| 9-Max | 1 table, 9 seats | 50 / 30 / 20 |
| 18 Players | 2 tables of 9, balanced as players bust, merged into a final table at 9 left | 40 / 30 / 20 / 10 |

- Every Sit & Go starts on a timer. Players take seats until the clock reaches zero.
- Any seat no human has taken is filled by an AI player when the timer ends, so every table starts full.
- A new Sit & Go of the same format opens the moment one starts.
- Play chips only: there are no buy-ins, wallets or real-money prizes. The prize share is shown as a percentage.

## Run it locally

Needs Node.js 22 or later. There is nothing to install: the service uses the Node standard library only.

```
npm test            # engine + whole-tournament simulations
npm run dev         # 15-second start timers, 90-second blind levels
npm run secret-scan
node scripts/loadtest.js http://127.0.0.1:8080 1000 30 200   # see docs/LOADTEST.md
```

Open http://localhost:8080.

## Configuration

Environment variables (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 8080 | Port inside the container |
| `REGISTRATION_SECONDS` | 60 | Start timer of each Sit & Go |
| `LEVEL_SECONDS` | 180 | Blind level length |
| `ACTION_SECONDS` | 20 | Time a human has to act before an automatic check/fold |
| `MAX_BOT_ONLY_GAMES` | 1 | Games allowed to start with no human seated (gives the lobby a table to watch). At 0, a timer that ends with no human restarts. |
| `MAX_RUNNING` | 30 | Cap on running games |
| `START_WHEN_FULL` | 0 | 1 = deal as soon as every seat is taken by humans instead of waiting for the timer |
| `KEEP_FINISHED_MINUTES` | 15 | How long finished games stay in the lobby |
| `TRUST_PROXY` | 0 (1 in compose) | Take the client IP and HTTPS from Caddy's headers. Must be 1 behind Caddy, or every visitor shares one set of limits. Never set it when the port is reachable without Caddy. |
| `MAX_STREAMS_PER_IP` / `MAX_STREAMS_TOTAL` | 8 / 2000 | Open game windows per client (IPv6 grouped by /64) and in total |
| `MAX_SESSIONS` | 20000 | Player names in memory; when full, the longest-idle name not in a game is dropped |
| `SESSIONS_PER_IP_PER_MINUTE` | 6 | New player names per client per minute |
| `REQUESTS_PER_SECOND` | 15 | Actions and other POSTs per player per second |
| `DRAIN_ON_SHUTDOWN` | 0 | Switch: 1 lets running games finish before a restart |
| `DRAIN_MAX_SECONDS` | 1800 | Longest a restart waits for games |
| `LOG_LEVEL` | info | debug, info, warn or error (JSON lines) |

A wrong value (for example `LEVEL_SECONDS=abc`) stops the service at start-up with a message naming the setting.

### Claude AI players (switched off by default; turning them on is the PM's decision)

| Variable | Default | Meaning |
|---|---|---|
| `AI_AGENT_MODE` | off | on = each format is offered as Standard (AI seats played by Claude Haiku 5.5) and Pro (Claude Sonnet 5.5) |
| `AI_AUTOPILOT` | off | on = players may let Claude play their own seat (AI badge shown to everyone); needs `AI_AGENT_MODE=on` |
| `AGENT_DAILY_BUDGET_USD` | 20 | Spend limit per UTC day; then every AI seat uses the built-in strategy |
| `AGENT_GAME_BUDGET_PERCENT` | 40 | Share of the daily budget one game may spend |
| `AGENT_PRICE_HAIKU_IN` / `_OUT`, `AGENT_PRICE_SONNET_IN` / `_OUT` | 0.10 / 0.50, 2 / 10 | USD per million tokens; keep in line with Anthropic's pricing page |
| `AGENT_MAX_PRO_RUNNING` | 2 | Pro games with a human in them at once |
| `PRO_REGISTRATIONS_PER_CLIENT` | 3 | Pro seats per network |
| `AGENT_TIMEOUT_MS` | 6000 | Longest wait for a model answer (must be 2 s below the turn timer) |
| `AGENT_MAX_INFLIGHT` | 8 | Model requests at once |
| `AUTOPILOT_DECISIONS_PER_DAY` / `_PER_CLIENT` | 300 / 600 | Autopilot decisions per player / per network per day |
| `AGENT_KEY_FILE` | /run/secrets/anthropic_api_key | The API key file (never an environment variable) |
| `AGENT_STATE_DIR` | /var/lib/pokermarshie | Spend ledger and the `AGENTS_STOP` emergency-stop file |

How to turn them on, the emergency stop and the live smoke test: `deploy/docker-compose.agents.yml`. Design and threat model: `docs/design/PKG-005-agent-players_v0.3.1.md`.

## Deploy to the VM (Caddy in front)

The container publishes no port. Caddy is the only way in, and `/healthz` is blocked at Caddy.

[RUN ON THE VM]
```
sudo mkdir -p /opt/pokermarshie && sudo chown "$USER" /opt/pokermarshie
git clone https://github.com/mlknwzdev/pokermarshie /opt/pokermarshie
cd /opt/pokermarshie
docker compose up -d --build
docker compose ps        # should show "healthy" after ~15 s
```

**Caddy in Docker:** connect the Caddy container to the game's own network once, then add the site block from `deploy/Caddyfile.pokermarshie` (after setting the real host name) and reload Caddy.

[RUN ON THE VM]
```
docker network connect pokermarshie_edge <caddy-container-name>
```

**Caddy on the host:** start the game bound to loopback only and point Caddy at `127.0.0.1:8081`.

[RUN ON THE VM]
```
docker compose -f docker-compose.yml -f deploy/docker-compose.host-caddy.yml up -d --build
```

Changing the Caddyfile is a public route change, so it is the PM's step, per the workflow guide.

## How it is built

```
Browser ── HTTPS ──> Caddy ──> pokermarshie container (node:http, no published port)
                                 src/server.js        wiring, health, drain and shutdown
                                 src/config.js, log.js  validated settings, JSON logs
                                 src/http/            routes (API), sse (live updates), static, ratelimit
                                 src/lobby.js         open Sit & Gos, sessions, one game per player
                                 src/engine/tournament.js  timers, AI fill, blinds, balancing, places
                                 src/engine/hand.js   one hand: betting, side pots, showdown
                                 src/engine/evaluator.js, cards.js, bot.js
```

Conventions: every file starts with the header block from the workflow guide, except `package.json` (JSON allows no comments; its fields name, version and description serve as the header).

See `docs/DESIGN_v1.1.0.md` for rules and decisions, and `docs/FEATURES.md` for the features record.
