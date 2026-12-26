// SPDX-License-Identifier: AGPL-3.0-or-later
// Alerts: what is wrong right now, and what was. Once a second the latest readings are compared with
// each project's own limits. A problem must last a while before it counts, and must be clearly over
// before it ends, so a value that hovers around a limit does not raise the same alert again and again.
// This only watches: it never sends a command. notify.js tells the owner outside the app, if they want that.
import { log } from './log.js';
import { audit, col, db, dispensable, transaction } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { arrivals, latest, broadcast, forgetReading, linksOf, nodeView, quietOf, recall } from './telemetry.js';
import { doubt, forget, mindOlder, wordsOf } from './last-words.js';
import { warnStates } from './schema.js';
import { automationState } from './automation.js';
import { JUST_STOPPED } from './limits.js';
import { spoken } from './names.js';
import { told } from '../public/js/names.js';
import { needsOwnLook } from '../public/js/alert-words.js';
import { doubtfulDate, mayClean } from './lived.js';

const now = S.now;
const SECOND = 1000, MINUTE = 60_000, DAY = 86_400_000;
const FRESH = 20_000; // a controller or sensor heard from this recently is there
const SILENT = 2 * MINUTE; // ...and after this long without a word it is not
const HOLD = MINUTE, HOLD_SWITCH = 10_000; // an on/off sensor (a leak, a door) does not hover
const HOLD_BACK = 2 * MINUTE; // on a poor connection, one word is not yet "back"
const LIMIT_BACK = 15 * MINUTE; // an output that keeps running into its limit is one alert
const GRACE = 3 * MINUTE; // after a start or a sleep, time for controllers to come back
const WAITING = [['dosing', 'dosing', 'Dosing'], ['off', 'dosing', 'Dosing'], ['off', 'plan', 'Dosing'], ['off', 'schedules', 'Schedules and rules'], ['pump', 'dosing', 'A dosing pump'], ...['calibration-ph', 'calibration-ec', 'range', 'water', 'feed', 'acid', 'base'].map((x) => ['wait', x, 'Dosing'])];
const KEEP_DAYS = 365, KEEP_EACH = 5000;

