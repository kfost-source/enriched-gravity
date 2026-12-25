// SPDX-License-Identifier: AGPL-3.0-or-later
// Somebody can put an older copy of the database in place by hand, for example to go back to an earlier version.
// It does not know what was stopped since. So each start, each emergency stop and each proper stop writes a new mark into the database, and
// into a file next to it. If they differ at a start, the database is not the one that this folder was last used with.
// Restoring a backup and the installer take care of this by themselves, and remove the file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STOPPED, stopReason, stoppedBecause } from './automation-format.js';
import { keepStops, pauseAutomation } from './automation-restore.js';
import { keepDosed } from './dosing-restore.js';
import { UpgradeError } from './migrations.js';
import { carryAll } from './word.js';

const fileOf = (dataDir) => path.join(dataDir, 'last-used');
const BUSY = 5, PATIENCE = 30_000;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isMark = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);

/** The mark in the file, and when it was written. Nothing if there is none, or something else. */
function inFile(dataDir) {
  try {
    const [known, time] = fs.readFileSync(fileOf(dataDir), 'utf8').trim().split(' ');
    return isMark(known) ? { known, time: Number(time) } : { known: null };
  } catch (e) {
    if (e.code === 'ENOENT') return { known: null };
    throw e;
  }
}
/** Another program, such as one that copies the data, will be done soon. If not, the hub does not start: it could not check what follows. */
export function patiently(fn, ms = PATIENCE) {
  for (const from = performance.now(); ; pause(100)) { // SQLite itself does not wait for everything
    try {
      return fn();
    } catch (e) {
      if ((e.errcode & 0xff) !== BUSY) throw e;
      if (performance.now() - from >= ms) throw new UpgradeError('Another program is using this database, most likely a copy of the app that is still running, or one that copies the data.\nNothing was changed. Stop it, then start this version again.', { cause: e });
    }
  }
}
function inDatabase(db, id = 'lastUsed') {
  try {
    return JSON.parse(db.prepare("SELECT data FROM docs WHERE col = 'meta' AND id = ?").get(id).data) || {};
  } catch {
    return {};
  }
}

/** The latest time that this database knows of. The hub saves one every minute. For version 0.1.0, which did not, it is the last thing that it wrote down. */
function lastTime(db) {
  const { seen } = inDatabase(db, 'clock');
  if (Number.isFinite(seen)) return seen;
  return db.prepare('SELECT MAX(t) AS t FROM (SELECT MAX(ts) AS t FROM samples UNION ALL SELECT MAX(ts) FROM audit)').get().t ?? 0;
}

function atOnce(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* SQLite has done it already */
    }
    throw e;
  }
}

/** The database first. It also keeps the mark that is in the file until then, so a power cut, or a file that cannot be written, is no reason for doubt. */
const mark = (db, known) =>
  db.prepare("INSERT INTO docs (col, id, data) VALUES ('meta', 'lastUsed', ?) ON CONFLICT (col, id) DO UPDATE SET data = excluded.data")
    .run(JSON.stringify({ now: crypto.randomBytes(16).toString('hex'), before: known }));
function markFile(db, dataDir) {
  // Nobody else can change the mark in the database meanwhile, also if a second hub starts by mistake.
  atOnce(db, () => {
    // Not before anything in the database, also if the date of this computer was wrong, or is now.
    const time = Math.max(Date.now(), lastTime(db));
    replaceFile(dataDir, 'last-used', `${inDatabase(db).now} ${time}\n`);
  });
}
/** Write a file of the data folder whole, or leave the one that is there. */
export function replaceFile(dataDir, name, text) {
  const file = path.join(dataDir, name);
  fs.rmSync(`${file}.new`, { force: true, maxRetries: 5, retryDelay: 20 }); // left by a start that failed here, perhaps as root
  const fd = fs.openSync(`${file}.new`, 'wx', 0o600);
  try {
    if (process.getuid?.() === 0) { // started with "sudo" once: the hub has to be able to read it later, too
      try {
        const { uid, gid } = fs.statSync(dataDir);
        fs.fchownSync(fd, uid, gid);
      } catch {
        /* some containers and network disks do not allow it, not even to root */
      }
    }
    fs.writeFileSync(fd, text); // goes on until all of it is written, unlike writeSync
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let tries = 0; ; tries++) {
    try {
      fs.renameSync(`${file}.new`, file);
      return syncDir(dataDir); // otherwise a power cut after the next mark can bring back the file from before this one
    } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || tries >= 5) throw e;
      pause(20); // on Windows a virus scanner may hold it for a moment
    }
  }
}

