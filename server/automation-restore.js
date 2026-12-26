// SPDX-License-Identifier: AGPL-3.0-or-later
// What a restored backup may do to automation: nothing by itself. Settings come from the backup.
// An emergency stop, running times and what real hardware is doing are facts of today, so they stay.
import path from 'node:path';
import { OFF, STOPPED, checkSaved, isHubsReason, pressedAfter, stopReason, stoppedBecause } from './automation-format.js';
import { SAVE_MS, askAll, describeOwed, endLater, forgetRest, hardwareView, newState, onlyOff, outOf, oweOff, oweRest, resumeOwed, safeOf } from './limits.js';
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
/** Another stop than the last one that the owner has seen, and always the same one, however often this is done. */
const nextPress = (state) => (Number.isSafeInteger(state?.press) ? state.press : 0) + 1;
/** @param text the saved state. One that is damaged stays as it is */
const pressedAnew = (text) => (parse(text) ? JSON.stringify({ ...parse(text), press: nextPress(parse(text)) }) : text);
const notStarted = (outs) => {
  for (const o of Object.values(outs)) if (o && typeof o === 'object') Object.assign(o, { sent: null, sentAge: 0, running: false, off: 0, by: null, ending: false, blocked: null });
  return outs;
};

/** What the owner switched off back then has nothing to do with today. */
const settled = (outs) => {
  for (const o of Object.values(outs)) if (o && typeof o === 'object') delete o.owed;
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
    if (state) put.run(JSON.stringify({ ...forget(state), outs: settled(notStarted(state.outs || {})), parked: settled(state.parked || {}) }), r.project);
  }
}

/**
 * For going back to an earlier version of the app, with its database. That version may be older than this file, so
 * its database is not upgraded: one without automation has nothing that could switch by itself, and no emergency stop.
 * @param current opens the database in use until now. It may fail
 * @returns null, or what the owner has to know
 */
export function keepAutomationSafe(current, next, file) {
  if (!hasTable(next)) return stopLost(current);
  pauseAutomation(next);
  let db;
  try {
    db = current();
    // Can it be read, and is everything there? A problem with `next` is another matter.
    const rows = new Set(db.prepare('SELECT * FROM automation').all().map((r) => r.project));
    const projects = new Set(db.prepare("SELECT id, data FROM docs WHERE col = 'projects'").all().map((r) => r.id));
    for (const { project } of next.prepare('SELECT project FROM automation').all()) if (projects.has(project) && !rows.has(project)) throw new Error('settings are missing');
  } catch {
    close(db);
    return keepStops(current, next);
  }
  try {
    carryAutomation(db, next, file);
  } finally {
    close(db);
  }
  return null;
}
const close = (db) => {
  try {
    db?.close();
  } catch {
    /* it was only read */
  }
};
/** For a version without an emergency stop: was one on? */
function stopLost(current) {
  let db;
  try {
    db = current();
    if (!hasTable(db) || !db.prepare('SELECT 1 FROM automation WHERE stop <> 0').get()) return null;
  } catch {
    return null;
  } finally {
    close(db);
  }
  return 'An emergency stop was on. The version that runs now has none, so nothing holds it any more. Look at your hardware. Schedules and rules do not run in that version either.';
}

/**
 * For a change of version that did not work: `next` is the database from before it, `current` the one that was tried.
 * All goes on as before, but what the owner stopped or switched off meanwhile stays so. Where nobody can tell, a
 * project with outputs is stopped. Doing it again changes nothing and returns the same.
 * @param current opens the tried database. It may fail
 * @returns null, or what the owner has to know
 */
