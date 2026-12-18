# PKG-005 design: AI agent players backed by Claude models (v0.3.1, design only)

<!--
  Component:    PokerMarshie docs
  File:         docs/design/PKG-005-agent-players_v0.3.1.md
  Purpose:      Design, spend controls and threat model for AI seats played by Claude models
  Version:      0.3.1
  Last updated: 2026-12-18
  Author:       Claude (architect)
  Change log:   0.3.1 2026-12-18 PKG-005a code review: one start-up rule for an unusable ledger (section 9 now
                matches section 6); measured reserve figures; models fixed per level; Pro cap at registration;
                presence per game
                0.3.0 2026-12-18 design review round 2 (FAIL: 3 medium): crash-safe ledger (N1), per-client
                rule defined (N2), autopilot epoch in the stale check (N3), lows N4-N10
                0.2.0 2026-12-18 design review round 1 (FAIL: 2 high, 9 medium): budget in money with
                reservations and a persisted ledger (H1, H2), settle-once inside the game guard (M1),
                dedicated agent view with no names (M2), presence rule and per-client caps (M3),
                worked cost examples (M4), runtime stop file (M5), separate autopilot switch (M6),
                fixed host and injected test transport (M7), strict response handling (M8), autopilot
                ends with presence (M9), lows L1-L12
                0.1.0 2026-12-18 first draft
  Architecture: Documentation only. Builds on main at a97462b.
-->

## 1. PM's direction (word for word, 18 Dec 2026)

> "how are we integrating the agentic player in it ? and which model should it use?"
> "can a user request a model as they require on a seat?"
> "proceed with your recommendations"

