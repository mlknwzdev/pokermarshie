# PKG-003 design: persistence (v0.4.0, design only, no code)

<!--
  Component:    PokerMarshie docs
  File:         docs/design/PKG-003-persistence_v0.4.0.md
  Purpose:      Design and threat model for surviving crashes and restarts
  Version:      0.4.0
  Last updated: 2026-12-18
  Author:       Claude (architect)
  Change log:   0.4.0 2026-12-18 design review round 3 (FAIL: P1 medium): replay keeps settled-but-pending
                tables 'in hand' and _onHandEnd split into decide/apply and deal (P1); lows Q1-Q9
                0.3.0 2026-12-18 design review round 2 (FAIL: 4 medium): places assigned exactly as the engine
                shows them (N1); saves on every state change, terminal states included (N2); role
                deviation declared (N3, D8); guarantee is the last committed state, degraded limits (N4);
                lows L1-L9
                0.2.0 2026-12-18 design review round 1 (FAIL: H1 + 17 medium): accounts moved to a separate
                design (PKG-004); snapshot model rebuilt around end-of-hand stacks (H1); full schema,
                recovery, outage, DB-down and switch-off rules; infra, dependency, secrets, backup sections
                0.1.0 2026-12-18 first draft (persistence + accounts)
  Architecture: Documentation only. Builds on main at acad5a9 (PKG-001 + PKG-002).
-->

Status: proposal for the PM. It adds a database and an infrastructure dependency, so the PM decides the points in section 11. The build packages need the money-and-security review for migrations.

## 1. Problem and scope

All game state is in memory. A planned restart can drain (PKG-002, switch `DRAIN_ON_SHUTDOWN`). But a crash, an OOM kill or a host reboot ends every running game and forgets every player.

**In scope:** running and registering Sit & Gos survive a crash or restart, and guest players can reclaim their seats.
**Out of scope (moved to the PKG-004 accounts design):** email/password accounts, cross-device login, password policy, and personal-data handling for emails. Wallets and money are also out of scope.

## 2. Principles

1. **Never save live chip counts.** Only stacks at the end of a fully finished hand are saved. Chips in a hand that is still in progress go back to their owners, because that hand is voided.
2. **Stacks are kept per player, as "stack at the end of my last finished hand" (`stackAtHandEnd`).** The value is updated only for the players of a hand that has just settled. Players in a hand still in progress, and players just moved to another table, keep their previous value. Because the snapshot reads only this field, never the live stack, it is chip-consistent at **any** moment. This holds even while other tables are mid-hand.
3. **Save on every change to saved state, write asynchronously.** Triggers: registration and unregistration, game start (seating, bots, first level), every hand settlement, every `_onHandEnd` (places, moves, merges), level changes, sitting out and sitting in, the hand counter at each `startHand`, and every terminal state (finished, failed, cancelled, interrupted). The snapshot object is built synchronously at the trigger. Writes go through one serial queue per tournament and are coalesced: at most one write every 250 ms, always the newest. Terminal states are written at once and are never coalesced away.
4. **Check chip conservation before every save and after every load.** The sum of all stacks (busted players count as 0) must equal entrants × starting stack. If it does not, the game is stopped as `failed` and flagged. The snapshot document is left unchanged, and only the state is written (`state = failed`), so the game is never brought back after a restart (Q2).
5. **Isolate recovery per game.** If a snapshot fails to load or replay, only that game is marked failed. The server and the other games start normally, so there is no crash loop.

## 3. When a hand counts as finished (review M1)

A hand counts as finished as soon as the engine has settled it (`h.finished`), not when the pause after the hand ends.
- At `h.finished`, the table builds a **hand-end snapshot**:
  - every seat's stack, taken from the hand result (`hp.stack`);
  - the bust facts of the hand (start stack and position of each busted player), no places;
  - the button seat.