export function keepStops(current, next) {
  if (!hasTable(next)) return stopLost(current);
  const tried = readTried(current, versionOf(next));
  const known = { projects: null, unknown: 0, damaged: 0 };
  const load = next.prepare('SELECT * FROM automation WHERE project = ?');
  const save = next.prepare(`INSERT OR REPLACE INTO automation (project, doc, state, enabled, off_reason, stop, previewed, set_print, revision)
    VALUES (:project, :doc, :state, :enabled, :off_reason, :stop, :previewed, '', :revision)`);
  // The controllers that a project had before, except those that never connected.
  const own = (id) => next.prepare("SELECT id, data FROM docs WHERE col = 'nodes'").all().filter((r) => { const n = parse(r.data); return n?.projectId === id && n.lastSeen; }).map((r) => r.id);
  // One by one: a damaged page must not lose the stop of another project, nor keep the hub from starting for good.
  const attempt = (fn) => {
    try {
      fn();
    } catch (e) {
      if (!isLasting(e)) throw e; // a full disk may pass, so that is tried again
      known.damaged++;
    }
  };
  attempt(() => (known.projects = next.prepare("SELECT id, data FROM docs WHERE col = 'projects'").all()));
  for (const { id, data } of known.projects || []) {
    attempt(() => {
      const row = load.get(id), now = tried?.rows.get(id);
      const was = row || { project: id, doc: EMPTY_DOC, state: JSON.stringify(newState()), enabled: null, off_reason: null, stop: 0, previewed: null, revision: 0 };
      const channels = parse(data)?.channels, hasOutputs = !Array.isArray(channels) || channels.some((c) => c?.kind === 'actuator');
      // Its settings were there before, and are gone although the project is not.
      const unknown = !tried || (!!row && !now && tried.hasTable && tried.projects.has(id)) || (!!now && !isReadable(now, tried.projects.get(id))); // the hub counts such a project as stopped, and saves no press then
      if (unknown && hasOutputs && !now?.stop) known.unknown++;
      const stop = was.stop || now?.stop || (unknown && hasOutputs) ? 1 : 0;
      // Going back switches schedules off by itself, so there that says nothing about what the owner wants.
      const off = stop || (!unknown && !tried.isOlder && !now?.enabled);
      const project = parse(data), then = unknown ? null : parse(tried.projects.get(id));
      const times = keepTimes(was, unknown ? null : now, project, then), state = unknown ? times : keepOffs({ ...was, state: times }, now, project, then, { own: own(id), nodes: tried.nodes });
      if (stop === was.stop && state === was.state && !(off && was.enabled)) return;
      const reason = stop && !was.stop ? (now?.stop ? reasonOfStop(now.off_reason, was) : stoppedBecause(STOPPED.tried, was))
        : !off || !was.enabled ? was.off_reason : !unknown && isHubsReason(now?.off_reason) ? now.off_reason : OFF.givenUp;
      const { set_print: _, ...values } = { ...was, state, stop, enabled: off ? null : was.enabled, off_reason: reason, revision: Math.max(was.revision, now?.revision ?? 0) };
      save.run(values);
    });
  }
  return [
    known.unknown ? CANNOT_TELL : null,
    known.damaged ? DAMAGED : null,
  ].filter(Boolean).join(' ') || null;
}
/** The stop comes from the version that was tried, and the schedules from before it. */
function reasonOfStop(reason, was) {
  const why = stopReason(reason);
  if (why) return isHubsReason(reason) ? stoppedBecause(why, was) : reason;
  if (was.enabled) return isHubsReason(reason) ? reason : OFF.givenUp;
  return pressedAfter(was.off_reason);
}
const CANNOT_TELL = 'The newer or tried database cannot be read properly, so nobody can tell whether an emergency stop was on. It is on now in every project with outputs where that is so. Look at your hardware before you release it.';
export const DAMAGED = 'Part of the database is damaged, so an emergency stop may be lost. Look at your hardware, and press the emergency stop again where you need it. Then restore a backup.';
/** Will it fail again? Not when the database is busy or locked, or memory or the disk is short: SQLITE_BUSY, LOCKED, NOMEM, IOERR, FULL. */
export const isLasting = (e) => ![5, 6, 7, 10, 13].includes(e.errcode & 0xff);
export const versionOf = (db) => db.prepare('PRAGMA user_version').get().user_version;
const isDay = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v);
/** The day that the running time of an output was counted for. See `back` in limits.js. */
const dayOf = ({ date, back }) => (isDay(back) && back > date ? back : isDay(date) ? date : '');
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** The outputs of real hardware, or those of the simulator: one of them is parked. */
const outsOf = (state, project, live) => (live === !project.sim?.enabled ? state.outs : state.parked);
/**
 * The outputs did run while the other version was tried, so the larger running times hold.
 * @param was, now, project, tried as for keepOffs @returns the state, as text
 */
