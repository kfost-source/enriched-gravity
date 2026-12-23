// SPDX-License-Identifier: AGPL-3.0-or-later
// Plant tracking over the real API: batches, stages, the grow log, and what is refused.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createV010 } from './fixtures/v0.1.0.js';
import { unitsFor, daysBetween, dayNumber, toDateInput, fromDateInput, endOfDateInput } from '../public/js/plants/units.js';

const root = path.resolve(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-plants-'));
const DAY = 86_400_000;
let server, origin, csrf, pid;
let cookies;

before(async () => {
  const old = createV010(dir); // a signed-in owner with one project
  cookies = old.cookies;
  pid = old.project.id;
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = probe.address();
      probe.close(() => resolve(p));
    });
  });
  origin = `http://localhost:${port}`;
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'server/index.js')], {
    env: { ...process.env, EG_PORT: String(port), EG_DATA_DIR: dir, EG_SCRYPT_N: '16384', EG_ORIGIN: '', EG_MASTER_KEY: '' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  for await (const chunk of server.stdout) if (String(chunk).includes('listening on')) break;
  csrf = (await call('GET', '/api/state')).data.csrf;
});
after(async () => {
  if (server?.exitCode === null) {
    const gone = once(server, 'exit');
    server.kill();
    await gone;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function call(method, url, body, extra = {}) {
  const headers = { Cookie: `eg_d=${cookies.eg_d}; eg_s=${cookies.eg_s}`, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', Origin: origin, 'X-EG-Request': 'fetch', 'X-EG-CSRF': csrf }), ...extra };
  const res = await fetch(origin + url, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}
const P = () => `/api/projects/${pid}`;
const newBatch = async (body = {}) => {
  const r = await call('POST', `${P()}/batches`, { plant: 'basil', ...body });
  assert.equal(r.status, 200, r.data.message);
  return r.data.batch;
};
const log = (body) => call('POST', `${P()}/log`, body);
const detail = async (b) => (await call('GET', `${P()}/batches/${b.id}`)).data;

test('a batch starts with the plan for its plant and moves through its stages', async () => {
  const started = Date.now() - 10 * DAY;
  const b = await newBatch({ variety: 'Genovese', plants: 6, place: 'Top shelf', started });
  assert.deepEqual([b.name, b.stage, b.stageStarted, b.finished], ['Basil', 'sprouting', started, null]);
  assert.deepEqual(b.stages.find((s) => s.id === 'growing').targets.ec, [1, 1.6]);

  const later = await newBatch({ stage: 'growing', started: Date.now() - 30 * DAY });
  assert.equal(Math.round((later.stageStarted - later.started) / DAY), 21, 'added part-way: 7 days sprouting and 14 as seedlings');

  const moved = await call('PATCH', `${P()}/batches/${b.id}`, { stage: 'seedling', stageStarted: Date.now() - 3 * DAY });
  assert.equal(moved.data.batch.stage, 'seedling');
  assert.deepEqual((await detail(b)).entries.map((e) => [e.kind, e.note]), [['stage', 'Seedling']]);

  for (const bad of [{ stage: 'nope' }, { stage: 'growing', stageStarted: started - DAY }, { stages: b.stages.slice(0, 1) }, { finished: started }, { finished: Date.now() + DAY }, { plants: 1.5 }]) {
    assert.equal((await call('PATCH', `${P()}/batches/${b.id}`, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await detail(b)).batch.stage, 'seedling', 'a refused change changes nothing');
  assert.equal((await detail(b)).entries.length, 1);
  assert.equal((await call('POST', `${P()}/batches`, { plant: 'constructor' })).status, 400);
});

test('a phone clock slightly ahead, and dates that need correcting', async () => {
  const b = await newBatch({ started: Date.now() + 3000 });
  assert.ok(b.started <= Date.now() && b.stageStarted >= b.started, 'the hub never stores a time in the future');
  assert.equal((await call('PATCH', `${P()}/batches/${b.id}`, { name: 'Renamed' })).status, 200);

  // Added part-way through, so the stage date is a guess. Both dates can be put right.
  const g = await newBatch({ stage: 'growing', started: Date.now() - 30 * DAY });
  const started = Date.now() - 5 * DAY, stageStarted = Date.now() - 2 * DAY;
  const refused = await call('PATCH', `${P()}/batches/${g.id}`, { started });
  assert.equal(refused.status, 400);
  assert.match(refused.data.message, /"Growing" began/);
  assert.equal((await call('PATCH', `${P()}/batches/${g.id}`, { stageStarted })).data.batch.stageStarted, stageStarted);
  assert.equal((await call('PATCH', `${P()}/batches/${g.id}`, { started })).data.batch.started, started);
  // The log follows a corrected date instead of gaining a second entry.
  await call('PATCH', `${P()}/batches/${g.id}`, { stage: 'harvest', stageStarted: Date.now() - DAY });
  await call('PATCH', `${P()}/batches/${g.id}`, { stageStarted });
  assert.deepEqual((await detail(g)).entries.map((e) => [e.note, e.ts]), [['Ready to harvest', stageStarted]]);
});

test('stage plans can be edited, within reason', async () => {
  const b = await newBatch();
  const stages = b.stages.map((s) => ({ ...s }));
  stages[0].targets = { ph: [5.8, 6.2] };
  stages.push({ id: 'stage-1', name: 'Drying', days: 7, targets: {} });
  assert.deepEqual((await call('PATCH', `${P()}/batches/${b.id}`, { stages })).data.batch.stages, stages);
  const bad = (change) => [{ ...stages[0], ...change }, ...stages.slice(1)];
  for (const s of [[], bad({ targets: { ph: [7, 6] } }), bad({ targets: { ph: [5, 15] } }), bad({ targets: { toString: [1, 2] } }), bad({ targets: { ph: ['5', 6] } }), bad({ days: 0 }), bad({ name: ' ' }), bad({ id: 'seedling' }), 'x']) {
    assert.equal((await call('PATCH', `${P()}/batches/${b.id}`, { stages: s })).status, 400, JSON.stringify(s).slice(0, 90));
  }
});

test('the log keeps readings, feeding, water changes, harvests and notes', async () => {
  const b = await newBatch({ started: Date.now() - 20 * DAY });
  const other = await newBatch({ plant: 'lettuce', started: Date.now() - 5 * DAY });
  const at = (d) => Date.now() - d * DAY;
  const ok = async (body) => {
    const r = await log(body);
    assert.equal(r.status, 200, r.data.message);
    return r.data.entry;
  };
  const reading = await ok({ kind: 'reading', batch: b.id, ts: at(9), ph: 6.4, ec: 1.2, water_temp: 21 });
  await ok({ kind: 'reading', batch: null, ts: at(8), ph: 5.9 }); // shared tank, before `other` began
  await ok({ kind: 'water_change', batch: null, ts: at(2), volume_l: 40, ec: 1.4 });
  await ok({ kind: 'feeding', batch: b.id, ts: at(1), product: 'Grow A + B', amount: 60, amount_unit: 'ml' });
  await ok({ kind: 'harvest', batch: b.id, weight_g: 120.5 });
  await ok({ kind: 'harvest', batch: b.id, weight_g: 80 });
  await ok({ kind: 'note', batch: b.id, note: '<b>smells great</b>' });

  const d = await detail(b);
  assert.equal(d.entries.length, 7);
  assert.equal(d.entries[0].note, '<b>smells great</b>', 'stored as typed; the screen only ever shows it as text');
  assert.deepEqual([d.batch.latest.ph.v, d.batch.latest.ec.v, d.batch.latest.water_temp.v], [5.9, 1.4, 21]);
  assert.equal(d.batch.harvestG, 200.5);
  assert.deepEqual(d.trend.ph.map((p) => p[1]), [6.4, 5.9]);
  assert.deepEqual((await detail(other)).entries.map((e) => e.kind), ['water_change'], 'shared entries only count while the batch was growing');

  const edited = await call('PATCH', `${P()}/log/${reading.id}`, { ph: 6.1 });
  assert.deepEqual([edited.data.entry.ph, edited.data.entry.ec, edited.data.entry.ts], [6.1, 1.2, reading.ts]);
  assert.equal((await call('PATCH', `${P()}/log/${reading.id}`, { ph: null, ec: null, water_temp: null })).status, 400);
  assert.equal((await call('DELETE', `${P()}/log/${reading.id}`)).status, 200);
  assert.equal((await call('DELETE', `${P()}/log/${reading.id}`)).status, 404);

  for (const body of [
    { kind: 'reading' }, { kind: 'reading', ph: 15 }, { kind: 'reading', ph: '6' }, { kind: 'reading', ph: 6, weight_g: 5 }, { kind: 'stage', note: 'x' }, { kind: 'note' },
    { kind: 'harvest', weight_g: 5 }, { kind: 'feeding', amount: 5 }, { kind: 'feeding', amount: 5, amount_unit: 'cups' }, { kind: 'note', note: 'x', ts: Date.now() + DAY }, { kind: 'note', note: 'x', ts: 'today' },
  ]) assert.equal((await log(body)).status, 400, JSON.stringify(body));
  assert.equal((await log({ kind: 'note', note: 'x', batch: 'b_missing' })).status, 404);
  for (const batch of [{ a: 1 }, [b.id]]) assert.equal((await log({ kind: 'note', note: 'x', batch })).status, 404);
});

test('older log entries come in pages without gaps or repeats, even at the same moment', async () => {
  const b = await newBatch({ plant: 'kale' });
  const ts = Date.now() - 1000;
  await call('PATCH', `${P()}/batches/${b.id}`, { started: ts - DAY });
  for (let i = 0; i < 120; i++) assert.equal((await log({ kind: 'note', batch: b.id, note: `n${i}`, ts })).status, 200);
  let page = await detail(b);
  const seen = page.entries.map((e) => e.note);
  while (page.more) {
    page = (await call('GET', `${P()}/batches/${b.id}/log?before=${page.more}`)).data;
    seen.push(...page.entries.map((e) => e.note));
  }
  assert.deepEqual(seen.filter((n) => /^n\d/.test(n)), Array.from({ length: 120 }, (_, i) => `n${119 - i}`));
  assert.equal((await call('GET', `${P()}/batches/${b.id}/log?before=1%20OR%201`)).status, 400);
});

test('plants need a sign-in, a CSRF token and the right project', async () => {
  const b = await newBatch();
  assert.equal((await fetch(`${origin}${P()}/batches`)).status, 401);
  assert.equal((await call('POST', `${P()}/batches`, { plant: 'basil' }, { 'X-EG-CSRF': 'wrong' })).status, 403);
  const second = (await call('POST', '/api/projects', { name: 'Other', tier: 1 })).data.project.id;
  const entry = (await log({ kind: 'note', batch: b.id, note: 'mine' })).data.entry;
  assert.equal((await call('GET', `/api/projects/${second}/batches/${b.id}`)).status, 404);
  assert.equal((await call('DELETE', `/api/projects/${second}/log/${entry.id}`)).status, 404);
  assert.equal((await call('POST', `/api/projects/${second}/log`, { kind: 'note', note: 'x', batch: b.id })).status, 404);
});

test('deleting a batch or a project removes its log', async () => {
  const count = () => {
    const db = new DatabaseSync(path.join(dir, 'enriched-gravity.db'), { timeout: 5000 });
    const n = db.prepare('SELECT (SELECT COUNT(*) FROM batches WHERE project = ?) AS b, (SELECT COUNT(*) FROM grow_log WHERE project = ?) AS l').get(pid, pid);
    db.close();
    return [n.b, n.l];
  };
  const b = await newBatch();
  await log({ kind: 'note', batch: b.id, note: 'x' });
  const [batches, entries] = count();
  assert.equal((await call('DELETE', `${P()}/batches/${b.id}`)).status, 200);
  assert.deepEqual(count(), [batches - 1, entries - 1]);
  // Deleting a project needs a fresh authenticator check, so do what that route does to the table.
  const db = new DatabaseSync(path.join(dir, 'enriched-gravity.db'), { timeout: 5000 });
  db.prepare("DELETE FROM docs WHERE col = 'projects' AND id = ?").run(pid);
  db.close();
  assert.deepEqual(count(), [0, 0]);
});

test('units and dates read the way a grower expects', () => {
  const us = unitsFor('imperial'), metric = unitsFor('metric');
  assert.equal(us.text('water_temp', 20), '68 °F');
  assert.equal(us.range('water_temp', [18, 22]), '64–72 °F');
  assert.equal(metric.text('ec', 1.6), '1.6 mS/cm');
  assert.equal(metric.text('ph', 6), '6');
  assert.equal(us.toInput('volume_l', us.fromInput('volume_l', 10)), '10');
  assert.equal(us.toInput('ph', null), '');
  assert.throws(() => us.fromInput('water_temp', 165), /Water temperature must be from 23 to 140 °F/);
  assert.equal(us.judge('water_temp', us.fromInput('water_temp', 64), [18, 22]).word, 'on target');
  assert.equal(us.judge('water_temp', us.fromInput('water_temp', 63), [18, 22]).word, 'too low');
  assert.equal(metric.judge('ph', 6.504, [5.5, 6.5]).word, 'on target');
  assert.equal(metric.judge('ph', 6.51, [5.5, 6.5]).word, 'too high');
  const today = toDateInput(Date.now());
  assert.ok(Date.now() - fromDateInput(today) < 1000 && Date.now() - endOfDateInput(today) < 1000);
  assert.equal(new Date(endOfDateInput('2026-03-01')).getHours(), 23);
  const d = (s) => new Date(s).getTime();
  assert.equal(daysBetween(d('2026-03-07T23:59'), d('2026-03-09T00:01')), 2, 'across a clock change');
  assert.equal(dayNumber(d('2026-03-01T08:00'), d('2026-03-01T20:00')), 1);
});
