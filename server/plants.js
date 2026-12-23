// SPDX-License-Identifier: AGPL-3.0-or-later
// Plant tracking: batches (plants started together), their growth stages with target ranges,
// and the grow log. Stored in metric units; the browser converts for display.
import { col, db, audit } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { PLANTS } from './plants-catalog.js';
import { windowOf } from './telemetry.js';
import { photosOf, emptyTrash } from './photos.js';

const now = S.now;
const DAY = 86_400_000;
const MAX_BATCHES = 200;
const MAX_ENTRIES = 50_000;
const PAGE = 50;

/** What a stage can aim for. The limits are what a sensor could plausibly read, not advice. */
export const TARGETS = {
  ph: { label: 'pH', min: 0, max: 14 },
  ec: { label: 'EC', min: 0, max: 20 },
  water_temp: { label: 'Water temperature in °C', min: -5, max: 60 },
  air_temp: { label: 'Air temperature in °C', min: -40, max: 70 },
  humidity: { label: 'Humidity', min: 0, max: 100 },
  light_hours: { label: 'Light', min: 0, max: 24 },
};
/** Number columns of a log entry, and the kinds of entry each belongs to. */
const NUMBERS = {
  ph: { label: 'pH', min: 0, max: 14, kinds: ['reading', 'feeding', 'water_change'] },
  ec: { label: 'EC', min: 0, max: 20, kinds: ['reading', 'feeding', 'water_change'] },
  water_temp: { label: 'Water temperature in °C', min: -5, max: 60, kinds: ['reading', 'feeding', 'water_change'] },
  volume_l: { label: 'Water volume in litres', min: 0, max: 100_000, kinds: ['water_change'] },
  amount: { label: 'Amount', min: 0, max: 100_000, kinds: ['feeding'] },
  weight_g: { label: 'Weight in grams', min: 0, max: 1_000_000, kinds: ['harvest'] },
};
const KINDS = ['reading', 'feeding', 'water_change', 'harvest', 'note'];

const bad = (message, code = 'bad_request') => {
  throw new HttpError(400, code, message);
};
const round = (v) => Math.round(v * 1e4) / 1e4;
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function when(v, fallback) {
  if (v === undefined || v === null) return fallback;
  if (!Number.isInteger(v) || v < Date.UTC(2000, 0, 1)) bad('That date is not valid.');
  if (v > now() + 5 * 60_000) bad('That is in the future by the clock of your hub. If the date looks right, check the date and time on the hub.');
  return Math.min(v, now()); // a phone's clock is often a few seconds ahead of the hub's
}

function count(v) {
  if (v === undefined || v === null || v === '') return null;
  if (!Number.isInteger(v) || v < 1 || v > 100_000) bad('Number of plants must be a whole number from 1 to 100,000.');
  return v;
}

function readStages(v) {
  if (!Array.isArray(v) || v.length < 1 || v.length > 10) bad('A plan needs between 1 and 10 stages.');
  const ids = new Set();
  return v.map((s) => {
    if (!isObject(s)) bad('That stage is not valid.');
    const name = S.cleanText(s.name, 40);
    if (!name) bad('Every stage needs a name.');
    if (typeof s.id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(s.id) || ids.has(s.id)) bad('Every stage needs its own id.');
    ids.add(s.id);
    if (!Number.isInteger(s.days) || s.days < 1 || s.days > 1000) bad(`${name}: length must be 1 to 1,000 whole days.`);
    if (!isObject(s.targets)) bad(`${name}: target ranges are missing.`);
    const targets = {};
    for (const [key, range] of Object.entries(s.targets)) {
      const t = Object.hasOwn(TARGETS, key) ? TARGETS[key] : bad(`${name}: unknown target.`);
      if (!Array.isArray(range) || range.length !== 2 || !range.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= t.min && n <= t.max)) {
        bad(`${name}: ${t.label} needs a lowest and a highest number between ${t.min} and ${t.max}.`);
      }
      if (range[0] > range[1]) bad(`${name}: the lowest ${t.label} is above the highest.`);
      targets[key] = range.map(round);
    }
    return { id: s.id, name, days: s.days, targets };
  });
}

/* ---------- storage ---------- */