function keepTimes(was, now, project, tried) {
  const state = parse(was.state), then = parse(now?.state);
  if (!state || !Array.isArray(project?.channels)) return was.state;
  const before = JSON.stringify(state);
  if (now?.stop && Number.isSafeInteger(then?.press)) state.press = then.press; // the stop that is kept is that one
  else if (was.stop && now && !now.stop) state.press = nextPress(then); // released meanwhile, so nobody expects it to be on again
  const isTime = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (then?.closed !== true) delete state.closed; // it did not end properly, or does not say: the hub adds what can be missing
  for (const live of [true, false]) {
    const outs = outsOf(state, project, live), seen = then && isMap(tried) && outsOf(then, tried, live);
    if (!isMap(outs) || !isMap(seen)) continue;
    for (const [key, x] of Object.entries(seen)) {
      if (!isMap(x) || !project.channels.some((c) => c?.key === key && c.kind === 'actuator')) continue;
      const o = outOf({ outs }, key), runs = x.running === true;
      if (!isMap(o)) continue;
      // What the hub adds at its start is only for the outputs in use, so it is added here for the parked ones.
      const missing = runs && outs === state.parked && then.closed !== true ? SAVE_MS : 0;
      const larger = (a, b) => Math.max(isTime(a) ? a : 0, b + missing);
      if (isTime(x.run)) o.run = larger(o.run, x.run);
      if (isTime(x.daily) && isDay(x.date)) {
        const before = isDay(o.date) ? o.date : '';
        // It went on from here, so a later date there is the newer truth, also if the day it once came from is given up.
        if (x.date > before || dayOf(x) > dayOf(o)) Object.assign(o, { date: x.date, daily: x.daily + missing, back: isDay(x.back) ? x.back : undefined, since: isTime(x.since) ? x.since : undefined });
        else if (dayOf(x) === dayOf(o)) o.daily = larger(o.daily, x.daily);
      }
      // The break since then, or the hub would take the run for over and done.
      if (isTime(x.off)) o.off = Math.min(isTime(o.off) ? o.off : Infinity, x.off);
      else if (x.run > 0) o.off = 0;
      if (!runs) continue;
      o.off = 0;
      if (outs === state.parked) continue;
      o.running = true;
      if (typeof x.sent === 'number' && isTime(x.sentAge)) Object.assign(o, { sent: x.sent, sentAge: x.sentAge }); // it runs on until a report says otherwise
    }
  }
  const after = JSON.stringify(state);
  return after === before ? was.state : after;
}
/**
 * What the owner or an AI connection switched off meanwhile, and no controller has confirmed, is still to be done. What was still to be
 * done before, and has been confirmed or taken back since, is not. An older version may not know of this, or save it in
 * another way: then all stays as it was.
 * @param was, now the rows of the project before and after, `now` may be missing @param project, tried its two designs
 * @param own the ids of the project's controllers before @param nodes the ids of all in the tried database, null if unknown
 * @returns the state for the project as it was before, as text
 */
