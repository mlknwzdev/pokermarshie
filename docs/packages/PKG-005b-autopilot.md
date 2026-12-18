# PKG-005b autopilot for a player's own seat

<!--
  Component:    PokerMarshie docs
  File:         docs/packages/PKG-005b-autopilot.md
  Purpose:      Work-package instruction for PKG-005b
  Version:      1.0.0
  Last updated: 2026-12-18
  Author:       Claude (architect)
  Change log:   1.0.0 2026-12-18 first version
  Architecture: Documentation only.
-->

Mode: code only. Base: main c7c335b (PKG-005a). Money review: **required** (player-triggered API spend).
Design: docs/design/PKG-005-agent-players_v0.3.1.md section 8, stale check with the autopilot epoch (section 3, N3), notes P2 (toggle limit) and N7 (pause behaviour).

## Scope
1. Switch `AI_AUTOPILOT` (off), only valid with `AI_AGENT_MODE=on`; daily limits per player and per client.
2. `POST /api/tournaments/:id/autopilot {model: haiku|sonnet|off}`: running game, seated, not sitting out, present at that game, Sonnet only at Pro tables, once per 30 s, quota left.
3. Autopilot seats decide through the same settle-once model turn as AI seats; built-in strategy while Claude is paused; a per-seat epoch in the stale check; the request is cancelled when autopilot changes or the player acts.
4. Autopilot ends when the owner's stream for that game has been gone 60 s or the quota is used up; the seat returns to the normal turn timer.
5. A player on autopilot does not count as "present" for other AI seats.
6. Visible AI badge with the live decision maker; hand-log lines; autopilot control in the web client.

## Must not change
With `AI_AUTOPILOT=off`: everything as on main (no autopilot fields, the API refuses). With `AI_AGENT_MODE=off`: as before PKG-005.

## Tests required
Switch rules, every refusal, whole game on autopilot, presence and quota endings, badge, race: change during an in-flight answer, race: player acts during an in-flight answer.