- The hand-end snapshot records the **facts** of each bust (start-of-hand stack, position in the hand), plus the settlement time and the pause length (1.6 s after a fold, 4 s after a showdown). It does **not** assign places.
- **Places are assigned only by the engine, in `_onHandEnd`, exactly as today** (unchanged with the switch on or off). Each `_onHandEnd` triggers a save with the places it assigned, the moves and any merge. The stored places are therefore always the ones players were shown.
- If the crash happened during a pause, recovery runs the pending `_onHandEnd` steps in the order their pauses would have ended (settlement time + pause length; ties broken by table number).
- **Replay state (P1):** while replaying, a table with a `pendingHandEnd` counts as **in a hand (settled)** until its own step has run, exactly as it does live (phase `hand`, hand present). So no break or merge decision can run while another table still has a pending step. Tables whose hand was voided become idle **before** the replay starts.
- To make this possible without changing behaviour, `_onHandEnd` is split into two parts: **decide/apply** (eliminations, places, moves, merge) and **deal** (start the next hands). Live play calls both, one after the other, so with the switch at 0 the behaviour is byte-for-byte the same, and a test compares the two paths. Recovery calls only decide/apply during replay, then deals after the 30 s reconnect pause. That is the same order the engine would have used, so places come out as they would have without the crash. Tests: two tables bust a player within one pause window, one by fold and one by showdown, then a crash at every point in between; the same at the merge threshold (two pending hand ends that together bring the field to 9), with a crash between them (P1).
- So a crash during the showdown pause **completes** the hand the players have already seen. Only a hand still being played is voided. This is recommended; the PM confirms it as decision D1.

## 4. Snapshot schema (review H1, M2)

One JSON document per tournament, with `schemaVersion: 1`. A snapshot with an unknown schema version is not loaded, and the game is marked `interrupted` (section 6).

```
tournament: id, name, format, state (registering|running|finished|failed|cancelled|interrupted), createdAt, startedAt,
            opts {startingStack, levelMs, actionMs, ...}    // the game keeps its own structure across config changes
            level, levelEndsAtMs, startsAtMs, handCounter, snapshotSeq, savedAtMs
players[]:  id, name, isBot, profile (bots), place|null, stackAtHandEnd, tableNo|null, seat|null,
            sittingOut, timeouts
tables[]:   no, maxSeats, buttonSeat, handCount, phase (idle|waiting|closed), isFinal,
            phase (idle|hand|waiting|closed; 'hand' means a hand in progress or settled but pending), lastHandNo, pendingHandEnd {settledAtMs, pauseMs, busts[{playerId, startStack, position}]} | null
registrations (state=registering): the human players[] entries
lobby (one row, see section 5): per-format name counters
```
Never saved, by rule: the deck, hole cards, the board, and the bets of any hand in progress. `snapshotSeq` goes up by one on every save. A write whose `snapshotSeq` is older than or equal to the stored one is refused, which blocks stale writers.

**Consistency across tables in 18-player events (H1, L1):** `stackAtHandEnd` is per player (principle 2). A player moved into a table that is mid-hand is not in that hand, and keeps the value from the table they left. Required 3c-1 tests: a crash while one table is mid-hand; a crash just after a move into a table that is mid-hand; a crash during a merge wait.

## 5. Recovery on start-up (M3, M5, M7, L3)

For each stored tournament, inside its own guard:
1. Skip any row whose state is finished, failed, cancelled or interrupted. Mark rows older than `RECOVERY_MAX_AGE_MINUTES` (default 30) as `interrupted` instead of resuming them.
2. Rebuild players and tables from the snapshot. Any hand in progress at the crash is voided: its players get back their `stackAtHandEnd`. The hand counter continues from the higher of the saved counter (saved at every `startHand`) and the highest hand number in history, plus one, so no hand number is ever reused (L2). The log records "hand #n voided (server restart)".
3. Run any pending `_onHandEnd` steps in pause order (section 3). Then bring every table to "between hands" and run the same decision `_onHandEnd` runs: break, merge or balance tables, then start hands. This also covers tables that were `waiting` for a merge.
4. Reset `sittingOut` and `timeouts` for human players. Then wait 30 s before dealing ("Reconnecting… the game resumes in 30 s"), so returning players can act.
5. Run the chip-conservation check. If it fails, stop the game as failed and flag it.