The recommendations approved:
1. **Option 1 first:** each format is offered at two AI levels (the model for each level is fixed in code, so a model is never charged at another model's price). **Standard:** AI seats use Claude Haiku 5.5. **Pro:** AI seats use Claude Sonnet 5.5. Players choose by which game they join.
2. **Option 2 next:** a player can put their own seat on autopilot with a model from the same list. The seat then shows a visible "AI" badge to everyone.
3. Models come only from a server-side list. Players never type model names or supply API keys. Opus and Fable are not offered.
4. Everything ships switched off. Turning it on, and every spend limit, are the PM's decisions.

## 2. Packages and switches

| Package | Delivers | Switch (default) | Depends on |
|---|---|---|---|
| 5a | agent interface, in-house Claude API client, spend ledger, Standard/Pro games | `AI_AGENT_MODE=off` | none |
| 5b | autopilot for a player's own seat, with badge | `AI_AUTOPILOT=off` | 5a, with `AI_AGENT_MODE=on` |

Both switches, every spend limit, the model list and price table, and the key and its billing account are **PM-only** (the guide's rule for money switches). Both packages need the general review and the money-and-security review.

**Recommended rollout:** turn on 5a; watch a week of spend metrics; then decide 5b.

## 3. How an AI seat decides

```
Table, AI seat to act
  -> AgentRouter.decide(agentView, tier, deadline)
       tier rules           -> bot.js (today, synchronous)
       tier haiku | sonnet  -> ClaudeAgent (async)
                               no budget / breaker open / stop file / no human present -> bot.js
  -> settleOnce(action)  runs inside t._guard: validate, then Table._apply
```

**Settle once (M1).** When a model call starts, the table arms one deadline timer through `Table._later`, so it is guarded like every other timer. Then exactly one of these happens:
- the answer arrives before the deadline: it is applied through `settleOnce`, and the timer is cancelled;
- the deadline fires: the built-in strategy acts through the same `settleOnce`.

`settleOnce` runs inside `t._guard`, so a fault ends the game (`fail()`) rather than stalling the table. An answer that arrives after settlement is dropped, though its cost is still recorded (section 6). Whenever the fallback wins, settle-once also destroys the in-flight request at once, so it frees its slot (N6).

**Stale check (L1).** An answer is applied only if all of these still hold:
```
table.hand === capturedHand && hand.actionSeq === capturedSeq && hand.toAct === seat
  && !hand.awaitingAdvance && tournament.state === 'running' && table.seats[seat].id === capturedPlayerId
  && seatState.autopilotEpoch === capturedEpoch
```
`autopilotEpoch` is a per-seat counter that goes up on every autopilot change (on, off, or ended because the owner is gone or the cap was hit) (N3). On any change during a pending call, settle-once cancels that call, and the rest of the turn runs on the human turn timer, started fresh from the moment of the change.
Moves and merges in the 18-player format can't happen during a call, because they only run between hands.

**Timing (L2, L3).**
- An action is applied at the later of the model's answer and a random "think time" (0.7–2.2 s, as the built-in bots use).
- The fallback fires at a random point 0.5–1.0 s before the deadline, so neither path has a fixed tell.
- `AGENT_TIMEOUT_MS` (default 6 s) must be at least 2 s less than `ACTION_SECONDS`; start-up refuses a configuration that breaks this.

**Illegal answers (L7).** The tool schema says the amount means "raise to". An illegal raise becomes a call when there is something to call, otherwise a check. An illegal amount is clamped by the engine as today. Every correction is counted in metrics.

## 4. What the model sees (M2, L12)

**A dedicated projection `agentView(hand, seat)`.** It never reuses `Table.view()` or the log, both of which contain names. It holds:
- own hole cards, the board, the street, the pot, own stack and current bet;
- legal actions: amount to call, minimum and maximum raise-to;
- blinds and ante, players left, entrants, places paid;
- every seat by number only: stack, bet, folded, all-in;
- this hand's actions as `{seat, street, type, amount}`.

**Structured action history.** `Hand` gains an `actions[]` array written by `act()` and `start()` (blinds). It is internal and not part of any API or stream output, so behaviour with the switch off is unchanged (see section 9 for the definition).

**Property test.** For thousands of random hands, the serialised prompt never contains any player's name, and never contains any card except the seat's own hole cards and the board.

**Privacy note (L12).** The help text says: "AI levels and autopilot send the game state (cards, bets, seat numbers, no names) to Anthropic to choose actions." The game state of an autopilot player is their own.

## 5. Claude API client (M7, M8, L4, L5)

- **Fixed host.** `https://api.anthropic.com/v1/messages` is a constant in the code. No environment variable can change the host or the protocol. Tests inject a transport only through a `createApp` option.
- **TLS.** Certificate checks are always on. A start-up check refuses to run if `NODE_TLS_REJECT_UNAUTHORIZED=0`, and a test checks the client never sets `rejectUnauthorized: false`.
- **Request.** Headers `x-api-key`, `anthropic-version` (a constant) and `content-type`. Body: `model`, `max_tokens` 300, `system`, `messages`, the `act` tool, and `tool_choice: {"type": "tool", "name": "act"}`. No `Accept-Encoding` header, so responses come uncompressed.
- **Whole-exchange deadline.** One deadline covers connect, headers and body. When it passes, the socket is destroyed (`req.destroy()`), so a slow response can never keep holding a slot. Bodies are capped at 64 KiB.
- **Strict parsing.** Inside try/catch, an answer is accepted only if all of these hold:
  - `stop_reason === "tool_use"`;
  - there is exactly one `tool_use` block, named `act`;
  - `action` is one of the enum values;
  - `amount`, when present, is a safe integer.

  Anything else counts as invalid and the fallback acts. That includes the stop reasons `refusal`, `max_tokens`, `pause_turn` and `model_context_window_exceeded`, and any text-only answer.
- **Errors.**

| Status | Handling |
|---|---|
| 429, 529 | fallback acts; the circuit breaker opens, respecting `retry-after` |
| 500, 504, timeouts, connection resets | fallback acts; counted by the breaker |
| 400 | fallback acts and the request-id is logged; counted by the breaker (N5); agents stay on (one bad state must not switch everything off) |
| 401, 402, 403, 404 | configuration problem (key, billing, permission, model retired): agents switch off until restart, and an error is logged |
| 409, 413 | treated as invalid, fallback acts |

- **Circuit breaker.** It opens after 5 failures within the last 20 calls, not only 5 consecutive ones (H1), and stays open for 60 s or `retry-after`, whichever is longer.
- **The key.** It is read from a secret file (`/run/secrets/anthropic_api_key`) by the agent module only. It never enters the `config` object, the logs, `/healthz` or errors. Log redaction also covers keys named like `api_key` and values that look like `sk-ant-…`. The value pattern is also applied to error messages and stacks (N9). A test runs with a sentinel key and checks every log line, `/healthz` and error output for it. Test fixtures don't look like real keys, so the secret scan stays clean.

## 6. Money: budget, reservations, ledger (H1, H2, M4, L8)

**Budget in money.** Limits are in US dollars (stored as micro-dollars), using a price table in config that the PM sets. Prices from the pricing page, 18 Dec 2026:

| Model | Input $/MTok | Output $/MTok |
|---|---|---|
| Claude Haiku 5.5 (`claude-haiku-5-5`) | 0.10 | 0.50 |
| Claude Sonnet 5.5 (`claude-sonnet-5-5`) | 2.00 | 10.00 |

**Reserve before every call.** Before a call, the worst case is reserved: the UTF-8 byte length of the request body, as an upper bound on input tokens (N4), plus `max_tokens` (300), at the model's price. After the answer, the real `usage` replaces the reservation. If there is no usage (timeout, reset, an answer after settlement, an error), **the reservation stays charged**. So the ledger can only over-count, never under-count. A call is refused when its reservation would go over a limit.

**Persisted ledger (N1).** Reservations and settlements are appended to `/var/lib/pokermarshie/spend-YYYY-MM-DD.log` on a small writable Docker volume, `pokermarshie_state`. The ledger is crash-safe:
- Each line is one JSON object written with `fs.appendFileSync`. The request is sent only after that call returns.
- If the append fails (disk full, volume missing), no call is made: the decision falls back, and agents pause ("Claude paused") until a write succeeds. The ledger fails closed.
- Every reservation has an id. Its settlement is written to the **same day's file as the reservation**, even after midnight UTC.
- At start-up, today's file is summed. A malformed or truncated line (for example a crash mid-write) counts as one maximum reservation, and the sum never throws.
- If the ledger can't be used at start-up, the poker service still starts, with agents paused ("Claude paused"). Agents never pause silently: the reason shows on `/healthz` and in the log.

Restarts and crash loops therefore never reset the budget. The file holds no prompts, cards or names: only time, game id, model, reserved and actual micro-dollars. Files older than 35 days are deleted by the service at start-up and daily.

**Volume (N10).** `pokermarshie_state` is a named volume in `docker-compose.yml`, owned by the container user (uid 1000, `node`), mounted read-write at `/var/lib/pokermarshie`, while the rest of the container stays read-only. There is a single writer: one container (the fixed `container_name`, plus the start-up check below). Backups of the volume are optional; the Console limit is the backstop.

**Hard ceiling outside the service (A5, N5).** The PM sets a monthly spend limit on a dedicated key and workspace in the Anthropic Console. That limit holds even if this service's ledger were lost. Recommendation: daily budget × 31 ≤ the monthly limit (for example $20/day with $620/month), or accept the monthly limit as the backstop that ends spending early in the month. The live smoke test records which status the Console limit returns. Repeated 400s count toward the breaker, so they can't flood the log.

**Worked examples.** Measured from the bot simulations: about 1,200 input tokens and about 60 output tokens per call.
- Cost per call: Haiku about $0.00015; Sonnet about $0.0030. Reserves are measured from real request sizes, by the byte-length rule: Haiku $0.00032–$0.00066, Sonnet $0.0065–$0.0134 (2–9 seats, preflop to river). Calls that fail stay charged at these figures, so failures use the budget 2–4.5× faster than settled calls.
- Calls per game are AI decisions: about 50 for heads-up, about 1,200 for 6-max, about 1,500 for 9-max and about 2,000 for 18 players.

| Format | Standard (Haiku) per game | Pro (Sonnet) per game |
|---|---|---|
| Heads-Up | ~$0.01 | ~$0.15 |
| 6-Max | ~$0.18 | ~$3.60 |
| 9-Max | ~$0.23 | ~$4.50 |
| 18 Players | ~$0.30 | ~$6.00 |

**Proposed limits (PM decision A1):**

| Limit | Default | When reached |
|---|---|---|
| Daily budget (UTC day) | $20 | every AI seat uses the built-in strategy until the next UTC day; labels change (section 7) |
| Per game | 40% of the daily budget ($8) | the rest of that game uses the built-in strategy |
| Pro games with a human in them at once | 2 | a further Pro game cannot take its first player (refused with a reason) |
| Concurrent requests | 8 | extra decisions fall back |
| Warning | 80% of the daily budget | logged at warn level |

At $20 a day that is about 4 Pro 9-max games, or about 85 Standard 9-max games. Prompt caching of the fixed system prompt could cut input costs further; that is a later optimisation and needs no design change.

## 7. Who triggers spend: presence and abuse (M3, M9, L6, L9)

**A human is present** in a game when all of these hold (presence is counted per game: having another page open does not count):
- they are still in it (`place == null`);
- they are not sitting out;
- they are not on autopilot;
- their browser has a live update stream open for that game, or had one within the last 60 s.

Model calls are made only while a game has at least one present human. Otherwise every AI seat uses the built-in strategy, so a guest who registers and closes the tab spends nothing.

**Per-client limits (N2)** (keyed as today: IPv4 address, or IPv6 /64):
- At most `PRO_REGISTRATIONS_PER_CLIENT` active Pro registrations per client (default 3, PM-only). This allows friends or colleagues on one network, but not one person filling every Pro seat.
- When the limit is reached, registration is **refused with a reason** ("Too many Pro seats from your network right now"), never silently downgraded.
- A game is not charged to any client. Spend is capped per game and per day (section 6), so per-client limits only control who can join Pro games. No game silently switches to the built-in strategy because of another game.

**Labels follow the live state (L6).** AI seats show their current decision maker: "AI (Claude Sonnet)", or "AI (built-in), Claude paused" during a breaker pause, a stop, or a per-game or daily budget limit. The lobby shows Pro as unavailable once the daily budget is spent.

**Lobby rule (L9).** With the switch on, there is one open game per format *and level*. `_ensureOpen` also runs on `finished`.

## 8. Autopilot (5b, switch `AI_AUTOPILOT`)

- **Who can use it.** A seated, present human in an agent-enabled game can turn it on: Claude Haiku in any agent game, Claude Sonnet only at Pro tables. Turning it on or off is rate-limited to once every 30 s.
- **Badge.** While it is on, everyone sees an "AI" badge on that seat, and the hand log says who switched autopilot on and with which model.
- **Presence (M9).** Autopilot ends by itself when its owner's update stream has been gone for 60 s. The seat then goes back to the normal turn timer, so the usual timeout leads to sitting out. An autopilot seat therefore never keeps a game "human present".
- **Limits.** Each player gets `AUTOPILOT_DECISIONS_PER_DAY` (default 300) and each client 600. When either runs out, autopilot switches off and the seat goes back to normal timers. It does **not** keep playing on the built-in strategy.
- **Sitting out (L3).** A seat that is sitting out cannot turn autopilot on; the player first presses "I'm back".
- **During a pause (N7).** An autopilot seat calls the model only while its owner's update stream is live. During a breaker pause, the stop file, or a budget limit, the autopilot seat plays on the built-in strategy, and its label says "AI (built-in), Claude paused". Other AI seats still need a present human, as in section 7.

## 9. Switch behaviour, emergency stop, rollout (M5, M6, L10)

**"Unchanged when off" means:** with both switches off, game results for a fixed deck and seed, every API response, and every live-update message are identical to main a97462b. No outbound connection is made, and the key file is never read. `/healthz` gains agent fields only when the switch is on. The redaction change applies in both modes, and it can only remove secret-looking values.

- **`AI_AGENT_MODE=on`:** start-up refuses if the key file is missing, a price is below 0.01 USD per million tokens or an output price is below its input price, the daily budget is 0, or the timeout rule is broken. An unusable state volume does **not** refuse start-up: the poker service starts with agents paused, as section 6 says, and the reason shows on `/healthz`.
- **Emergency stop (M5), with no restart and no lost games:** creating the file `/var/lib/pokermarshie/AGENTS_STOP` sends every AI seat to the built-in strategy within 5 s. Removing it resumes. The labels show "Claude paused". For a last resort, revoking the key in the Console leads to 401, which switches agents off (section 5).
- **Turning a switch off** needs a restart. With `DRAIN_ON_SHUTDOWN=1`, running games finish first, using the built-in strategy once the stop file is in place. Without drain, the restart ends running games as today. The stop file is the way to stop spend without ending games.

## 10. Threat model

| Threat | Mitigation |
|---|---|
| Hidden cards leaked to a model or to players | dedicated agent view with own cards only; property test; answers are actions, never shown as text |
| Prompt injection through player text | no player text anywhere in the prompt; seat numbers only |
| Runaway bill | reservations before calls; failures stay charged; persisted ledger; daily, per-game, Pro and concurrency limits; presence rule; stop file; Console ceiling |
| Spend reset by restarts | the ledger is read at start-up |
| Abuse by guests | presence rule, per-client limits, autopilot limits |
| Key leak | secret file read only by the agent module; never in config, logs, health or errors; sentinel test; redaction |
| Key sent to the wrong host | host fixed in code; TLS always verified; test transport only through code |
| Slow or broken API stalls games | whole-exchange deadline below the turn timer; guarded settle-once; breaker; fallback |
| Model breaks the rules | engine legality check; call/check substitution; clamping |
| Misleading labels | labels follow the live decision maker; AI badge for autopilot |
| Data sent to a third party | game state only, no names, ids or IPs; disclosed in the help text |

## 11. Testing (L11)

- **Mock API.** Injected transport, deterministic, settling through `clock.setTimeout` in virtual-time tests. Cases:
  - good answer; invalid tool input; text-only answer; each non-`tool_use` stop reason;
  - slow headers; slow body; oversized body; malformed JSON; connection reset; missing `usage`;
  - status 429 with `retry-after`, 529, 500, 400, 401, 404.
- **Whole tournaments in virtual time with mocked agents** that answer late, never, illegally, or after settlement. Every game must finish, conserve chips and assign places 1..N, with no stalled table.
- **Money.** The ledger survives a restart (sum read back); reservations are kept when there is no usage; each limit is reached in turn; the stop file takes effect within 5 s; the per-game limit is checked.
- **Security.** Sentinel-key scan of logs, health and errors; prompt property test; fixed host and TLS checks.
- **Switch off.** Identical results test against a97462b behaviour; no outbound connection; no read of the key file.
- **Live smoke test.** `scripts/agent-smoke.js` makes one real call for each model. It is run by the PM on the VM, because this workspace has no key and no route to the API.

## 12. Decisions for the PM

| # | Decision | Recommendation |
|---|---|---|
| A1 | Spend limits (section 6) | Daily $20, per game 40%, 2 Pro games at once; review after one week |
| A2 | Standard level uses Haiku (about $0.23 per 9-max game) | Yes, as approved |
| A3 | Turning `AI_AGENT_MODE` on | After deploy, key in place, live smoke test passed |
| A4 | Billing account and key | A dedicated key in its own workspace on the PM's Anthropic account |
| A5 | Hard monthly limit on that workspace in the Console | Yes, for example $300 per month |
| A6 | Turning `AI_AUTOPILOT` on | One week after A3, based on the spend metrics |
| A7 | Price table updates; confirm today's prices | The PM updates it when Anthropic changes prices |
| A8 | Blind level length for agent games (Pro decisions take longer, so fewer hands are played per level) (N8) | Measure in the smoke test; consider 5-minute levels for Pro |
