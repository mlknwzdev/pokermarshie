# PKG-005a agent seats: Standard and Pro levels

<!--
  Component:    PokerMarshie docs
  File:         docs/packages/PKG-005a-agent-seats.md
  Purpose:      Work-package instruction for PKG-005a
  Version:      1.0.0
  Last updated: 2026-12-18
  Author:       Claude (architect)
  Change log:   1.0.0 2026-12-18 first version
  Architecture: Documentation only.
-->

Mode: code only. Base: main 8c4ce97. Money review: **required** (API spend).
Design: docs/design/PKG-005-agent-players_v0.3.0.md (sections 2–7, 9–11; autopilot excluded).
Carried design-review notes: P1 probe write clears a ledger pause; P3 reserve figures; P4 exclusive lock file on the state volume.

## Scope
1. `Hand.actions[]` (internal structured history).
2. `src/agents/`: `ledger.js` (crash-safe spend ledger, lock, probe), `claude.js` (in-house Messages API client, fixed host, strict parsing), `agentview.js` (prompt projection, no names), `router.js` (deadline, breaker, budgets, stop file, presence gate, labels).
3. Table integration with settle-once inside the game guard; stale check; think-time masking.
4. Lobby: Standard and Pro game per format when on; Pro running cap; Pro registrations per client; `_ensureOpen` per level and on finished.
5. Config: `AI_AGENT_MODE` (off), limits, price table, key file path; start-up checks. Key never enters config.
6. Log redaction of key names and `sk-ant-` values (including error message and stack).
7. Web client: level labels, live AI labels, budget/paused notices, privacy line.
8. Compose: state volume; agents override file for the key secret. `scripts/agent-smoke.js`.

## Must not change
With `AI_AGENT_MODE=off`: game results, API responses and stream messages as on main; no outbound connection; no key read.

## Tests required
As design section 11 (mock transport, virtual-time tournaments with slow/never/illegal/late agents, ledger restart and corruption, every limit, stop file, sentinel key, prompt property test, switch off).