**Guests (M5, L4):** guest sessions are saved too, in `guest_sessions` (SHA-256 of the token, player id, name, created, expires, last seen). A guest's cookie therefore still works after a restart, and they can reclaim their seat.
- When the in-memory store evicts or prunes a guest, the row is revoked: `expires_at = now()`, an UPDATE the app role is allowed to do.
- `last_seen` is written in batches, at most once every 5 minutes per session.
- On start-up, `lobby.names` is rebuilt only from unexpired rows and the players of recovered games, so names cannot be duplicated.

**Lobby (L5):** recovery restores the per-format name counters from the `lobby` row and then opens only the formats that have no game registering (the existing `_ensureOpen` rule).

## 6. Time during an outage (M4)

Recommended (PM decision D2): **freeze the clock for the length of the outage.**
- The service updates a single server-wide heartbeat row every 10 s (one small UPDATE, not a snapshot write) (Q7). The downtime is "now − the later of the last committed heartbeat and the game's last save time". All absolute times in a recovered game (level end, registration start) are shifted forward by that downtime. The shifted timers start after the 30 s reconnect pause, so the pause does not eat into a level (L3). No blind level is lost and no registration timer fires early.
- A game whose outage is longer than `RECOVERY_MAX_AGE_MINUTES` is ended as **interrupted**, and no more hands are dealt.
- Any pending hand ends are applied first, so their busts get their real places (Q9). Places already decided stand. The remaining players take the remaining places in chip-count order, shown as "interrupted, ranked by chips". Equal stacks share the place (L8).
- No payout is involved, because these are play chips only.

## 7. Writes, hand history, database down (M6, L2, L5)

- **One transaction per write:** all pending hand-history rows plus the newest snapshot, with the `snapshotSeq` check (Q4). Each tournament has one serial write queue with a capped length; on overflow, only the newest snapshot is kept, and history rows are never dropped.
- **Hand history** holds the hand number, table, board, results, and the action log exactly as players saw it (only cards shown at showdown). Voided hands get a row too. There is **no read path for players**; any future admin view stays internal.
- **Single writer (L6):** the service takes a Postgres advisory lock at start-up on a dedicated connection, so there is one instance per database. A second instance refuses to start. If that connection is lost, the lock must be taken again before the next write. If it cannot be taken, writing stops and an alert is raised; `snapshotSeq` still refuses stale writes.
- **What is guaranteed (N4):** recovery restores the **last committed** state. In normal operation that is at most 250 ms behind. While the database is down, it can be further behind.
- **Database down** (recommended, PM decision D3):
  - games in progress keep running from memory for up to `DEGRADED_MAX_MINUTES` (default 5). After that, no new hands are dealt and a notice explains the pause. A crash therefore never costs more than about 5 minutes of play.
  - while dealing is paused, **game clocks are frozen** exactly as for an outage (levels do not advance) (Q3);
  - no new games start while degraded: a registering game whose start timer ends restarts its countdown instead (Q3);
  - dealing resumes when the writer queue reports its first successful write after the outage. This hook exists only on the persistence path (Q3);
  - guest-session inserts and revokes go through the same bounded queue; revokes are never dropped (Q8);
  - snapshot writes retry with back-off, keeping only the newest snapshot per game;
  - pending hand-history rows are capped at 16 MB. At the cap, dealing pauses as above, so history is never dropped and memory stays bounded;
  - `/healthz` reports `persistence: degraded`, and an error is logged once a minute.

## 8. Switch and rollout (M17)