const q = {
  open: db.prepare('SELECT * FROM alerts WHERE cleared IS NULL ORDER BY id DESC'),
  one: db.prepare('SELECT * FROM alerts WHERE id = ?'),
  history: db.prepare('SELECT * FROM alerts WHERE cleared IS NOT NULL AND id < :before AND (:project IS NULL OR project = :project) ORDER BY id DESC LIMIT :limit'),
  snoozed: db.prepare('SELECT kind, snoozed, detail FROM alerts WHERE project = ? AND kind = ? AND subject = ? AND simulated = ? ORDER BY id DESC LIMIT 1'),
  add: db.prepare('INSERT INTO alerts (project, kind, subject, simulated, label, value, bound, unit, opened, snoozed, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  detail: db.prepare('UPDATE alerts SET detail = ?, acked = ?, snoozed = ? WHERE id = ?'),
  update: db.prepare('UPDATE alerts SET value = ?, bound = ? WHERE id = ?'),
  clear: db.prepare('UPDATE alerts SET cleared = ?, reason = ?, value = ? WHERE id = ?'),
  ack: db.prepare('UPDATE alerts SET acked = ? WHERE id = ?'),
  snooze: db.prepare('UPDATE alerts SET snoozed = ? WHERE id = ?'),
  lastReading: db.prepare('SELECT MAX(ts) AS ts FROM samples WHERE project = ? AND channel = ? AND ts > ? AND ts < ?'),
  pruneOld: db.prepare('DELETE FROM alerts WHERE project = ? AND cleared < ?'),
  cutoff: db.prepare('SELECT id FROM alerts WHERE project = ? ORDER BY id DESC LIMIT 1 OFFSET ?'),
  pruneMany: db.prepare('DELETE FROM alerts WHERE project = ? AND id <= ? AND cleared IS NOT NULL'),
};

/* ---------- what is wrong ---------- */

/**
 * Everything that can be said about a project at time `t`. Each entry is { kind, subject, state, ... }:
 * 'bad' (a problem), 'ok' (clearly none), 'between' (too close to call) or 'unknown' (nothing recent
 * to go by). What is not in the list at all does not exist any more.
 */
export function look(project, readings, nodes, t, lastSeenOf = () => null, auto = null, links = [], quiet = {}, arrived = {}, backAt = () => undefined, words = {}) {
  const out = [];
  const live = !project.sim?.enabled;
  // A time in the future was written before the clock was set back, so it proves nothing about now.
  const ahead = (x) => x > t + 5 * SECOND;
  const here = [...nodes, ...links].map((n) => ({ ...n, online: n.online && !ahead(n.lastSeen) }));
  const online = here.some((n) => n.online);
  const channels = told(project.channels, [...links, ...nodes]);
  for (const saved of channels) {
    if (saved.kind !== 'sensor') continue;
    const onOff = saved.type === 'boolean', warns = onOff ? warnStates(saved) : null; // saved by an older version, its limits can be any number
    const c = warns ? { ...saved, warnLow: warns.low ? 0.5 : undefined, warnHigh: warns.high ? 0.5 : undefined } : saved;
    const silent = (live && quiet[c.key]) || SILENT; // equipment on a link may speak only now and then
    const r = readings[c.key], heard = arrived[c.key]?.heard ?? r?.t, repeated = arrived[c.key]?.repeated;
    // A program that repeats its readings vouches for an old one, too: some sensors speak once an hour. It leaves out those that are gone.
    const recent = !!r && r.t !== null && !ahead(r.t) && (t - r.t <= silent || (repeated && t - heard <= SILENT));
    const about = { subject: c.key, label: c.label, unit: onOff ? '' : c.unit, hold: onOff ? HOLD_SWITCH : HOLD, back: onOff ? HOLD_SWITCH : HOLD, onOff, at: heard };
    const v = r?.v, span = c.max - c.min;
    // To end, a value has to be back inside by a margin: 2% of the scale, or less in a narrow band.
    const band = c.warnLow !== undefined && c.warnHigh !== undefined ? c.warnHigh - c.warnLow : span;
    const margin = Math.max(0, Math.min(span * 0.02, band * 0.25));
    const judge = (bad, ok) => (!recent ? 'unknown' : bad ? 'bad' : ok ? 'ok' : 'between');
    if (onOff) {
      // Equipment may speak only when a switch changes, so on live hardware the last word of each source holds at any age (last-words.js).
      // `whole`: the owner named a time, and it has to pass without a break. `clock`: that is what counts, not the time between two readings.
      const said = (live && words[c.key]) || [], hold = (c.warnAfterSec ?? 0) * SECOND || HOLD_SWITCH, more = { ...about, hold, whole: hold > HOLD_SWITCH, clock: live };
      for (const [kind, state, bound] of [['low', 0, c.warnLow], ['high', 1, c.warnHigh]]) {
        if (bound === undefined) continue;
        const by = said.filter((w) => (state ? w.on : w.off)), bad = live ? by.length > 0 : v === state;
        const detail = JSON.stringify({ state: c.labels?.[state] || (state ? 'On' : 'Off'), by: by.map(({ id, name, n, unsure }) => ({ id, name, n, ...(unsure && { unsure }) })), ...(by.length && by.every((w) => w.unsure) && { maybe: true }) });
        out.push({ ...more, kind, value: live ? Number(bad ? state : !state) : v, bound, detail, state: live ? (said.length ? (bad ? 'bad' : 'ok') : 'unknown') : judge(bad, !bad) });
      }
    } else {
      if (c.warnLow !== undefined) out.push({ ...about, kind: 'low', value: v, bound: c.warnLow, state: judge(v < c.warnLow, v >= Math.min(c.warnLow + margin, c.max)) });
      if (c.warnHigh !== undefined) out.push({ ...about, kind: 'high', value: v, bound: c.warnHigh, state: judge(v > c.warnHigh, v <= Math.max(c.warnHigh - margin, c.min)) });
    }
    // A reading at the very end of the scale is often a broken or saturated sensor. Zero and percentages
    // are left out: dark at night, no flow, a full tank and damp air are ordinary. So is an end that a
    // limit above already covers.
    if (!onOff && c.unit !== '%') {
      const watchTop = !(c.warnHigh < c.max), watchBottom = c.min !== 0 && !(c.warnLow > c.min);
      const top = watchTop && v >= c.max, bottom = watchBottom && v <= c.min;
      out.push({ ...about, kind: 'end', value: v, bound: v >= c.max ? c.max : c.min, state: judge(top || bottom, (!watchTop || v < c.max - margin) && (!watchBottom || v > c.min + margin)) });
    }
    if (live) {
      const seen = r && !ahead(heard) ? heard : Math.max(heard || 0, lastSeenOf(c.key) || 0), gone = repeated ? SILENT : silent;
      // When the controller it came from is away, that is the alert. An old controller that listed the
      // sensor once, before another took over, does not count. (After a restart, its time can be a minute old.)
      const away = !online || here.some((n) => !n.online && n.channels.includes(c.key) && !(seen > n.lastSeen + (n.quiet ?? SILENT)));
      if (seen) out.push({ ...about, kind: 'silent', hold: 0, back: HOLD_BACK, onOff: false, at: seen, value: Math.min(seen, t), bound: null, unit: '', state: ahead(seen) ? (away ? 'unknown' : 'bad') : t - seen <= FRESH ? 'ok' : away ? 'unknown' : t - seen > gone && !(t - backAt(c.key) <= gone && !ahead(backAt(c.key))) ? 'bad' : 'between' });
    }
  }
  if (live) for (const n of here) if (n.lastSeen && !n.node) out.push({ kind: 'offline', subject: n.id, label: n.name, unit: '', hold: 0, back: HOLD_BACK, at: n.lastSeen, value: Math.min(n.lastSeen, t), bound: null, state: n.online ? 'ok' : ahead(n.lastSeen) || t - n.lastSeen > (n.quiet ?? SILENT) ? 'bad' : 'between' });
  if (auto) {
    // What automation says about itself. Nothing is worked out a second time here.
    const about = { unit: '', value: null, bound: null, at: t };
    out.push({ ...about, value: auto.press ?? null, kind: 'stop', subject: 'project', label: 'Emergency stop', hold: 0, back: 0, atOnce: true, state: auto.stop ? 'bad' : 'ok', detail: auto.unreadable ? 'The saved automation settings cannot be read, so the hub stopped everything.' : auto.stopReason ? `${auto.stopReason} So the hub stopped every output. Look at your hardware before you release the stop.` : null });
    // What the hub switched off or stopped, and what does not go on by itself. While the emergency stop is on, that is the alert:
    // no other one opens. One about something that is off ends if the owner leaves it off; one about a dose that was cut off stays.
    for (const [kind, subject, label] of WAITING) {
      const x = auto.waiting?.find((w) => w.kind === kind && w.subject === subject);
      const isPump = kind === 'pump'; // one that nobody stops is worse than a stop, and a relay that chatters is one alert
      out.push({ ...about, kind, subject, label, hold: 0, back: isPump ? HOLD : 0, atOnce: true, state: x && !x.isUnsure && (isPump || !auto.stop) ? 'bad' : x || (!isPump && auto.unreadable) || (auto.stop && (kind === 'dosing' || kind === 'wait')) ? 'unknown' : 'ok', detail: x?.detail ?? null });
    }
    const limited = new Map(auto.limited.map((x) => [x.key, x.reason]));
    for (const c of channels) {
      if (c.kind !== 'actuator') continue;
      const why = limited.get(c.key);
      out.push({ ...about, kind: 'limited', subject: c.key, label: c.label, hold: 0, back: LIMIT_BACK, state: why !== undefined && why !== JUST_STOPPED ? 'bad' : auto.unreadable ? 'unknown' : 'ok', detail: why || null });
    }
    // Away is an alert of its own; whether it holds the limits shows once it is back. And when the limits
    // cannot be read, nobody knows what it should confirm.
    if (live) for (const n of here.slice(0, nodes.length)) out.push({ ...about, kind: 'unprotected', subject: n.id, label: n.name, hold: HOLD, back: HOLD_SWITCH, state: auto.unreadable ? 'unknown' : !auto.unprotected.some((x) => x.id === n.id) ? 'ok' : n.online ? 'bad' : 'unknown' });
  }
  return out;
}

/* ---------- opening and closing ---------- */

const open = new Map(); // "project kind subject" -> row
// For each project: score is how long each problem has lasted (or, once open, has been over).
const watched = new Map(); // project -> { source, score: Map(kind subject -> { ms, at, pro }), known: Map(channel -> time), back: Map(channel -> time) }
for (const a of q.open.all()) open.set(keyOf(a.project, a), a);
function keyOf(pid, x) {
  return `${pid} ${x.kind} ${x.subject}`;
}
const STARTED = now();
let last = 0, quietUntil = 0, saved = 0;

const simulated = (p) => Number(!!p.sim?.enabled);
const later = (a, b) => a > b;
const MEASURED = new Set(['low', 'high', 'end']);
const worse = { low: (a, b) => a < b, high: later, silent: later, offline: later };

/**
 * While the database cannot be written, for example because the disk is full, no alert opens. Only an emergency stop does, so that the
 * owner hears of it: it is kept here until it can be saved. unsaved: rows of `open`. unended: those that ended meanwhile, id -> what to save. missed: those that
 * began and ended meanwhile, for the history.
 */
const unsaved = new Set(), unended = new Map(), missed = [], reasons = new Map(); // reasons: id -> why it ended, for howEnded()
let triedAt = 0, made = 0;
const insert = (a) => q.add.run(a.project, a.kind, a.subject, a.simulated, a.label, a.value, a.bound, a.unit, a.opened, a.snoozed, a.detail).lastInsertRowid;
function addStop(row) {
  try {
    return q.one.get(insert(row));
  } catch (error) {
    log.warn('stop_alert_not_saved', 'The alert about an emergency stop could not be saved. The hub shows it all the same, and tries again.', { error });
    const kept = { ...row, id: `unsaved-${STARTED}-${++made}`, cleared: null, reason: null, acked: null };
    unsaved.add(kept);
    return kept;
  }
}
/** What could not be saved. First what ended: there can be only one open row about the same. */
function saveStops(t) {
  if (!(unsaved.size || unended.size || missed.length) || Math.abs(t - triedAt) < 10 * SECOND) return;
  triedAt = t;
  try {
    for (const [id, args] of unended) {
      q.clear.run(...args, id);
      unended.delete(id);
    }
    while (missed.length) {
      const [row, args] = missed[0];
      if (col.projects.get(row.project)) transaction(() => q.clear.run(...args, insert(row)));
      missed.shift();
    }
    for (const row of unsaved) {
      row.id = transaction(() => {
        const id = insert(row);
        q.ack.run(row.acked, id);
        return id;
      });
      unsaved.delete(row);
      broadcast(row.project, 'alerts', {});
    }
  } catch {
    /* the next time */
  }
}
function close(row, t, reason) {
  const args = [Math.max(t, row.opened), reason, row.value];
  if (row.kind !== 'stop' && reason !== 'source') q.clear.run(...args, row.id); // the other source must not keep back a stop
  else {
    if (reasons.size > 100) reasons.clear();
    try {
      if (!unsaved.delete(row)) q.clear.run(...args, row.id);
      else {
        reasons.set(row.id, reason);
        if (missed.length < 100) missed.push([row, args]);
      }
    } catch {
      unended.set(row.id, args);
      reasons.set(row.id, reason);
    }
  }
  open.delete(keyOf(row.project, row));
  broadcast(row.project, 'alerts', {});
}

/** The last reading saved from live hardware, for sensors not heard from since the hub started. */
function lastLiveReading(p, channel) {
  const turns = p.sourceLog || []; // [time, simulated], oldest first; before the first, the other source
  for (let i = turns.length; i >= 0; i--) {
    const sim = i ? turns[i - 1][1] : turns.length ? !turns[0][1] : simulated(p);
    if (sim) continue;
    const { ts } = q.lastReading.get(p.id, channel, i ? turns[i - 1][0] : 0, i < turns.length ? turns[i][0] : Number.MAX_SAFE_INTEGER);
    if (ts) return ts;
  }
  return null;
}

/** The detail of an alert of an on/off sensor: { state, by: [{ id, name, n, unsure, fresh }], maybe, joined, quiet }, or null.
 *  `fresh`: it warns only since a moment, while the alert was open for others. `joined`: when that has lasted, and was news. `quiet`: those that the owner snoozed. */
function saidIn(a) {
  try {
    const said = (a.kind === 'low' || a.kind === 'high') && a.detail?.startsWith('{') ? JSON.parse(a.detail) : null;
    return Array.isArray(said?.by) ? said : null; // an older version kept only the name of the state, which can be anything
  } catch {
    return null;
  }
}

const covers = (list, s) => list.some((y) => y.id === s.id && (!y.unsure || s.unsure));
/**
 * The sources of an open alert have changed. What the owner has acknowledged or snoozed was about those that warned then. So another one is
 * news, or one that was in doubt and is certain now, once that has lasted as long as it takes to begin an alert. One that was away for a moment is not.
 * Returns [detail, whether it is news]
 */
function whoWarns(w, k, was, said, snoozed, { hold, whole }, t, dt) {
  const of = (id) => `${k}\n${id}`;
  if (w.left.size > 500) w.left.clear();
  for (const y of was.by) if (!said.by.some((s) => s.id === y.id)) {
    if (!y.fresh) w.left.set(of(y.id), { ...y, t });
  }
  // Time without it is taken off again, as before an alert begins: a leak that comes and goes is one, too. A delay that the owner chose starts over.
  for (const [id, ms] of w.fresh) if (id.startsWith(of('')) && !said.by.some((s) => of(s.id) === id)) {
    if (ms > dt && !whole) w.fresh.set(id, ms - dt);
    else w.fresh.delete(id);
  }
  let news = false;
  for (const s of said.by) {
    const id = of(s.id), left = w.left.get(id), y = was.by.find((o) => o.id === s.id) ?? (left && Math.abs(t - left.t) < HOLD_SWITCH ? left : null);
    w.left.delete(id);
    if (y && !y.fresh && covers([y], s)) { w.fresh.delete(id); continue; }
    if (snoozed && was.quiet && covers(was.quiet, s)) { s.fresh = true; continue; }
    const ms = w.fresh.has(id) ? w.fresh.get(id) + dt : 0;
    if (ms < hold) {
      w.fresh.set(id, ms);
      s.fresh = true;
    } else {
      w.fresh.delete(id);
      news = true;
    }
  }
  const joined = news ? t : was.joined, quiet = snoozed && !news ? was.quiet : undefined;
  return [JSON.stringify({ ...said, ...(joined && { joined }), ...(quiet && { quiet }) }), news];
}

/** A source of these sensors is gone. If no other one warns, nobody would hear that one of them is dry again, so its alert ends. */
export function sourceGone(pid, keys) {
  const p = col.projects.get(pid), words = p ? wordsOf(p) : {};
  for (const c of p?.channels || []) {
    if (c.kind !== 'sensor' || c.type !== 'boolean' || !keys.includes(c.key)) continue;
    for (const [kind, state] of [['low', 'off'], ['high', 'on']]) {
      const k = keyOf(pid, { kind, subject: c.key }), row = open.get(k);
      if (words[c.key]?.some((w) => w[state])) continue;
      watched.get(pid)?.score.delete(k);
      if (row && !row.simulated) close(row, now(), 'removed'); // in Simulation, too: a short look at it may have gone unnoticed here
    }
  }
}

/** A sensor is in the design again. Nobody took its readings meanwhile, so it gets time to report before it is called silent. */
export function sensorIsBack(pid, channel) {
  const w = watched.get(pid);
  w?.known.delete(channel); // its last reading can be newer than what was looked up at the start
  w?.back.set(channel, now());
}

function watchProject(p, w, t, dt, save, auto) {
  const nodes = col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView);
  const lastSeenOf = (channel) => {
    if (!w.known.has(channel)) w.known.set(channel, lastLiveReading(p, channel));
    // Single readings are not kept for ever, but an open alert remembers.
    return w.known.get(channel) ?? open.get(keyOf(p.id, { kind: 'silent', subject: channel }))?.value;
  };
  const exists = new Set();
  let changed = false;
  const all = look(p, latest(p.id), nodes, t, lastSeenOf, auto, linksOf(p.id), quietOf(p.id), arrivals(p.id), (channel) => w.back.get(channel), wordsOf(p));
  for (const x of all.sort((a, b) => (b.kind === 'stop') - (a.kind === 'stop'))) { // the stop first: another one may fail to be saved
    const k = keyOf(p.id, x);
    let row = open.get(k);
    exists.add(k);
    if (row && x.kind === 'stop' && x.state === 'bad' && x.value !== null && x.value !== row.value) { // released and pressed again since the last look
      close(row, t, 'over');
      w.score.delete(k);
      row = undefined;
    }
    if (row && row.recovering !== (x.state === 'ok')) {
      row.recovering = x.state === 'ok';
      changed = true;
    }
    if (row && x.bound !== null && x.kind !== 'end' && row.bound !== x.bound) {
      // Within the new limit, as far as is known: then the change ended it, not the equipment.
      if (x.value !== undefined && !worse[x.kind](x.value, x.bound)) {
        close(row, t, 'limit');
        w.score.delete(k);
        continue;
      }
      row.bound = x.bound;
      q.update.run(row.value, row.bound, row.id);
      changed = true;
    }
    // The last word was bad, and nothing has come since: the alert stays, and says so.
    const unheard = row && MEASURED.has(x.kind) && x.state === 'unknown' ? x.at ?? lastSeenOf(x.subject) ?? null : null;
    if (row && (row.unheard ?? null) !== unheard) {
      row.unheard = unheard;
      changed = true;
    }
    if (x.state === 'unknown') {
      w.score.delete(k);
      continue;
    }
    // How long there has been evidence for a change: for a problem, or once it is open, that it is over.
    // Only the time between two readings that agree counts, never the silence after the last one. Time
    // against it is taken off again, so one stray reading does not start all over, and a few stray
    // readings do not add up. An on/off sensor may report a leak just once, so to open, the clock counts;
    // and it may say just once that it is over.
    const contact = x.hold === 0; // silent, offline: any contact within two minutes is a good sign. A limit or stop: one more starts over
    const pro = row ? (contact ? x.state !== 'bad' : x.state === 'ok') : x.state === 'bad';
    const con = row ? x.state === 'bad' : !pro;
    const s = w.score.get(k);
    if (!s) w.score.set(k, { ms: 0, at: x.at, pro });
    else {
      const step = (!row && x.onOff) || x.clock ? dt : Math.max(0, x.at - s.at);
      if (pro && s.pro) s.ms += step;
      else if (con && (contact || (!row && x.whole))) s.ms = 0;
      else if (con && !s.pro) s.ms = Math.max(0, s.ms - step);
      s.at = x.at;
      s.pro = pro;
    }
    const lasted = pro && w.score.get(k).ms >= (row ? x.back : x.hold);
    // Remember the worst reading, or when it was last heard from. A time from before the clock was set back says nothing.
    if (row && x.state === 'bad' && !(x.at > t) && worse[x.kind]?.(x.value, row.value)) {
      row.value = x.value;
      row.dirty = true;
    }
    let more = false; // another source warns, too, or the one that was in doubt does now
    const was = row && x.onOff && x.state === 'bad' ? saidIn(row) : null;
    if (was) [x.detail, more] = whoWarns(w, k, was, JSON.parse(x.detail), row.snoozed > t, x, t, dt);
    if (row && x.state === 'bad' && (x.detail || x.kind === 'stop') && x.detail !== row.detail) {
      row.detail = x.detail;
      if (more || (x.atOnce && x.detail)) row.acked = row.snoozed = null; // what the owner has seen was something else
      q.detail.run(row.detail, row.acked, row.snoozed, row.id);
      changed = true;
    }
    if (row?.dirty && save) {
      dispensable(() => q.update.run(row.value, row.bound, row.id));
      row.dirty = false;
    }
    if (!lasted || (!row && x.hold === 0 && !x.atOnce && t < quietUntil)) continue;
    if (row) close(row, t, 'over');
    else {
      // A snooze lasts as long as promised, even if the problem goes away and comes back. But a new stop is never the old one.
      const last = x.atOnce ? null : q.snoozed.get(p.id, x.kind, x.subject, simulated(p)), quiet = last?.snoozed > t && (saidIn(last)?.quiet ?? saidIn(last)?.by);
      // For an on/off sensor it was given for its sources. Another one is news.
      const said = quiet && saidIn(x), until = !saidIn(x) || (quiet && said.by.every((s) => covers(quiet, s))) ? last?.snoozed : null;
      if (said && until) x.detail = JSON.stringify({ ...said, quiet });
      const a = { project: p.id, kind: x.kind, subject: x.subject, simulated: simulated(p), label: x.label, value: x.value, bound: x.bound, unit: x.unit, opened: t, snoozed: until > t ? until : null, detail: x.detail ?? null };
      open.set(k, x.kind === 'stop' ? addStop(a) : q.one.get(insert(a)));
      for (const id of w.fresh.keys()) if (id.startsWith(`${k}\n`)) w.fresh.delete(id);
      changed = true;
    }
    w.score.delete(k);
  }
  const kept = (row) => !auto && ['stop', 'limited', 'unprotected', 'dosing', 'off', 'pump', 'wait'].includes(row.kind); // not known now is not over
  for (const [k, row] of open) if (row.project === p.id && !exists.has(k) && !kept(row)) close(row, t, 'removed');
  if (changed) broadcast(p.id, 'alerts', {});
}

