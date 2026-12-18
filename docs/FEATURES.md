# Features record

<!-- Component: PokerMarshie · File: docs/FEATURES.md · Version: 1.2.0 · Last updated: 2026-12-18 · Author: Claude (architect) -->

| Feature | Version | Status | Switch |
|---|---|---|---|
| Hold'em hand engine (betting, side pots, showdown) | 1.0.0 | Built, tested | always on |
| Sit & Go: Heads-Up, 6-Max, 9-Max, 18 Players (2×9 + final table) | 1.0.0 | Built, tested | always on |
| Start timer with AI fill of empty seats | 1.0.0 | Built, tested | `REGISTRATION_SECONDS` |
| Bot-only games for the lobby | 1.0.0 | Built | `MAX_BOT_ONLY_GAMES` (0 = off) |
| Deal early when full | 1.0.0 | Built, off by default | `START_WHEN_FULL` |
| AI players, 5 styles | 1.0.0 | Built | always on |
| Web lobby and tables (desktop + mobile) | 1.0.0 | Built, checked in Chrome | always on |
| Abuse limits (streams, sessions, requests) | 1.1.0 | Built, tested | settings in README |
| Drain mode for restarts | 1.1.0 | Built, tested, off by default | `DRAIN_ON_SHUTDOWN` (PM decision) |
| Fault isolation per game | 1.1.0 | Built, tested | always on |
| Persistence, accounts, wallets | not started | needs design package | |
| Claude AI levels: Standard (Haiku 5.5) and Pro (Sonnet 5.5) | 1.2.0 | Built, reviewed (general + money/security), off | `AI_AGENT_MODE` (PM decision) |
| Autopilot for a player's own seat, with AI badge | 1.2.0 | Built, off | `AI_AUTOPILOT` (PM decision; needs `AI_AGENT_MODE=on`) |
| Persistence (design v0.4.0 reviewed) | designed | waiting for PM decisions D1–D8 | `PERSISTENCE` (planned) |