`PERSISTENCE` (default 0).
- **0:** behaves byte for byte as today. The database is never contacted, and the snapshot builder and conservation checks never run; a test asserts this (L9). Rows left from an earlier period with the switch on are ignored. When the switch goes back to 1, rows older than `RECOVERY_MAX_AGE_MINUTES` are marked interrupted, never resumed.
- **1:** start-up requires the database: a connection, migrations at the expected version, and the advisory lock. If any of these fail, the service refuses to start, so a misconfiguration is never silent. The PM can still run without persistence by setting the switch to 0.
- **Drain (PKG-002) with persistence on:** draining still lets human games finish. A snapshot is written at every hand end as usual, so a drain cut short by its time limit is recovered like a crash.
- **Rollback:** turning the switch off is the first rollback step and needs no data migration.

## 9. Infrastructure, secrets, dependency (M13, M15, M16)

- **Postgres:** a pinned major version and image digest, chosen in package 3-infra. It runs on its own Docker network `pokermarshie_db` with `internal: true`, shared only by the app and the database. Caddy's network is not touched, and no port is published.
- **Dependency assessment:** the guide requires one before adding any dependency. It is written in 3-infra and covers the image source, digest pinning, update policy, CVE watch and resource limits.
- **Secrets:** the database passwords live only on the server, in a Docker secret or env file. Checks confirm a secret is present and never print its value. Connection strings never appear in errors or logs.
- **Two database roles:**
  - `pokermarshie_migrate` owns the schema and is used only by the migration runner.
  - `pokermarshie_app` has SELECT, INSERT and UPDATE on snapshots, sessions and the lobby row, INSERT and SELECT only on hand history, and no TRUNCATE.
  - `pokermarshie_retention` has no table rights at all, only EXECUTE on one SECURITY DEFINER function owned by the migration role. That function deletes only history older than the retention period, expired guest sessions, and snapshots of games ended more than 24 h ago (L7, Q5).
  - **Declared deviation from the guide (N3):** the guide says new tables are created as the application's own role. This design creates them as a separate migration role, so the running app cannot alter or drop its own tables or grant itself rights back. That is stricter than the rule, but it is a deviation, so it needs the PM's decision (D8): accept it, or update the guide. The check step verifies owner, grants and default privileges for all three roles.
- **TLS:** not used on the internal network. This is a documented decision: app and database run on one host, on an internal-only network. If TLS is configured later, the client still refuses any fallback to plain.
- **In-house client requirements:**
  - SCRAM-SHA-256 only, with the server signature verified (fails closed); cleartext and MD5 authentication refused.
  - The extended query protocol with bound parameters only; no API builds SQL from strings.
  - `statement_timeout` and `lock_timeout` set on every connection.
  - Any pooled connection that is not idle when returned is rolled back or discarded.

## 10. Migrations (L1)

| Step | Change | Rollback |
|---|---|---|
| M001 | `tournament_snapshots` (id, schema_version, snapshot_seq, state, updated_at, doc jsonb) | refuses while rows exist; renames otherwise |
| M002 | `guest_sessions` (token_sha256 pk, player_id, name, created_at, expires_at, last_seen) | same |
| M003 | `hand_history` (append-only; UPDATE/DELETE/TRUNCATE revoked from the app role) | same |
| M004 | `lobby_state` (one row: name counters per format) | same |

Every migration follows the guide's rules, with one declared deviation (the owning role, D8):
- checksums pinned in the runner;
- three steps: check (who owns what, what already exists), apply, rollback;
- applying twice changes nothing;
- tables created by the migration role (deviation D8), with grants to the app and retention roles and default privileges checked;
- a 2 s `lock_timeout` with retries;
- tested on a scratch database: apply, re-apply, a rollback refused because rows exist, and a clean rollback.

Append-only rights protect against mistakes, not against a compromised migration role.

**Retention:** hand history is kept 90 days, then deleted by a scheduled job running as the retention role (PM decision D5). Guest sessions are deleted 24 h after they expire, and snapshots 24 h after their game ends.

## 11. Decisions for the PM

