// SPDX-License-Identifier: AGPL-3.0-or-later
// Long-term history. Single readings are pruned after the project's retention time; before that,
// each finished hour is summed up in one small row that is kept for years. Days are put together
// from hours when asked for, so they follow the time zone of whoever is looking.
// Simulated and live readings are summed up apart, and only those of the source in use are shown.
import { log } from './log.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate as breathe } from 'node:timers/promises';
import { col, db, audit, dispensable } from './store.js';
import * as S from './security.js';
import { mayClean } from './lived.js';
import { namesIn } from './names.js';
import { HttpError } from './security.js';
import { logPages } from './plants.js';
import { fromCurrentSource, hasOlder, sourceName, windowOf } from './telemetry.js';
import { unitsFor } from '../public/js/plants/units.js';

const now = S.now;
const HOUR = 3_600_000, DAY = 24 * HOUR;
const KEEP_DAYS = 5 * 365;
const hourOf = (ts) => ts - (ts % HOUR);

// Every reading counts for the time until the next one, because switches are stored at every change
// and a short pulse would otherwise weigh far too much. After 2 minutes without a reading nobody
// knows, so an outage counts for nothing. 3600000 is written out because a bound number would turn
// the whole-hour division into decimals.
const HOURS = `SELECT hour, simulated, COUNT(*) AS n, CAST(SUM(ms) AS INTEGER) AS ms, SUM(value * ms) / SUM(ms) AS avg, MIN(value) AS min, MAX(value) AS max FROM (
  SELECT ts / 3600000 * 3600000 AS hour, value, was_simulated(:project, ts) AS simulated,
    MAX(1, MIN(120000, LEAD(ts, 1, MIN(ts / 3600000 * 3600000 + 3600000, :to)) OVER (PARTITION BY ts / 3600000 ORDER BY ts) - ts)) AS ms
  FROM samples WHERE project = :project AND channel = :channel AND ts >= :from AND ts < :to) WHERE simulated IS NOT NULL GROUP BY hour, simulated`;
/** Channel names in use, found by hopping through the index instead of reading every row. */
const channelsIn = (table) => db.prepare(`WITH RECURSIVE c (k) AS (SELECT MIN(channel) FROM ${table} WHERE project = :project
  UNION ALL SELECT (SELECT MIN(channel) FROM ${table} WHERE project = :project AND channel > k) FROM c WHERE k IS NOT NULL) SELECT k FROM c WHERE k IS NOT NULL`);
const q = {
  last: db.prepare(`SELECT MAX(hour) AS hour FROM (SELECT MAX(hour) AS hour FROM hourly WHERE project = :project AND channel = :channel AND simulated = 0 AND hour < :before
    UNION ALL SELECT MAX(hour) FROM hourly WHERE project = :project AND channel = :channel AND simulated = 1 AND hour < :before)`),
  first: db.prepare('SELECT MIN(ts) AS ts FROM samples WHERE project = ? AND channel = ?'),
  sumUp: db.prepare(`INSERT OR REPLACE INTO hourly (project, channel, simulated, hour, n, ms, avg, min, max) SELECT :project, :channel, simulated, hour, n, ms, avg, min, max FROM (${HOURS})`),
  stored: db.prepare('SELECT hour, n, ms, avg, min, max FROM hourly WHERE project = ? AND channel = ? AND simulated = ? AND hour >= ? AND hour < ? ORDER BY hour'),
  recent: db.prepare(`SELECT * FROM (${HOURS}) WHERE simulated = :simulated ORDER BY hour`),
  readings: db.prepare('SELECT ts, value FROM samples WHERE project = ? AND channel = ? AND ts >= ? AND ts < ? ORDER BY ts'),
  pruneReadings: db.prepare('DELETE FROM samples WHERE project = ? AND channel = ? AND ts < ?'),
  pruneHours: db.prepare('DELETE FROM hourly WHERE project = ? AND channel = ? AND hour < ?'),
  sampled: channelsIn('samples'),
  summed: channelsIn('hourly'),
};