function keepOffs(was, now, project, tried, { own, nodes }) {
  const state = parse(was.state), then = parse(now?.state), doc = parse(was.doc), thenDoc = parse(now?.doc);
  if (!state || !then || !doc || !thenDoc || !Array.isArray(project?.channels) || !Array.isArray(tried?.channels)) return was.state;
  const outs = outsOf(state, project, true), seen = outsOf(then, tried, true);
  if (!isMap(outs) || !isMap(seen)) return was.state;
  const output = (p, key) => p.channels.find((c) => c?.key === key && c.kind === 'actuator');
  // Somebody has switched it on since. That "on" was not for a controller that had been deleted, but it did end the "off".
  const hasStarted = (o, doc, c, p) => !p.sim?.enabled && !!c && typeof o.sent === 'number' && o.sent !== safeOf(doc, c);
  // Who may have the output: those known to run it, or any controller if none is known.
  const holders = (real, own) => (real.length ? real.map(([, x]) => x.node) : own);
  let news = false;
  for (const [key, o] of Object.entries(seen)) {
    const c = output(project, key), d = output(tried, key), before = outs[key];
    let safe, thenSafe; // "off" is the safe value, and it need not mean the same in both
    try {
      if (c && (d || o?.rest)) [safe, thenSafe] = [safeOf(doc, c), o?.rest ? o.rest.value : safeOf(thenDoc, d)];
    } catch {
      /* settings in a form that is not known */
    }
    const same = safe === thenSafe;
    // Of an output that is on or off, the other value is no "off": what was given then was an "on".
    if (safe === undefined || (!same && c.type === 'boolean') || (before !== undefined && !isMap(before))) continue;
    const isOpen = o?.owed === true, wasOpen = before?.owed === true, isLive = !project.sim?.enabled && isMap(state.real);
    // One that an AI connection gave is not owed. In Simulation there is none: the switch to it makes it so.
    const ofAgent = o?.once === true && o.ending === true && !isOpen && !tried.sim?.enabled && (o.owed === false || !wasOpen);
    // The marks that stay after it is over differ with the source.
    const isOver = wasOpen ? o?.owed === false : before?.once === true && !isOpen && (tried.sim?.enabled ? o?.once === true && o.owed === false : o?.once === false);
    const mine = (real) => Object.entries(isMap(real) ? real : {}).filter(([, x]) => x?.key === key);
    const missing = nodes ? mine(state.real).map(([, x]) => x.node).filter((node) => own.includes(node) && !nodes.has(node)) : [];
    // Without "once" it is not the owner's, but hardware that going back would have put to rest.
    // If "off" meant something else meanwhile, all have to go to the value that counts again: none of them has done that.
    if ((isOpen && (wasOpen || o.once === true)) || ofAgent) {
      // Given anew meanwhile, it has to be carried out anew. Also by those that were told to run meanwhile, or had to answer already.
      const to = onlyOff(o, safe), others = mine(then.real).map(([, x]) => x.node).filter((node) => typeof node === 'string');
      if (isLive) for (const node of [...Object.keys(onlyOff(before || {}, safe)), ...others]) if (!to[node]) state.real[`${node} ${key}`] ??= { key, node, unsure: true, open: true };
      const now = outOf({ outs }, key);
      if (isOpen && !wasOpen) oweOff({ outs }, key);
      else if (ofAgent) Object.assign(now, { ending: true, once: true, owed: isLive ? false : true });
      Object.assign(now, { to, done: safe });
      if (project.sim?.enabled) {
        now.rest ??= { value: safe, type: c.type, min: c.min, max: c.max }; // it may never have been on live hardware before
        // In Simulation, who has to answer is asked by its entry, see askToRest() in automation.js.
        if (isMap(state.real)) for (const node of others) if (!to[node]) {
          state.real[`${node} ${key}`] ??= { key, node, unsure: true, open: true, rest: { ...now.rest, given: now.given ?? Date.now() } };
          to[node] = 'told';
        }
      }
    } else if (same && !wasOpen && !isOpen && !tried.sim?.enabled && o?.sent === safe && before?.sent !== safe && missing.length) {
      // Switched off meanwhile, but whoever was deleted before it answered runs on. The others have carried it out.
      for (const [name, x] of mine(state.real)) if (!missing.includes(x.node) && isMap(then.real) && !then.real[name]) delete state.real[name];
      const now = Object.assign(oweOff({ outs }, key), { to: Object.fromEntries(own.filter((node) => nodes.has(node)).map((node) => [node, 'off'])), done: safe, ...(isLive && { sent: safe, sentAge: 0 }) }); // said already, or all would be asked anew
      if (project.sim?.enabled) now.rest ??= { value: safe, type: c.type, min: c.min, max: c.max };
    } else if (same && isOver && !mine(then.real).some(([, x]) => x.rest && !x.open) && (hasStarted(o, thenDoc, d, tried) || holders(mine(state.real), own).every((node) => nodes?.has(node)))) {
      // Carried out or taken back meanwhile, nothing was being put to rest again, and nobody was let off by being deleted.
      askAll(Object.assign(before, { owed: false, once: false, ending: false }));
      for (const k of ['rest', 'sure', 'given']) delete before[k]; // or a later "off" would be compared with this one
      // Who only had to answer does not any more, nor who has answered.
      for (const [name, x] of mine(state.real)) if ((x.open && x.unsure) || (isMap(then.real) && !then.real[name])) delete state.real[name];
    }
    else continue;
    news = true;
  }
  return news ? JSON.stringify(state) : was.state;
}
function isReadable(row, project) {
  try {
    checkSaved(row, parse(project).channels);
    return true;
  } catch {
    return false;
  }
}
/** Null if it cannot be relied on. */
function readTried(open, version) {
  let db;
  try {
    db = open();
    const projects = new Map(db.prepare("SELECT id FROM docs WHERE col = 'projects'").all().map((r) => [r.id, null])); // an empty file has no such table
    // Only a version from before the table can be without it. Otherwise it is damaged, or has another form.
    const isOlder = versionOf(db) < version, has = hasTable(db);
    if (!has && !isOlder) return null;
    const list = has ? db.prepare('SELECT project, stop, enabled, off_reason, revision FROM automation').all() : [];
    if (!list.every((r) => [0, 1].includes(r.stop) && Number.isSafeInteger(r.revision))) return null;
    // One by one: what cannot be read says nothing about the other projects.
    const more = (sql, id) => {
      try {
        return db.prepare(sql).get(id);
      } catch {
        return undefined;
      }
    };
    for (const id of projects.keys()) projects.set(id, more("SELECT data FROM docs WHERE col = 'projects' AND id = ?", id)?.data);
    for (const r of list) Object.assign(r, more('SELECT doc, state FROM automation WHERE project = ?', r.project));
    let nodes = null;
    try {
      nodes = new Set(db.prepare("SELECT id FROM docs WHERE col = 'nodes'").all().map((r) => r.id));
    } catch {
      /* damaged */
    }
    return { projects, nodes, isOlder, hasTable: has, rows: new Map(list.map((r) => [r.project, r])) };
  } catch {
    return null;
  } finally {
    close(db);
  }
}