/** Called once a second. */
export function watch(stateOf = automationState) {
  const t = now();
  // The hub just started, or this computer slept, or its clock was changed: controllers need a moment. A clock that is
  // set right by a moment, as computers do now and then, changes nothing. (Less than `ahead` in look() allows, or a contact just before would seem to be in the future.)
  const jumped = last - t > 3 * SECOND || t - last > 15_000, dt = jumped ? 0 : Math.max(0, t - last);
  if (jumped) quietUntil = t + GRACE;
  last = t;
  saveStops(t);
  const save = Math.abs(t - saved) >= MINUTE;
  if (save) saved = t;
  const ids = new Set();
  for (const p of col.projects.all()) {
    ids.add(p.id);
    if (p.archived) { // nobody waits for it any more
      for (const row of open.values()) if (row.project === p.id) dispensable(() => close(row, t, 'archived'));
      watched.delete(p.id);
      continue;
    }
    try {
      let auto = null; // asked first: this can save a new number for the limits, which has to hold
      try {
        auto = stateOf(p);
      } catch (e) {
        log.error('alerts_failed', 'The state of automation could not be read for alerts.', { error: e }); // the rest is still watched
      }
      // After a power cut, what is still wrong is noticed again.
      dispensable(() => {
        const source = `${simulated(p)} ${p.sourceLog?.length || 0}`;
        let w = watched.get(p.id);
        if (w?.source !== source) watched.set(p.id, (w = { source, score: new Map(), left: new Map(), fresh: new Map(), known: new Map(), back: new Map() }));
        if (jumped) w.score.clear();
        // The other data source has its own problems: nothing carries over.
        for (const row of open.values()) if (row.project === p.id && row.simulated !== simulated(p)) close(row, t, 'source');
        watchProject(p, w, t, dt, save, auto);
      });
    } catch (e) {
      log.error('alerts_failed', 'Alerts could not be worked out for a project.', { error: e });
    }
  }
  for (const [k, row] of open) if (!ids.has(row.project)) { open.delete(k); unsaved.delete(row); } // its rows went with the project
  for (const id of watched.keys()) if (!ids.has(id)) watched.delete(id);
}