/** The first hour that is not summed up yet, or null when there is nothing at all. */
function nextHour(project, channel) {
  const done = q.last.get({ project, channel, before: hourOf(now()) }).hour;
  if (done !== null) return done + HOUR;
  const { ts } = q.first.get(project, channel);
  return ts === null ? null : hourOf(ts);
}

/**
 * Sum up all finished hours, and only then drop readings past the retention time. Works in steps of
 * a day, so a first run over a month of readings never holds up the hub.
 * The last hours are summed up again: if the hub's clock ran ahead for a while, their rows were
 * made too early. `again` says how many hours to look back.
 */
export async function sumUpHours(again = 2) {
  for (const { id } of col.projects.all()) {
    for (const { k: channel } of q.sampled.all({ project: id })) {
      const end = hourOf(now());
      for (let from = Math.min(nextHour(id, channel) ?? end, end - again * HOUR); from < end; from += DAY) {
        if (!col.projects.get(id)) break;
        dispensable(() => q.sumUp.run({ project: id, channel, from, to: Math.min(from + DAY, end) })); // the readings are still there
        await breathe();
      }
      const p = col.projects.get(id);
      if (!p) break;
      // Whole hours only, so that an hour is never summed up again from half of its readings.
      if (mayClean()) q.pruneReadings.run(id, channel, Math.min(end, hourOf(now() - (p.settings?.retentionDays || 30) * DAY)));
      await breathe();
    }
    if (mayClean()) for (const { k: channel } of q.summed.all({ project: id })) q.pruneHours.run(id, channel, now() - KEEP_DAYS * DAY);
  }
}

/** 1 for simulation, 0 for live hardware. A download asks once, so that a switch meanwhile never mixes both in one file. */
const sourceOf = (p) => Number(!!p.sim?.enabled);

/** Hours from `from` until now, including the unfinished one. */
function hours(p, channel, from, simulated = sourceOf(p)) {
  const project = p.id, next = nextHour(project, channel);
  if (next === null) return [];
  return [...q.stored.all(project, channel, simulated, from, next), ...q.recent.all({ project, channel, simulated, from: Math.max(from, next), to: now() + 1 })];
}

/** The channels of a project, and those a redesign removed but that still have history. */
function everyChannel(p) {
  return [...namesIn(p), ...removedFrom(p)];
}
function removedFrom(p) {
  const old = new Set([...q.sampled.all({ project: p.id }), ...q.summed.all({ project: p.id })].map((r) => r.k));
  for (const c of p.channels) old.delete(c.key);
  const known = new Map((p.watched ?? []).map((c) => [c.key, c])), gone = [...old].map((key) => ({ kind: 'sensor', type: 'number', unit: '', ...known.get(key), key, name: known.get(key)?.label ?? key }));
  const twice = (c) => gone.some((x) => x.key !== c.key && x.name === c.name);
  return gone.map(({ name, ...c }) => ({ ...c, label: `${name} (${twice({ name, key: c.key }) ? `${c.key}, ` : ''}removed)` }));
}

/** Local time in a named zone. The offset is worked out once per quarter of an hour, which covers every real zone. */
function zoneOf(tz) {
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: String(tz || 'UTC'), hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  } catch {
    throw new HttpError(400, 'bad_time_zone', 'That time zone is not known.');
  }
  const offsets = new Map();
  const shifted = (ts) => {
    const slot = Math.floor(ts / 900_000) * 900_000;
    let offset = offsets.get(slot);
    if (offset === undefined) {
      const p = Object.fromEntries(fmt.formatToParts(slot).map((x) => [x.type, Number(x.value)]));
      offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - slot;
      offsets.set(slot, offset);
    }
    return new Date(ts + offset).toISOString();
  };
  /** Noon of a date, so that days are evenly spaced on a chart. */
  const noon = (date) => {
    const at = Date.parse(`${date}T12:00:00Z`);
    return at - (Date.parse(shifted(at)) - at);
  };
  return { noon, name: fmt.resolvedOptions().timeZone, date: (ts) => shifted(ts).slice(0, 10), time: (ts) => shifted(ts).slice(0, 19).replace('T', ' ') };
}

const round = (v) => Math.round(v * 1e4) / 1e4;

