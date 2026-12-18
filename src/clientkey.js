/*
 * Component:    PokerMarshie web service
 * File:         src/clientkey.js   (server: /opt/pokermarshie/src/clientkey.js)
 * Purpose:      Turn a client IP address into the key used for per-client limits.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  IPv4 addresses (including IPv4-mapped IPv6) are used as they are. IPv6
 *               addresses are grouped by their /64 network, because one host usually controls
 *               a whole /64 and could otherwise rotate addresses to get around per-client limits.
 * Dependencies: node:net
 * Change log:   1.0.0 2026-12-18 first version (PKG-001 review round 2, N2/N3)
 * Architecture: Used by server.js for stream, session and request limits.
 */
'use strict';

const { isIP } = require('node:net');

function clientKey(ip) {
  const s = String(ip || '').trim();
  if (s.toLowerCase().startsWith('::ffff:') && isIP(s.slice(7)) === 4) return s.slice(7);
  if (isIP(s) !== 6) return s || 'unknown';
  const noZone = s.split('%')[0];
  const [head, tail] = noZone.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = noZone.includes('::') ? [...h, ...new Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

module.exports = { clientKey };
