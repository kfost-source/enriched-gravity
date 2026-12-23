// SPDX-License-Identifier: AGPL-3.0-or-later
// What a restored backup may do to automation: nothing by itself. Settings come from the backup.
// An emergency stop, running times and what real hardware is doing are facts of today, so they stay.
import path from 'node:path';
import { endLater, hardwareView, newState, safeOf } from './limits.js';
import { migrate } from './migrations.js';

const hasTable = (db) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'automation'").get();
const EMPTY_DOC = '{"version":1,"timeZone":"UTC","sensors":{},"limits":{},"programs":[]}';
const parse = (text) => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null; // the hub stops a project whose settings cannot be read, so such a row stays as it is
  }
};
/** Nobody asked for these today: timers of controls set by hand, and what rules were in the middle of. */
const forget = (state) => ({ ...newState(), ...state, manual: {}, rules: {} });
const notStarted = (outs) => {
  for (const o of Object.values(outs)) if (o && typeof o === 'object') Object.assign(o, { sent: null, sentAge: 0, running: false, off: 0, by: null, ending: false, blocked: null });
  return outs;
};

/** Older data must not begin to switch things. Called for a backup, and for data that comes back with "undo". */
export function pauseAutomation(db) {
  if (!hasTable(db)) return;
  const put = db.prepare('UPDATE automation SET state = ? WHERE project = ?');
  db.prepare('UPDATE automation SET off_reason = ? WHERE enabled IS NOT NULL').run('Older data was restored.');
  db.exec('UPDATE automation SET enabled = NULL');
  for (const r of db.prepare('SELECT project, state FROM automation').all()) {
    const state = parse(r.state);
    if (state) put.run(JSON.stringify({ ...forget(state), outs: notStarted(state.outs || {}) }), r.project);
  }
}

/**
 * For going back to an earlier version of the app, with its database. That version may be older than this file, so
 * its database is not upgraded: one without automation has nothing that could switch by itself.
 */
export function keepAutomationSafe(current, next, file) {
  if (!hasTable(next)) return;
  pauseAutomation(next);
  carryAutomation(current, next, file);
}

/**
 * For an update that did not work: `next` is the database from before it, `current` the one that was tried. All goes
 * on as before the update, but what the owner stopped or switched off meanwhile stays so. If nobody can tell,
 * everything that has outputs is stopped.
 * @param current opens the tried database. It may fail
 * @returns null, or what the owner has to know
 */
export function keepStops(current, next) {
  if (!hasTable(next)) return null; // that version has no stop, and nothing in it switches by itself
  const projects = next.prepare("SELECT id, data FROM docs WHERE col = 'projects'").all();
  const rows = new Map(next.prepare('SELECT * FROM automation').all().map((r) => [r.project, r]));
  let tried = null, db;
  try {
    db = current();
    db.prepare("SELECT count(*) FROM docs WHERE col = 'projects'").get(); // an empty file has no such table
    // Without the table it was an older version, in which nobody could press a stop.
    const list = hasTable(db) ? db.prepare('SELECT project, stop, enabled, revision FROM automation').all() : [...rows.values()];
    if (!list.every((r) => [0, 1].includes(r.stop) && Number.isSafeInteger(r.revision))) throw new Error('its settings are damaged');
    tried = new Map(list.map((r) => [r.project, r]));
  } catch {
    tried = null;
  } finally {
    try {
      db?.close();
    } catch {
      /* it was only read */
    }
  }
  const empty = { doc: EMPTY_DOC, state: JSON.stringify(newState()), enabled: null, off_reason: null, stop: 0, previewed: null, set_print: '', revision: 0 };
  const save = next.prepare(`INSERT OR REPLACE INTO automation (project, doc, state, enabled, off_reason, stop, previewed, set_print, revision)
    VALUES (:project, :doc, :state, :enabled, :off_reason, :stop, :previewed, '', :revision)`);
  let stopped = 0;
  next.exec('BEGIN');
  try {
    for (const { id, data } of projects) {
      const was = rows.get(id) || { ...empty, project: id }, now = tried?.get(id);
      const channels = parse(data)?.channels, hasOutputs = !Array.isArray(channels) || channels.some((c) => c?.kind === 'actuator');
      const stop = was.stop || (tried ? now?.stop : hasOutputs) ? 1 : 0;
      const off = stop || (tried ? !now?.enabled : false);
      if (stop && !was.stop && !tried) stopped++;
      if (stop === was.stop && !(off && was.enabled)) continue;
      const reason = !off || !was.enabled ? was.off_reason : tried ? 'It was off when an update was undone.' : 'An update was undone, and nobody can tell what was stopped meanwhile.';
      const { set_print: _, ...values } = { ...was, stop, enabled: off ? null : was.enabled, off_reason: reason, revision: Math.max(was.revision, now?.revision ?? 0) };
      save.run(values);
    }
    next.exec('COMMIT');
  } catch (e) {
    next.exec('ROLLBACK');
    throw e;
  }
  return stopped ? 'The database that was tried cannot be read, so nobody can tell whether an emergency stop was pressed meanwhile. The emergency stop is on now in every project with outputs. Look at your hardware before you release it.' : null;
}

