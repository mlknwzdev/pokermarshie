/*
 * Component:    PokerMarshie AI agents
 * File:         src/agents/router.js   (server: /opt/pokermarshie/src/agents/router.js)
 * Purpose:      Decide whether an AI seat's decision may go to a Claude model, start the call
 *               with its spend reserved, and keep the circuit breaker, stop file and labels.
 * Version:      1.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  begin() returns null whenever the model must not be used (switched off by a config
 *               error, stop file present, breaker open, too many requests in flight, ledger paused,
 *               daily or per-game limit). The caller then uses the built-in strategy. Prices are in
 *               US dollars per million tokens; money is counted in micro-dollars, so
 *               cost(micros) = tokens x price. Before sending, the worst case is reserved: request
 *               body bytes (an upper bound on input tokens) x input price + max_tokens x output price.
 * Dependencies: node:fs, ./claude.js, ./agentview.js, ./ledger.js
 * Change log:   1.1.0 2026-12-18 review fixes: pause checks use the smallest real reservation for the tier and
 *               labels include the presence gate (L3); dailyBudgetSpent per tier for the lobby (L2)
 *               1.0.0 2026-12-18 first version (PKG-005a; design v0.3.0 sections 3, 5, 6, 7, 9)
 * Architecture: Created by server.js when AI_AGENT_MODE=on; used by Table in engine/tournament.js.
 */
'use strict';

const fs = require('node:fs');
const { agentView, systemPrompt } = require('./agentview');

const MAX_TOKENS = 300;
const FAILURE_KINDS = new Set(['rate', 'server', 'timeout', 'network', 'bad_request']);
const MODEL_LABEL = { haiku: 'Claude Haiku', sonnet: 'Claude Sonnet' };

class AgentRouter {
  /**
   * @param {object} o
   * @param {import('./claude').ClaudeClient} o.client
   * @param {import('./ledger').SpendLedger} o.ledger
   * @param {{haiku:string, sonnet:string}} o.models      model ids
   * @param {{haiku:{in:number,out:number}, sonnet:{in:number,out:number}}} o.prices  USD per MTok
   * @param {number} o.timeoutMs @param {number} o.maxInflight @param {string} o.stopFile
   * @param {object} o.log @param {function} [o.now]
   */
  constructor({ client, ledger, models, prices, timeoutMs, maxInflight, stopFile, log, now = Date.now }) {
    Object.assign(this, { client, ledger, models, prices, timeoutMs, maxInflight, stopFile, log, now });
    this.inflight = 0;
    this.disabled = null;          // reason, after a configuration error (401/402/403/404)
    this.breakerUntil = 0;
    this.window = [];              // last 20 outcomes: true = failure
    this._stopCache = { at: -Infinity, present: false };
    this.stats = { calls: 0, ok: 0, invalid: 0, fallbacks: 0, corrected: 0, failures: {} };
  }

  _stopPresent() {
    const t = this.now();
    if (t - this._stopCache.at > 5000) {
      let present = false;
      try { present = fs.existsSync(this.stopFile); } catch { present = false; }
      this._stopCache = { at: t, present };
    }
    return this._stopCache.present;
  }

  /** The smallest reservation a real call of this tier needs (smallest request we ever send). */
  _minReserve(tier) {
    const p = this.prices[tier] || this.prices.haiku;
    return Math.ceil(1600 * p.in + MAX_TOKENS * p.out);
  }

  /** Reason the models are paused for this game and tier right now, or null. */
  pausedReason(gameId, tier = 'haiku') {
    if (this.disabled) return 'disabled';
    if (this._stopPresent()) return 'stopped';
    if (this.now() < this.breakerUntil) return 'breaker';
    if (this.ledger.paused) return 'ledger';
    const r = this.ledger.refusal(this._minReserve(tier), gameId || '-');
    if (r === 'daily') return 'daily';
    if (gameId && r === 'game') return 'game';
    return null;
  }

  /** Text for AI seats of a game at this tier; `present` = a human is present (design section 7). */
  labelFor(tier, gameId, present = true) {
    if (!MODEL_LABEL[tier]) return 'AI (built-in)';
    return !present || this.pausedReason(gameId, tier) ? 'AI (built-in), Claude paused' : `AI (${MODEL_LABEL[tier]})`;
  }

  /** True when no further call of this tier fits today's budget (lobby shows the level unavailable). */
  dailyBudgetSpent(tier = 'sonnet') { return this.pausedReason(null, tier) === 'daily' || !!this.disabled; }

  _cost(tier, usage) {
    const p = this.prices[tier];
    return Math.ceil(usage.input * p.in + usage.output * p.out);
  }

  /**
   * Try to start a model decision. Returns null (use the built-in strategy) or
   * {cancel(), result: Promise<{answer|null, kind}>}.
   */
  begin({ gameId, tier, hand, seat, info }) {
    if (!MODEL_LABEL[tier]) return null;
    if (this.pausedReason(gameId, tier)) return null;
    if (this.inflight >= this.maxInflight) { this.stats.fallbacks++; return null; }

    const prep = this.client.prepare({
      model: this.models[tier], system: systemPrompt(tier),
      user: JSON.stringify(agentView(hand, seat, info)), maxTokens: MAX_TOKENS, timeoutMs: this.timeoutMs,
    });
    const p = this.prices[tier];
    const reserveMicros = Math.ceil(prep.bytes * p.in + MAX_TOKENS * p.out);
    const id = this.ledger.reserve(reserveMicros, gameId, this.models[tier]);   // synchronous append
    if (!id) { this.stats.fallbacks++; return null; }

    this.inflight++;
    this.stats.calls++;
    const call = prep.send();
    let done = false;
    const finish = (res) => {
      if (done) return res;
      done = true;
      this.inflight--;
      if (res.usage) this.ledger.settle(id, this._cost(tier, res.usage)); else this.ledger.abandon(id);
      this._record(res);
      return res;
    };
    const result = call.result.then(finish, () => finish({ ok: false, kind: 'network', answer: null, usage: null }));
    return { cancel: () => call.cancel(), result };
  }

  _record(res) {
    if (res.ok) this.stats.ok++;
    else {
      this.stats.failures[res.kind] = (this.stats.failures[res.kind] || 0) + 1;
      if (res.kind === 'invalid') this.stats.invalid++;
      if (res.requestId) this.log.warn('agent call failed', { kind: res.kind, status: res.status, requestId: res.requestId });
    }
    if (res.kind === 'config') {
      if (!this.disabled) {
        this.disabled = `API returned ${res.status}`;
        this.log.error('agents switched off until restart (configuration problem)', { status: res.status, requestId: res.requestId });
      }
      return;
    }
    this.window.push(FAILURE_KINDS.has(res.kind));
    if (this.window.length > 20) this.window.shift();
    const failures = this.window.filter(Boolean).length;
    if (failures >= 5) {
      const ms = Math.max(60_000, res.retryAfterMs || 0);
      this.breakerUntil = this.now() + ms;
      this.window = [];
      this.log.warn('agent circuit breaker open', { seconds: Math.round(ms / 1000) });
    }
  }

  status() {
    return {
      paused: this.pausedReason(null), inflight: this.inflight,
      spentTodayUsd: +(this.ledger.spentToday() / 1e6).toFixed(4), ...this.stats,
    };
  }
}

module.exports = { AgentRouter, MODEL_LABEL, MAX_TOKENS };
