// SPDX-License-Identifier: AGPL-3.0-or-later
// Alerts: what is wrong right now, and what was. Once a second the latest readings are compared with
// each project's own limits. A problem must last a while before it counts, and must be clearly over
// before it ends, so a value that hovers around a limit does not raise the same alert again and again.
// This only watches: it never sends a command, and it reaches nobody outside the app.
import { log } from './log.js';
import { col, db, dispensable } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { warnStates } from './schema.js';
import { latest, broadcast, linksOf, nodeView, outdate, quietOf, recall } from './telemetry.js';
import { automationState } from './automation.js';
import { JUST_STOPPED } from './limits.js';
import { doubtfulDate, mayClean } from './lived.js';

const now = S.now;
const SECOND = 1000, MINUTE = 60_000, DAY = 86_400_000;
const FRESH = 20_000; // a controller or sensor heard from this recently is there
const SILENT = 2 * MINUTE; // ...and after this long without a word it is not
const HOLD = MINUTE, HOLD_SWITCH = 10_000; // an on/off sensor (a leak, a door) does not hover
const HOLD_BACK = 2 * MINUTE; // on a poor connection, one word is not yet "back"
const LIMIT_BACK = 15 * MINUTE; // an output that keeps running into its limit is one alert
const GRACE = 3 * MINUTE; // after a start or a sleep, time for controllers to come back
const WAITING = [['dosing', 'dosing', 'Dosing'], ['off', 'dosing', 'Dosing'], ['off', 'plan', 'Dosing'], ['off', 'schedules', 'Schedules and rules']];
const KEEP_DAYS = 365, KEEP_EACH = 5000;

