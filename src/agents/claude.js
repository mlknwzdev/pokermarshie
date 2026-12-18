/*
 * Component:    PokerMarshie AI agents
 * File:         src/agents/claude.js   (server: /opt/pokermarshie/src/agents/claude.js)
 * Purpose:      In-house client for the Claude Messages API, standard library only.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  The host is fixed in code (no setting can change it) and TLS certificates are always
 *               verified. One deadline covers the whole exchange (connect, headers, body); when it
 *               passes the socket is destroyed. Bodies are capped at 64 KiB and asked for without
 *               compression. A result is accepted only if stop_reason is "tool_use" with exactly one
 *               `act` tool call whose input passes validation. Tests inject a transport through code.
 *               The API key is passed in by the caller and never logged or put in errors.
 * Dependencies: node:https
 * Change log:   1.0.0 2026-12-18 first version (PKG-005a; design v0.3.0 section 5)
 * Architecture: Used by agents/router.js.
 */
'use strict';

const https = require('node:https');

const HOST = 'api.anthropic.com';
const PATH = '/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_BODY = 64 * 1024;
const ACTIONS = ['fold', 'check', 'call', 'raise', 'allin'];

const ACT_TOOL = Object.freeze({
  name: 'act',
  description: 'Take your poker action. amount is the total you raise TO (only for raise).',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS },
      amount: { type: 'integer', description: 'Raise to this total bet. Only with action "raise".' },
    },
    required: ['action'],
    additionalProperties: false,
  },
});

const agent = new https.Agent({ keepAlive: true, maxSockets: 16 });

/** Default transport: one HTTPS POST. Returns {abort, done: Promise<{status, headers, body}>}. */
function httpsTransport(payload, apiKey) {
  let req;
  const done = new Promise((resolve, reject) => {
    req = https.request({
      host: HOST, path: PATH, method: 'POST', agent, rejectUnauthorized: true,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { req.destroy(new Error('response too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
  return { abort: () => req && req.destroy(new Error('aborted')), done };
}

/** Validate a model answer. Returns {action, amount?} or null. */
function parseAnswer(json) {
  if (!json || typeof json !== 'object' || json.stop_reason !== 'tool_use' || !Array.isArray(json.content)) return null;
  const uses = json.content.filter((b) => b && b.type === 'tool_use');
  if (uses.length !== 1 || uses[0].name !== 'act') return null;
  const input = uses[0].input;
  if (!input || typeof input !== 'object' || !ACTIONS.includes(input.action)) return null;
  const out = { action: input.action };
  if (input.amount !== undefined) {
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0) return null;
    out.amount = input.amount;
  }
  return out;
}

function usageOf(json) {
  const u = json && json.usage;
  if (!u || typeof u !== 'object') return null;
  const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  return {
    input: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens),
    output: n(u.output_tokens),
  };
}

class ClaudeClient {
  constructor({ apiKey, transport = httpsTransport }) {
    if (!apiKey) throw new Error('missing API key');
    Object.defineProperty(this, '_key', { value: apiKey, enumerable: false });   // kept out of JSON/inspection
    this.transport = transport;
  }

  /**
   * Build one request without sending it, so the caller can reserve its cost first.
   * Returns {bytes, send()}; send() returns {cancel(), result: Promise<Result>} where Result is
   * {ok, answer|null, usage|null, status|null, requestId|null, retryAfterMs|null, kind}
   * kind: 'ok' | 'invalid' | 'rate' | 'server' | 'config' | 'bad_request' | 'timeout' | 'network'
   */
  prepare({ model, system, user, maxTokens = 300, timeoutMs }) {
    const payload = JSON.stringify({
      model, max_tokens: maxTokens, system,
      messages: [{ role: 'user', content: user }],
      tools: [ACT_TOOL], tool_choice: { type: 'tool', name: 'act' },
    });
    const send = () => {
      const t = this.transport(payload, this._key);
      let timer;
      const fail = (kind) => ({ ok: false, kind, answer: null, usage: null, status: null, requestId: null, retryAfterMs: null });
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => { t.abort(); resolve(fail('timeout')); }, timeoutMs);
      });
      const work = t.done.then((res) => {
        const requestId = typeof res.headers?.['request-id'] === 'string' ? res.headers['request-id'] : null;
        const ra = Number(res.headers?.['retry-after']);
        const retryAfterMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) * 1000 : null;
        let json = null;
        try { json = JSON.parse(res.body); } catch { /* not JSON */ }
        const base = { status: res.status, requestId, retryAfterMs, usage: usageOf(json) };
        if (res.status === 200) {
          const answer = parseAnswer(json);
          return { ...base, ok: !!answer, kind: answer ? 'ok' : 'invalid', answer };
        }
        const kind = res.status === 429 || res.status === 529 ? 'rate'
          : [401, 402, 403, 404].includes(res.status) ? 'config'
          : res.status === 400 ? 'bad_request'
          : res.status === 409 || res.status === 413 ? 'invalid'
          : 'server';
        return { ...base, ok: false, kind, answer: null };
      }, () => fail('network'));
      const result = Promise.race([work, timeout]).finally(() => clearTimeout(timer));
      return { cancel: () => t.abort(), result };
    };
    return { bytes: Buffer.byteLength(payload), send };
  }
}

module.exports = { ClaudeClient, parseAnswer, ACT_TOOL, HOST, ANTHROPIC_VERSION, httpsTransport };
