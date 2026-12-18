/*
 * Component:    PokerMarshie web service
 * File:         src/http/ratelimit.js   (server: /opt/pokermarshie/src/http/ratelimit.js)
 * Purpose:      Fixed-window rate limiter with a bounded key table.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  hit(key) returns true when the key has gone over `limit` in the current
 *               window. The table never holds more than `maxKeys` entries: when full,
 *               expired windows are swept and, if still full, the oldest entries are
 *               evicted (a Map keeps insertion order), so a flood of distinct keys
 *               cannot exhaust memory.
 * Dependencies: none
 * Change log:   1.0.0 2026-12-18 first version (PKG-002)
 * Architecture: Used by routes.js (requests, session creation).
 */
'use strict';

class RateLimiter {
  constructor({ limit, windowMs, maxKeys = 50_000, now = Date.now }) {
    this.limit = limit; this.windowMs = windowMs; this.maxKeys = maxKeys; this.now = now;
    this.map = new Map();
  }

  hit(key) {
    const t = this.now();
    let e = this.map.get(key);
    if (!e || t - e.start >= this.windowMs) {
      if (e) this.map.delete(key);
      if (this.map.size >= this.maxKeys) this._makeRoom(t);
      e = { start: t, n: 0 };
      this.map.set(key, e);
    }
    e.n++;
    return e.n > this.limit;
  }

  _makeRoom(t) {
    for (const [k, e] of this.map) if (t - e.start >= this.windowMs) this.map.delete(k);
    while (this.map.size >= this.maxKeys) this.map.delete(this.map.keys().next().value);
  }

  get size() { return this.map.size; }
}

module.exports = { RateLimiter };
