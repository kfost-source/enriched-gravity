// SPDX-License-Identifier: AGPL-3.0-or-later
// What a restored backup may do to dosing: the plan and the calibrations come from the backup, dosing is off,
// and what was given in the last 24 hours still counts. Where nobody knows that, the amounts count as used up.
import path from 'node:path';
import { isLasting, versionOf } from './automation-restore.js';
import { OFF, isHubsReason } from './automation-format.js';
import { outdated } from './dosing.js';
import { migrate } from './migrations.js';

const hasTable = (db) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'dosing'").get();

/** Older data must not begin to dose. */
export function pauseDosing(db) {
  if (!hasTable(db)) return;
  db.prepare('UPDATE dosing SET off_reason = ? WHERE enabled IS NOT NULL').run('Older data was restored.');
  db.exec('UPDATE dosing SET enabled = NULL');
  const put = db.prepare('UPDATE dosing SET state = ? WHERE project = ?');
  for (const r of db.prepare('SELECT project, state FROM dosing').all()) {
    let state = null;
    try {
      state = outdated(JSON.parse(r.state));
    } catch {
      /* stays null, which counts as used up too */
    }
    put.run(JSON.stringify(state), r.project);
  }
}

/** @param current the database in use until now @param next the one that takes its place, in the file `file` */
export function carryDosing(current, next, file) {
  const from = hasTable(current) ? readAll(current) : null;
  if (from?.rows.length && !hasTable(next)) migrate(next, { backupDir: path.dirname(file) }); // an older backup
  if (hasTable(next)) atOnce(next, () => markUsedUp(next, from ? carry(from, next) : undefined));
}

/**
 * For another version of the app, with its own database. What was dosed meanwhile still counts there, and where nobody
 * can tell, the amounts count as used up. Doing it again changes nothing.
 * @param current opens the database in use until now. It may fail, or be of any version
 * @param undone the change did not work, so dosing goes on if nobody switched it off. After going back, it is off
 */
export function keepDosed(current, next, { undone }) {
  try {
    if (!hasTable(next)) return; // that version does not dose
    const from = readOther(current, versionOf(next));
    if (from?.couldNotDose) return;
    atOnce(next, () => {
      const was = next.prepare('SELECT * FROM dosing WHERE enabled IS NOT NULL').all();
      pauseDosing(next);
      const kept = from ? carry(from, next) : new Set();
      const again = next.prepare('UPDATE dosing SET enabled = ?, off_reason = ?, previewed = ? WHERE project = ?');
      for (const r of undone ? was : []) {
        const now = from?.rows.find((x) => x.project === r.project);
        // After another plan, or an older version, where dosing was off anyway, nobody has said that this should go on.
        if (kept.has(r.project) && !from.isOlder && now.enabled !== null && now.plan === r.plan) again.run(r.enabled, r.off_reason, r.previewed, r.project);
        // Switched off in the version that was tried: by whom, and why?
        else if (kept.has(r.project) && !from.isOlder && now.enabled === null) again.run(null, isHubsReason(now.off_reason) ? now.off_reason : OFF.givenUp, null, r.project);
      }
      markUsedUp(next, kept);
    });
  } catch (e) {
    if (!isLasting(e)) throw e;
    // Trying again would not help, and this must not keep the hub from starting. So at least nothing goes on with old amounts.
    try {
      next.exec("UPDATE dosing SET enabled = NULL, previewed = NULL, state = 'null', off_reason = CASE WHEN enabled IS NULL THEN off_reason ELSE 'Older data was restored.' END");
    } catch {
      /* then the hub cannot read it either */
    }
  }
}

function atOnce(db, fn) {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* SQLite has done it already, for example on a full disk */
    }
    throw e;
  }
}
/** Written down, so that a backup of this is seen to be newer than a copy that does not know it. */
export function markUsedUp(next, kept = new Set()) {
  if (!hasTable(next)) return;
  const add = next.prepare("INSERT INTO dosing_log (project, ts, type, data) VALUES (?, ?, 'restored', '{}')");
  for (const { project } of next.prepare('SELECT project FROM dosing').all()) if (!kept.has(project)) add.run(project, Date.now());
}

const logOf = (db, project) => db.prepare('SELECT ts, type, data FROM dosing_log WHERE project = ? ORDER BY id').all(project);
function readAll(db) {
  const rows = db.prepare('SELECT project, plan, state, enabled, off_reason FROM dosing').all();
  return { rows, logs: new Map(rows.map((r) => [r.project, logOf(db, r.project)])) };
}
/** Null when nobody can tell. A version from before dosing had no table for it. */
function readOther(open, version) {
  let db;
  try {
    db = open();
    db.prepare("SELECT count(*) FROM docs WHERE col = 'projects'").get(); // an empty file has no such table
    const isOlder = versionOf(db) < version;
    if (isOlder && !hasTable(db)) return { couldNotDose: true };
    return { ...readAll(db), isOlder };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* it was only read */
    }
  }
}
const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** @returns the projects that go on with the amounts of today */
function carry({ rows, logs }, next) {
  const kept = new Set();
  const there = next.prepare("SELECT 1 FROM docs WHERE col = 'projects' AND id = ?"), load = next.prepare('SELECT * FROM dosing WHERE project = ?');
  const save = next.prepare('INSERT OR REPLACE INTO dosing (project, plan, state, enabled, off_reason, previewed) VALUES (?, ?, ?, NULL, ?, NULL)');
  const add = next.prepare('INSERT INTO dosing_log (project, ts, type, data) VALUES (?, ?, ?, ?)');
  const doseOf = (r) => {
    const s = parse(r.state);
    return s ? s.dose : undefined; // undefined: nobody can tell
  };
  /** Does today's data go on from the backup? Then it knows of everything that was given up to it. */
  const follows = (row, to, today, line) => {
    if (line && !today.some((r) => r.ts === line.ts && r.type === line.type && r.data === line.data)) return false;
    // A dose that was going on in the backup has either been written down here since, or still goes on.
    const was = doseOf(to), same = (x) => x?.output === was.output && JSON.stringify(x.before) === JSON.stringify(was.before);
    if (was === undefined) return false;
    return !was || same(doseOf(row)) || today.some((r) => r.ts > (line?.ts ?? -1) && r.type === 'dose' && same(parse(r.data)));
  };
  for (const row of rows) {
    if (!there.get(row.project)) continue; // made after the backup
    const to = load.get(row.project), had = logOf(next, row.project), today = logs.get(row.project);
    if (to && !follows(row, to, today, had.at(-1))) continue; // the backup is not from here, or newer: its amounts count as used up
    // Without a plan the state is kept all the same: a plan that is saved soon after does not get a new amount.
    kept.add(row.project);
    save.run(row.project, to?.plan ?? 'null', row.state, to?.off_reason ?? null);
    const last = had.reduce((ts, r) => Math.max(ts, r.ts), -1);
    for (const r of today) if (r.ts > last) add.run(row.project, r.ts, r.type, r.data);
  }
  return kept;
}
