// SPDX-License-Identifier: AGPL-3.0-or-later
// What a restored backup may do to dosing: the plan and the calibrations come from the backup, dosing is off,
// and what was given in the last 24 hours still counts. Where nobody knows that, the amounts count as used up.
import path from 'node:path';
import { isDamage, versionOf } from './automation-restore.js';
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
  const kept = hasTable(current) ? carry(current, next, file) : new Set();
  if (hasTable(next)) note(next, kept);
  return kept;
}
/** Written down, so that a backup of this is seen to be newer than a copy that does not know it. */
function note(next, kept) {
  const add = next.prepare("INSERT INTO dosing_log (project, ts, type, data) VALUES (?, ?, 'restored', '{}')");
  for (const { project } of next.prepare('SELECT project FROM dosing').all()) if (!kept.has(project)) add.run(project, Date.now());
}
/**
 * For another version of the app, with its own database. What was dosed meanwhile still counts there, and where nobody
 * can tell, the amounts count as used up.
 * @param current opens the database in use until now. It may fail
 * @param undone the change did not work, so dosing goes on if nobody switched it off. After going back, it is off
 */
export function keepDosed(current, next, { undone }) {
  if (!hasTable(next)) return; // that version does not dose
  let db;
  try {
    const was = next.prepare('SELECT * FROM dosing WHERE enabled IS NOT NULL').all();
    let on = new Set(), isOlder = false;
    try {
      db = current();
      isOlder = versionOf(db) < versionOf(next);
      if (hasTable(db)) on = new Set(db.prepare('SELECT project FROM dosing WHERE enabled IS NOT NULL').all().map((r) => r.project));
      else if (isOlder) return; // it was tried, and could not dose
      else throw new Error('it has no table for dosing');
    } catch {
      pauseDosing(next);
      note(next, new Set());
      return;
    }
    pauseDosing(next);
    const kept = carryDosing(db, next);
    const again = next.prepare('UPDATE dosing SET enabled = ?, off_reason = ?, previewed = ? WHERE project = ?');
    if (undone) for (const r of was) if (kept.has(r.project) && (isOlder || on.has(r.project))) again.run(r.enabled, r.off_reason, r.previewed, r.project);
  } catch (e) {
    if (!isDamage(e)) throw e; // damaged: the hub does not dose with what it cannot read
  } finally {
    try {
      db?.close();
    } catch {
      /* it was only read */
    }
  }
}

/** @returns the projects that go on with the amounts of today */
function carry(current, next, file) {
  const kept = new Set();
  const rows = current.prepare('SELECT * FROM dosing').all();
  if (!rows.length) return kept;
  if (!hasTable(next)) migrate(next, { backupDir: path.dirname(file) }); // an older backup
  const there = next.prepare("SELECT 1 FROM docs WHERE col = 'projects' AND id = ?"), load = next.prepare('SELECT * FROM dosing WHERE project = ?');
  const save = next.prepare('INSERT OR REPLACE INTO dosing (project, plan, state, enabled, off_reason, previewed) VALUES (?, ?, ?, NULL, ?, NULL)');
  const last = next.prepare('SELECT max(ts) AS ts FROM dosing_log WHERE project = ?'), add = next.prepare('INSERT INTO dosing_log (project, ts, type, data) VALUES (?, ?, ?, ?)');
  const later = current.prepare('SELECT ts, type, data FROM dosing_log WHERE project = ? AND ts > ? ORDER BY id');
  const newest = next.prepare('SELECT ts, type, data FROM dosing_log WHERE project = ? ORDER BY id DESC LIMIT 1');
  const has = current.prepare('SELECT 1 FROM dosing_log WHERE project = ? AND ts = ? AND type = ? AND data = ?');
  const doseOf = (r) => {
    try {
      const s = JSON.parse(r.state);
      return s ? s.dose : undefined;
    } catch {
      return undefined; // nobody can tell
    }
  };
  /** Does today's data go on from the backup? Then it knows of everything that was given up to it. */
  const follows = (row, to) => {
    const line = newest.get(to.project);
    if (line && !has.get(to.project, line.ts, line.type, line.data)) return false;
    // A dose that was going on in the backup has either been written down here since, or still goes on.
    const was = doseOf(to), same = (x) => x?.output === was.output && JSON.stringify(x.before) === JSON.stringify(was.before);
    if (was === undefined) return false;
    return !was || same(doseOf(row)) || later.all(to.project, line?.ts ?? -1).some((r) => r.type === 'dose' && same(JSON.parse(r.data)));
  };
  next.exec('BEGIN');
  try {
    for (const row of rows) {
      if (!there.get(row.project)) continue; // made after the backup
      const to = load.get(row.project);
      if (to && !follows(row, to)) continue; // the backup is not from here, or newer: its amounts count as used up
      // Without a plan the state is kept all the same: a plan that is saved soon after does not get a new amount.
      kept.add(row.project);
      save.run(row.project, to?.plan ?? 'null', row.state, to ? 'Older data was restored.' : null);
      for (const r of later.all(row.project, last.get(row.project).ts ?? -1)) add.run(row.project, r.ts, r.type, r.data);
    }
    next.exec('COMMIT');
  } catch (e) {
    next.exec('ROLLBACK');
    throw e;
  }
  return kept;
}
