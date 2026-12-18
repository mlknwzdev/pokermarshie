# PKG-005 design: AI agent players backed by Claude models (v0.1.0, design only)

<!--
  Component:    PokerMarshie docs
  File:         docs/design/PKG-005-agent-players_v0.1.0.md
  Purpose:      Design, spend controls and threat model for AI seats played by Claude models
  Version:      0.1.0
  Last updated: 2026-12-18
  Author:       Claude (architect)
  Change log:   0.1.0 2026-12-18 first draft
  Architecture: Documentation only. Builds on main at a97462b.
-->

## 1. PM's direction (word for word, 18 Dec 2026)

> "how are we integrating the agentic player in it ? and which model should it use?"
> "can a user request a model as they require on a seat?"
> "proceed with your recommendations"

The recommendations approved:
1. **Option 1 first:** each format is offered in two AI levels. **Standard:** AI seats use Claude Haiku 5.5. **Pro:** AI seats use Claude Sonnet 5.5. Players choose by joining a game.
2. **Option 2 next:** a player can put their own seat on autopilot with a model from the same list. The seat then shows a visible "AI" badge.
3. Models come only from a server-side list. Players never type model names or supply API keys. Opus and Fable are not offered.
4. Everything ships behind a switch that is off. Turning it on, and the spending limits, are the PM's decision.

## 2. Packages

- **5a:** the agent interface, an in-house Claude API client, fallback, spend controls, and Standard/Pro games in the lobby.
- **5b:** autopilot for a player's own seat, with the badge. 5b depends on 5a.

Both need the general review and the money-and-security review, because the feature spends money on the API.

## 3. How an AI seat decides

```
Table (turn for an AI seat)
  -> AgentRouter.decide(seatView, tier, deadline)
       tier = rules          -> bot.js (today's built-in strategy, synchronous)
       tier = haiku | sonnet -> ClaudeAgent (async HTTPS call)
                                on timeout / error / refusal / invalid / budget spent -> bot.js
  -> Table validates against Hand.legalActions and applies
```

- **One entry point.** Every AI seat goes through the same `decide()` call. The built-in strategy (`bot.js`) stays the safety net for every failure.
- **Deadline.** A model call gets at most `AGENT_TIMEOUT_MS` (default 6 s, always less than the turn timer). After it, the built-in strategy acts, so a game never waits on the network.
- **Stale answers are dropped.** Before applying an answer, the table checks that the same hand is still running, that it is still this seat's turn, and that the hand's action sequence number is unchanged. If any of these changed (the game was cancelled, failed, or the hand moved on), the answer is thrown away.
- **Validation.** The answer is checked against the legal actions exactly like a human action. An illegal action, or an amount outside the allowed range, is clamped if it is a raise and otherwise replaced by check or fold. This is counted in metrics.
- **No humans, no model calls.** Model calls are made only while at least one human is still in the game. Bot-only games and games where every human has busted use the built-in strategy, so no money is spent on games nobody is playing.

## 4. What the model sees (prompt) and returns

- **System prompt:** fixed text in the code. It sets out No-Limit Hold'em tournament play, the tier's playing style, and the instruction to answer only by calling the `act` tool.
- **User message:** a JSON object built by the server, never free text:
  - own hole cards, board, street, pot, own stack and bet, legal actions (call amount, min/max raise);
  - blinds and ante, players left, seats with stacks, bets and folded/all-in status;
  - this hand's actions as `{seat, street, type, amount}`;
  - the tournament stage (players left out of entrants, places paid).
- **Never in the prompt:** player names, chat, or any other text a player typed. Seats are identified by number only. This removes the prompt-injection path entirely (a player named "ignore your instructions" never reaches the model). No other player's hidden cards are ever included; the view is built with the same per-viewer filter as the web client.
- **Output:** `tool_choice: {"type": "tool", "name": "act"}`, where tool `act` has `{action: fold|check|call|raise|allin, amount?: integer}`. `max_tokens` is 300. Text output, a `refusal` stop reason, or a missing tool call all count as invalid, and the fallback acts.
- **No personal data sent:** no names, no user ids, no IP addresses.

## 5. Claude API client (in-house, standard library)

- `node:https` POST to `https://api.anthropic.com/v1/messages`, with headers `x-api-key`, `anthropic-version` (a constant, set in config), and `content-type: application/json`. No SDK, as the guide requires.
- **Connections:** a keep-alive agent with a cap on concurrent requests (`AGENT_MAX_INFLIGHT`, default 8). A request that cannot get a slot within its deadline goes straight to the fallback.
- **Errors:**
  - 429 and 529: no retry inside the turn (the fallback acts); they open the circuit breaker below.
  - 5xx and timeouts: count toward the circuit breaker.
  - 400, 401, 402 and 403: logged as errors and switch agents off until restart, because they are configuration problems that retrying cannot fix.
  - The `request-id` header is logged; the request body and the key never are.