const q = {
  batches: db.prepare('SELECT * FROM batches WHERE project = ? ORDER BY finished IS NOT NULL, COALESCE(finished, started) DESC, id'),
  batch: db.prepare('SELECT * FROM batches WHERE project = ? AND id = ?'),
  countBatches: db.prepare('SELECT COUNT(*) AS n FROM batches WHERE project = ?'),
  countEntries: db.prepare('SELECT COUNT(*) AS n FROM grow_log WHERE project = ?'),
  insertBatch: db.prepare(`INSERT INTO batches (id, project, plant, name, variety, place, plants, notes, stages, stage, stage_started, started, finished, created)
    VALUES (:id, :project, :plant, :name, :variety, :place, :plants, :notes, :stages, :stage, :stage_started, :started, NULL, :created)`),
  updateBatch: db.prepare(`UPDATE batches SET name = :name, variety = :variety, place = :place, plants = :plants, notes = :notes,
    stages = :stages, stage = :stage, stage_started = :stage_started, started = :started, finished = :finished WHERE id = :id`),
  deleteBatch: db.prepare('DELETE FROM batches WHERE id = ?'),
  harvests: db.prepare('SELECT batch, SUM(weight_g) AS g, COUNT(*) AS n FROM grow_log WHERE project = ? AND kind = \'harvest\' AND batch IS NOT NULL GROUP BY batch'),
  entry: db.prepare('SELECT * FROM grow_log WHERE project = ? AND id = ?'),
  insertEntry: db.prepare(`INSERT INTO grow_log (project, batch, ts, kind, ph, ec, water_temp, volume_l, product, amount, amount_unit, weight_g, note)
    VALUES (:project, :batch, :ts, :kind, :ph, :ec, :water_temp, :volume_l, :product, :amount, :amount_unit, :weight_g, :note)`),
  updateEntry: db.prepare(`UPDATE grow_log SET batch = :batch, ts = :ts, ph = :ph, ec = :ec, water_temp = :water_temp, volume_l = :volume_l,
    product = :product, amount = :amount, amount_unit = :amount_unit, weight_g = :weight_g, note = :note WHERE id = :id`),
  moveStage: db.prepare("UPDATE grow_log SET ts = ? WHERE batch = ? AND kind = 'stage' AND ts = ?"),
  deleteEntry: db.prepare('DELETE FROM grow_log WHERE id = ?'),
};
// A batch's own entries, plus entries for the whole system (batch IS NULL) made while it was growing.
const MINE = 'project = :project AND (batch = :batch OR (batch IS NULL AND ts >= :from AND ts <= :to))';
const mine = (b) => ({ project: b.project, batch: b.id, from: b.started, to: b.finished ?? Number.MAX_SAFE_INTEGER });
const MEASURED = ['ph', 'ec', 'water_temp'];
const newest = (c, where) => db.prepare(`SELECT ts, id, ${c} AS v FROM grow_log WHERE ${where} AND ${c} IS NOT NULL ORDER BY ts DESC, id DESC LIMIT 1`);
const newestOwn = MEASURED.map((c) => [c, newest(c, 'batch = ?')]);
const newestShared = MEASURED.map((c) => [c, newest(c, 'project = ? AND batch IS NULL')]);
const trendOf = Object.fromEntries(MEASURED.map((c) => [c, db.prepare(`SELECT ts, ${c} AS v FROM grow_log WHERE ${MINE} AND ${c} IS NOT NULL ORDER BY ts DESC, id DESC LIMIT 400`)]));
const pageOf = db.prepare(`SELECT * FROM grow_log WHERE ${MINE} AND (ts < :ts OR (ts = :ts AND id < :id)) ORDER BY ts DESC, id DESC LIMIT ${PAGE + 1}`);

/** Newest entries of the whole project in a stretch of time, for the marks on a chart. */
const MOST_MARKS = 500;
const marksOf = db.prepare(`SELECT * FROM grow_log WHERE project = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC, id DESC LIMIT ${MOST_MARKS + 1}`);

