/*
 * Component:    PokerMarshie tests
 * File:         test/helpers.js
 * Purpose:      Virtual clock that runs timers in time order without waiting.
 * Version:      1.1.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: none
 * Change log:   1.1.0 2026-12-18 runAsync for async agent answers (PKG-005a)
 *               1.0.0 2026-12-18 first version
 */
'use strict';

class VirtualClock {
  constructor() { this.t = 0; this.q = []; this.seq = 0; }
  now() { return this.t; }
  setTimeout(fn, ms) { const h = { at: this.t + Math.max(0, ms), fn, id: this.seq++, dead: false }; this.q.push(h); return h; }
  clearTimeout(h) { if (h) h.dead = true; }
  /** Advance virtual time to `ms`, firing every timer due by then. */
  runUntilTime(ms) {
    this.q = this.q.filter((h) => !h.dead);
    while (this.q.some((h) => !h.dead && h.at <= ms)) this.run(() => !this.q.some((h) => !h.dead && h.at <= ms), 1);
    this.t = Math.max(this.t, ms);
  }
  /** Run timers until `until()` is true or the queue is empty. Returns number of timers fired. */
  run(until = () => false, maxSteps = 5_000_000) {
    let n = 0;
    while (n < maxSteps && !until()) {
      this.q = this.q.filter((h) => !h.dead);
      if (!this.q.length) break;
      let bi = 0;
      for (let i = 1; i < this.q.length; i++) {
        const a = this.q[i], b = this.q[bi];
        if (a.at < b.at || (a.at === b.at && a.id < b.id)) bi = i;
      }
      const h = this.q.splice(bi, 1)[0];
      this.t = h.at; n++;
      h.fn();
    }
    return n;
  }
}

/** Like run(), but lets promise callbacks settle after every timer (for async agent answers). */
VirtualClock.prototype.runAsync = async function runAsync(until = () => false, maxSteps = 2_000_000) {
  let n = 0;
  while (n < maxSteps && !until()) {
    this.q = this.q.filter((h) => !h.dead);
    if (!this.q.length) { await new Promise((r) => setImmediate(r)); if (!this.q.filter((h) => !h.dead).length) break; continue; }
    let bi = 0;
    for (let i = 1; i < this.q.length; i++) {
      const a = this.q[i], b = this.q[bi];
      if (a.at < b.at || (a.at === b.at && a.id < b.id)) bi = i;
    }
    const h = this.q.splice(bi, 1)[0];
    this.t = h.at; n++;
    h.fn();
    await new Promise((r) => setImmediate(r));
  }
  return n;
};

module.exports = { VirtualClock };