const q = {
  open: db.prepare('SELECT * FROM alerts WHERE cleared IS NULL ORDER BY id DESC'),
  one: db.prepare('SELECT * FROM alerts WHERE id = ?'),
  history: db.prepare('SELECT * FROM alerts WHERE cleared IS NOT NULL AND id < :before AND (:project IS NULL OR project = :project) ORDER BY id DESC LIMIT :limit'),
  snoozed: db.prepare('SELECT snoozed FROM alerts WHERE project = ? AND kind = ? AND subject = ? AND simulated = ? ORDER BY id DESC LIMIT 1'),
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
export function look(project, readings, nodes, t, lastSeenOf = () => null, auto = null, links = [], quiet = {}) {
  const out = [];
  const live = !project.sim?.enabled;
  // A time in the future was written before the clock was set back, so it proves nothing about now.
  const ahead = (x) => x > t + 5 * SECOND;
  const here = [...nodes, ...links].map((n) => ({ ...n, online: n.online && !ahead(n.lastSeen) }));
  const online = here.some((n) => n.online);
  for (const saved of project.channels) {
    if (saved.kind !== 'sensor') continue;
    const warns = saved.type === 'boolean' ? warnStates(saved) : null; // saved by an older version, its limits can be any number
    const c = warns ? { ...saved, warnLow: warns.low ? 0.5 : undefined, warnHigh: warns.high ? 0.5 : undefined } : saved;
    const silent = (live && quiet[c.key]) || SILENT; // equipment on a link may speak only now and then
    const onOff = c.type === 'boolean';
    const r = readings[c.key];
    // Equipment may speak only when a switch changes, and then its last word holds. A controller repeats the state: once that
    // stops, the switch may have changed unheard. One that found the sensor by itself leaves out what it has not heard again
    // for long. Then the state that warns still holds, unless the controller was away since and no alert had begun.
    const from = live && onOff && r ? links.filter((l) => l.said?.includes(c.key)) : [], once = from.some((l) => !l.node);
    const holds = once || (from.length > 0 && (r.v ? c.warnHigh : c.warnLow) !== undefined);
    // A state that warns holds at any age, because a clock that is set right can make a moment look like days.
    const recent = !!r && ((holds && warns[r.v ? 'high' : 'low']) || ((holds || !ahead(r.t)) && t - r.t <= (onOff && !holds ? SILENT : silent)));
    const about = { subject: c.key, label: c.label, unit: onOff ? '' : c.unit, hold: onOff ? HOLD_SWITCH : HOLD, back: onOff ? HOLD_SWITCH : HOLD, onOff, at: r?.t };
    // `whole`: the owner named a time, and it has to pass without a break. `once`: it speaks only when it changes.
    const state = onOff ? { hold: (c.warnAfterSec ?? 0) * SECOND || HOLD_SWITCH, whole: c.warnAfterSec * SECOND > HOLD_SWITCH, once } : {};
    const named = (v) => (onOff ? { detail: c.labels?.[v] || (v ? 'On' : 'Off') } : {});
    const v = r?.v, span = c.max - c.min;
    // To end, a value has to be back inside by a margin: 2% of the scale, or less in a narrow band.
    const band = c.warnLow !== undefined && c.warnHigh !== undefined ? c.warnHigh - c.warnLow : span;
    const margin = onOff ? 0 : Math.max(0, Math.min(span * 0.02, band * 0.25));
    const judge = (bad, ok) => (!recent ? 'unknown' : bad ? 'bad' : ok ? 'ok' : 'between');
    if (c.warnLow !== undefined) out.push({ ...about, ...state, ...named(0), kind: 'low', value: v, bound: c.warnLow, state: judge(v < c.warnLow, v >= Math.min(c.warnLow + margin, c.max)) });
    if (c.warnHigh !== undefined) out.push({ ...about, ...state, ...named(1), kind: 'high', value: v, bound: c.warnHigh, state: judge(v > c.warnHigh, v <= Math.max(c.warnHigh - margin, c.min)) });
    // A reading at the very end of the scale is often a broken or saturated sensor. Zero and percentages
    // are left out: dark at night, no flow, a full tank and damp air are ordinary. So is an end that a
    // limit above already covers.
    if (!onOff && c.unit !== '%') {
      const watchTop = !(c.warnHigh < c.max), watchBottom = c.min !== 0 && !(c.warnLow > c.min);
      const top = watchTop && v >= c.max, bottom = watchBottom && v <= c.min;
      out.push({ ...about, kind: 'end', value: v, bound: v >= c.max ? c.max : c.min, state: judge(top || bottom, (!watchTop || v < c.max - margin) && (!watchBottom || v > c.min + margin)) });
    }
    if (live) {
      const seen = r && !ahead(r.t) ? r.t : Math.max(r?.t || 0, lastSeenOf(c.key) || 0);
      // When the controller it came from is away, that is the alert. An old controller that listed the
      // sensor once, before another took over, does not count. (After a restart, its time can be a minute old.)
      const away = !online || here.some((n) => !n.online && n.channels.includes(c.key) && !(seen > n.lastSeen + (n.quiet ?? SILENT)));
      if (seen) out.push({ ...about, kind: 'silent', hold: 0, back: HOLD_BACK, onOff: false, at: seen, value: Math.min(seen, t), bound: null, unit: '', state: ahead(seen) ? (away ? 'unknown' : 'bad') : t - seen <= FRESH ? 'ok' : away ? 'unknown' : t - seen > silent ? 'bad' : 'between' });
    }
  }
  if (live) for (const n of here) if (n.lastSeen && !n.node) out.push({ kind: 'offline', subject: n.id, label: n.name, unit: '', hold: 0, back: HOLD_BACK, at: n.lastSeen, value: Math.min(n.lastSeen, t), bound: null, state: n.online ? 'ok' : ahead(n.lastSeen) || t - n.lastSeen > (n.quiet ?? SILENT) ? 'bad' : 'between' });
  if (auto) {
    // What automation says about itself. Nothing is worked out a second time here.
    const about = { unit: '', value: null, bound: null, at: t };
    out.push({ ...about, kind: 'stop', subject: 'project', label: 'Emergency stop', hold: 0, back: 0, atOnce: true, state: auto.stop ? 'bad' : 'ok', detail: auto.unreadable ? 'The saved automation settings cannot be read, so the hub stopped everything.' : auto.stopReason ? `${auto.stopReason} So the hub stopped every output. Look at your hardware before you release the stop.` : null });
    // What the hub switched off or stopped, and what does not go on by itself. While the emergency stop is on, that is the alert:
    // no other one opens. One about something that is off ends if the owner leaves it off; one about a dose that was cut off stays.
    for (const [kind, subject, label] of WAITING) {
      const x = auto.waiting?.find((w) => w.kind === kind && w.subject === subject);
      out.push({ ...about, kind, subject, label, hold: 0, back: 0, atOnce: true, state: x && !auto.stop ? 'bad' : x || auto.unreadable || (auto.stop && kind === 'dosing') ? 'unknown' : 'ok', detail: x?.detail ?? null });
    }
    const limited = new Map(auto.limited.map((x) => [x.key, x.reason]));
    for (const c of project.channels) {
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
const watched = new Map(); // project -> { source, score: Map(kind subject -> { ms, at, pro }), known: Map(channel -> time), away: Map(link of a controller -> { seen, ms }) }
for (const a of q.open.all()) open.set(keyOf(a.project, a), a);
function keyOf(pid, x) {
  return `${pid} ${x.kind} ${x.subject}`;
}
let last = 0, quietUntil = 0, saved = 0;

const simulated = (p) => Number(!!p.sim?.enabled);
const later = (a, b) => a > b;
const worse = { low: (a, b) => a < b, high: later, silent: later, offline: later };

function close(row, t, reason) {
  q.clear.run(Math.max(t, row.opened), reason, row.value, row.id);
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

function watchProject(p, w, t, dt, save, auto) {
  const nodes = col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView);
  // `said`: the sensors for which the last word of a link holds. A controller that is away may have missed a change. Only time that
  // the hub was awake counts, and no clock: rather one warning too many than a leak that nobody hears of.
  const links = linksOf(p.id).map((l) => {
    const link = col.links.get(l.id);
    if (l.node) {
      const x = w.away.get(l.id), ms = x?.seen === l.lastSeen ? x.ms + dt : 0;
      w.away.set(l.id, { seen: l.lastSeen, ms });
      if (ms > SILENT) outdate(link, (f) => !['low', 'high'].some((kind) => open.has(keyOf(p.id, { kind, subject: f.channel })))); // an alert stands until a new word
    }
    return { ...l, said: link.fields.filter((f) => f.channel && f.t && !f.past).map((f) => f.channel) };
  });
  const lastSeenOf = (channel) => {
    if (!w.known.has(channel)) w.known.set(channel, lastLiveReading(p, channel));
    // Single readings are not kept for ever, but an open alert remembers.
    return w.known.get(channel) ?? open.get(keyOf(p.id, { kind: 'silent', subject: channel }))?.value;
  };
  const exists = new Set();
  let changed = false;
  for (const x of look(p, latest(p.id), nodes, t, lastSeenOf, auto, links, quietOf(p.id))) {
    const k = keyOf(p.id, x);
    let row = open.get(k);
    exists.add(k);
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
    if (x.state === 'unknown') {
      w.score.delete(k);
      continue;
    }
    // How long there has been evidence for a change: for a problem, or once it is open, that it is over.
    // Only the time between two readings that agree counts, never the silence after the last one. Time
    // against it is taken off again, so one stray reading does not start all over, and a few stray
    // readings do not add up. An on/off sensor may report a leak just once, so to open, the clock counts;
    // and one that speaks only when it changes says just once that it is over.
    const contact = x.hold === 0; // silent, offline: any contact within two minutes is a good sign. A limit or stop: one more starts over
    const pro = row ? (contact ? x.state !== 'bad' : x.state === 'ok') : x.state === 'bad';
    const con = row ? x.state === 'bad' : !pro;
    const s = w.score.get(k);
    if (!s) w.score.set(k, { ms: 0, at: x.at, pro });
    else {
      const step = (!row && x.onOff) || x.once ? dt : Math.max(0, x.at - s.at);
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
    if (row && x.state === 'bad' && (x.detail || x.kind === 'stop') && x.detail !== row.detail) {
      row.detail = x.detail;
      if (x.atOnce && x.detail) row.acked = row.snoozed = null; // what the owner has seen was something else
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
      const until = x.atOnce ? null : q.snoozed.get(p.id, x.kind, x.subject, simulated(p))?.snoozed;
      const { lastInsertRowid } = q.add.run(p.id, x.kind, x.subject, simulated(p), x.label, x.value, x.bound, x.unit, t, until > t ? until : null, x.detail ?? null);
      open.set(k, q.one.get(lastInsertRowid));
      changed = true;
    }
    w.score.delete(k);
  }
  const kept = (row) => !auto && ['stop', 'limited', 'unprotected', 'dosing', 'off'].includes(row.kind); // not known now is not over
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
  const save = Math.abs(t - saved) >= MINUTE;
  if (save) saved = t;
  const ids = new Set();
  for (const p of col.projects.all()) {
    ids.add(p.id);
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
        if (w?.source !== source) watched.set(p.id, (w = { source, score: new Map(), known: new Map(), away: w?.away ?? new Map() }));
        if (jumped) w.score.clear();
        // The other data source has its own problems: nothing carries over.
        for (const row of open.values()) if (row.project === p.id && row.simulated !== simulated(p)) close(row, t, 'source');
        watchProject(p, w, t, dt, save, auto);
      });
    } catch (e) {
      log.error('alerts_failed', 'Alerts could not be worked out for a project.', { error: e });
    }
  }
  for (const [k, row] of open) if (!ids.has(row.project)) open.delete(k); // its rows went with the project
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
  // An alert that began after a word that all is well proves that there was a later one, which did not reach the disk.
  const disproved = (l) => (f) => ['low', 'high'].some((kind) => open.get(keyOf(l.projectId, { kind, subject: f.channel }))?.opened > f.t && !!f.value !== (kind === 'high'));
  for (const l of col.links.all()) outdate(l, disproved(l));
  for (const p of col.projects.all()) recall(p);
  watch();
  setInterval(() => watch(), SECOND).unref();
  prune();
  setInterval(prune, 3_600_000).unref();
}

/* ---------- routes ---------- */

const view = (a) => ({
  id: a.id, project: a.project, projectName: col.projects.get(a.project)?.name || '', kind: a.kind, subject: a.subject, simulated: !!a.simulated,
  label: a.label, value: a.value, bound: a.bound, unit: a.unit, opened: a.opened, cleared: a.cleared, reason: a.reason, acked: a.acked, snoozed: a.snoozed, detail: a.detail, recovering: !!a.recovering,
});

/** About the hub itself, not a project. It is over once the owner has confirmed the date, or it is set right. */
function dateAlert() {
  const d = doubtfulDate(), minute = now() - (now() % MINUTE); // so that the page is not drawn again every few seconds
  return d ? [{ id: 'date', project: null, projectName: 'Hub', kind: 'date', subject: 'hub', label: 'Date', simulated: false, value: minute, bound: d.last, unit: '', opened: minute, acked: null, snoozed: null, detail: null, recovering: false }] : [];
}

export function registerAlerts(route) {
  route('GET', '/api/alerts', { auth: 'session' }, () => ({ open: [...dateAlert(), ...[...open.values()].sort((a, b) => b.id - a.id).map(view)] }));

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
  route('POST', '/api/alerts/:id/acknowledge', { auth: 'session', emptyOk: true }, (ctx) => {
    const row = current(ctx);
    return save(row, 'acked', q.ack, row.acked || now());
  });
  route('POST', '/api/alerts/:id/snooze', { auth: 'session' }, (ctx) => {
    const { minutes } = ctx.body;
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 7 * 24 * 60) throw new HttpError(400, 'bad_value', 'Snooze for up to 7 days, or 0 to end it.');
    return save(current(ctx), 'snoozed', q.snooze, minutes ? now() + minutes * MINUTE : null);
  });
}