/** A design keeps what "off" means for hardware that was connected once, also if the backup does not know of it yet. */
function carryContact(current, next) {
  const list = (db, name) => db.prepare('SELECT id, data FROM docs WHERE col = ?').all(name).map((r) => [r.id, parse(r.data)]).filter(([, x]) => x);
  const met = new Set(list(current, 'nodes').filter(([, n]) => n.lastSeen).map(([, n]) => n.projectId));
  for (const [id, p] of list(current, 'projects')) if (p.hadController) met.add(id);
  const put = next.prepare("UPDATE docs SET data = ? WHERE col = 'projects' AND id = ?");
  for (const [id, p] of list(next, 'projects')) if (met.has(id) && !p.hadController) put.run(JSON.stringify({ ...p, hadController: true }), id);
}
/** @param current the database in use until now @param next the one that takes its place, in the file `file` */
export function carryAutomation(current, next, file) {
  carryContact(current, next);
  if (!hasTable(current)) return;
  const rows = current.prepare('SELECT * FROM automation').all();
  if (!rows.length && !hasTable(next)) return;
  if (!hasTable(next)) migrate(next, { backupDir: path.dirname(file) }); // an older backup: there is no place for a stop in it yet
  const projectOf = (db, id) => parse(db.prepare("SELECT data FROM docs WHERE col = 'projects' AND id = ?").get(id)?.data);
  const load = next.prepare('SELECT * FROM automation WHERE project = ?');
  const save = next.prepare(`INSERT OR REPLACE INTO automation (project, doc, state, enabled, off_reason, stop, previewed, set_print, revision)
    VALUES (:project, :doc, :state, NULL, :off_reason, :stop, :previewed, '', :revision)`);
  next.exec('BEGIN');
  try {
    for (const row of rows) {
      const was = projectOf(current, row.project), will = projectOf(next, row.project);
      if (!will) continue; // made after the backup
      const doc = parse(row.doc), today = parse(row.state);
      const to = load.get(row.project) || { project: row.project, doc: EMPTY_DOC, state: JSON.stringify(newState()), off_reason: null, previewed: null, revision: 0 };
      let state = null;
      try {
        checkSaved(row, was.channels);
        const then = parse(to.state);
        if (then) state = JSON.stringify(carried(today, doc, was, will, then));
      } catch {
        /* damaged */
      }
      // A row that cannot be read counts as stopped, here as in the hub.
      const { set_print: _, enabled: __, ...values } = { ...to, stop: row.stop || to.stop || !state ? 1 : 0, revision: Math.max(row.revision, to.revision) };
      if (state) values.state = state;
      if (to.stop && !row.stop) values.state = pressedAnew(values.state); // released since the backup, so nobody expects it to be on again
      // Who pressed the stop goes with the stop. Whether schedules wait depends on those of the backup.
      if (row.stop) values.off_reason = stopReason(row.off_reason) ? stoppedBecause(stopReason(row.off_reason), to) : pressedAfter(to.off_reason);
      else if (values.stop && !to.stop) values.off_reason = stoppedBecause(STOPPED.unreadable, to);
      save.run(values);
    }
    // Of a project that was deleted since the backup, nothing is known today.
    const today = new Set(rows.map((r) => r.project)), press = next.prepare('UPDATE automation SET state = ? WHERE project = ?');
    for (const { project, state } of next.prepare('SELECT project, state FROM automation WHERE stop <> 0').all()) if (!today.has(project)) press.run(pressedAnew(state), project);
    next.exec('COMMIT');
  } catch (e) {
    try {
      next.exec('ROLLBACK');
    } catch {
      /* SQLite has done it already, for example on a full disk */
    }
    throw e;
  }
}

