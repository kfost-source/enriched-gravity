// SPDX-License-Identifier: AGPL-3.0-or-later
// Is the hub working? For service managers, installers and monitors, which cannot sign in. So the
// answer is one word: no version, no name, no reason. The reason goes to the log.
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';
import { db } from './store.js';
import { log } from './log.js';

const KEEP = 5000; // asking more often than this costs nothing
const file = path.join(cfg.dataDir, 'enriched-gravity.db');
let last = { at: -Infinity, ok: true };

/** Some network and virtual disks do not say. That is no reason to call a working hub broken. */
function freeSpace() {
  try {
    const disk = fs.statfsSync(cfg.dataDir);
    return disk.blocks ? disk.bavail * disk.bsize : Infinity;
  } catch {
    return Infinity;
  }
}

function tryDatabase() {
  if (freeSpace() < 1024 * 1024) throw new Error('The disk is full.');
  fs.accessSync(file, fs.constants.W_OK); // on Linux an open file can be deleted
  // The hub does nothing else while it waits here, so it waits only briefly for the write lock.
  const { timeout } = db.prepare('PRAGMA busy_timeout').get();
  db.exec('PRAGMA busy_timeout = 200');
  try {
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}

function check() {
  if (performance.now() - last.at < KEEP) return last.ok;
  let ok = true;
  try {
    tryDatabase();
  } catch (error) {
    ok = false;
    if (last.ok) log.error('unhealthy', 'The database cannot be used.', { error });
  }
  if (ok && !last.ok) log.info('healthy', 'The database can be used again.');
  last = { at: performance.now(), ok };
  return ok;
}

export function registerHealth(route) {
  route('GET', '/api/health', { auth: 'open', away: true }, () => (check() ? { status: 'ok' } : { __status: 503, status: 'failing' }));
}
