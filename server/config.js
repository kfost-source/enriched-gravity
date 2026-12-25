// SPDX-License-Identifier: AGPL-3.0-or-later
// Configuration. Everything is read from the environment once, at start-up.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { finishRestore, RestoreDropped, withoutRestore } from './backup.js';
import { BackupError } from './backup-file.js';
import { log } from './log.js';
import { BUSY_EXIT } from './migrations.js';

const env = process.env;
const root = path.resolve(import.meta.dirname, '..');
const port = Number(env.EG_PORT) || 8787;
const origin = (env.EG_ORIGIN || `http://localhost:${port}`).replace(/\/+$/, '');

let originUrl;
try {
  originUrl = new URL(origin);
} catch {
  fatal(`EG_ORIGIN is not a valid URL: ${origin}`);
}
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const loopback = LOOPBACK.has(originUrl.hostname);
const secure = originUrl.protocol === 'https:';

// Machinery must never be driven over a connection that can be read or altered
// on the way. Plain HTTP is accepted for loopback development only.
if (!secure && !loopback) {
  fatal(
    `Refusing to start: EG_ORIGIN (${origin}) is plain HTTP on a non-loopback host.\n` +
      'Put the app behind HTTPS (EG_TLS_CERT/EG_TLS_KEY, or a TLS reverse proxy) and set EG_ORIGIN to the https:// address.',
  );
}

const allowedOrigins = new Set([origin]);
const allowedHosts = new Set([originUrl.host]);
if (loopback) {
  const p = originUrl.port ? `:${originUrl.port}` : '';
  for (const h of LOOPBACK) {
    allowedOrigins.add(`${originUrl.protocol}//${h}${p}`);
    allowedHosts.add(`${h}${p}`);
  }
}

const dataDir = path.resolve(env.EG_DATA_DIR || path.join(root, 'data'));
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
try {
  fs.chmodSync(dataDir, 0o700);
} catch {
  /* best effort on filesystems without POSIX modes */
}

function loadMasterKey() {
  const fixed = env.EG_MASTER_KEY ? Buffer.from(env.EG_MASTER_KEY, 'hex') : null;
  if (fixed && fixed.length !== 32) fatal('EG_MASTER_KEY must be 64 hex characters (32 bytes).');
  // A backup the owner chose to restore goes in now, before the key is read or the database opened.
  try {
    const before = finishRestore(dataDir, fixed);
    if (before) log.info('restored', `a backup was restored. The data from before is saved in ${before}`);
  } catch (e) {
    if (!(e instanceof RestoreDropped)) fatal(`The restore could not be finished. ${e.message}`, e.isLocked ? BUSY_EXIT : 1);
    log.warn('restore_dropped', e.message);
  }
  if (fixed) return fixed;
  const file = path.join(dataDir, 'master.key');
  const read = () => {
    const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    if (k.length !== 32) fatal(`${file} is corrupt (expected 32 bytes of hex).`);
    return k;
  };
  if (fs.existsSync(file)) return read();
  // A new key cannot open old data. It would only hide what is wrong until somebody signs in.
  if (fs.existsSync(path.join(dataDir, 'enriched-gravity.db'))) fatal(`The key of this data is missing: there is no ${file}. If the hub got it from EG_MASTER_KEY, set that again. Nothing was changed.`);
  try {
    return withoutRestore(dataDir, null, () => {
      if (fs.existsSync(file)) return read(); // a restore brought one in the meantime
      const k = crypto.randomBytes(32);
      fs.writeFileSync(file, k.toString('hex') + '\n', { mode: 0o600, flush: true }); // on the disk before anything is sealed with it
      return k;
    });
  } catch (e) {
    if (!(e instanceof BackupError)) throw e;
    fatal(e.message, e.isLocked ? BUSY_EXIT : 1);
  }
}

function fatal(msg, code = 1) {
  log.error('cannot_start', msg);
  process.exit(code);
}

export const masterKeyIsFixed = Boolean(env.EG_MASTER_KEY);
export const cfg = Object.freeze({
  version: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version,
  root,
  publicDir: path.join(root, 'public'),
  dataDir,
  port,
  host: env.EG_HOST || '127.0.0.1',
  origin,
  secure,
  loopback,
  allowedOrigins,
  allowedHosts,
  tlsCert: env.EG_TLS_CERT || null,
  tlsKey: env.EG_TLS_KEY || null,
  // Set only when a reverse proxy you control sits directly in front of the app.
  trustProxy: env.EG_TRUST_PROXY === '1',
  // "__Host-" cookies are bound to this exact host, need Secure and cannot be
  // set by a sibling subdomain. Browsers only honour the prefix over HTTPS.
  cookie: Object.freeze({
    session: secure ? '__Host-eg_s' : 'eg_s',
    device: secure ? '__Host-eg_d' : 'eg_d',
  }),
  sessionIdleMs: (Number(env.EG_SESSION_IDLE_MIN) || 480) * 60_000,
  sessionMaxMs: (Number(env.EG_SESSION_MAX_DAYS) || 14) * 86_400_000,
  // How long a fresh authenticator code keeps sensitive actions unlocked (1-60 minutes).
  sudoMs: Math.min(60, Math.max(1, Number(env.EG_STEPUP_MIN) || 10)) * 60_000,
  scryptN: Number(env.EG_SCRYPT_N) || 1 << 17,
});

export const masterKey = loadMasterKey();
