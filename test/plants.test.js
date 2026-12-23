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
import { cleanJpeg } from '../server/jpeg.js';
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
  assert.equal((await call('GET', P())).data.project.plantRecords, true, 'the page would not be listed');
});

test('a phone clock slightly ahead, and dates that need correcting', async () => {
  const b = await newBatch({ started: Date.now() + 3000 });
  // The clocks of two programs can be a few milliseconds apart, mostly on Windows. The phone's is 3 seconds ahead.
  assert.ok(b.started < Date.now() + 1000, 'the hub never stores a time in the future');
  assert.ok(b.stageStarted >= b.started);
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

/* ---------- photos ---------- */

/** A made-up JPEG: the right parts in the right order. `extra` goes in front, `tail` behind. */
function jpeg({ width = 8, height = 8, extra = [], tail = '', marker = 0xc0 } = {}) {
  const seg = (m, body) => Buffer.concat([Buffer.from([0xff, m, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), ...extra.map(([m, text]) => seg(m, Buffer.from(text))),
    seg(0xdb, Buffer.alloc(65, 1)),
    seg(marker, Buffer.from([8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0])),
    seg(0xc4, Buffer.concat([Buffer.from([0, 1]), Buffer.alloc(15), Buffer.from([0])])),
    seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]), Buffer.from([0xff, 0xd9]), Buffer.from(tail),
  ]);
}
const SECRET = 'GPS 12.3456N 65.4321W';
const photoBody = (o, more) => ({ image: jpeg(o).toString('base64'), thumb: jpeg(o).toString('base64'), ...more });
const files = () => (fs.existsSync(path.join(dir, 'photos')) ? fs.readdirSync(path.join(dir, 'photos')) : []);
const getPhoto = (url, headers) => fetch(origin + url, { headers: { Cookie: `eg_d=${cookies.eg_d}; eg_s=${cookies.eg_s}`, ...headers } });

test('photos lose location and other hidden data, and can be dated, described and removed', async () => {
  const b = await newBatch({ started: Date.now() - 20 * DAY });
  const ts = Date.now() - 3 * DAY;
  const dirty = { extra: [[0xe1, `Exif\0\0${SECRET}`], [0xe2, SECRET], [0xed, SECRET], [0xfe, SECRET]], tail: SECRET };
  const r = await call('POST', `${P()}/batches/${b.id}/photos`, photoBody(dirty, { ts, note: 'First leaves' }));
  assert.equal(r.status, 200, r.data.message);
  assert.deepEqual([r.data.photo.ts, r.data.photo.note, r.data.photo.width], [ts, 'First leaves', 8]);
  const url = `${P()}/photos/${r.data.photo.id}`;
  for (const u of [url, `${url}/thumb`]) {
    const res = await getPhoto(u);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(!body.includes('GPS') && !body.includes('Exif'));
    assert.deepEqual(body, cleanJpeg(jpeg(), 100).data, 'the picture itself is unchanged');
    assert.equal((await getPhoto(u, { 'If-None-Match': res.headers.get('etag') })).status, 304);
  }
  assert.equal((await fetch(origin + url)).status, 401);
  assert.equal((await fetch(origin + url, { headers: { 'If-None-Match': `"${r.data.photo.id}"` } })).status, 401);

  assert.equal((await call('PATCH', url, { note: 'Second' })).data.photo.note, 'Second');
  assert.equal((await call('PATCH', url, { ts: Date.now() + DAY })).status, 400);
  assert.match((await call('PATCH', url, { ts: Date.UTC(1998, 0, 1) })).data.message, /2000 or later/);
  assert.deepEqual((await detail(b)).photos.map((p) => [p.note, p.ts]), [['Second', ts]]);
  const other = (await call('POST', '/api/projects', { name: 'Photos', tier: 1 })).data.project.id;
  assert.equal((await getPhoto(`/api/projects/${other}/photos/${r.data.photo.id}`)).status, 404);
  assert.equal((await call('DELETE', `/api/projects/${other}/photos/${r.data.photo.id}`)).status, 404);
  assert.equal(files().length, 2);
  assert.equal((await call('DELETE', url)).status, 200);
  assert.deepEqual(files(), []);
});

test('uploads that are not plain photos are refused and leave nothing behind', async () => {
  const b = await newBatch();
  const good = jpeg().toString('base64'), b64 = (x) => Buffer.from(x).toString('base64');
  const send = (image, thumb = good) => call('POST', `${P()}/batches/${b.id}/photos`, { image, thumb });
  const cut = jpeg();
  for (const image of [
    undefined, '', 'not base64!', b64('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), b64('<html><script>1</script>'), b64('\x89PNG\r\n'),
    ...Array.from({ length: cut.length - 1 }, (_, i) => b64(cut.subarray(0, i))).filter((_, i) => i % 7 === 0), b64([0xff, 0xd8, 0xff, 0xd9]),
    b64(jpeg({ width: 5000 })), b64(jpeg({ width: 0 })), b64(jpeg({ marker: 0xc3 })), b64(jpeg({ extra: [[0xdb, SECRET]] })), b64(jpeg({ extra: [[0xc4, SECRET.repeat(5)]] })),
  ]) assert.equal((await send(image)).status, 400, String(image).slice(0, 60));
  assert.equal((await send(good, b64(jpeg({ width: 700 })))).status, 400, 'an oversized preview');
  assert.equal((await send(Buffer.alloc(4.2 * 1024 * 1024).toString('base64'))).status, 413);
  assert.equal((await call('POST', `${P()}/batches/b_missing/photos`, photoBody())).status, 404);
  assert.equal((await call('POST', `${P()}/batches/${b.id}/photos`, photoBody(), { 'X-EG-CSRF': 'wrong' })).status, 403);
  assert.deepEqual((await detail(b)).photos, []);
  assert.deepEqual(files(), []);
});

test('deleting a batch removes its photo files too', async () => {
  const b = await newBatch(), keep = await newBatch();
  await call('POST', `${P()}/batches/${b.id}/photos`, photoBody());
  await call('POST', `${P()}/batches/${keep.id}/photos`, photoBody());
  assert.equal(files().length, 4);
  assert.equal((await call('DELETE', `${P()}/batches/${b.id}`)).status, 200);
  assert.equal(files().length, 2);
});

test('a chart gets the log entries of its time and the targets of what is growing', async () => {
  const base = `/api/projects/${pid}`, now = Date.now(), { catalog } = (await call('GET', `${base}/batches`)).data;
  const make = async (name, more) => (await call('POST', `${base}/batches`, { plant: catalog[0].id, name, started: now - 40 * DAY, ...more })).data.batch;
  const growing = await make('Demo marks'), done = await make('Demo marks done');
  await call('PATCH', `${base}/batches/${done.id}`, { finished: now - DAY });
  for (const [days, e] of [[30, { kind: 'feeding', batch: growing.id, product: 'Demo A + B' }], [20, { kind: 'note', batch: null, note: 'Everything' }], [10, { kind: 'note', batch: done.id, note: 'Finished one' }]]) assert.equal((await call('POST', `${base}/log`, { ts: now - days * DAY, ...e })).status, 200);
  const marks = async (a, b) => (await call('GET', `${base}/marks?from=${now - a * DAY}&to=${now - b * DAY}`)).data;
  const all = await marks(35, 5), names = all.marks.filter((e) => /Demo marks/.test(e.batchName) || e.note === 'Everything');
  assert.deepEqual(names.map((e) => [e.kind, e.batchName]), [['feeding', 'Demo marks'], ['note', undefined], ['note', 'Demo marks done']]);
  assert.equal(all.more, false);
  assert.deepEqual((await marks(25, 15)).marks.map((e) => e.note), ['Everything']);
  const shown = all.growing.find((b) => b.id === growing.id);
  assert.deepEqual(shown, { id: growing.id, name: 'Demo marks', stage: growing.stages[0].name, since: growing.stageStarted, targets: growing.stages[0].targets });
  assert.equal(all.growing.some((b) => b.id === done.id), false, 'a finished batch has no target now');
  assert.equal((await call('GET', `${base}/marks`)).status, 400);
  assert.equal((await call('GET', `${base}/marks?from=0&to=${now}`)).status, 400);
  assert.equal((await call('GET', '/api/projects/p_missing/marks?from=1&to=2')).status, 404);
  for (const b of [growing, done]) await call('DELETE', `${base}/batches/${b.id}`);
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
