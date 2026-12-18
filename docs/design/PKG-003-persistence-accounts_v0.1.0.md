# PKG-003 design: persistence and player accounts (v0.1.0, design only, no code)

<!-- Component: PokerMarshie · File: docs/design/PKG-003-persistence-accounts_v0.1.0.md · Version: 0.1.0 · Last updated: 2026-12-19 · Author: Claude (architect) -->

Status: proposal for the PM. Touches auth and adds a database, so the build packages need the money-and-security review and the PM's approval of the migrations.

## Problem

1. All state is in memory. A planned restart can now drain (PKG-002), but a crash or a host reboot ends every running game and forgets every player name.
2. A player is a cookie. Clearing it, or switching device, loses the seat in a running game.

## Goals

- A crash costs at most the hand in progress: the game resumes from the last finished hand.
- Optional accounts (email + password) so a player can come back on another device; guests keep working as today.
- No money: chips stay play chips. A wallet is a separate, later design.

## Non-goals

Real-money play, KYC, chat, friends, leaderboards across games.

## Proposal

**Storage: PostgreSQL** (one container on the internal network, no published port), accessed through an in-house client for the Postgres wire protocol (simple-query and extended-query, SCRAM-SHA-256 auth, TLS optional on the internal network). This follows the guide's rule that database clients are written in-house. Alternative considered: SQLite via `node:sqlite` (built into Node 22, experimental flag). It is simpler, but the API is experimental and it blocks the event loop; rejected for production, acceptable for local dev.

**What is saved, and when**
- Tournament snapshot after every finished hand: structure, level, timers as absolute times, seats, stacks, button, places. One row per tournament, written with optimistic versioning (`version = version + 1 WHERE version = $n`).
- Hand history: one append-only row per finished hand (log lines, board, results), for disputes and support. The app role gets INSERT and SELECT only.
- In-progress hands are not saved. On restart, a hand that was in progress is voided: every player gets back exactly what they had at the start of that hand (startStack is already tracked). This is the standard online-poker rule for a server failure and keeps the recovery logic simple and provably chip-neutral.

**Recovery on start-up**: load running tournaments, void the interrupted hand, re-arm timers (start timer, level timer) from absolute times, deal the next hand after a 30-second "reconnecting" pause so players can come back.

**Accounts**
- Tables: `players` (id, display_name unique case-insensitively, email unique, password_hash, created_at), `sessions` (token_hash, player_id, created_at, expires_at, last_seen).
- Passwords hashed with `crypto.scrypt` (N=2^15, r=8, p=1, 16-byte salt), compared with `timingSafeEqual`. Only a SHA-256 of the session token is stored, so a database leak does not leak live sessions.
- Guests: a guest session is created as today; "Save my name" upgrades it to an account without losing the seat.
- Login and registration limits: per IP and per account (5 failures / 15 min, then a growing delay); same error message for "no such email" and "wrong password".
- Email verification and password reset need an outgoing-mail service: that is a separate decision for the PM (provider and cost). Until then, accounts work without reset, and the UI says so.

## Migrations (additive only, per the guide)

| Step | Change | Rollback |
|---|---|---|
| M001 | create `players`, `sessions` | refuses while rows exist; renames otherwise |
| M002 | create `tournaments` (snapshot jsonb, version int) | same |
| M003 | create `hand_history` (append-only; UPDATE/DELETE revoked from the app role) | same |

Each has check / apply / rollback, checksum-pinned, tested on a scratch database (apply twice, refused rollback with data, clean rollback).

## Threat model (summary)

| Threat | Mitigation |
|---|---|
| Stolen session token from a DB dump | only token hashes stored |
| Password guessing | scrypt, per-IP and per-account limits, uniform errors |
| Account enumeration via registration | "if that email is free, your account is ready", same timing |
| Seeing others' hole cards after a restart | snapshots never hold the deck or hole cards of a live hand (hands are voided) |
| Chip duplication on crash/restart | void to startStack; chip-conservation check on every load (sum of stacks = entrants × starting stack, else the game is stopped and flagged) |
| SQL injection | extended-query protocol with bound parameters only; no string-built SQL |
| DB reachable from the internet | internal Docker network only, no published port |
| Replay of a stale snapshot | optimistic version column; loads take the highest version |

## Build packages (each ships switched off)

1. PKG-003a Postgres client (wire protocol, SCRAM, pooling) + tests against a real Postgres. Switch: none (unused until 3b).
2. PKG-003b migrations M001–M003 with the pinned runner.
3. PKG-003c tournament snapshots and recovery. Switch `PERSISTENCE=0`.
4. PKG-003d accounts and login UI. Switch `ACCOUNTS=0`. Needs the money-and-security review.

Order of switches: PERSISTENCE before ACCOUNTS.

## Decisions needed from the PM

1. PostgreSQL as the store (recommended) vs SQLite.
2. Accounts now, or persistence only first (recommended: persistence first, accounts next sprint).
3. Outgoing email provider for verification and password reset (or postpone).