| # | Decision | Recommendation |
|---|---|---|
| D1 | Crash during the post-hand pause: complete or void that hand? | Complete (section 3) |
| D2 | Outage handling: freeze the clock? Maximum outage before a game counts as interrupted? | Freeze; 30 minutes |
| D3 | Database down while running | Keep games running up to 5 minutes, start no new ones, then pause dealing until writes succeed |
| D4 | Postgres as the store, added as a new pinned dependency with an assessment | Yes. SQLite (`node:sqlite`) is built in, but still experimental and synchronous, so it would block the game loop. |
| D5 | Hand-history retention | 90 days |
| D6 | Backup: schedule, encryption, restore test | Nightly encrypted `pg_dump`, kept 14 days off the host, with a monthly restore test. A restore brings back guest sessions only; any running games in it are marked interrupted. |
| D7 | Accounts as a separate design (PKG-004) after persistence ships. It carries round-1 findings M8–M12 and L4, and token rotation in `guest_sessions` on upgrade. | Yes |
| D8 | Tables owned by a separate migration role instead of the app role (deviation from the guide's "right owner" rule) | Accept, and update the guide to match |

## 12. Build packages (each small, each shipped switched off)

1. **3-infra:** compose service, internal network, volume, secrets, health check, dependency assessment. Needs an ops action by the PM.
2. **3a-1:** Postgres wire protocol: framing, start-up, SCRAM-SHA-256, extended query, errors.
3. **3a-2:** connection pool, timeouts, cancel, advisory lock.
4. **3b:** migration runner and M001–M004.
5. **3c-1:** per-player `stackAtHandEnd`, snapshot builder, write triggers and conservation checks, in memory with no database yet. Tested for every table phase, both bust-ordering cases and moves; never called with the switch at 0.
6. **3c-2:** writer queue, hand history, recovery, and the `PERSISTENCE` switch.

**3a test plan (from the design review):**
- **Framing:** messages split across or joined within TCP chunks, large rows, and fuzzed malformed server bytes (the connection closes and never hangs).
- **Start-up and authentication:** ParameterStatus and BackendKeyData; SCRAM checked against RFC 7677 vectors and a real server; a failing server-signature check refuses the connection; cleartext, MD5 and unknown methods refused.
- **Extended query:** Parse/Bind/Execute/Sync/Describe, and parameter types (null, int8 and numeric as strings, jsonb, unicode, quotes, backslashes).
- **Errors and transactions:** recovery after an ErrorResponse, ReadyForQuery I/T/E handling, and pool hygiene.
- **Server messages:** NoticeResponse and NotificationResponse arriving interleaved with replies.
- **Pool and timeouts:** exhaustion and back-pressure; dead connections; a server restart mid-query; connection loss mid-transaction; statement and lock timeouts; CancelRequest.
- **Session settings:** UTF8 and standard_conforming_strings checked at connect.
- **Secrets and injection:** secrets never appear in errors or logs, and a test proves there is no code path that builds SQL from strings.
- **Versions:** everything above runs against the pinned Postgres major version on fresh instances.

## 13. Threat model (persistence)

| Threat | Mitigation |
|---|---|
| Chips created or lost across a crash | end-of-hand stacks only; hands in progress voided; conservation check before save and after load (sections 2–5) |
| Hidden cards leaked through storage | deck, hole cards and the live board never saved; hand history holds only what players already saw |
| Stale or duplicate writer | `snapshotSeq` check; advisory lock on a dedicated connection, re-taken before writing after reconnect |
| Places differing from what players saw | places assigned only by the engine; pending hand ends replayed in pause order |
| Long outage plus crash loses much play | dealing pauses after 5 min degraded; bounded history queue |
| Crash loop from a bad snapshot | per-game recovery guard; game marked failed |
| SQL injection | bound parameters only; no API that builds SQL from strings |
| Database reachable from outside or by the proxy | internal-only network; no published port |
| Credential leak or downgrade | SCRAM-only client with server-signature check; secrets never printed; separate roles |
| Guest session theft from a dump | only SHA-256 hashes of tokens stored; dumps encrypted (D6) |
| Personal data | nothing stored in this package except chosen display names; email handling belongs to PKG-004 |
