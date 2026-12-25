// SPDX-License-Identifier: AGPL-3.0-or-later
// An update that is undone brings the database from before it back. The outputs did run meanwhile, so that counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { keepStops } from '../server/automation-restore.js';
import { forgetLastUsed } from '../server/older-copy.js';
import { newState, step } from '../server/limits.js';
import { migrate } from '../server/migrations.js';
import { Hub, removeDir, tempDir } from './support/hub.js';

test('the running time of a trial still counts when the update is undone', async (t) => {
  for (const clean of [false, true]) {
    const { hub, owner } = await Hub.claimed(t);
    const { id } = await owner.project(), url = `/api/projects/${id}/automation`, file = path.join(hub.dataDir, 'enriched-gravity.db');
    const command = () => owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: 1, source: 'simulation' });
    const today = async () => (await owner.call('GET', url)).data.outputs.refill.todayMs / 1000;
    await owner.stepUp();
    const { doc, base } = (await owner.call('GET', url)).data;
    assert.equal((await owner.call('PUT', url, { base, doc: { ...doc, timeZone: hub.noonZone(), limits: { refill: { maxDailySec: 120 } } } })).status, 200);
    await command();
    await hub.live(5);
    assert.equal(await hub.stopCleanly(), 0);
    const before = path.join(hub.dataDir, 'before.db'), tried = path.join(hub.dataDir, 'tried.db');
    fs.copyFileSync(file, before);
    await hub.boot();
    await command();
    await hub.live(100);
    if (clean) await hub.stopCleanly();
    else await hub.stop('SIGKILL');
    // Folded in, so that one file is all of it.
    const all = new DatabaseSync(file);
    all.exec('PRAGMA journal_mode = DELETE');
    all.close();
    fs.renameSync(file, tried);
    const db = new DatabaseSync(before);
    keepStops(() => new DatabaseSync(tried, { readOnly: true }), db);
    db.close();
    forgetLastUsed(hub.dataDir); // as the installer does
    fs.renameSync(before, file);
    await hub.boot();
    await hub.live(1);
    const sec = await today();
    assert.ok(sec >= (clean ? 104 : 105) && sec <= 120, `${clean}: ${sec}`);
    await command();
    await hub.live(20);
    const end = await today();
    assert.ok(end >= 120 && end <= 122, `the limit for the day holds: ${end}`);
  }
});

