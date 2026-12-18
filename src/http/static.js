/*
 * Component:    PokerMarshie web service
 * File:         src/http/static.js   (server: /opt/pokermarshie/src/http/static.js)
 * Purpose:      Serve the web client from memory.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  All files under public/ are read once at start-up into an allow-list keyed
 *               by URL path, so no request path ever reaches the filesystem (no traversal
 *               possible). ETags allow 304 responses. Unknown paths without an extension
 *               return index.html (client-side routes).
 * Dependencies: node:fs, node:path, node:crypto, ./util.js
 * Change log:   1.0.0 2026-12-18 first version (PKG-002, replaces per-request file reads)
 * Architecture: Used by server.js for every non-API GET.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { SECURITY_HEADERS, sendJson } = require('./util');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};

function loadDir(root) {
  const files = new Map();
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!MIME[ext]) continue;
      const body = fs.readFileSync(full);
      const urlPath = '/' + path.relative(root, full).split(path.sep).join('/');
      files.set(urlPath, {
        body, type: MIME[ext],
        etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
        cache: ext === '.html' ? 'no-cache' : 'public, max-age=300',
      });
    }
  };
  walk(root);
  return files;
}

function createStatic(root) {
  const files = loadDir(root);
  return function serve(req, res, url) {
    let p = url.pathname;
    if (p === '/' || !path.posix.extname(p)) p = '/index.html';
    const f = files.get(p);
    if (!f) return sendJson(res, 404, { error: 'Not found' });
    const headers = { 'Content-Type': f.type, 'Cache-Control': f.cache, ETag: f.etag, ...SECURITY_HEADERS };
    if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, { ...headers, 'Content-Length': f.body.length });
    res.end(req.method === 'HEAD' ? undefined : f.body);
  };
}

module.exports = { createStatic };
