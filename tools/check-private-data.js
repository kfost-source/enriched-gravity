#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Refuses private data in the repository: hub data, databases, keys, tokens, .env files.
// Looks at the files here now (ignored ones excepted) and at every version of every file in
// the branch's history, because something deleted in a later commit is still public.
//
//   npm run check:private        run it before you push: a push already publishes
//
// It names the file and the reason, never the secret itself. When a person has looked at a
// finding and it is harmless, add the version id it prints to the command in package.json.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

const PATHS = [
  [/^data\/|(^|\/)data[^/]*(backup|bak|copy|old)[^/]*\//i, 'the hub data folder'],
  [/\.(db|sqlite3?)(-wal|-shm|-journal)?$|enriched-gravity\.db/i, 'a database'],
  [/\.egbackup(\.partial)?$/i, 'a backup'],
  [/(^|\/)(\.env[^/]*|[^/]*\.env)(?<!\.example)$/i, 'an .env file'],
  [/\.(key|pem|p12|pfx|jks)$|(^|\/)id_(rsa|ecdsa|ed25519)$|master\.key/i, 'a key or certificate file'],
  [/setup-token[^/]*\.txt/i, 'a setup token'],
  [/\.(zip|7z|rar|tar|gz|tgz|bz2|xz|zst)$/i, 'an archive, which this check cannot look into'],
];
// The secrets this hub makes, in the shapes security.js and auth.js give them, and a few others.
const CONTENT = [
  [/^SQLite format 3/, 'a database'],
  [/^EGBACKUP\d/, 'a backup'],
  [/^\s*[0-9a-f]{64}\s*$|master[ _.-]?key\W{1,12}[0-9a-f]{64}(?![0-9a-f])/i, 'a master key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/(?<![A-Za-z0-9_-])eg(at|rt)?_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/, 'a hub access token'],
  // 32 random bytes: controller keys, session and device cookies. (With "=" after it, it is a file checksum.)
  [/(?<![A-Za-z0-9_+/=-])(?=[A-Za-z_-]*\d)(?=[^A-Z\s]{0,42}[A-Z])(?=[^a-z\s]{0,42}[a-z])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_+/=-])/, 'a controller key or sign-in cookie'],
  [/(?<![A-Z0-9-])(?=[A-Z-]*\d)[A-HJKMNP-Z2-9]{5}(-[A-HJKMNP-Z2-9]{5}){3}(?![A-Z0-9-])/i, 'a setup token'],
  [/(?<![a-z0-9-])(?=[a-z-]*\d)[a-hjkmnp-z2-9]{4}(-[a-hjkmnp-z2-9]{4}){2}(?![a-z0-9-])/, 'a recovery code'],
  [/(?<![A-Za-z0-9+/_-])(?!ABCDEFGH)(?=[A-Z]*\d)[A-Z2-7]{32}(?![A-Za-z0-9+/_-])/, 'an authenticator secret'],
  [/\b(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50}|sk-ant-[A-Za-z0-9_-]{20}|AKIA[A-Z0-9]{16}\b)/, 'a service token'],
];
const reviewed = new Set(process.argv.slice(2));

function git(args, input) {
  const r = spawnSync('git', args, { input, maxBuffer: 1024 * 1024 * 1024 });
  if (r.status !== 0) {
    console.error(`git ${args[0]} failed: ${r.stderr || r.error}`);
    process.exit(2);
  }
  return r.stdout;
}
const names = (args) => git(args).toString('utf8').split('\0').filter(Boolean);

const found = new Set();
/** The reasons to object to some content. NUL bytes are dropped to read UTF-16, which PowerShell writes. */
const reasons = (bytes) => {
  const text = bytes.toString('latin1').replaceAll('\0', '').replace(/^\xff\xfe|^\xef\xbb\xbf/, '');
  return CONTENT.filter(([rx]) => rx.test(text)).map(([, what]) => what);
};
/** Check one version of one file. A secret in the name itself is reported without the name. */
function check(file, id, bytes, when) {
  const inName = reasons(Buffer.from(file));
  const name = inName.length ? '(a file name)' : file;
  const where = `${when}, version ${id}`;
  for (const what of inName) found.add(`${name}: looks like it contains ${what} (${where})`);
  for (const [rx, what] of PATHS) if (rx.test(file)) found.add(`${name}: ${what} (${where})`);
  for (const what of reasons(bytes)) found.add(`${name}: looks like it contains ${what} (${where})`);
}
const blobId = (bytes) => crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

process.chdir(git(['rev-parse', '--show-toplevel']).toString('utf8').trim());
if (git(['rev-parse', '--is-shallow-repository']).toString().trim() === 'true') {
  console.error('This is a shallow clone, so the history cannot be checked. Fetch all of it first.');
  process.exit(2);
}

/* ---------- the files here now ---------- */

const current = names(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
for (const file of current) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
  const bytes = fs.readFileSync(file);
  // Git may store Windows line endings as plain ones, which gives the version another id.
  const ids = [blobId(bytes), blobId(Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1'))];
  if (!ids.some((id) => reviewed.has(id))) check(file, ids[1], bytes, 'now');
}

/* ---------- every version in the history, and every commit message ---------- */

const versions = new Map(); // "id path" -> [id, path]
const log = names(['log', '-m', '-z', '--raw', '--no-abbrev', '--no-renames', '--format=', 'HEAD']);
for (let i = 0; i + 1 < log.length; i += 2) {
  const id = log[i].trim().split(' ')[3];
  if (/^0+$/.test(id) || log[i].includes(' 160000 ') || reviewed.has(id)) continue; // deleted, or a submodule
  versions.set(`${id} ${log[i + 1]}`, [id, log[i + 1]]);
}
const commits = git(['rev-list', 'HEAD']).toString('utf8').trim().split('\n');
const wanted = [...new Set([...[...versions.values()].map(([id]) => id), ...commits])];
const packed = git(['cat-file', '--batch'], wanted.join('\n') + '\n');
const contents = new Map();
for (let at = 0; at < packed.length; ) {
  const end = packed.indexOf(10, at);
  const [id, , size] = packed.toString('latin1', at, end).split(' ');
  contents.set(id, packed.subarray(end + 1, end + 1 + Number(size)));
  at = end + 1 + Number(size) + 1;
}
for (const [id, file] of versions.values()) check(file, id, contents.get(id), 'in the history');
for (const id of commits) {
  if (reviewed.has(id)) continue;
  for (const what of reasons(contents.get(id))) found.add(`(a commit message): looks like it contains ${what} (version ${id})`);
}

if (found.size) {
  console.error('Private data must not be in this repository:\n');
  for (const line of [...found].sort()) console.error(`  ${line}`);
  console.error('\nIf it was already pushed, treat it as leaked: replace the key or token, then remove it from the history.');
  process.exit(1);
}
console.log(`No private data found in ${current.length} files and ${versions.size} versions in the history.`);
