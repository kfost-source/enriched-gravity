// SPDX-License-Identifier: AGPL-3.0-or-later
// Long-term history: hourly sums that outlive single readings, days in local time, CSV downloads.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createV010 } from './fixtures/v0.1.0.js';
import { openDatabase } from '../tools/lib/database.js';

const root = path.resolve(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-history-'));
const HOUR = 3_600_000, DAY = 24 * HOUR;
const thisHour = Math.floor(Date.now() / HOUR) * HOUR;
let server, origin, csrf, old;

const withDb = (fn) => {
  const db = openDatabase(path.join(dir, 'enriched-gravity.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
async function start() {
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
  csrf = (await (await get('/api/state')).json()).csrf;
}
async function stop() {
  if (server?.exitCode !== null) return;
  const gone = once(server, 'exit');
  server.kill();
  await gone;
}
const cookie = () => `eg_d=${old.cookies.eg_d}; eg_s=${old.cookies.eg_s}`;
const get = (url) => fetch(origin + url, { headers: { Cookie: cookie() } });
const post = async (url, body) => (await fetch(origin + url, { method: 'POST', headers: { Cookie: cookie(), 'Content-Type': 'application/json', Origin: origin, 'X-EG-Request': 'fetch', 'X-EG-CSRF': csrf }, body: JSON.stringify(body) })).json();
const P = () => `/api/projects/${old.project.id}`;
const summary = async (query) => (await (await get(`${P()}/summary?${query}`)).json()).points;
const stored = () => withDb((db) => db.prepare('SELECT channel, hour, n, ms, avg, min, max FROM hourly WHERE project = ? ORDER BY channel, hour').all(old.project.id).map((r) => ({ ...r })));
async function until(ok) {
  for (let i = 0; i < 100; i++) {
    const v = stored();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`not summed up in time: ${JSON.stringify(stored().slice(0, 5))}`);
}

let key, label;
before(async () => {
  old = createV010(dir);
  withDb((db) => {
    const row = db.prepare("SELECT data FROM docs WHERE col = 'projects' AND id = ?").get(old.project.id);
    const p = JSON.parse(row.data);
    p.sim = { ...p.sim, enabled: false }; // only the readings below
    p.channels[0].label = '=Tank "A"';
    ({ key, label } = p.channels[0]);
    db.prepare("UPDATE docs SET data = ? WHERE col = 'projects' AND id = ?").run(JSON.stringify(p), p.id);
    db.exec('DELETE FROM samples');
    const add = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
    for (const [ts, v] of [
      [thisHour - 20 * DAY, 4], [thisHour - 20 * DAY + 60_000, 8], [thisHour - 20 * DAY + HOUR - 1, 6],
      [thisHour - 20 * DAY + HOUR, 10], [thisHour - HOUR, 1], [thisHour, 3],
    ]) add.run(p.id, key, ts, v);
    // Without a saved date, the hub would ask about the weeks without readings before it deletes anything.
    db.prepare("INSERT INTO docs (col, id, data) VALUES ('meta', 'clock', ?)").run(JSON.stringify({ trusted: Date.now(), date: Date.now(), seen: Date.now() }));
  });
  await start();
});
after(async () => {
  await stop();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('finished hours are summed up once, and outlive the single readings', async () => {
  const want = [
    { channel: key, hour: thisHour - 20 * DAY, n: 3, ms: 60_000 + 120_000 + 1, avg: (4 * 60_000 + 8 * 120_000 + 6) / 180_001, min: 4, max: 8 }, { channel: key, hour: thisHour - 20 * DAY + HOUR, n: 1, ms: 120_000, avg: 10, min: 10, max: 10 },
    { channel: key, hour: thisHour - HOUR, n: 1, ms: 120_000, avg: 1, min: 1, max: 1 },
  ];
  assert.deepEqual((await until((r) => r.length >= 3)).slice(0, 3), want);
  await stop();
  withDb((db) => db.exec(`DELETE FROM samples WHERE ts < ${thisHour}`)); // what the retention time does
  await start();
  const points = await summary(`channel=${key}&days=30&by=hour`);
  assert.deepEqual(points.slice(0, 3), want.map((r) => [r.hour, Math.round(r.avg * 1e4) / 1e4, r.min, r.max, r.ms]));
  assert.deepEqual(points.at(-1).slice(1, 4), [3, 3, 3], 'the current hour comes from single readings');
  assert.deepEqual(stored().slice(0, 3), want, 'a second run changes nothing');
});

test('days follow the time zone of the person looking', async () => {
  const hour = thisHour - 20 * DAY;
  for (const tz of ['UTC', 'Pacific/Kiritimati', 'America/Los_Angeles', 'Asia/Kolkata']) {
    const date = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(ts);
    const { points, first } = await (await get(`${P()}/summary?channel=${key}&days=30&by=day&tz=${encodeURIComponent(tz)}`)).json();
    assert.equal(first, hour, 'where the readings begin, not noon of that day');
    const same = date(hour) === date(hour + HOUR);
    assert.deepEqual(points[0].slice(2), same ? [4, 10, 300_001] : [4, 8, 180_001], tz);
    assert.equal(date(points[0][0]), date(hour), 'placed on its own day');
    assert.equal(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(points[0][0]), '12');
  }
  assert.equal((await get(`${P()}/summary?channel=${key}&tz=Mars/Base`)).status, 400);
  assert.equal((await get(`${P()}/summary?channel=nope`)).status, 404);
  assert.equal((await get(`${P()}/summary?channel=${key}&by=hour&days=365`)).status, 400);
});

test('downloads open in a spreadsheet, and text in them is never a formula', async () => {
  const file = async (query) => {
    const r = await get(`${P()}/export?${query}`);
    assert.equal(r.status, 200, query);
    assert.match(r.headers.get('content-type'), /^text\/csv/);
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="[a-z0-9-]+\.csv"$/);
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    return bytes.toString('utf8').slice(1).trimEnd().split('\r\n');
  };
  const daily = await file('what=daily&days=30&tz=UTC');
  assert.match(daily[0], /^Date \(UTC\),Sensor,Unit,Average,Lowest,Highest,Number of readings$/);
  assert.ok(daily[1].includes('"\'=Tank ""A"""'), daily[1]);
  assert.equal(label, '=Tank "A"');
  assert.equal((await file('what=hourly&days=30&tz=UTC')).length, 1 + 4);
  assert.equal((await file('what=readings&days=30&tz=America/Los_Angeles')).length, 1 + 1);

  const { batch } = await post(`${P()}/batches`, { plant: 'basil', started: Date.now() - 5 * DAY });
  await post(`${P()}/log`, { kind: 'note', batch: batch.id, note: '@SUM(1)\nsecond, line' });
  await post(`${P()}/log`, { kind: 'reading', batch: null, ph: 6.1, water_temp: 20 });
  await post(`${P()}/log`, { kind: 'reading', batch: null, ts: Date.now() - 9 * DAY, ph: 5.5 }); // before this batch
  const all = await file('what=log&tz=UTC'), one = await file(`what=log&tz=UTC&batch=${batch.id}`);
  assert.equal(all.length, 1 + 3);
  assert.equal(one.length, 1 + 2);
  assert.match(all[1], /Water test,Whole system,5\.5/);
  assert.ok(one[1].includes('"\'@SUM(1)\nsecond, line"'), one[1]);

  assert.equal((await get(`${P()}/export?what=toString`)).status, 400);
  assert.equal((await get(`${P()}/export?what=log&batch=nope`)).status, 404);
  assert.equal((await fetch(`${origin}${P()}/export?what=log`)).status, 401);
  assert.equal((await fetch(`${origin}${P()}/export?what=log`, { headers: { Cookie: cookie(), 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
});

test('short pulses, wrong clocks, removed channels and pruning', async () => {
  await stop();
  const hour = thisHour - 3 * HOUR, id = old.project.id;
  withDb((db) => {
    const p = JSON.parse(db.prepare("SELECT data FROM docs WHERE col = 'projects' AND id = ?").get(id).data);
    p.settings = { ...p.settings, retentionDays: 1 };
    db.prepare("UPDATE docs SET data = ? WHERE col = 'projects' AND id = ?").run(JSON.stringify(p), id);
    db.exec('DELETE FROM samples; DELETE FROM hourly');
    const add = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
    // A pump that is on for 2 seconds of every minute: stored at each change and every 10 seconds.
    for (let m = 0; m < 60; m++) for (const [s, v] of [[0, 1], [2, 0], [12, 0], [22, 0], [32, 0], [42, 0], [52, 0]]) add.run(id, key, hour + m * 60_000 + s * 1000, v);
    // A row made while the clock ran ahead, and one for an hour that is still to come.
    const sum = db.prepare('INSERT INTO hourly (project, channel, simulated, hour, n, ms, avg, min, max) VALUES (?, ?, 0, ?, 1, 1, 99, 99, 99)');
    sum.run(id, key, thisHour - HOUR);
    sum.run(id, key, thisHour + 5 * HOUR);
    add.run(id, key, thisHour - HOUR + 1000, 7);
    // Never summed up, older than the retention time, and of a channel that no longer exists.
    add.run(id, 'gone', thisHour - 3 * DAY, 5);
  });
  await start();
  const rows = await until((r) => r.some((x) => x.channel === 'gone') && r.some((x) => x.avg === 7));
  const at = (channel, h) => rows.find((r) => r.channel === channel && r.hour === h);
  assert.equal(at(key, hour).avg.toFixed(4), (2 / 60).toFixed(4), 'the share of time it was on');
  assert.equal(at(key, thisHour - HOUR).avg, 7, 'corrected once the real hour is over');
  assert.equal(at('gone', thisHour - 3 * DAY).avg, 5, 'summed up before it was pruned');
  for (let i = 0; i < 40 && withDb((db) => db.prepare("SELECT COUNT(*) AS n FROM samples WHERE channel = 'gone'").get().n); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(withDb((db) => db.prepare("SELECT COUNT(*) AS n FROM samples WHERE channel = 'gone'").get().n), 0);
  assert.ok((await summary(`channel=${key}&days=7&by=day&tz=UTC`)).every((p) => p[3] <= 7), 'the row from the future is not shown');
  assert.match(await (await get(`${P()}/export?what=hourly&days=7&tz=UTC`)).text(), /gone \(removed\),,5,5,5,1/);
});

test('simulated and live readings are summed up apart, and only the source in use is shown', async () => {
  await stop();
  const id = old.project.id, hour = thisHour - 4 * HOUR;
  const edit = (change) => withDb((db) => {
    const p = JSON.parse(db.prepare("SELECT data FROM docs WHERE col = 'projects' AND id = ?").get(id).data);
    db.prepare("UPDATE docs SET data = ? WHERE col = 'projects' AND id = ?").run(JSON.stringify({ ...p, ...change }), id);
  });
  // Simulated until half past, then live. A reading from the very moment of the switch could be either.
  edit({ sim: { enabled: false }, sourceLog: [[hour + HOUR / 2, false]] });
  withDb((db) => {
    db.exec('DELETE FROM samples; DELETE FROM hourly');
    const add = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
    for (const [ts, v] of [[hour, 90], [hour + HOUR / 2, 50], [hour + HOUR / 2 + 1000, 2], [thisHour - 3 * HOUR, 4]]) add.run(id, key, ts, v);
  });
  await start();
  await until((r) => r.length === 3);
  const shown = async () => (await summary(`channel=${key}&days=1&by=hour`)).map((p) => p.slice(0, 4));
  const file = async (what) => (await (await get(`${P()}/export?what=${what}&days=1&tz=UTC`)).text()).trimEnd().split('\r\n').length - 1;
  assert.deepEqual(await shown(), [[hour, 2, 2, 2], [hour + HOUR, 4, 4, 4]]);
  assert.deepEqual([await file('hourly'), await file('readings')], [2, 2]);
  // Whether there are older ones than those shown: the simulated one of a quarter of an hour before does not count.
  const older = async (from) => (await (await get(`${P()}/history?channel=${key}&minutes=${Math.round((Date.now() - from) / 60_000)}`)).json()).older;
  assert.deepEqual([await older(thisHour), await older(hour + HOUR / 4)], [true, false]);
  assert.equal((await (await get(`${P()}/summary?channel=${key}&days=1&by=hour`)).json()).older, false);
  await stop();
  edit({ sourceLog: [[hour + HOUR / 2, false], [thisHour - 2 * HOUR, true]], sim: { enabled: true }, channels: old.project.channels.map((c) => ({ ...c, sim: undefined })) });
  await start();
  assert.deepEqual((await shown())[0], [hour, 90, 90, 90]);
  assert.match((await get(`${P()}/export?what=daily&tz=UTC`)).headers.get('content-disposition'), /-daily-simulated-/);
  assert.ok((await shown()).every((p) => p[0] !== hour + HOUR), 'no live reading among the simulated ones');
  // An hour that is not summed up yet counts by its single readings, and a finished one only if it is of the source in use.
  const only = (table, ...row) => withDb((db) => { db.exec('DELETE FROM samples; DELETE FROM hourly'); db.prepare(`INSERT INTO ${table} VALUES (${row.map(() => '?').join()})`).run(...row); });
  only('samples', id, key, Date.now() - 5 * 60_000, 3);
  assert.deepEqual([await older(Date.now() - 2 * 60_000), await older(Date.now() - 10 * 60_000)], [true, false]);
  for (const [simulated, expected] of [[0, false], [1, true]]) {
    only('hourly', id, key, simulated, thisHour - 3 * HOUR, 60, HOUR, 5, 4, 6);
    assert.equal(await older(thisHour - HOUR), expected);
  }
});

test('a chart keeps short peaks, gets a fair average, and finer readings when zoomed in', async () => {
  const from = thisHour - 5 * DAY, one = 60_000, id = old.project.id;
  await stop();
  withDb((db) => {
    const p = JSON.parse(db.prepare("SELECT data FROM docs WHERE col = 'projects' AND id = ?").get(id).data);
    db.exec('DELETE FROM samples; DELETE FROM hourly');
    const add = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
    db.exec('BEGIN');
    // 4000 readings of 10 with one of 90 and one of 1 among them.
    for (let i = 0; i < 4000; i++) add.run(id, key, from + i * one, i === 1234 ? 90 : i === 2345 ? 1 : 10);
    db.exec('COMMIT');
    db.prepare("UPDATE docs SET data = ? WHERE col = 'projects' AND id = ?").run(JSON.stringify({ ...p, settings: { ...p.settings, retentionDays: 30 }, sourceLog: [[from - DAY, !!p.sim?.enabled]] }), id);
  });
  await start();
  const ask = async (query) => { const r = await get(`${P()}/history?channel=${key}&${query}`); return { status: r.status, ...(await r.json()) }; };
  const all = await ask(`minutes=${30 * 1440}`), of = (r, t) => r.points.find((q) => q[0] === t)?.[1];
  const mine = all.points.filter((q) => q[0] < from + 4000 * one);
  assert.ok(all.points.length <= 600, `${all.points.length} points`);
  assert.deepEqual([of(all, from + 1234 * one), of(all, from + 2345 * one)], [90, 1]);
  assert.equal(mine[0][0], from, 'the first reading stays');
  assert.deepEqual(all.points, [...all.points].sort((a, b) => a[0] - b[0]));
  const means = all.means.filter((q) => q[0] < from + 4000 * one), n = means.reduce((sum, q) => sum + q[2], 0);
  assert.equal(n, 4000, 'every reading counts once');
  assert.ok(Math.abs(means.reduce((sum, q) => sum + q[1] * q[2], 0) / n - (3998 * 10 + 91) / 4000) < 1e-9);
  const near = await ask(`from=${from + 1200 * one}&to=${from + 1300 * one}`);
  assert.equal(near.points.length, 101, 'every reading of a short time');
  assert.equal(near.means, undefined);
  for (const q of ['from=5', 'from=9&to=5', 'from=a&to=b', `from=0&to=${Date.now()}`, 'from=-5&to=5', 'from=1.5&to=5']) assert.equal((await ask(q)).status, 400, q);
  await until((r) => r.some((x) => x.hour === from + 5 * HOUR));
  const hours = await (await get(`${P()}/summary?channel=${key}&days=365&by=day&from=${from + HOUR}&to=${from + 4 * HOUR}`)).json();
  assert.equal(hours.by, 'hour');
  assert.equal(hours.first, from + HOUR);
  assert.deepEqual(hours.points.map((q) => q[0]), [1, 2, 3, 4].map((i) => from + i * HOUR));
  assert.equal((await get(`${P()}/summary?channel=${key}&from=0&to=${70 * DAY}`)).status, 400);
});

test('deleting a project deletes its summaries', () => {
  assert.ok(stored().length);
  withDb((db) => db.prepare("DELETE FROM docs WHERE col = 'projects' AND id = ?").run(old.project.id));
  assert.equal(stored().length, 0);
});