/**
 * `days` calendar days up to and including today. In zones that are half an hour off, such as India,
 * the hour around midnight counts for the day it began in. `began` is the first hour of a day that has readings.
 */
function daily(p, channel, days, zone, simulated) {
  const first = new Date(Date.parse(zone.date(now())) - (days - 1) * DAY).toISOString().slice(0, 10);
  const byDate = new Map();
  for (const r of hours(p, channel, hourOf(now()) - (days + 1) * DAY, simulated)) {
    const date = zone.date(r.hour), d = byDate.get(date);
    if (date < first) continue;
    if (!d) byDate.set(date, { date, hour: zone.noon(date), began: r.hour, n: r.n, ms: r.ms, sum: r.avg * r.ms, min: r.min, max: r.max });
    else {
      d.n += r.n;
      d.ms += r.ms;
      d.sum += r.avg * r.ms;
      d.min = Math.min(d.min, r.min);
      d.max = Math.max(d.max, r.max);
    }
  }
  return [...byDate.values()].map((d) => ({ ...d, avg: d.sum / d.ms }));
}

/* ---------- CSV ---------- */

/** Text that a spreadsheet would run as a formula gets a leading apostrophe. */
const text = (v) => {
  const t = /^[\s]*[=+\-@]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t;
};
const line = (cells) => `${cells.map((c) => (typeof c === 'string' ? text(c) : c ?? '')).join(',')}\r\n`;
const utc = (ts) => new Date(ts).toISOString().slice(0, 19).replace('T', ' ');
const LOG = { reading: 'Water test', feeding: 'Feeding', water_change: 'Water change', harvest: 'Harvest', note: 'Note', stage: 'New stage' };

const EXPORTS = {
  async *readings(p, { days, zone }) {
    yield line([`Time (${zone.name})`, 'Time (UTC)', 'Sensor', 'Value', 'Unit']);
    const from = now() - days * DAY, current = fromCurrentSource(p);
    for (const c of everyChannel(p)) {
      for (let at = from; at <= now(); at += DAY / 4) {
        const rows = q.readings.all(p.id, c.key, at, at + DAY / 4).filter((r) => current(r.ts));
        if (rows.length) yield rows.map((r) => line([zone.time(r.ts), utc(r.ts), c.label, r.value, unitOf(c)])).join('');
        await breathe();
      }
    }
  },
  async *hourly(p, { days, zone }) {
    const simulated = sourceOf(p);
    yield line([`Hour starting (${zone.name})`, 'Hour starting (UTC)', 'Sensor', 'Unit', 'Average', 'Lowest', 'Highest', 'Number of readings']);
    for (const c of everyChannel(p)) {
      const rows = hours(p, c.key, hourOf(now()) - days * DAY, simulated);
      for (let i = 0; i < rows.length; i += 2000) {
        yield rows.slice(i, i + 2000).map((r) => line([zone.time(r.hour), utc(r.hour), c.label, unitOf(c), round(r.avg), r.min, r.max, r.n])).join('');
        await breathe();
      }
    }
  },
  async *daily(p, { days, zone }) {
    const simulated = sourceOf(p);
    yield line([`Date (${zone.name})`, 'Sensor', 'Unit', 'Average', 'Lowest', 'Highest', 'Number of readings']);
    for (const c of everyChannel(p)) {
      yield daily(p, c.key, days, zone, simulated).map((d) => line([d.date, c.label, unitOf(c), round(d.avg), d.min, d.max, d.n])).join('');
      await breathe();
    }
  },
  async *log(p, { zone, batch }) {
    const u = unitsFor(p.settings?.units);
    const num = (key, v) => (v === null ? null : Number(u.toInput(key, v)));
    yield line([`Time (${zone.name})`, 'Time (UTC)', 'Entry', 'Batch', 'pH', 'EC (mS/cm)', ...['water_temp', 'volume_l'].map((k) => `${{ water_temp: 'Water temperature', volume_l: 'Water added' }[k]} (${u.unit(k)})`), 'Product', 'Amount', 'Amount unit', `Weight (${u.unit('weight_g')})`, 'Note']);
    for (const rows of logPages(p.id, batch)) {
      yield rows.map((e) => line([zone.time(e.ts), utc(e.ts), LOG[e.kind], e.batch_name ?? 'Whole system', e.ph, e.ec, num('water_temp', e.water_temp), num('volume_l', e.volume_l), e.product, e.amount, e.amount_unit ?? '', num('weight_g', e.weight_g), e.note])).join('');
      await breathe();
    }
  },
};
const unitOf = (c) => (c.type === 'boolean' ? '1 = on, 0 = off' : c.unit || '');

