// SPDX-License-Identifier: AGPL-3.0-or-later
// Is the hub working? For service managers, installers and monitors, which cannot sign in. So the
// answer is one word: no version, no name, no reason. The reason goes to the log.
import { db } from './store.js';
import * as S from './security.js';
import { log } from './log.js';
import { isStopping } from './shutdown.js';

const KEEP = 5000; // asking more often than this costs nothing
let last = { at: -Infinity, ok: true };

function check() {
  const at = performance.now();
  if (at - last.at < KEEP) return last.ok;
  let ok = true;
  try {
    // Takes the write lock and gives it back: fails when the disk is read-only or the file is gone.
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
    db.prepare('SELECT COUNT(*) AS n FROM docs').get();
  } catch (error) {
    ok = false;
    if (last.ok) log.error('unhealthy', 'The database cannot be used.', { error });
  }
  if (ok && !last.ok) log.info('healthy', 'The database can be used again.');
  last = { at, ok };
  return ok;
}

export function registerHealth(route) {
  route('GET', '/api/health', { auth: 'open' }, () => {
    if (isStopping()) return { __status: 503, status: 'stopping' };
    return check() ? { status: 'ok' } : { __status: 503, status: 'failing' };
  });
}