/** @param current the database in use until now @param next the one that takes its place, in the file `file` */
export function carryAutomation(current, next, file) {
  if (!hasTable(current)) return;
  const rows = current.prepare('SELECT * FROM automation').all();
  if (!rows.length) return;
  if (!hasTable(next)) migrate(next, { backupDir: path.dirname(file) }); // an older backup: there is no place for a stop in it yet
  const projectOf = (db, id) => parse(db.prepare("SELECT data FROM docs WHERE col = 'projects' AND id = ?").get(id)?.data);
  const load = next.prepare('SELECT * FROM automation WHERE project = ?');
  const save = next.prepare(`INSERT OR REPLACE INTO automation (project, doc, state, enabled, off_reason, stop, previewed, set_print, revision)
    VALUES (:project, :doc, :state, NULL, :off_reason, :stop, :previewed, '', :revision)`);
  next.exec('BEGIN');
  for (const row of rows) {
    const was = projectOf(current, row.project), will = projectOf(next, row.project);
    if (!will) continue; // made after the backup
    const doc = parse(row.doc), today = parse(row.state);
    const to = load.get(row.project) || { project: row.project, doc: EMPTY_DOC, state: JSON.stringify(newState()), off_reason: null, previewed: null, revision: 0 };
    let state = null;
    try {
      if (doc && today && was && parse(to.state)) state = JSON.stringify(carried(today, doc, was, will));
    } catch {
      /* damaged */
    }
    // A row that cannot be read counts as stopped, here as in the hub.
    const { set_print: _, enabled: __, ...values } = { ...to, stop: row.stop || to.stop || !state ? 1 : 0, revision: Math.max(row.revision, to.revision) };
    if (state) values.state = state;
    save.run(values);
  }
  next.exec('COMMIT');
}

function carried(today, doc, was, will) {
  const state = forget(today), sim = !!will.sim?.enabled;
  if (sim !== !!was.sim?.enabled) Object.assign(state, { outs: state.parked, parked: notStarted(state.outs), sensors: {}, locks: {} });
  if (sim && !was.sim?.enabled) state.held = { live: hardwareView(doc, was.channels) };
  for (const x of Object.values(state.real)) {
    const c = was.channels.find((y) => y.key === x.key), n = will.channels.find((y) => y.key === x.key);
    if (!sim && n?.kind === 'actuator') {
      delete x.rest;
      endLater(state, x.key); // to the safe value of the restored design, which its controller is about to get
      continue;
    }
    // The restored project may not know this output, or look at the simulator. It still has to go back to rest.
    if (!x.rest && c) x.rest = { value: safeOf(doc, c), type: c.type, min: c.min, max: c.max };
  }
  return state;
}