export function prune() {
  try {
    for (const { id } of col.projects.all()) {
      if (mayClean()) q.pruneOld.run(id, now() - KEEP_DAYS * DAY);
      const over = q.cutoff.get(id, KEEP_EACH);
      if (over) q.pruneMany.run(id, over.id);
    }
  } catch (e) {
    log.error('alerts_cleanup_failed', 'Old alerts could not be removed.', { error: e }); // the next hour tries again
  }
}

export function startAlerts() {
  try {
    mindOlder();
    for (const a of doubt([...open.values()].filter((a) => !a.simulated && ['low', 'high'].includes(a.kind)).map((a) => ({ ...a, by: saidIn(a)?.by ?? null })))) sourceGone(a.project, [a.subject]);
  } catch (e) {
    log.error('save_failed', 'A link could not be saved.', { error: e }); // the hub knows it all the same
  }
  for (const p of col.projects.all()) recall(p);
  watch();
  setInterval(() => watch(), SECOND).unref();
  prune();
  setInterval(prune, 3_600_000).unref();
}

/* ---------- routes ---------- */

function stateOf(a) {
  const said = saidIn(a);
  return said && { detail: said.state, by: said.by.map((x) => (x.unsure && !said.maybe ? `${x.name} (not certain)` : x.name)), sources: said.by.map(({ id, name, unsure }) => ({ id, name, ...(unsure && { unsure }) })), maybe: !!said.maybe, joined: said.joined ?? null };
}
/** Reasons are kept with the keys of outputs, so that a new name is no news. */
const inNames = (a) => (['dosing', 'pump', 'off', 'wait'].includes(a.kind) && col.projects.get(a.project) ? spoken(col.projects.get(a.project), a.detail) : a.detail);
const view = (a) => ({
  id: a.id, project: a.project, projectName: col.projects.get(a.project)?.name || '', kind: a.kind, subject: a.subject, simulated: !!a.simulated,
  label: a.label, value: a.kind === 'stop' ? null : a.value, bound: a.bound, unit: a.unit, opened: a.opened, cleared: a.cleared, reason: a.reason, acked: a.acked, snoozed: a.snoozed, detail: inNames(a), recovering: !!a.recovering, unheard: a.unheard ?? null, ...stateOf(a),
});