/* ---------- routes ---------- */

export function registerHistory(route) {
  const projectOf = (ctx) => {
    const p = col.projects.get(ctx.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    return p;
  };
  const daysOf = (ctx) => Math.min(KEEP_DAYS, Math.max(1, Math.round(Number(ctx.query.get('days')) || 30)));

  route('GET', '/api/projects/:id/summary', { auth: 'session' }, (ctx) => {
    const p = projectOf(ctx);
    const channel = ctx.query.get('channel');
    if (!p.channels.some((c) => c.key === channel) && !hasOlder(p, channel ?? '', now() + 1)) throw new HttpError(404, 'unknown_channel');
    const days = daysOf(ctx), by = ctx.query.get('by') === 'hour' ? 'hour' : 'day';
    if (by === 'hour' && days > 31) throw new HttpError(400, 'too_long', 'Hours are shown for up to 31 days. Choose days for longer.');
    const zone = zoneOf(ctx.query.get('tz'));
    const part = windowOf(ctx.query, 62 * DAY); // always in hours: a zoomed chart asks because days are too coarse
    const rows = part ? hours(p, channel, hourOf(part[0])).filter((r) => r.hour <= part[1]) : by === 'hour' ? hours(p, channel, hourOf(now()) - days * DAY) : daily(p, channel, days, zone);
    const first = rows[0]?.began ?? rows[0]?.hour ?? null; // a day is placed at noon, its readings may begin earlier or later
    const older = part ? undefined : hasOlder(p, channel, first ?? now());
    return { channel, by: part ? 'hour' : by, source: sourceName(p), first, older, points: rows.map((r) => [r.hour, round(r.avg), r.min, r.max, r.ms]) };
  });

  /** Sensors and outputs that are not in the design any more but have readings from the source in use. */
  route('GET', '/api/projects/:id/removed', { auth: 'session' }, (ctx) => {
    const p = projectOf(ctx);
    return { channels: removedFrom(p).filter((c) => hasOlder(p, c.key, now() + 1)) };
  });

  route('GET', '/api/projects/:id/export', { auth: 'session' }, async (ctx) => {
    const p = projectOf(ctx);
    const what = ctx.query.get('what');
    if (!Object.hasOwn(EXPORTS, what)) throw new HttpError(400, 'bad_request', 'Choose what to download.');
    const zone = zoneOf(ctx.query.get('tz')), batch = ctx.query.get('batch');
    if (batch && !db.prepare('SELECT 1 FROM batches WHERE project = ? AND id = ?').get(p.id, batch)) throw new HttpError(404, 'not_found');
    if (!S.rateLimit('export', 10, 60_000)) throw new HttpError(429, 'rate_limited', 'Too many downloads. Wait a minute.');
    audit('owner', 'data_exported', `${p.name}: ${what}`, ctx.ip);
    const name = `${p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project'}-${what}${what !== 'log' && p.sim?.enabled ? '-simulated' : ''}-${zone.date(now())}.csv`;
    ctx.res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
    ctx.res.write('\ufeff'); // tells spreadsheets the text is UTF-8, so that °C survives
    await pipeline(Readable.from(EXPORTS[what](p, { days: daysOf(ctx), zone, batch })), ctx.res);
  });
}

export function startHistory() {
  let busy = false, again = 48; // the first time, look back further: the clock may have been wrong before the restart
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await sumUpHours(again);
      again = undefined;
    } catch (e) {
      log.error('history_failed', 'could not sum up history.', { error: e });
    }
    busy = false;
  };
  run();
  setInterval(run, 5 * 60_000).unref();
}
