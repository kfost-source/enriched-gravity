// SPDX-License-Identifier: AGPL-3.0-or-later
// Alerts: what is wrong right now, and what was. Once a second the latest readings are compared with
// each project's own limits. A problem must last a while before it counts, and must be clearly over
// before it ends, so a value that hovers around a limit does not raise the same alert again and again.
// This only watches: it never sends a command, and it reaches nobody outside the app.
import { col, db } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { latest, broadcast, nodeView } from './telemetry.js';

const now = S.now;
const MINUTE = 60_000, DAY = 86_400_000;
const FRESH = 20_000; // an older reading says nothing about now
const SILENT = 2 * MINUTE;
const HOLD = MINUTE, HOLD_SWITCH = 10_000; // an on/off sensor (a leak, a door) does not hover
const GRACE = 3 * MINUTE; // after a start or a sleep, time for controllers to come back
const KEEP_DAYS = 365, KEEP_EACH = 5000;

const q = {
  open: db.prepare('SELECT * FROM alerts WHERE cleared IS NULL ORDER BY id DESC'),
  one: db.prepare('SELECT * FROM alerts WHERE id = ?'),
  history: db.prepare('SELECT * FROM alerts WHERE cleared IS NOT NULL AND id < :before AND (:project IS NULL OR project = :project) ORDER BY id DESC LIMIT :limit'),
  snoozed: db.prepare('SELECT MAX(snoozed) AS until FROM alerts WHERE project = ? AND kind = ? AND subject = ? AND simulated = ?'),
  add: db.prepare('INSERT INTO alerts (project, kind, subject, simulated, label, value, bound, unit, opened, snoozed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  worst: db.prepare('UPDATE alerts SET value = ? WHERE id = ?'),
  clear: db.prepare('UPDATE alerts SET cleared = ?, reason = ? WHERE id = ?'),
  ack: db.prepare('UPDATE alerts SET acked = ? WHERE id = ?'),
  snooze: db.prepare('UPDATE alerts SET snoozed = ? WHERE id = ?'),
  lastReading: db.prepare('SELECT MAX(ts) AS ts FROM samples WHERE project = ? AND channel = ?'),
  prune: db.prepare('DELETE FROM alerts WHERE cleared IS NOT NULL AND (cleared < ? OR id <= (SELECT id FROM alerts AS b WHERE b.project = alerts.project ORDER BY id DESC LIMIT 1 OFFSET ?))'),
};

/* ---------- what is wrong ---------- */

/**
 * Everything that can be said about a project at time `t`. Each entry is { kind, subject, state, ... }:
 * 'bad' (a problem), 'ok' (clearly none) or 'unsure' (too close to call, or nothing fresh to go by,
 * which changes nothing). What is not in the list at all does not exist any more.
 */
export function look(project, readings, nodes, t, lastSeenOf = () => null) {
  const out = [];
  const live = !project.sim?.enabled;
  const online = nodes.filter((n) => n.online);
  for (const c of project.channels) {
    if (c.kind !== 'sensor') continue;
    const r = readings[c.key], fresh = !!r && t - r.t <= FRESH;
    const about = { subject: c.key, label: c.label, unit: c.type === 'boolean' ? '' : c.unit, hold: c.type === 'boolean' ? HOLD_SWITCH : HOLD };
    const v = r?.v, span = c.max - c.min;
    // To end, a value has to be back inside by a margin: 2% of the scale, or less in a narrow band.
    const band = c.warnLow !== undefined && c.warnHigh !== undefined ? c.warnHigh - c.warnLow : span;
    const margin = c.type === 'boolean' ? 0 : Math.max(0, Math.min(span * 0.02, band * 0.25));
    const judge = (bad, ok) => (!fresh ? 'unsure' : bad ? 'bad' : ok ? 'ok' : 'unsure');
    if (c.warnLow !== undefined) out.push({ ...about, kind: 'low', value: v, bound: c.warnLow, state: judge(v < c.warnLow, v >= Math.min(c.warnLow + margin, c.max)) });
    if (c.warnHigh !== undefined) out.push({ ...about, kind: 'high', value: v, bound: c.warnHigh, state: judge(v > c.warnHigh, v <= Math.max(c.warnHigh - margin, c.min)) });
    // A reading at the very end of the scale is often a broken or saturated sensor. Zero and percentages
    // are left out: dark at night, no flow, a full tank and damp air are ordinary.
    if (c.type === 'number' && c.unit !== '%') {
      const top = v >= c.max && !(c.warnHigh < c.max), bottom = v <= c.min && c.min !== 0 && !(c.warnLow > c.min);
      out.push({ ...about, kind: 'end', value: v, bound: top ? c.max : c.min, state: judge(top || bottom, v > c.min + margin && v < c.max - margin) });
    }
    if (live) {
      // When its whole controller is away, that is the alert; when nothing is online, nobody can tell.
      const away = !online.length || nodes.some((n) => !n.online && n.channels.includes(c.key));
      const seen = Math.max(r?.t || 0, lastSeenOf(c.key) || 0) || null;
      if (seen) out.push({ ...about, kind: 'silent', hold: 0, value: seen, bound: null, unit: '', state: fresh ? 'ok' : away ? 'unsure' : t - seen > SILENT ? 'bad' : 'unsure' });
    }
  }
  if (live) for (const n of nodes) if (n.lastSeen) out.push({ kind: 'offline', subject: n.id, label: n.name, unit: '', hold: 0, value: n.lastSeen, bound: null, state: n.online ? 'ok' : t - n.lastSeen > SILENT ? 'bad' : 'unsure' });
  return out;
}

/* ---------- opening and closing ---------- */

const open = new Map(); // "project kind subject" -> row
const since = new Map(); // same key -> { state, at }: how long it has been bad or ok
const known = new Map(); // "project channel" -> time of the last saved reading, looked up once
for (const a of q.open.all()) open.set(keyOf(a.project, a), a);
function keyOf(pid, x) {
  return `${pid} ${x.kind} ${x.subject}`;
}
let last = 0, quietUntil = 0;

const simulated = (p) => Number(!!p.sim?.enabled);
const worse = { low: (a, b) => a < b, high: (a, b) => a > b };

function close(row, t, reason) {
  q.clear.run(t, reason, row.id);
  open.delete(keyOf(row.project, row));
  broadcast(row.project, 'alerts', {});
}

function watchProject(p, t) {
  const nodes = col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView);
  const lastSeenOf = (channel) => {
    const k = `${p.id} ${channel}`;
    // Only for controllers that ran before the hub started; later readings are in memory.
    if (!known.has(k)) known.set(k, q.lastReading.get(p.id, channel).ts);
    return known.get(k);
  };
  const exists = new Set();
  let changed = false;
  for (const x of look(p, latest(p.id), nodes, t, lastSeenOf)) {
    const k = keyOf(p.id, x), row = open.get(k), s = since.get(k);
    exists.add(k);
    if (x.state === 'unsure') {
      since.delete(k);
      continue;
    }
    if (s?.state !== x.state) since.set(k, { state: x.state, at: t });
    const lasted = t - since.get(k).at >= x.hold;
    if (x.state === 'bad' && !row && lasted && !(x.hold === 0 && t < quietUntil)) {
      // A snooze lasts as long as promised, even if the problem goes away and comes back.
      const until = q.snoozed.get(p.id, x.kind, x.subject, simulated(p)).until;
      const { lastInsertRowid } = q.add.run(p.id, x.kind, x.subject, simulated(p), x.label, x.value, x.bound, x.unit, t, until > t ? until : null);
      open.set(k, q.one.get(lastInsertRowid));
      changed = true;
    } else if (x.state === 'bad' && row && worse[x.kind]?.(x.value, row.value)) {
      row.value = x.value; // remember the worst; saved when it is over
      row.dirty = true;
    } else if (x.state === 'ok' && row && lasted) {
      if (row.dirty) q.worst.run(row.value, row.id);
      close(row, t, 'over');
    }
  }
  for (const [k, row] of open) if (row.project === p.id && !exists.has(k)) close(row, t, 'removed');
  if (changed) broadcast(p.id, 'alerts', {});
}