/** About the hub itself, not a project. It is over once the owner has confirmed the date, or it is set right. */
function dateAlert() {
  const d = doubtfulDate(), minute = now() - (now() % MINUTE); // so that the page is not drawn again every few seconds
  return d ? [{ id: 'date', project: null, projectName: 'Hub', kind: 'date', subject: 'hub', label: 'Date', simulated: false, value: minute, bound: d.last, unit: '', opened: minute, acked: null, snoozed: null, detail: null, recovering: false }] : [];
}

/** Why an alert ended: 'over' (the problem is), 'limit', 'removed' or 'source' (nobody knows). Nothing if its project was deleted. */
export const howEnded = (id) => reasons.get(id) ?? (typeof id === 'number' ? q.one.get(id)?.reason : id.startsWith('unsaved-') ? null : 'over');
/** All that is open now, for messages outside the app. */
export const openAlerts = () => [...dateAlert(), ...[...open.values()].map((a) => ({ ...view(a), raw: a.detail }))];
/** For AI connections: what is wrong in the projects, or in one of them, and what was. Never what `more` says: that is about messages outside the app. */
export const alertsNow = (pid) => [...(pid ? [] : dateAlert()), ...[...open.values()].filter((a) => !pid || a.project === pid).sort((a, b) => b.id - a.id).map(view)];
export const alertsOver = (pid, limit) => q.history.all({ before: Number.MAX_SAFE_INTEGER, project: pid, limit }).map(view);
const more = []; // others that have something to say about the hub itself
export const alsoShow = (fn) => more.push(fn);