/** Keep finished work through a power cut. Folders cannot be opened for this on Windows. */
export function syncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* not possible here */
  }
}

/** For a database that takes the place of the current one in a proper way. */
export const forgetLastUsed = (dataDir) => fs.rmSync(fileOf(dataDir), { force: true, maxRetries: 10, retryDelay: 100 });

/**
 * At the start, before anything is read from the database. In an older copy, all outputs are stopped, and schedules,
 * rules and dosing are off until the owner says otherwise.
 * @returns {{ older: boolean, error?: Error, unknown?: boolean }} error: the mark could not be read or written. unknown: so nobody can tell whether it is an older copy
 */
export function noticeOlderCopy(db, dataDir) {
  let older = false, isKnown = false;
  try {
    // Read while nobody else can write: a hub that is just stopping writes a mark, too.
    patiently(() => atOnce(db, () => {
      const { known, time } = inFile(dataDir), { now, before } = inDatabase(db);
      if (known && known !== now && known !== before) {
        // A version from before there were marks writes none. If it has run on this database since, the owner has decided
        // there what goes on. Without projects there is nothing to stop: somebody has begun again.
        older = !(lastTime(db) > time) && !!db.prepare("SELECT 1 FROM docs WHERE col = 'projects'").get();
      }
      isKnown = true;
      if (!older) mark(db, known);
    }));
  } catch (error) {
    if (older || error instanceof UpgradeError) throw error;
    return { older, error, unknown: !isKnown }; // once the hub has run on it, later starts cannot tell either
  }
  if (older) {
    try {
      stopAll(db, () => mark(db, inFile(dataDir).known));
    } catch (e) {
      throw new UpgradeError(`This database is an older copy that somebody put in place, and what it would switch on could not be stopped: ${e.message}\nThe hub does not start like this. Correct that, and start it again.`, { cause: e });
    }
  }
  try {
    markFile(db, dataDir);
  } catch (error) {
    return { older, error };
  }
  return { older };
}

/** After an emergency stop and at a proper stop, so that a copy from before is seen to be older. */
export function markLastUsed(db, dataDir) {
  atOnce(db, () => mark(db, inFile(dataDir).known));
  markFile(db, dataDir);
}

const nobodyKnows = () => {
  throw new Error('The database that was used last is not here.');
};
/** Cut off in the middle, the next start does it again: the new mark comes last. */
function stopAll(db, done) {
  keepDosed(nobodyKnows, db, { undone: false });
  atOnce(db, () => {
    const was = new Map(db.prepare('SELECT project, enabled, off_reason, stop FROM automation').all().map((r) => [r.project, r]));
    pauseAutomation(db);
    keepStops(nobodyKnows, db);
    carryAll(db); // a leak may have begun since, and nobody says so a second time
    const put = db.prepare('UPDATE automation SET off_reason = ? WHERE project = ?');
    const press = db.prepare("UPDATE automation SET state = json_set(state, '$.press', ?) WHERE project = ? AND json_valid(state)"); // the owner has not seen this stop, whatever the copy says
    for (const { project } of db.prepare('SELECT project FROM automation WHERE stop <> 0').all()) {
      const row = was.get(project);
      press.run(crypto.randomInt(1, 2 ** 47), project);
      if (!row?.stop || !stopReason(row.off_reason)) put.run(stoppedBecause(STOPPED.olderCopy, row || {}), project);
    }
    db.prepare("INSERT INTO audit (ts, actor, action, detail, ip) VALUES (?, 'system', 'older_copy', ?, '')").run(Date.now(), 'Outputs are stopped. Schedules, rules and dosing are off.');
    done();
  });
}