const CHANNELS = [{ key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean', min: 0, max: 1 }];
const out = (more) => ({ sent: null, sentAge: 0, running: false, on: 0, run: 0, off: null, date: '2026-05-04', daily: 0, by: null, ending: false, ...more });
/** What is left of `was` after a trial that ended with `now`. Both are { sim, closed, outs, parked, channels }. */
function undo(t, was, now, { odd = false } = {}) {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const [back, tried] = [was, now].map(({ sim = true, channels = CHANNELS, ...state }, i) => {
    const db = new DatabaseSync(path.join(dir, `${i}.db`));
    migrate(db, { backupDir: dir });
    db.prepare("INSERT INTO docs (col, id, data) VALUES ('projects', 'p', ?)").run(JSON.stringify({ id: 'p', sim: { enabled: sim }, channels }));
    db.prepare("INSERT INTO automation (project, doc, state, enabled, stop, set_print, revision) VALUES ('p', ?, ?, NULL, 0, '', 0)").run('{"version":1,"timeZone":"UTC","sensors":{},"limits":{},"programs":[]}', JSON.stringify({ ...newState(), ...state }));
    return db;
  });
  tried.close();
  t.after(() => back.isOpen && back.close());
  const once = () => {
    const said = keepStops(() => new DatabaseSync(path.join(dir, '1.db'), { readOnly: true }), back);
    return [said, back.prepare('SELECT state, stop FROM automation').get()];
  };
  const first = once();
  assert.deepEqual(once(), first, 'doing it again changes nothing');
  back.close();
  if (!odd) assert.equal(first[0], null);
  return JSON.parse(first[1].state);
}

test('the larger running times hold, for each output and day', (t) => {
  const pump = (was, now) => undo(t, { closed: true, outs: { pump: out(was) } }, { closed: true, outs: { pump: out(now) } }).outs.pump;
  const pick = ({ run, daily, date, off }) => ({ run, daily, date, off });
  const day = '2026-05-04', next = '2026-05-05';
  assert.deepEqual(pick(pump({ run: 5, daily: 9000, off: 3000 }, { run: 700, daily: 8000, off: 10 })), { run: 700, daily: 9000, date: day, off: 10 }, 'a break that was cut short is not a full one');
  assert.deepEqual(pick(pump({ run: 900, daily: 9000, off: 5 }, { run: 0, daily: 9000, off: 90_000 })), { run: 900, daily: 9000, date: day, off: 5 });
  assert.deepEqual(pick(pump({ daily: 9000, off: null }, { daily: 40, run: 40, date: next, off: 7 })), { run: 40, daily: 40, date: next, off: 7 }, 'a new day began meanwhile');
  assert.deepEqual(pick(pump({ daily: 9000, date: next, off: 5 }, { daily: 99_000, run: 1, date: day, off: null })), { run: 1, daily: 9000, date: next, off: 0 }, 'nor does an earlier day count');
  assert.deepEqual(pick(pump({ run: 5, daily: 5, off: 1 }, { run: 'x', daily: null, date: 7, off: -1 })), { run: 5, daily: 5, date: day, off: 1 }, 'what is not a time changes nothing');
  // Only the tried version has run it.
  const added = undo(t, { closed: true, outs: {} }, { closed: true, outs: { pump: out({ run: 70, daily: 80, off: 2, by: 'manual', sent: 1 }), other: out({ run: 1 }) } });
  assert.deepEqual([pick(added.outs.pump), added.outs.pump.sent, added.outs.pump.by, added.outs.other], [{ run: 70, daily: 80, date: day, off: 2 }, null, null, undefined]);
  // In Simulation the times of real hardware are parked. Neither may mix with the other.
  const moved = undo(t, { closed: true, sim: true, outs: { pump: out({ run: 1 }) }, parked: { pump: out({ run: 2 }) } }, { closed: true, sim: false, outs: { pump: out({ run: 30 }) }, parked: { pump: out({ run: 40 }) } });
  assert.deepEqual([moved.outs.pump.run, moved.parked.pump.run], [40, 30]);
  const crashed = undo(t, { closed: true, sim: true, outs: {} }, { sim: false, outs: { pump: out({ run: 60_000, daily: 70_000, running: true, off: 0, sent: 1 }) } }).parked.pump;
  assert.deepEqual([crashed.run, crashed.daily, crashed.running, crashed.sent], [70_000, 80_000, false, null]);
  // The date went back during the trial: the time still belongs to the day before that.
  const wrong = undo(t, { closed: true, outs: { pump: out({ run: 1, daily: 5000 }) } }, { closed: true, outs: { pump: out({ run: 1, daily: 9000, date: '2024-01-01', back: out().date }) } }).outs.pump;
  assert.deepEqual([wrong.daily, wrong.date, wrong.back], [9000, out().date, undefined]);
  // An honest new day during the trial, although the date had been far ahead before.
  const ahead = undo(t, { closed: true, outs: { pump: out({ run: 1, daily: 5000, back: '2028-01-01' }) } }, { closed: true, outs: { pump: out({ run: 1, daily: 3000, date: '2026-05-05' }) } }).outs.pump;
  assert.deepEqual([ahead.daily, ahead.date, ahead.back], [3000, '2026-05-05', undefined]);
  // Whatever stands there, the update can be undone.
  for (const odd of [5, null, 'x', [], {}, { run: null, date: 5 }]) for (const swap of [false, true]) {
    const a = { closed: true, outs: { pump: odd } }, b = { closed: true, outs: { pump: out({ run: 5, daily: 6 }) } };
    undo(t, swap ? b : a, swap ? a : b, { odd: true });
  }
});

test('a trial that did not stop cleanly is not taken for one that did', (t) => {
  const was = { closed: true, outs: { pump: out({ run: 5, daily: 5, off: 9 }) } };
  const running = undo(t, was, { outs: { pump: out({ run: 60, daily: 60, running: true, off: 0 }) } });
  assert.deepEqual([running.closed, running.outs.pump.running, running.outs.pump.run], [undefined, true, 60], 'the hub then adds what can be missing');
  assert.equal(undo(t, was, { outs: {} }).closed, undefined);
  // Without a report, a limit goes on counting instead of taking the silence for a break.
  const pump = undo(t, was, { outs: { pump: out({ run: 600_000, daily: 600_000, running: true, off: 0, sent: 1, sentAge: 600_000 }) } });
  const doc = { version: 1, timeZone: 'UTC', sensors: {}, limits: { pump: { maxOnSec: 900 } }, programs: [] };
  for (let i = 0; i < 65; i++) step(doc, CHANNELS, pump, { elapsed: 1000, at: { date: '2026-05-04', weekday: 1, sec: 50_000 + i }, readings: {} });
  assert.equal(pump.outs.pump.run, 665_000);
  assert.equal(undo(t, was, { closed: true, outs: {} }).closed, true);
  assert.equal(undo(t, { outs: {} }, { closed: true, outs: {} }).closed, undefined);
});