function carried(today, doc, was, will, then) {
  const state = forget(today), sim = !!will.sim?.enabled;
  // What the hub wrote down goes with the settings. An output that is younger than the backup is as good as removed.
  const restored = new Set(will.channels.filter((c) => c.kind === 'actuator').map((c) => c.key));
  state.kept = { ...Object.fromEntries(Object.entries(state.kept).filter(([key]) => !restored.has(key))), ...Object.fromEntries(Object.entries(then.kept || {}).filter(([key]) => restored.has(key))) };
  if (will.hadController) for (const c of was.channels) if (c.kind === 'actuator' && !restored.has(c.key)) state.kept[c.key] = { safe: safeOf(doc, c), type: c.type, known: true };
  // An "off" that is still open may be for an output that the restored design does not have.
  if (!was.sim?.enabled) describeOwed(state.outs, doc, was.channels);
  if (sim !== !!was.sim?.enabled) Object.assign(state, { outs: state.parked, parked: notStarted(state.outs), sensors: {}, locks: {} });
  if (!sim) {
    for (const key of restored) if (state.outs[key]?.owed) forgetRest(state.outs[key]);
    resumeOwed(state);
  }
  if (sim && !was.sim?.enabled) state.held = { live: hardwareView(doc, was.channels) };
  for (const x of Object.values(state.real)) {
    const c = was.channels.find((y) => y.key === x.key), n = will.channels.find((y) => y.key === x.key);
    if (!sim && n?.kind === 'actuator') {
      delete x.rest;
      if (!x.open || !x.unsure) delete state.outs[x.key]?.to?.[x.node]; // it runs, whatever it has carried out before
      oweRest(state, x.key); // to the safe value of the restored design, which its controller is about to get
      continue;
    }
    // The restored project may not know this output, or look at the simulator. It still has to go back to rest.
    if (!x.rest && c) x.rest = { value: safeOf(doc, c), type: c.type, min: c.min, max: c.max };
  }
  return state;
}
