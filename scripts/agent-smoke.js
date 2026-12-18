/*
 * Component:    PokerMarshie tooling
 * File:         scripts/agent-smoke.js   (server: /opt/pokermarshie/scripts/agent-smoke.js)
 * Purpose:      Live smoke test of the Claude API path: one real decision per model.
 * Version:      1.0.1
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Run by the PM on the VM, inside the container, after the key secret is in place:
 *               docker compose -f docker-compose.yml -f deploy/docker-compose.agents.yml run --rm \
 *                 pokermarshie node scripts/agent-smoke.js
 *               (the script is copied into the image; its spend, under one cent, is not in the ledger)
 *               Reads the key from AGENT_KEY_FILE (default /run/secrets/anthropic_api_key), deals one
 *               hand, asks Claude Haiku 5.5 and Claude Sonnet 5.5 for an action through the same client
 *               and prompt as the game, and prints status, latency, tokens, cost and the parsed answer.
 *               Never prints the key. Costs well under one US cent. Records the result so the PM can
 *               confirm prices (A7), timeouts and level length (A8).
 * Dependencies: ../src/agents/*, ../src/engine/hand.js, ../src/config.js
 * Change log:   1.0.1 2026-12-18 run command via compose run (script now in the image)
 *               1.0.0 2026-12-18 first version (PKG-005a)
 * Architecture: Tool outside the request path; uses the production client unchanged.
 */
'use strict';

const fs = require('node:fs');
const { parse } = require('../src/config');
const { ClaudeClient } = require('../src/agents/claude');
const { agentView, systemPrompt } = require('../src/agents/agentview');
const { Hand } = require('../src/engine/hand');

(async () => {
  const config = parse(process.env);
  let key = '';
  try { key = fs.readFileSync(config.agentKeyFile, 'utf8').trim(); } catch { /* reported below */ }
  if (!key) { console.log(`No key at ${config.agentKeyFile}`); process.exit(2); }
  const client = new ClaudeClient({ apiKey: key });
  key = null;
  const hand = new Hand({
    players: [0, 1, 2, 3, 4, 5].map((s) => ({ seat: s, id: `p${s}`, name: `P${s}`, stack: 1500 })),
    buttonSeat: 0, sb: 10, bb: 20,
  }).start();
  const seat = hand.toAct;
  const prices = {
    haiku: { model: 'claude-haiku-5-5', in: config.agentPriceHaikuIn, out: config.agentPriceHaikuOut },
    sonnet: { model: 'claude-sonnet-5-5', in: config.agentPriceSonnetIn, out: config.agentPriceSonnetOut },
  };
  let failed = false;
  for (const tier of ['haiku', 'sonnet']) {
    const p = prices[tier];
    const prep = client.prepare({
      model: p.model, system: systemPrompt(tier),
      user: JSON.stringify(agentView(hand, seat, { entrants: 6, playersLeft: 6, payouts: [65, 35], level: 1 })),
      timeoutMs: 20_000,
    });
    const t0 = Date.now();
    const res = await prep.send().result;
    const ms = Date.now() - t0;
    const cost = res.usage ? (res.usage.input * p.in + res.usage.output * p.out) / 1e6 : null;
    console.log(JSON.stringify({
      model: p.model, ok: res.ok, kind: res.kind, status: res.status, requestId: res.requestId,
      latencyMs: ms, usage: res.usage, costUsd: cost, answer: res.answer, requestBytes: prep.bytes,
    }));
    if (!res.ok) failed = true;
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log(`smoke test error: ${e.message}`); process.exit(1); });