/** Called once a second. */
export function watch() {
  const t = now();
  // The hub just started, or this computer slept, or its clock was changed: controllers need a moment.
  if (t < last || t - last > 15_000) {
    quietUntil = t + GRACE;
    since.clear();
  }
  last = t;
  const ids = new Set();
  for (const p of col.projects.all()) {
    ids.add(p.id);
    try {
      // The other data source has its own problems: nothing carries over.
      for (const row of open.values()) if (row.project === p.id && row.simulated !== simulated(p)) { close(row, t, 'source'); since.clear(); }
      watchProject(p, t);
    } catch (e) {
      console.error('[enriched-gravity] alerts:', e.message);
    }
  }
  for (const [k, row] of open) if (!ids.has(row.project)) open.delete(k); // its rows went with the project
}

export function startAlerts() {
  watch();
  setInterval(watch, 1000).unref();
  const prune = () => q.prune.run(now() - KEEP_DAYS * DAY, KEEP_EACH);
  prune();
  setInterval(prune, 3_600_000).unref();
}

/* ---------- routes ---------- */

const view = (a) => ({
  id: a.id, project: a.project, projectName: col.projects.get(a.project)?.name || '', kind: a.kind, subject: a.subject, simulated: !!a.simulated,
  label: a.label, value: a.value, bound: a.bound, unit: a.unit, opened: a.opened, cleared: a.cleared, reason: a.reason, acked: a.acked, snoozed: a.snoozed,
});

export function registerAlerts(route) {
  route('GET', '/api/alerts', { auth: 'session' }, () => ({ open: [...open.values()].sort((a, b) => b.id - a.id).map(view) }));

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
