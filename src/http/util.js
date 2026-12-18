/*
 * Component:    PokerMarshie web service
 * File:         src/http/util.js   (server: /opt/pokermarshie/src/http/util.js)
 * Purpose:      Shared HTTP helpers: JSON responses, security headers, body reading,
 *               cookies, same-origin check and client IP.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Dependencies: none
 * Change log:   1.0.0 2026-12-18 first version (PKG-002, moved out of server.js)
 * Architecture: Used by routes.js, static.js, sse.js.
 */
'use strict';

const { isIP } = require('node:net');

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
});

const MAX_BODY = 4096;
const COOKIE = 'pm_session';
const TOKEN_RE = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{48})(?:;|$)`);

function sendJson(res, status, body, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(JSON.stringify(body));
}

function sessionToken(req) {
  const m = TOKEN_RE.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}

function sessionCookie(token, secure) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${secure ? '; Secure' : ''}`;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Read a JSON object body of at most MAX_BODY bytes. */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BODY) { reject(new HttpError(413, 'Request too large')); req.resume(); return; }
    let size = 0; const chunks = []; let failed = false;
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > MAX_BODY) { failed = true; reject(new HttpError(413, 'Request too large')); req.resume(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      let v;
      try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(new HttpError(400, 'Body must be valid JSON')); }
      if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new HttpError(400, 'Body must be a JSON object'));
      resolve(v);
    });
    req.on('error', (e) => { if (!failed) { failed = true; reject(e); } });
  });
}

/** State-changing requests must come from our own pages (the cookie is SameSite=Strict as well). */
function isSameOrigin(req) {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  if (!origin) return true; // non-browser client; the SameSite cookie still blocks cross-site browsers
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

/**
 * Client IP. Behind Caddy (trustProxy) the real client is the last X-Forwarded-For entry,
 * the one Caddy appended; earlier entries can be forged by the client and are ignored.
 */
function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const last = xff[xff.length - 1];
    if (last && isIP(last)) return last;
  }
  return req.socket.remoteAddress || 'unknown';
}

function isHttps(req, trustProxy) {
  return trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

module.exports = { SECURITY_HEADERS, sendJson, sessionToken, sessionCookie, readJson, isSameOrigin, clientIp, isHttps, HttpError, MAX_BODY };