export function registerAlerts(route) {
  route('GET', '/api/alerts', { auth: 'session' }, () => ({ open: [...more.flatMap((fn) => fn()), ...dateAlert(), ...[...open.values()].sort((a, b) => b.id - a.id).map(view)] }));

  route('GET', '/api/alerts/history', { auth: 'session' }, (ctx) => {
    const before = Number(ctx.query.get('before')) || Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(before)) throw new HttpError(400, 'bad_value');
    const rows = q.history.all({ before, project: ctx.query.get('project'), limit: 51 });
    return { alerts: rows.slice(0, 50).map(view), more: rows.length > 50 };
  });

  const current = (ctx) => {
    const row = [...open.values()].find((a) => String(a.id) === ctx.params.id);
    if (!row) throw new HttpError(404, 'not_found', 'This alert is already over.');
    return row;
  };
  const save = (row, change, stmt, value) => {
    stmt.run(value, row.id); // saved first, then visible
    row[change] = value;
    broadcast(row.project, 'alerts', {});
    return { alert: view(row) };
  };
  /** The owner has seen the sources that were on the page. @param page what the page had, or nothing for all */
  const seen = (row, quiet, page, ends) => {
    const said = saidIn(row);
    if (!said) return;
    const there = Array.isArray(page) ? page.filter((s) => typeof s?.id === 'string') : said.by;
    const by = said.by.map(({ fresh, ...s }) => ({ ...s, ...(!covers(there, s) && { fresh: true }) })), { quiet: _, ...rest } = said, detail = JSON.stringify({ ...rest, by, ...(quiet && { quiet: by.filter((s) => !s.fresh) }) });
    q.detail.run(detail, row.acked, row.snoozed, row.id);
    row.detail = detail;
    const w = watched.get(row.project), k = keyOf(row.project, row);
    if (!ends) for (const id of w?.left.keys() ?? []) if (id.startsWith(`${k}\n`)) w.left.delete(id);
  };
  route('POST', '/api/alerts/:id/forget', { auth: 'session' }, (ctx) => {
    const row = current(ctx), p = col.projects.get(row.project), s = !row.simulated && saidIn(row)?.by.find((x) => x.id === ctx.body.source);
    if (!s || !forget(p, row.subject, s.id)) throw new HttpError(404, 'not_found', 'It does not report this any more.');
    audit('owner', 'source_forgotten', `${p.name}: ${row.label}, "${s.name}"`, ctx.ip);
    const said = saidIn(row), without = (list) => list?.filter((x) => x.id !== s.id); // if it speaks again, that is news, also during a snooze
    row.detail = JSON.stringify({ ...said, by: without(said.by), quiet: without(said.quiet ?? said.by) });
    q.detail.run(row.detail, row.acked, row.snoozed, row.id);
    if (!wordsOf(p)[row.subject]) forgetReading(p.id, row.subject); // nothing is left that says so
    recall(p);
    sourceGone(p.id, [row.subject]);
    broadcast(p.id, 'alerts', {});
    return { ok: true };
  });
  route('POST', '/api/alerts/:id/acknowledge', { auth: 'session', emptyOk: true }, (ctx) => {
    const row = current(ctx);
    seen(row, !!saidIn(row)?.quiet, ctx.body?.sources);
    return save(row, 'acked', q.ack, row.acked || now());
  });
  route('POST', '/api/alerts/:id/snooze', { auth: 'session' }, (ctx) => {
    const { minutes } = ctx.body;
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 7 * 24 * 60) throw new HttpError(400, 'bad_value', 'Snooze for up to 7 days, or 0 to end it.');
    const row = current(ctx);
    seen(row, minutes > 0, minutes ? ctx.body.sources : saidIn(row)?.by.filter((s) => !s.fresh), !minutes); // to end it says nothing about new ones
    return save(row, 'snoozed', q.snooze, minutes ? now() + minutes * MINUTE : null);
  });
  /**
   * Is it more than what the owner was shown? A reading may drift a little further, or nobody could ever acknowledge one that
   * moves: by a tenth of how far it was beyond its limit, or by a hundredth of the sensor's range, whichever is more.
   */
  const isMore = (row, a, was) => {
    if ((a.detail ?? null) !== (was.detail ?? null) || a.bound !== (was.bound ?? null) || a.snoozed !== (was.snoozed ?? null) || (was.recovering && !a.recovering)) return true;
    if (!['low', 'high'].includes(a.kind)) return a.value !== (was.value ?? null); // for a silent one that is when it was last heard from
    if (typeof was.value !== 'number') return true;
    const c = col.projects.get(row.project)?.channels.find((x) => x.key === row.subject), far = Math.abs(was.value - a.bound);
    return Math.abs(a.value - a.bound) - far > Math.max(far / 10, ((c?.max ?? 0) - (c?.min ?? 0)) / 100);
  };
  // Several at once: those that the owner was shown, each as it was then. What came, changed or got worse since stays as it is.
  route('POST', '/api/alerts/seen', { auth: 'session' }, (ctx) => {
    const list = ctx.body.alerts;
    if (!Array.isArray(list) || !list.length || list.length > 200) throw new HttpError(400, 'bad_value', 'Name the alerts, up to 200 at once.');
    const shown = new Map(list.map((x) => [String(x?.id), Object(x)])), t = now();
    let already = 0; // by a try whose answer was lost, or on another device
    const rows = [...open.values()].filter((row) => {
      const was = shown.get(String(row.id)), a = was && view(row);
      if (a?.acked) already++;
      return a && !a.acked && !needsOwnLook(a) && !isMore(row, a, was);
    });
    transaction(() => { for (const row of rows) q.ack.run(t, row.id); });
    for (const row of rows) row.acked = t;
    for (const pid of new Set(rows.map((row) => row.project))) broadcast(pid, 'alerts', {});
    return { acknowledged: rows.length, already };
  });
}