- **Circuit breaker:** after 5 consecutive failures, all agent seats use the built-in strategy for 60 s, then try again.
- **The key:** `ANTHROPIC_API_KEY` from a Docker secret or env file on the server. Start-up checks only that it is present. It is never logged; the log redaction gets `api[-_]?key` added to its pattern. If the key is missing and the switch is on, the service refuses to start.

## 6. Spend controls (money; values are PM decisions)

| Control | Default proposal | Effect when reached |
|---|---|---|
| Calls per game | 1,500 | rest of the game uses the built-in strategy |
| Tokens per day (input + output, from `usage`) | 2,000,000 | all agent seats use the built-in strategy until midnight CET |
| Pro games running at once | 3 | Pro games are not opened beyond this |
| Concurrent requests | 8 | extra decisions fall back |
| `max_tokens` per call | 300 | n/a |

- Usage is counted from each response's `usage` field and shown on `/healthz` (internal). A warning is logged at 80% of the daily budget.
- The lobby shows a Pro game as "Pro (AI by Claude Sonnet)". If the daily budget is spent, the lobby says so and offers only Standard games running the built-in strategy, so players are never misled about what they play against.

## 7. Lobby and UI (5a)

- Switch off: the lobby is exactly as today.
- Switch on: each format keeps one open game per level (Standard and Pro). The waiting room and table show the level. AI seats show the model tier in their tooltip (for example "AI (Claude Haiku)").
- Bot-only games: at most `MAX_BOT_ONLY_GAMES`, as today. They always use the built-in strategy (section 3).

## 8. Autopilot (5b)

- **Where:** only in games where agents are on. A seated human can choose "Autopilot: Claude Haiku / Claude Sonnet / off" (Sonnet only at Pro tables).
- **Badge:** while on, every player sees an "AI" badge on that seat, and the hand log says "Rob switched autopilot on (Claude Haiku)".
- **Limit:** each player gets `AUTOPILOT_DECISIONS_PER_DAY` (default 300). Beyond it, autopilot uses the built-in strategy, and the player is told so.
- **Turning it off:** autopilot ends when the player switches it off or acts themselves. Timing out still leads to sitting out as today. Autopilot is not offered as a way around sitting out: it must be switched on deliberately, and switching it on is rate-limited.

## 9. Switch and rollout

`AI_AGENT_MODE` = `off` (default) | `on`.
- **off:** behaviour is byte for byte as today. No network calls, no key needed, and the router is not used; `bot.js` is called directly as now. A test asserts this.
- **on:** needs the key at start-up. Switching it back to off is the first rollback step. There is no drain needed: a running Pro game continues with the built-in strategy for its AI seats, and the level label changes to "built-in AI".
- **Network:** the container needs outbound HTTPS to `api.anthropic.com`. The current `pokermarshie_edge` network allows it. No inbound change, and no Caddy change.

## 10. Threat model

| Threat | Mitigation |
|---|---|
| Hidden cards leaked to a model or back to players | the agent gets only its own seat's view; model answers are actions, never shown as text |
| Prompt injection through player-controlled text | no player text in prompts at all (seat numbers only) |
| Runaway API bill | per-game, per-day and concurrency caps; circuit breaker; no calls without a human in the game |
| Key leak | secret file; presence check only; log redaction; never in errors or the client |
| A slow or failing API stalls games | deadline below the turn timer; built-in fallback; stale-answer check |
| Model breaks the rules | same legality check as humans; clamp or check/fold |
| Unfair hidden bots | levels shown in the lobby; AI badge on autopilot seats; model named in tooltips |
| Personal data sent to a third party | none: no names, ids or IPs |

## 11. Testing

- **Mock API:** a local mock of the Messages API (standard library) for every test. It covers good answers, invalid tool input, refusal, text with no tool call, slow answers, 429, 529, 500 and 401, and usage counting. No live calls in automated tests.
- **Engine:** whole tournaments in virtual time with mocked agents that answer late, never, or illegally. Every game must finish, conserve chips and show the right places.
- **Switch off:** byte-identical test (same results with the router absent).
- **Live smoke test:** `scripts/agent-smoke.js` makes one real call with the key. Run by the PM on the VM, because this workspace has no key and no network route to the API.

## 12. Decisions for the PM

| # | Decision | Recommendation |
|---|---|---|
| A1 | Spend limits (section 6) | Accept the defaults, review after a week |
| A2 | Standard level: Haiku, or the free built-in strategy? | Haiku (as approved) |
| A3 | Turning `AI_AGENT_MODE` on | After the deploy, when the key is in place and the live smoke test passes |
| A4 | Which account and key pays | The PM's Anthropic API account; a separate key just for this service |
