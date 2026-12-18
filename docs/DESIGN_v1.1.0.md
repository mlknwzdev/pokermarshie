# PokerMarshie design, v1.1.0

<!-- Component: PokerMarshie · File: docs/DESIGN_v1.1.0.md · Version: 1.1.0 · Last updated: 2026-12-18 · Author: Claude (architect) -->

## PM's request, word for word

> create a texas holdem Poker game
> on the UI I want to see 2 people table, 6, 9, 18 ( following pokerstars example).
> all games start on a set timer,
> if a human does not take a seat then ai agent is auto assigned to the table to fill it up.
> sit and go games

## Decisions made by the architect within that direction

| # | Decision | Why | Change it with |
|---|---|---|---|
| 1 | 18 players = two 9-seat tables that merge into a final table | That is how PokerStars runs 18-player Sit & Gos. An 18-seat single table does not exist there. | Ask; a single 18-seat table would be a new table layout |
| 2 | Games deal when the timer ends, even if full earlier | "all games start on a set timer" | `START_WHEN_FULL=1` |
| 3 | At most 1 game may start with no human (`MAX_BOT_ONLY_GAMES`) | Keeps the lobby lively without unbounded CPU use | Environment variable |
| 4 | Play chips only, prize shown as a percentage | Any wallet or buy-in is money logic and needs its own design package and money review | New design package |
| 5 | Standard library only, Server-Sent Events + POST instead of WebSockets | Workflow guide: no third-party code | n/a |
| 6 | All state in memory; a restart ends running games | First version; no database needed yet | Design package for persistence |
| 7 | Names only, no passwords; session is an HttpOnly cookie | No accounts were asked for | Design package for accounts |

## Game rules implemented

- No-Limit Hold'em, 1,500 starting chips, turbo blind schedule (10/20 rising; antes from level 7), 3-minute levels by default.
- Heads-up: the button posts the small blind and acts first pre-flop and last after the flop.
- Minimum raise = size of the last full raise. A short all-in raise does not reopen betting for players who have already acted, unless short raises since their last action add up to a full raise (v1.1.0).
- Uncalled bets are returned at the end of each betting round. Side pots are built from each player's total contribution; odd chips go to the first winner left of the button.
- Moving button. Random seating at the start; random seat and a new button draw at the final table.
- Busting on the same hand: the player who started the hand with more chips finishes higher; with equal stacks, the player earlier in the hand's order (closer to the button's left) finishes lower.
- 18 players: after each hand, a table with 2+ more players than the other moves a non-button player to it. When everyone fits on one table, both tables wait for their hands to finish and merge.
- Human turn timer (20 s). Two timeouts in a row = sitting out (auto check/fold quickly) until the player presses "I'm back".

## AI players

Five styles (tight-passive, tight-aggressive, loose-aggressive, calling station, maniac). Pre-flop: Chen score adjusted for position, table size and stack depth (push/fold at 12 big blinds or less). After the flop: Monte Carlo equity against random hands for each live opponent, compared with pot odds. Bots only see their own cards.

## Service structure (v1.1.0, PKG-002)

`src/server.js` wires the parts and owns start-up and shutdown. `config.js` validates every setting and refuses to start on a bad value. `log.js` writes JSON lines and redacts secret-looking keys. `http/routes.js` is the API, `http/sse.js` the live-update hub (shared work is serialised once per change, streams are flushed on short timers, slow clients are dropped), `http/static.js` serves the web client from memory, `http/ratelimit.js` is a bounded rate limiter. An error inside one game ends that game only; the server and other games carry on.

## Limits (v1.1.0)

Live streams per client IP (8) and in total (5,000); sessions in total (20,000); new sessions per IP per minute (6); requests per user or IP per second (15); request body 4 KiB; request and header timeouts. Behind Caddy (`TRUST_PROXY=1`) the client IP is the address Caddy appended to `X-Forwarded-For`; earlier entries can be forged and are ignored.

## Drain mode (v1.1.0, switch `DRAIN_ON_SHUTDOWN`, default off)

With the switch on, a stop signal closes registration with a notice to players, ends bot-only games, and lets games with a human still playing finish, up to `DRAIN_MAX_SECONDS` (30 min). `stop_grace_period` in compose is 31 min so Docker does not cut it short. With the switch off, a stop is immediate, as in v1.0.0.

## Security notes

- Cookie: HttpOnly, SameSite=Strict, Secure behind HTTPS. POSTs must be JSON and same-origin; per-user rate limit.
- Strict Content-Security-Policy (no inline scripts or styles, no third-party hosts).
- Hole cards are filtered per viewer on the server: a browser never receives other players' cards before showdown.
- Container: non-root user, read-only filesystem, all capabilities dropped, no published port.

## Open items (not done in v1.0.0)

- Persistence across restarts (drain mode covers planned deploys; a crash still ends running games).
- Accounts and passwords; reconnecting on another device needs the same browser cookie.
- Sound, chat, hand-history export, four-colour deck option.
- AI agents backed by an LLM (Claude Haiku/Sonnet), proposed to the PM 18 Dec; needs the PM's decision because it adds API spend.
