// SPDX-License-Identifier: AGPL-3.0-or-later
// The check that keeps private data out of the repository, tried on throwaway repositories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tempDir, removeDir } from './support/hub.js';

// Made up at run time, so that this file does not trip the check itself.
const rid = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

function repository(t) {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  // Without the variables git sets in a hook, which would point at the real repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', ...args], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || String(r.error));
  };
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const commit = (message = 'x') => {
    git('add', '--all', '--force');
    git('commit', '-qm', message);
  };
  const check = (...reviewed) => spawnSync(process.execPath, [path.join(ROOT, 'tools/check-private-data.js'), ...reviewed], { cwd: dir, env, encoding: 'utf8' });
  git('init', '-q');
  write('README.md', 'export EG_TOKEN=\'paste-token-here\'\n');
  write('.gitignore', 'data/\n*.env\n');
  commit();
  return { dir, git, write, commit, check };
}

test('an ordinary repository passes, also with an ignored data folder next to it', (t) => {
  const r = repository(t);
  r.write('data/master.key', crypto.randomBytes(32).toString('hex'));
  r.write('node.env', `EG_NODE_KEY=${rid()}`);
  const { status, stdout, stderr } = r.check();
  assert.equal(status, 0, stderr);
  assert.match(stdout, /No private data found/);
});

// Like the hub's own secrets; drawn again until it has a digit and both cases, as nearly all do.
const random = (make, ok) => { for (;;) { const v = make(); if (ok.test(v)) return v; } };
const pick = (letters, n) => Array.from({ length: n }, () => letters[crypto.randomInt(letters.length)]).join('');
const secret = random(rid, /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[A-Za-z0-9]/);
const master = crypto.randomBytes(32).toString('hex');
const setup = random(() => Array.from({ length: 4 }, () => pick('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 5)).join('-'), /\d/);
const recovery = random(() => Array.from({ length: 3 }, () => pick('abcdefghjkmnpqrstuvwxyz23456789', 4)).join('-'), /\d/);
const authenticator = random(() => pick('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 32), /\d/);
const service = pick('ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz', 36);
const cases = {
  'data/notes.txt': 'anything',
  'data-backup/notes.txt': 'x',
  'hub.zip': 'x',
  'hub.egbackup': 'x',
  'renamed-backup.bin': 'EGBACKUP1\nrest',
  'backup/hub.db': 'x',
  'backup/hub.sqlite3-wal': 'x',
  'enriched-gravity.db.old': 'x',
  'master.key.txt': 'x',
  'renamed.bin': 'SQLite format 3\0rest',
  'hardware/node.env': 'EG_URL=http://localhost',
  '.env.local': 'x',
  'certs/privkey.pem': 'x',
  'setup-token.txt': 'x',
  'k.txt': `${master}\n`,
  'k-windows.txt': Buffer.from(`\ufeff${master}\r\n`, 'utf16le'),
  'k-note.md': `my master key: ${master}, keep it`,
  'notes.md': `my token is eg_${secret} ok`,
  'renewal.md': `egrt_${secret}`,
  'token-windows.txt': Buffer.from(`\ufeffeg_${secret}`, 'utf16le'),
  'config.json': JSON.stringify({ env: { EG_NODE_KEY: secret } }),
  'node.py': `os.environ["EG_NODE_KEY"] = "${secret}"`,
  'node2.py': `Node("https://farm.example.org", "n_AbCdEf123456", "${secret}")`,
  'node.ino': `const char* NODE_KEY = "${secret}";`,
  'node.h': `#define EG_NODE_KEY "${secret}"`,
  'run.cmd': `setx EG_NODE_KEY ${secret}`,
  'console.txt': `Setup token: ${setup}`,
  'console-typed.txt': setup.toLowerCase(),
  'codes.txt': `1. ${recovery}\n`,
  'qr.txt': `otpauth://totp/x?secret=${authenticator}&issuer=x`,
  'phone.txt': authenticator,
  'id.txt': ['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' '),
  'gh.txt': `ghp_${service}`,
  'ai.txt': `sk-ant-${service}`,
  'cloud.txt': `AKIA${pick('ABCDEFGHJKMNPQRSTUVWXYZ', 16)}`,
};
const quiet = (out) => {
  for (const s of [secret, master, setup, setup.toLowerCase(), recovery, authenticator, service]) assert.equal(out.includes(s), false, 'a secret was printed');
};

test('each kind of private data is found, by name or by content, and never repeated in the output', (t) => {
  const r = repository(t);
  for (const [file, text] of Object.entries(cases)) r.write(file, text);
  r.commit();
  const { status, stderr } = r.check();
  assert.equal(status, 1);
  for (const file of Object.keys(cases)) assert.ok(stderr.includes(`  ${file}: `), file);
  quiet(stderr);
});

test('a token in a file name or a commit message is found, and not printed', (t) => {
  const r = repository(t);
  r.write(`eg_${secret}.txt`, 'x');
  r.commit(`use ${secret}`);
  const { status, stderr } = r.check();
  assert.equal(status, 1);
  assert.match(stderr, /\(a file name\): /);
  assert.match(stderr, /\(a commit message\): /);
  quiet(stderr);
});

test('placeholders, checksums and ordinary names are left alone', (t) => {
  const r = repository(t);
  r.write('.env.example', 'EG_NODE_KEY=paste-the-node-key-from-the-hub-here\n');
  r.write('page.html', `<script integrity="sha256-${crypto.randomBytes(32).toString('base64')}"></script>`);
  r.write('notes.md', `XXXXX-XXXXX-XXXXX-XXXXX real-time-data ${crypto.randomUUID()} ${crypto.randomBytes(20).toString('hex')} ${'a-long-lower-case-name-'.repeat(3)}`);
  r.write('Grün & blau/déjà "vu".txt'.replaceAll('"', "'"), 'x');
  r.commit();
  const { status, stderr } = r.check();
  assert.equal(status, 0, stderr);
});

test('a finding a person has reviewed can be let through, that exact version only', (t) => {
  const r = repository(t);
  r.write('app.sha256', `${master}\n`);
  r.write('site.pem', 'a public example');
  r.commit();
  const first = r.check();
  assert.equal(first.status, 1);
  const ids = [...new Set(first.stderr.match(/\b[0-9a-f]{40}\b/g))];
  assert.equal(ids.length, 2);
  assert.equal(r.check(...ids).status, 0);
  r.write('site.pem', 'something else');
  assert.equal(r.check(...ids).status, 1);
});

test('something deleted in a later commit is still found', (t) => {
  const r = repository(t);
  r.write('notes.md', `eg_${secret}`);
  r.write('hub.db', 'x');
  r.commit();
  r.git('rm', '-q', 'notes.md', 'hub.db');
  r.commit();
  const { status, stderr } = r.check();
  assert.equal(status, 1);
  assert.match(stderr, /notes\.md: .*in the history/);
  assert.match(stderr, /hub\.db: .*in the history/);
});

test('a file that is not committed yet is found before it can be', (t) => {
  const r = repository(t);
  r.write('new.txt', `eg_${secret}`);
  assert.equal(r.check().status, 1);
});