const EXPORT = 'SELECT g.*, b.name AS batch_name FROM grow_log g LEFT JOIN batches b ON b.id = g.batch WHERE';
const AFTER = 'AND (g.ts > :ts OR (g.ts = :ts AND g.id > :id)) ORDER BY g.ts, g.id LIMIT 500';
const exportAll = db.prepare(`${EXPORT} g.project = :project ${AFTER}`);
const exportBatch = db.prepare(`${EXPORT} g.project = :project AND (g.batch = :batch OR (g.batch IS NULL AND g.ts >= :from AND g.ts <= :to)) ${AFTER}`);
/** The log oldest first, in pages: everything, or what belongs to one batch. */
export function* logPages(project, batch) {
  const find = batch ? exportBatch : exportAll, what = batch ? mine(q.batch.get(project, batch)) : { project };
  for (let ts = 0, id = 0; ; ) {
    const rows = find.all({ ...what, ts, id });
    if (!rows.length) return;
    ({ ts, id } = rows.at(-1));
    yield rows;
  }
}

/** Several writes that must all happen or not at all. */
function together(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** What every batch of a project needs, looked up once however many batches there are. */
const sharedOf = (pid) => ({
  harvests: new Map(q.harvests.all(pid).map((r) => [r.batch, r])),
  newest: Object.fromEntries(newestShared.map(([c, find]) => [c, find.get(pid)])),
});

function batchView(b, shared = sharedOf(b.project)) {
  const latest = {}, harvest = shared.harvests.get(b.id);
  if (b.finished === null) {
    for (const [c, find] of newestOwn) {
      const all = shared.newest[c]?.ts >= b.started ? shared.newest[c] : undefined;
      const r = [find.get(b.id), all].filter(Boolean).sort((x, y) => y.ts - x.ts || y.id - x.id)[0];
      if (r) latest[c] = { v: r.v, t: r.ts };
    }
  }
  return {
    id: b.id, plant: b.plant, name: b.name, variety: b.variety, place: b.place, plants: b.plants, notes: b.notes,
    stages: JSON.parse(b.stages), stage: b.stage, stageStarted: b.stage_started, started: b.started, finished: b.finished,
    latest, harvestG: harvest?.g ?? 0, harvests: harvest?.n ?? 0,
  };
}
const entryView = ({ project: _project, ...e }) => Object.fromEntries(Object.entries(e).filter(([k, v]) => v !== null || k === 'batch'));

const EMPTY = { ph: null, ec: null, water_temp: null, volume_l: null, product: '', amount: null, amount_unit: null, weight_g: null, note: '' };

/** Check a log entry. `old` is the entry being edited, if any: fields left out keep their value. */
function readEntry(pid, body, old) {
  const kind = old ? old.kind : body.kind;
  if (old ? kind === 'stage' : !KINDS.includes(kind)) bad(old ? 'Stage changes cannot be edited. Delete the entry instead.' : 'Choose what you are logging.');
  const e = { ...EMPTY, batch: null, ts: now(), ...(old && Object.fromEntries([...Object.keys(EMPTY), 'batch', 'ts'].map((k) => [k, old[k]]))) };
  e.ts = when(body.ts, e.ts);
  if (body.batch !== undefined) {
    if (body.batch !== null && (typeof body.batch !== 'string' || !q.batch.get(pid, body.batch))) throw new HttpError(404, 'not_found', 'That batch no longer exists.');
    e.batch = body.batch;
  }
  for (const [key, n] of Object.entries(NUMBERS)) {
    const v = body[key];
    if (v === undefined) continue;
    if (v === null) e[key] = null;
    else if (!n.kinds.includes(kind)) bad(`${n.label} does not belong in this kind of entry.`);
    else if (typeof v !== 'number' || !Number.isFinite(v) || v < n.min || v > n.max) bad(`${n.label} must be a number from ${n.min} to ${n.max}.`);
    else e[key] = round(v);
  }
  if (body.product !== undefined) e.product = kind === 'feeding' ? S.cleanText(body.product, 120, '') : '';
  if (body.amount_unit !== undefined && body.amount_unit !== null && !['ml', 'g'].includes(body.amount_unit)) bad('Amount is measured in ml or g.');
  if (body.amount_unit !== undefined) e.amount_unit = body.amount_unit;
  if (e.amount === null) e.amount_unit = null;
  else if (!e.amount_unit) bad('Say whether the amount is in ml or g.');
  if (body.note !== undefined) e.note = S.cleanText(body.note, 4000, '');

  if (kind === 'reading' && MEASURED.every((c) => e[c] === null)) bad('Enter at least one reading.');
  if (kind === 'feeding' && !e.product && e.amount === null && !e.note) bad('Say what you fed, or how much.');
  if (kind === 'harvest' && !e.batch) bad('Choose which batch you harvested.');
  if (kind === 'harvest' && e.weight_g === null && !e.note) bad('Enter a weight or a note.');
  if (kind === 'note' && !e.note) bad('Write a note first.');
  return { ...e, kind };
}

/* ---------- routes ---------- */

export function registerPlants(route) {
  const projectOf = (ctx) => col.projects.get(ctx.params.id) ?? missing();
  const batchOf = (ctx) => q.batch.get(projectOf(ctx).id, ctx.params.batch) ?? missing();
  const entryOf = (ctx) => (/^\d{1,15}$/.test(ctx.params.entry) && q.entry.get(projectOf(ctx).id, Number(ctx.params.entry))) || missing();
  const missing = () => {
    throw new HttpError(404, 'not_found');
  };

  route('GET', '/api/projects/:id/batches', { auth: 'session' }, (ctx) => {
    const p = projectOf(ctx);
    const shared = sharedOf(p.id);
    return { batches: q.batches.all(p.id).map((b) => batchView(b, shared)), catalog: PLANTS };
  });

  route('POST', '/api/projects/:id/batches', { auth: 'session' }, (ctx) => {
    const p = projectOf(ctx);
    if (q.countBatches.get(p.id).n >= MAX_BATCHES) bad(`A project holds up to ${MAX_BATCHES} batches. Delete one you no longer need.`, 'too_many_batches');
    const plant = PLANTS.find((x) => x.id === ctx.body.plant) ?? bad('Choose a plant.');
    const stages = ctx.body.stages === undefined ? plant.stages : readStages(ctx.body.stages);
    const stage = ctx.body.stage === undefined ? stages[0].id : ctx.body.stage;
    const at = stages.findIndex((s) => s.id === stage);
    if (at < 0) bad('Choose one of the stages in the plan.');
    const started = when(ctx.body.started, now());
    // Added part-way through: assume the earlier stages took their usual time.
    const stageStarted = Math.min(Math.max(started, now()), started + stages.slice(0, at).reduce((n, s) => n + s.days, 0) * DAY);
    const b = {
      id: `b_${S.rid(9)}`, project: p.id, plant: plant.id, name: S.cleanText(ctx.body.name, 80, plant.name),
      variety: S.cleanText(ctx.body.variety, 80, ''), place: S.cleanText(ctx.body.place, 80, ''), plants: count(ctx.body.plants),
      notes: S.cleanText(ctx.body.notes, 4000, ''), stages: JSON.stringify(stages), stage, stage_started: stageStarted, started, created: now(),
    };
    q.insertBatch.run(b);
    audit('owner', 'batch_created', `${p.name}: ${b.name}`, ctx.ip);
    return { batch: batchView(q.batch.get(p.id, b.id)) };
  });

  route('GET', '/api/projects/:id/batches/:batch', { auth: 'session' }, (ctx) => {
    const b = batchOf(ctx);
    const trend = Object.fromEntries(MEASURED.map((c) => [c, trendOf[c].all(mine(b)).reverse().map((r) => [r.ts, r.v])]));
    return { batch: batchView(b), trend, photos: photosOf(b.id), ...logPage(b) };
  });

  route('PATCH', '/api/projects/:id/batches/:batch', { auth: 'session' }, (ctx) => {
    const { created: _created, project, plant: _plant, ...b } = batchOf(ctx);
    const body = ctx.body;
    const before = b.stage, since = b.stage_started;
    if (body.name !== undefined) b.name = S.cleanText(body.name, 80, b.name);
    if (body.variety !== undefined) b.variety = S.cleanText(body.variety, 80, '');
    if (body.place !== undefined) b.place = S.cleanText(body.place, 80, '');
    if (body.notes !== undefined) b.notes = S.cleanText(body.notes, 4000, '');
    if (body.plants !== undefined) b.plants = count(body.plants);
    if (body.started !== undefined) {
      // A batch still in its first stage entered that stage when it started.
      if (b.stage_started === b.started) b.stage_started = when(body.started, b.started);
      b.started = when(body.started, b.started);
    }
    if (body.stages !== undefined) b.stages = JSON.stringify(readStages(body.stages));
    const stages = JSON.parse(b.stages);
    if (body.stage !== undefined) b.stage = body.stage;
    const stage = stages.find((s) => s.id === b.stage) ?? bad('The plan must keep the stage this batch is in.');
    if (b.stage !== before || body.stageStarted !== undefined) b.stage_started = when(body.stageStarted, now());
    if (body.finished !== undefined) b.finished = when(body.finished, null);
    if (b.stage_started < b.started) {
      bad(body.started === undefined ? 'A stage cannot begin before the batch was started.' : `That is after the stage "${stage.name}" began. Correct the date of that stage first, with Change stage.`);
    }
    if (b.finished !== null && b.finished < b.stage_started) bad('The end date is before the current stage began.');
    together(() => {
      q.updateBatch.run(b);
      if (b.stage !== before) q.insertEntry.run({ ...EMPTY, project, batch: b.id, ts: b.stage_started, kind: 'stage', note: stage.name });
      else if (b.stage_started !== since) q.moveStage.run(b.stage_started, b.id, since);
    });
    return { batch: batchView(q.batch.get(project, b.id)) };
  });

  route('DELETE', '/api/projects/:id/batches/:batch', { auth: 'session', emptyOk: true }, (ctx) => {
    const b = batchOf(ctx);
    q.deleteBatch.run(b.id); // its log and photos go with it (ON DELETE CASCADE)
    emptyTrash();
    audit('owner', 'batch_deleted', `${projectOf(ctx).name}: ${b.name}`, ctx.ip);
    return { ok: true };
  });

  function logPage(b, before) {
    const rows = pageOf.all({ ...mine(b), ts: before?.[0] ?? Number.MAX_SAFE_INTEGER, id: before?.[1] ?? 0 });
    const entries = rows.slice(0, PAGE);
    const last = entries.at(-1);
    return { entries: entries.map(entryView), more: rows.length > PAGE ? `${last.ts}-${last.id}` : null };
  }

  route('GET', '/api/projects/:id/batches/:batch/log', { auth: 'session' }, (ctx) => {
    const m = /^(\d{1,15})-(\d{1,15})$/.exec(ctx.query.get('before') || '') ?? bad('That page does not exist.');
    return logPage(batchOf(ctx), [Number(m[1]), Number(m[2])]);
  });

  // What a chart shows besides the readings: log entries, and the targets of what is growing now.
  route('GET', '/api/projects/:id/marks', { auth: 'session' }, (ctx) => {
    const p = projectOf(ctx);
    const [from, to] = windowOf(ctx.query, 366 * DAY) ?? bad('Say from when to when.');
    const rows = marksOf.all(p.id, from, to), batches = q.batches.all(p.id);
    const names = new Map(batches.map((b) => [b.id, b.name]));
    return {
      marks: rows.slice(0, MOST_MARKS).reverse().map((e) => ({ ...entryView(e), batchName: names.get(e.batch) })),
      more: rows.length > MOST_MARKS,
      growing: batches.filter((b) => b.finished === null).map((b) => {
        const stage = JSON.parse(b.stages).find((s) => s.id === b.stage);
        return { id: b.id, name: b.name, stage: stage.name, since: b.stage_started, targets: stage.targets };
      }),
    };
  });

  route('POST', '/api/projects/:id/log', { auth: 'session' }, (ctx) => {
    const p = projectOf(ctx);
    if (q.countEntries.get(p.id).n >= MAX_ENTRIES) bad('The grow log of this project is full.', 'log_full');
    const { lastInsertRowid } = q.insertEntry.run({ project: p.id, ...readEntry(p.id, ctx.body) });
    return { entry: entryView(q.entry.get(p.id, lastInsertRowid)) };
  });

  route('PATCH', '/api/projects/:id/log/:entry', { auth: 'session' }, (ctx) => {
    const old = entryOf(ctx);
    const { kind: _kind, ...next } = readEntry(old.project, ctx.body, old);
    q.updateEntry.run({ ...next, id: old.id });
    return { entry: entryView(q.entry.get(old.project, old.id)) };
  });

  route('DELETE', '/api/projects/:id/log/:entry', { auth: 'session', emptyOk: true }, (ctx) => {
    q.deleteEntry.run(entryOf(ctx).id);
    return { ok: true };
  });
}
