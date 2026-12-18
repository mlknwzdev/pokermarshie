/*
 * Component:    PokerMarshie tooling
 * File:         scripts/secret-scan.js
 * Purpose:      Block commits that contain secrets (keys, tokens, private keys, credentialed URLs).
 * Version:      1.0.1
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Scans tracked text files. Exit code 1 and a list of file:line on any hit.
 *               Prints the rule that matched, never the matched value. A false hit is fixed in
 *               the code, not by weakening these rules.
 * Dependencies: node:fs, node:path, node:child_process (standard library only)
 * Change log:   1.0.1 2026-12-18 fail (exit 2) when the file list cannot be read or is empty (review N3)
 *               1.0.0 2026-12-18 first version
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const RULES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /AKIA[0-9A-Z]{16}/],
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{36,}/],
  ['Slack token', /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ['Anthropic/OpenAI style key', /sk-(ant-)?[A-Za-z0-9_-]{20,}/],
  ['credentialed URL', /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
  ['assigned secret', /(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*['"][^'"\s]{8,}['"]/i],
];

let files;
try { files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' }).split('\n').filter(Boolean); }
catch (e) { console.log('secret scan: cannot list files (is this a git checkout?), blocked'); process.exit(2); }
if (!files.length) { console.log('secret scan: no files to scan, blocked'); process.exit(2); }
const self = path.relative(process.cwd(), __filename);
let hits = 0;
for (const f of files) {
  if (f === self || /\.(png|jpg|ico|woff2?)$/i.test(f) || f === '.env') continue;
  let text; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
  text.split('\n').forEach((line, i) => {
    for (const [name, re] of RULES) if (re.test(line)) { hits++; console.log(`${f}:${i + 1}: ${name}`); }
  });
}
if (hits) { console.log(`secret scan: ${hits} hit(s), blocked`); process.exit(1); }
console.log(`secret scan: ${files.length} files clean`);
