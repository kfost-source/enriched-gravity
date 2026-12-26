// SPDX-License-Identifier: AGPL-3.0-or-later
// Dosing in a running hub: a pretend tank, with the limits, the emergency stop and people in between.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { carryDosing, keepDosed, pauseDosing } from '../server/dosing-restore.js';
import { newDosing } from '../server/dosing.js';
import { migrate } from '../server/migrations.js';
import { confirmRestore, createBackup, prepareRestore } from '../server/backup.js';
import { Hub, DAY, HOUR, MINUTE, removeDir, tempDir, atEnd } from './support/hub.js';
import { openDatabase } from '../tools/lib/database.js';

const sensor = (key, max, base) => ({ key, label: key, kind: 'sensor', type: 'number', unit: '', min: 0, max, sim: { model: 'constant', value: base } });
const output = (key, initial = 0) => ({ key, label: key, kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1, initial });
const CHANNELS = [sensor('ph', 14, 7.2), sensor('ec', 10, 1.5), sensor('level', 100, 80), output('mixer', 1), output('acid'), output('base'), output('feed_a'), output('feed_b'), output('light')];
const pump = (out, doseMl, dailyMl, mlPerSec = 0.5) => ({ output: out, mlPerSec, doseMl, dailyMl });
const held = (sec, daily) => ({ safe: 0, maxOnSec: sec, restSec: 60, maxDailySec: daily, interlocks: [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 30, clear: 35 }] });
const LIMITS = { acid: held(25, 130), base: held(25, 130), feed_a: held(40, 420), feed_b: held(40, 420) };
const STAGES = [{ id: 'one', name: 'One', days: 100, targets: { ph: [5.5, 6.5], ec: [1.2, 1.8] } }];

async function setUp(t, { on = true, env } = {}) {
  const { hub, owner } = await Hub.claimed(t, env);
  const { id } = await owner.project(), P = `/api/projects/${id}`;
  const ok = (r) => (assert.equal(r.status, 200, JSON.stringify(r.data)), r.data);
  ok(await owner.call('PUT', `${P}/design`, { scene: { objects: [] }, channels: CHANNELS }));
  const { batch } = ok(await owner.call('POST', `${P}/batches`, { plant: 'basil', stages: STAGES }));
  const plan = {
    version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: batch.id, litres: 100,
    acid: pump('acid', 5, 60), base: pump('base', 5, 60), feeds: [pump('feed_a', 20, 400, 1), pump('feed_b', 20, 400, 1)],
    mixSec: 120, steadySec: 30, oppositeSec: 14_400, maxDoses: 10, calibrateDays: 30,
  };
  const get = async () => ok(await owner.call('GET', `${P}/dosing`));
  const post = (what, body = {}) => owner.call('POST', `${P}/dosing/${what}`, body);
  const automation = async (patch) => {
    const { doc, base } = ok(await owner.call('GET', `${P}/automation`));
    return owner.call('PUT', `${P}/automation`, { base, doc: { ...doc, ...patch } });
  };
  const put = async (next) => owner.call('PUT', `${P}/dosing`, { base: (await get()).base, plan: next });
  const command = (channel, value) => owner.call('POST', `${P}/commands`, { channel, value, source: 'simulation' });
  const value = async (key) => ok(await owner.call('GET', P)).project.values[key]?.v;
  /** Let time pass until something is true. */
  const until = async (check, what) => {
    for (let i = 0; i < 400; i++) {
      const d = await get();
      if (await check(d)) return d;
      await hub.live(d.status?.phase === 'mixing' ? 10 : 1);
    }
    return assert.fail(`did not happen: ${what}: ${JSON.stringify(await get())}`);
  };
  const phase = (name) => until((d) => d.status?.phase === name, name);
  await owner.stepUp();
  ok(await automation({ limits: LIMITS }));
  if (on) {
    ok(await put(plan));
    for (const probe of ['ph', 'ec']) ok(await post('calibrations', { probe, note: 'two solutions' }));
    ok(await post('preview'));
    await owner.stepUp();
    ok(await post('on'));
  }
  return { hub, owner, id, P, plan, ok, get, post, put, automation, command, value, until, phase };
}

test('a plan needs its limits, a preview and a code, and then doses into the pretend tank', async (t) => {
  const { hub, owner, plan, P, ok, get, post, put, automation, value, until, phase } = await setUp(t, { on: false });
  assert.equal((await get()).plan, null);
  assert.equal((await post('on')).data.error, 'no_plan');
  ok(await automation({ limits: { ...LIMITS, acid: { safe: 0 } } }));
  assert.match((await put(plan)).data.message, /longest run from 22 to 45 s/);
  ok(await automation({ limits: LIMITS }));
  assert.equal((await put({ ...plan, surprise: 1 })).status, 400);
  await hub.advance(HOUR);
  assert.equal((await put(plan)).data.error, 'step_up_required');
  await owner.stepUp();
  ok(await put(plan));
  assert.equal((await owner.call('PUT', `${P}/dosing`, { base: 'old', plan })).data.error, 'dosing_changed');
  assert.equal((await post('on')).data.error, 'preview_first');
  const { preview } = ok(await post('preview'));
  assert.ok(preview.given.acid > 0 && preview.given.acid <= 60, JSON.stringify(preview.given));
  assert.equal(await value('acid') || 0, 0, 'a preview moves nothing');
  await owner.stepUp();
  ok(await post('on'));
  await until((d) => /calibrated/.test(d.status?.text), 'it waits for a calibration');
  for (const probe of ['ph', 'ec']) ok(await post('calibrations', { probe, note: 'two solutions' }));
  assert.equal((await post('calibrations', { probe: 'ph', note: 'x', ts: Date.now() + 2 * DAY })).status, 400);

  await phase('dosing');
  assert.equal(await value('acid'), 1);
  assert.equal((await put({ ...plan, litres: 90 })).data.error, 'dose_running');
  const d = await until((x) => x.log.some((e) => e.type === 'dose'), 'the dose is over');
  assert.equal(await value('acid'), 0);
  const dose = d.log.find((e) => e.type === 'dose');
  assert.deepEqual([dose.output, dose.how], ['acid', 'complete']);
  assert.ok(dose.ml >= 5 && dose.ml <= 12 && d.used.acid.ml >= dose.ml - 0.1, JSON.stringify([dose, d.used]));
});

test('a wait that only the owner can end is a quiet alert after a day', async (t) => {
  const { hub, owner, plan, P, ok, post, put, command } = await setUp(t, { on: false });
  ok(await put(plan));
  ok(await post('preview'));
  await owner.stepUp();
  ok(await post('on'));
  const waits = async () => ok(await owner.call('GET', '/api/alerts')).open.filter((a) => a.kind === 'wait');
  const hours = async (n) => {
    for (let h = 0; h < n; h++) await hub.advance(HOUR);
    await owner.signIn(await hub.code()); // the old session is over
    await owner.refresh();
  };
  await hub.live(5);
  await hours(23);
  await hub.live(5);
  assert.deepEqual(await waits(), []);
  await hub.restart(); // what was counted is kept
  await hub.live(5);
  await hub.advance(HOUR);
  for (let i = 0; i < 20 && !(await waits()).length; i++) await hub.live(2);
  const [a, more] = await waits();
  assert.deepEqual([a.subject, more.subject].sort(), ['calibration-ec', 'calibration-ph']);
  assert.match(a.detail, /^The (pH|EC) probe has not been calibrated\./);
  ok(await owner.call('POST', `${P}/stop`));
  await hub.live(3);
  await owner.stepUp();
  ok(await owner.call('POST', `${P}/stop/release`));
  await hub.live(3);
  assert.deepEqual(await waits(), [], 'the stop switched dosing off');
  ok(await post('preview'));
  ok(await post('on'));
  await hub.live(3);
  ok(await command('mixer', 1));
  await hub.live(5);
  await hours(25);
  for (let i = 0; i < 20 && !(await waits()).length; i++) await hub.live(2);
  assert.equal((await waits()).length, 2);
  for (const probe of ['ph', 'ec']) ok(await post('calibrations', { probe, note: 'two solutions' }));
  await hub.live(5);
  assert.deepEqual(await waits(), []);
});

test('the emergency stop, a person and a limit end a dose at once', async (t) => {
  const { hub, owner, P, ok, get, post, command, value, until, phase } = await setUp(t);
  const at = (d) => d.log.find((e) => e.type === 'dose');
  await phase('dosing');
  ok(await command('acid', 0));
  assert.equal(await value('acid'), 0);
  let d = await until(at, 'written down');
  assert.match(at(d).how, /by hand/);
  assert.ok(d.enabled && at(d).ml < 12);
  // The owner's "off" holds, and is not taken back by a change on the Automation page.
  const a = ok(await owner.call('POST', `${P}/automation/off`));
  assert.ok(a.outputs.acid.automatic && a.outputs.acid.manualLeftMs > 0);
  ok(await owner.call('POST', `${P}/automation/manual`, { channel: 'acid' }));

  await phase('dosing');
  ok(await command('mixer', 0));
  await hub.live(1);
  assert.equal(await value('acid'), 0, 'still water');
  await until((x) => x.status.phase !== 'dosing' && x.status.phase !== 'ending', 'over');
  ok(await command('mixer', 1));

  await phase('dosing');
  ok(await owner.call('POST', `${P}/stop`));
  assert.equal(await value('acid'), 0);
  d = await get();
  assert.deepEqual([d.enabled, d.offReason], [false, 'The emergency stop was pressed.']);
  assert.equal((await post('on')).data.error, 'stopped');
  assert.equal((await command('acid', 1)).data.error, 'output_blocked');
  ok(await owner.call('POST', `${P}/stop/release`));
  d = await until((x) => x.log.filter((e) => e.type === 'dose').length === 3, 'the third dose is written down');
  assert.equal(at(d).how, 'emergency stop');
  assert.equal(d.enabled, false, 'it does not go on by itself');
  assert.equal(await value('acid'), 0);
});

test('a dose is on the disk before its pump runs, and an "off" waits for nothing', async (t) => {
  const dir = tempDir(), file = path.join(dir, 'commits');
  atEnd(t, () => removeDir(dir)); // after the hub, which writes into it, has stopped
  fs.writeFileSync(file, '');
  const { hub, owner, P, ok, post, command, phase, until } = await setUp(t, { env: { TEST_COMMITS: file } });
  /** The changes saved during `act`, one text for each commit. */
  const read = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const during = async (act) => {
    const before = read().length;
    await act();
    return read().slice(before).map(({ waits, changes }) => ({ waits, text: changes.map((c) => `${c.sql} ${JSON.stringify(c.values)}`).join('\n') }));
  };
  /** The hub saves that a pump runs at its next look, a moment after the start. Without waiting for that, it could look like a part of the "off". */
  const startSaved = () => until(() => {
    const all = read().flatMap((c) => c.changes), from = all.findLastIndex((c) => /INTO samples/.test(c.sql) && c.values[1] === 'acid' && c.values[3] === 1);
    return from >= 0 && all.slice(from).some((c) => /UPDATE automation SET state/.test(c.sql) && JSON.parse(c.values[0]).outs.acid.running);
  }, 'the start is saved');
  // In Simulation an output takes a command at once, and its new reading is the first thing written.
  const told = (list, v) => list.findIndex((c) => new RegExp(`INTO samples .*"acid",\\d+,${v}\\]`, 's').test(c.text));
  const saved = (list, what) => list.findIndex((c) => c.waits && what.test(c.text));
  const start = await during(() => phase('dosing')), on = told(start, 1);
  const first = saved(start, /INTO dosing .*\\"phase\\":\\"dosing\\"/s);
  assert.ok(first >= 0 && first < on, `${first} ${on}`);

  const ends = {
    'over by itself': [() => until((d) => d.log.some((e) => e.type === 'dose'), 'over'), /INTO dosing_log .*"dose"/s],
    'by hand': [async () => ok(await command('acid', 0)), null],
    off: [async () => ok(await post('off')), /INTO audit .*"dosing_off"/s],
    stop: [async () => ok(await owner.call('POST', `${P}/stop`)), /INTO audit .*"dosing_off"/s],
  };
  for (const [how, [act, what]] of Object.entries(ends)) {
    await startSaved();
    const list = await during(act), off = told(list, 0), wait = list.findIndex((c) => c.waits);
    assert.ok(off >= 0 && (how === 'over by itself' || wait < 0 || off < wait), `${how}: ${JSON.stringify(list)}`);
    if (what) assert.ok(saved(list, what) > off, `${how}: saved before the answer: ${JSON.stringify(list)}`);
    if (how === 'stop') break;
    if (how === 'by hand') ok(await owner.call('POST', `${P}/automation/manual`, { channel: 'acid' }));
    await hub.live(1);
    if (how === 'off') {
      await owner.stepUp();
      ok(await post('on'));
    }
    await phase('dosing');
  }
});

test('a run by hand is on the disk before the pump runs, also when the log cannot be saved', async (t) => {
  const { hub, owner, ok, get, command } = await setUp(t);
  for (const log of [true, false]) {
    await hub.live(75);
    const { ml } = (await get()).used.base;
    if (!log) {
      const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
      db.exec("CREATE TRIGGER no_log BEFORE INSERT ON dosing_log BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
      db.close();
    }
    ok(await command('base', 1));
    await hub.cutOff();
    assert.ok((await get()).used.base.ml >= Math.min(60, ml + 25), JSON.stringify([ml, (await get()).used]));
  }
});

test('doses in several projects begin after every "off", with one wait for the disk', async (t) => {
  const dir = tempDir(), file = path.join(dir, 'commits');
  atEnd(t, () => removeDir(dir)); // after the hub, which writes into it, has stopped
  fs.writeFileSync(file, '');
  const { hub, owner, id, plan, ok, phase } = await setUp(t, { on: false, env: { TEST_COMMITS: file } });
  const ids = [id];
  for (let i = 0; i < 2; i++) ids.push((await owner.project()).id);
  await owner.stepUp();
  for (const x of ids) {
    const P = `/api/projects/${x}`;
    ok(await owner.call('PUT', `${P}/design`, { scene: { objects: [] }, channels: CHANNELS }));
    const { batch } = ok(await owner.call('POST', `${P}/batches`, { plant: 'basil', stages: STAGES })), a = ok(await owner.call('GET', `${P}/automation`));
    ok(await owner.call('PUT', `${P}/automation`, { base: a.base, doc: { ...a.doc, limits: LIMITS } }));
    ok(await owner.call('PUT', `${P}/dosing`, { base: ok(await owner.call('GET', `${P}/dosing`)).base, plan: { ...plan, batch: batch.id } }));
    for (const probe of ['ph', 'ec']) ok(await owner.call('POST', `${P}/dosing/calibrations`, { probe, note: 'two solutions' }));
    ok(await owner.call('POST', `${P}/dosing/preview`, {}));
  }
  await owner.stepUp();
  for (const x of ids) ok(await owner.call('POST', `/api/projects/${x}/dosing/on`, {}));
  await hub.restart(); // now all of them go on in the same second
  await phase('dosing');
  await hub.live(1);
  const list = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map(({ waits, changes }) => ({ waits, text: changes.map((c) => `${c.sql} ${JSON.stringify(c.values)}`).join('\n') }));
  const starts = list.filter((c) => c.waits && /INTO dosing .*\\"phase\\":\\"dosing\\"/s.test(c.text));
  assert.ok(ids.every((x) => starts[0].text.includes(x)), `one wait for all: ${starts.length}`);
  const first = list.indexOf(starts[0]), on = list.map((c, i) => (/INTO samples .*"acid",\d+,1\]/s.test(c.text) ? i : -1)).filter((i) => i >= 0);
  assert.ok(on.length >= 3 && on.every((i) => i > first));
});

test('before a run by hand goes over the amount for 24 hours, the owner is asked', async (t) => {
  const { hub, owner, P, plan, ok, get, put, automation, command, value } = await setUp(t, { on: false });
  ok(await automation({ limits: { ...LIMITS, acid: held(25, 50) } }));
  ok(await put({ ...plan, acid: pump('acid', 5, 20) }));
  const clock = async () => ok(await owner.call('GET', P)).clock;
  const send = (more) => owner.call('POST', `${P}/commands`, { channel: 'acid', value: 1, source: 'simulation', ...more });
  await hub.live(70); // until the sensors count as steady
  ok(await send()); // 12.5 mL at most
  await hub.live(20);
  ok(await command('acid', 0));
  await hub.live(70);
  const asked = await send();
  assert.deepEqual([asked.status, asked.data.error], [409, 'over_day_amount']);
  assert.match(asked.data.message, /acid gave 1\d(\.\d)? of at most 20 mL in the last 24 hours. This run can add up to 12.5 mL/);
  assert.equal((await send({ overDay: 'yes' })).data.error, 'over_day_amount');
  let first = await clock();
  assert.equal(await value('acid'), 0, 'nothing ran before the answer');
  await hub.live(1);
  ok(await command('acid', 0)); // "off" is never asked about
  assert.equal((await send({ overDay: first })).data.error, 'overtaken', 'the "off" came later than the press that was asked about');
  assert.equal(await value('acid'), 0);
  await hub.live(1);
  assert.equal((await send({ pressed: first })).data.error, 'overtaken', 'an old press gets no question');
  first = await clock();
  ok(await send({ pressed: first, overDay: first }));
  await hub.live(40);
  assert.equal(await value('acid'), 0, 'the longest run still holds');
  assert.ok((await get()).used.acid.ml > 20);
  ok(await owner.call('POST', `${P}/commands`, { channel: 'light', value: 1, source: 'simulation' }));
});

test('a restart during a dose stops dosing until the owner continues, and the most is counted', async (t) => {
  const { hub, owner, ok, get, post, value, until, phase } = await setUp(t);
  await phase('dosing');
  await hub.restart();
  const d = await until((x) => x.status?.phase === 'stopped', 'stopped');
  assert.match(d.status.text, /restarted/);
  assert.ok(d.used.acid.ml >= 12.5, JSON.stringify(d.used));
  assert.equal(await value('acid'), 0);
  await hub.live(3); // the limits see that it is off: a jump before that would count as an hour of running
  await hub.advance(HOUR);
  assert.equal((await post('continue')).data.error, 'step_up_required');
  await owner.stepUp();
  assert.equal((await post('continue', { stopId: 'another one' })).data.error, 'other_stop');
  assert.ok(!d.log.some((e) => e.type === 'by_hand'), 'nobody ran it by hand');
  ok(await post('continue', { stopId: d.stopId }));
  assert.equal((await post('continue', { stopId: d.stopId })).data.error, 'not_stopped');
  assert.notEqual((await get()).status.phase, 'stopped');
  assert.ok((await get()).used.acid.ml >= 12.5);
  // The same thing again is another stop, which the old answer does not end.
  await phase('dosing');
  await hub.restart();
  const again = await until((x) => x.status?.phase === 'stopped', 'stopped');
  assert.equal(again.stopped, d.stopped);
  await owner.stepUp();
  assert.equal((await post('continue', { stopId: d.stopId })).data.error, 'other_stop');
});

test('dosing is switched off when something it needs changes, and its pumps have no schedule or rule', async (t) => {
  const { owner, id, ok, get, post, put, automation, value, phase } = await setUp(t);
  const program = { id: 'x', name: 'Mine', on: true, output: 'acid', value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00' };
  assert.match((await automation({ programs: [program] })).data.message, /dosing pump/);
  ok(await automation({ programs: [{ ...program, output: 'light' }] }));
  assert.equal((await get()).enabled, true, 'another output does not matter');

  await phase('dosing');
  const { acid, ...rest } = LIMITS;
  ok(await automation({ limits: rest }));
  let d = await get();
  assert.equal(d.enabled, false);
  assert.match(d.offReason, /acid/);
  assert.equal(await value('acid'), 0);
  ok(await automation({ limits: LIMITS }));
  ok(await post('preview'));
  await owner.stepUp();
  ok(await post('on'));

  // Live hardware is never dosed.
  ok(await owner.call('PATCH', `/api/projects/${id}`, { sim: false }));
  d = await get();
  assert.equal(d.enabled, false);
  await owner.stepUp();
  assert.equal((await post('on')).data.error, 'simulation_only');
  // Without a plan the pumps are ordinary outputs again.
  ok(await put(null));
  assert.equal((await get()).plan, null);
});

test('an AI connection reads everything and runs nothing', async (t) => {
  const { hub, owner, id, P, ok, get, phase } = await setUp(t);
  ok(await owner.call('PATCH', P, { aiControl: true }));
  const { token } = await owner.token(['read', 'design', 'control']);
  const ai = (name, args) => hub.tool(token, name, { project_id: id, ...args });
  const send = (channel, value) => ai('send_command', { channel, value, source: 'simulation' });
  const seen = await ai('get_dosing');
  assert.match(JSON.stringify(seen), /dailyMl/);
  assert.match(JSON.stringify(await send('acid', 1)), /dosing_pump/);
  assert.match(JSON.stringify(await send('light', 1)), /acked/);
  await phase('dosing');
  assert.match(JSON.stringify(await send('acid', 0)), /acked/, 'off is always possible');
  await hub.json('POST', `${P}/dosing/on`, {}, { Authorization: `Bearer ${token}` }).then((r) => assert.notEqual(r.status, 200));
  assert.equal((await get()).enabled, true);
});

test('a computer that sleeps during a dose stops dosing, and the most is counted', async (t) => {
  const { hub, ok, get, post, until, phase } = await setUp(t);
  await phase('dosing');
  await hub.advance(10 * MINUTE); // the computer slept
  const d = await until((x) => x.status?.phase === 'stopped', 'stopped');
  assert.match(d.status.text, /was not running/);
  assert.ok(d.used.acid.ml >= 12.5);
  ok(await post('off'));
  assert.equal((await get()).offReason, 'You switched it off.');
});

/** The saved state of dosing, as a hub that starts now would find it. */
const savedState = (hub, id) => {
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true });
  try {
    return JSON.parse(db.prepare('SELECT state FROM dosing WHERE project = ?').get(id).state);
  } finally {
    db.close();
  }
};
const total = (state, role) => state.used.filter((e) => e.role === role).reduce((ml, e) => ml + e.ml, 0);

test('a sleep of the computer during a dose ends dosing, also where the stopwatch stands still meanwhile', async (t) => {
  const { hub, until, phase } = await setUp(t);
  await phase('dosing');
  await hub.sleep(10 * MINUTE);
  await hub.live(1);
  const d = await until((x) => x.status?.phase === 'stopped', 'stopped');
  assert.match(d.status.text, /was not running/);
  assert.equal(d.log.find((e) => e.type === 'dose').ml, 25, 'the most that the limits allow');
  // Until the "off" shows in the report, the hub goes on counting. How long that is depends on when it noticed the sleep.
  assert.ok(d.used.acid.ml >= 25 && d.used.acid.ml < 27, `${d.used.acid.ml} mL`);
});

test('a dose that a power cut ends counts as given in full, at whatever second it comes', async (t) => {
  const { hub, owner, id, post, value, until, phase } = await setUp(t);
  let before = 0;
  for (const seconds of [0, 4, 9]) { // just begun, under way, nearly over
    await phase('dosing');
    if (seconds) await hub.live(seconds);
    const left = savedState(hub, id);
    assert.ok(left.dose, 'it was written down before the pump was told');
    await hub.cutOff();
    const d = await until((x) => x.status?.phase === 'stopped', 'stopped');
    assert.match(d.status.text, /restarted/);
    assert.equal(await value('acid'), 0);
    const line = d.log.find((e) => e.type === 'dose');
    assert.deepEqual([line.how, line.most, line.ml], ['stopped', true, 25], `after ${seconds} s`);
    const now = total(savedState(hub, id), 'acid');
    assert.ok(now >= before + 25, `${before} and then ${now}`);
    before = now;
    if (before + 5 > 60) break;
    await hub.live(3);
    await hub.advance(MINUTE); // the break that the limits ask for
    await owner.stepUp();
    assert.equal((await post('continue', { stopId: d.stopId })).status, 200);
  }
  assert.ok(before >= 50);
});

test('a power cut that also changes the date frees nothing and starts nothing', async (t) => {
  for (const jump of [-400 * DAY, -HOUR, 2 * DAY, 400 * DAY]) {
    const { hub, owner, id, phase, until, value } = await setUp(t), what = `the date moved by ${jump / DAY} days`;
    await phase('dosing');
    await hub.live(4);
    await hub.cutOff(jump);
    await hub.live(2);
    let saved = savedState(hub, id);
    assert.deepEqual([saved.phase, total(saved, 'acid')], ['stopped', 25], what);
    // The date may have ended the sign-in. An authenticator code would not fit either.
    if ((await owner.call('GET', '/api/state')).data.authenticated !== true) assert.equal((await owner.signIn(hub.recovery[0])).status, 200, what);
    await owner.refresh();
    assert.equal(await value('acid'), 0, what);
    const { stopId } = await until((d) => d.status?.phase === 'stopped', 'stopped');
    assert.ok(stopId);

    // A time server sets it right, and that is no time that has passed either.
    await hub.setClock(-jump);
    await hub.live(2);
    await hub.advance(HOUR);
    await hub.live(1);
    saved = savedState(hub, id);
    assert.deepEqual([saved.phase, total(saved, 'acid')], ['stopped', 25], `${what} and back`);
    // Cut off once more, before anybody has looked.
    await hub.cutOff(jump);
    await hub.live(2);
    assert.equal(total(savedState(hub, id), 'acid'), 25, `${what}, cut off again`);
    // 24 hours that the hub has really run free it, whatever the date says.
    await hub.advance(DAY);
    await hub.live(12);
    assert.equal(total(savedState(hub, id), 'acid'), 0, `${what}, a day later`);
  }
});

test('mixing takes as long as planned, whatever sleeps or whoever sets the date', async (t) => {
  const { hub, id, phase } = await setUp(t);
  await phase('mixing');
  const left = () => savedState(hub, id).mixLeft / 1000;
  for (const [what, act] of [
    ['a sleep', () => hub.sleep(3 * HOUR)], ['a stopwatch that went on during a sleep', () => hub.advance(3 * HOUR)],
    ['the date set forward', () => hub.setClock(2 * DAY)], ['the date set back', () => hub.setClock(-3 * DAY)],
  ]) {
    await hub.live(10);
    const before = left();
    await act();
    await hub.live(10);
    assert.equal(savedState(hub, id).phase, 'mixing', what);
    // Saved every 10 seconds, and one look after a break adds 5 seconds at most.
    assert.ok(before - left() >= 5 && before - left() <= 26, `${what}: ${before} and then ${left()}`);
  }
});

test('hours asleep make room for more, a changed date does not', async (t) => {
  const { hub, id, until, phase } = await setUp(t);
  await phase('mixing');
  await hub.live(11);
  const given = () => total(savedState(hub, id), 'acid'), since = () => savedState(hub, id).since.acid / HOUR;
  const ml = given();
  assert.ok(ml >= 5);
  for (const change of [2 * DAY, 400 * DAY, -500 * DAY, 98 * DAY]) {
    await hub.setClock(change);
    await hub.live(11);
    assert.ok(given() >= ml, 'nothing is free early');
    assert.ok(since() < 1, 'nor may the opposite follow sooner');
  }
  await hub.sleep(5 * HOUR);
  await hub.live(11);
  assert.ok(since() > 5 && since() < 6, 'the tank had these hours');
  assert.ok(given() >= ml);
  const last = given();
  await hub.sleep(20 * HOUR);
  await hub.live(11);
  assert.ok(given() < last, 'more than a day later');
});

test('an AI connection cannot run a pump or the mixer with a new design, nor end the "off" of the owner', async (t) => {
  const { hub, owner, id, P, ok, get, command, value, phase, plan } = await setUp(t);
  const { token } = await owner.token(['read', 'design', 'control']);
  const ai = (name, args) => hub.tool(token, name, { project_id: id, ...args });
  const redesign = (change) => hub.setChannels(token, id, CHANNELS.map((c) => ({ ...c, ...change[c.key] })));
  await phase('dosing');
  await redesign({});
  await hub.live(3);
  assert.equal((await get()).status.phase, 'dosing', 'the same channels change nothing');
  await phase('mixing');
  ok(await command('mixer', 0));
  const before = (await get()).used.acid.ml;
  for (let i = 0; i < 5; i++) {
    assert.doesNotMatch(JSON.stringify(await redesign({ acid: { initial: 1 }, mixer: { initial: 1 } })), /"isError":true/);
    await hub.live(1);
    assert.deepEqual([await value('acid'), await value('mixer')], [0, 0]);
  }
  assert.equal((await get()).used.acid.ml, before);
  const { project } = ok(await owner.call('GET', P)), initial = (key) => project.channelDefs.find((c) => c.key === key).initial;
  assert.deepEqual([initial('acid'), initial('mixer')], [0, 1], 'not even for the next start');
  assert.match(JSON.stringify(await redesign({ mixer: { initial: 0 } })), /Only the owner/);
  assert.ok(!(await get()).log.some((e) => e.type === 'by_hand'));
  await owner.stepUp();
  ok(await owner.call('PATCH', P, { sim: false }));
  ok(await owner.call('PATCH', P, { sim: true })); // the simulated outputs begin again
  await hub.live(1);
  assert.equal(await value('acid'), 0);

  // Dosing is off now. Switch it on again, and hold a pump.
  await owner.stepUp();
  ok(await owner.call('POST', `${P}/dosing/preview`, {}));
  ok(await owner.call('POST', `${P}/dosing/on`));
  ok(await owner.call('PATCH', P, { aiControl: true }));
  const left = async () => ok(await owner.call('GET', `${P}/automation`)).outputs.acid.manualLeftMs;
  ok(await owner.call('POST', `${P}/automation/manual`, { channel: 'acid', value: 0, minutes: 1440 }));
  assert.match(JSON.stringify(await ai('send_command', { channel: 'acid', value: 0, source: 'simulation' })), /acked/);
  assert.ok((await left()) > 23 * HOUR);
  // A sensor that means something else now is not the one that was previewed.
  ok(await owner.call('PATCH', P, { aiControl: false }));
  await redesign({ ph: { unit: 'mV', max: 1400 } });
  await hub.live(1);
  const d = await get();
  assert.deepEqual([d.enabled, d.previewed], [false, false]);
  assert.match(d.offReason, /preview/);
  assert.equal(d.plan.batch, plan.batch);
});

test('deleting the plan and making it again gives nothing back', async (t) => {
  const { hub, owner, plan, ok, get, put, post, command, until } = await setUp(t);
  ok(await post('off'));
  ok(await command('acid', 1));
  await hub.live(5);
  ok(await put(null));
  await hub.live(60); // until its limit ends it
  await hub.live(70);
  ok(await command('base', 1));
  await hub.live(20);
  ok(await command('base', 0));
  await hub.live(5);
  assert.equal((await get()).status, null);
  await owner.stepUp();
  ok(await put(plan));
  await hub.live(1);
  let d = await get();
  assert.ok(d.used.acid.ml >= 12 && d.used.base.ml >= 10, JSON.stringify(d.used));
  ok(await post('preview'));
  ok(await post('on'));
  d = await until((x) => /too recently/.test(x.status?.text), 'acid waits, because base was used');
  assert.ok(!d.log.some((e) => e.type === 'dose'));
});

test('live hardware ends a dose, and Continue is not kept for later', async (t) => {
  const { hub, owner, P, plan, ok, get, put, post, phase } = await setUp(t);
  await phase('dosing');
  await owner.stepUp();
  ok(await owner.call('PATCH', P, { sim: false }));
  assert.equal((await post('continue', { stopId: 'x' })).data.error, 'simulation_only');
  assert.equal((await get()).stopped, null);
  ok(await put({ ...plan, maxDoses: 9 })); // the dose is over, so the plan can be changed
  ok(await owner.call('PATCH', P, { sim: true }));
  await hub.live(3);
  const d = await get();
  assert.equal(d.status.phase, 'stopped');
  assert.match(d.stopped, /went to live hardware/);
  assert.ok(d.used.acid.ml >= 12.5);
  assert.ok(!d.log.some((e) => e.type === 'continued'));

  // A stop that nobody has seen yet: the computer slept, and Continue is the first thing it hears.
  ok(await post('continue', { stopId: d.stopId }));
  ok(await post('preview'));
  ok(await post('on'));
  await phase('dosing');
  await hub.advance(10 * MINUTE);
  await owner.stepUp();
  assert.match((await post('continue', { stopId: d.stopId })).data.error, /other_stop/);
  assert.equal((await get()).status.phase, 'stopped');
});

test('the preview knows the other channels, and says when a pump was not tried', async (t) => {
  const { ok, automation, command, post } = await setUp(t);
  ok(await automation({ limits: { ...LIMITS, acid: { ...LIMITS.acid, interlocks: [...LIMITS.acid.interlocks, { sensor: 'light', block: 'on' }] } } }));
  let { preview } = ok(await post('preview'));
  assert.ok(preview.given.acid > 0 && !preview.never.acid, JSON.stringify(preview.never));
  ok(await command('light', 1));
  ({ preview } = ok(await post('preview')));
  assert.equal(preview.given.acid, 0);
  assert.match(preview.never.acid, /light/i);
});

const inDatabase = (hub, fn) => {
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
};

test('a damaged plan stops only dosing: limits, commands and the emergency stop go on', async (t) => {
  const { hub, owner, id, P, ok, get, command, value } = await setUp(t);
  ok(await owner.call('PATCH', P, { aiControl: true }));
  const { token } = await owner.token(['read', 'control']);
  for (const plan of ['{"feeds":[]}', '{"feeds":[{"output":"acid"}]}', '7', 'x']) {
    await hub.restart(() => inDatabase(hub, (db) => db.prepare('UPDATE dosing SET plan = ?').run(plan)));
    await hub.live(70);
    const d = await get();
    assert.deepEqual([d.broken, d.plan, d.enabled], [true, null, false], plan);
    assert.match(JSON.stringify(await hub.tool(token, 'send_command', { project_id: id, channel: 'acid', value: 1, source: 'simulation' })), /dosing_pump/);
    ok(await command('light', 1));
    ok(await command('light', 0));
    ok(await command('acid', 1));
    await hub.live(30);
    assert.equal(await value('acid'), 0, 'its limit ends it');
    await hub.live(61);
  }
  ok(await owner.call('POST', `${P}/stop`));
  assert.equal((await command('light', 1)).data.error, 'output_blocked');
});

test('what a dosing plan uses is not removed by hand, and only its name can be changed', async (t) => {
  const { owner, P, ok, put, post } = await setUp(t);
  const send = async (method, key, body = {}) => {
    const { revision } = ok(await owner.call('GET', P)).project;
    return owner.call(method, `${P}/channels/${key}${method === 'POST' ? '/remove' : ''}`, { revision, ...body });
  };
  ok(await post('off'));
  ok(await owner.call('POST', `${P}/commands`, { channel: 'mixer', value: 0, source: 'simulation' }));
  for (const key of ['ph', 'mixer', 'acid']) {
    const { status, data } = await send('POST', key);
    assert.deepEqual([status, data.error], [409, 'channel_used'], key);
    assert.match(data.message, /dosing plan/);
  }
  assert.equal((await send('PATCH', 'ph', { channel: { max: 12 } })).data.error, 'channel_used');
  ok(await send('PATCH', 'ph', { channel: { label: 'Tank pH' } }));
  await owner.stepUp();
  ok(await put(null));
  ok(await send('PATCH', 'ph', { channel: { max: 12 } }));
  ok(await send('POST', 'ph'));
});

test('nothing new takes a name that a dosing plan uses, or used last', async (t) => {
  const { hub, owner, P, ok, get, put, post } = await setUp(t);
  const add = async (key) => {
    const { revision } = ok(await owner.call('GET', P)).project;
    return owner.call('POST', `${P}/channels`, { revision, channel: { key, label: 'New', kind: 'sensor', type: 'number', unit: '', min: 0, max: 14 } });
  };
  ok(await owner.call('PUT', `${P}/design`, { channels: CHANNELS.filter((c) => c.key !== 'ph') }));
  // Without a single reading of the old sensor, only the plan still knows its name.
  await hub.restart(() => inDatabase(hub, (db) => { for (const [table, column] of [['samples', 'channel'], ['hourly', 'channel'], ['alerts', 'subject'], ['automation_log', 'output']]) db.prepare(`DELETE FROM ${table} WHERE ${column} = 'ph'`).run(); }));
  assert.equal((await add('ph')).data.error, 'key_used');
  ok(await post('off'));
  await owner.stepUp();
  ok(await put(null));
  assert.equal((await get()).plan, null);
  assert.equal((await add('ph')).data.error, 'key_used', 'its amounts still count');
  ok(await add('ph_new'));
});

test('after a restore, the amounts are those of today, or count as used up', async (t) => {
  const { hub, owner, id, P, get, ok, phase } = await setUp(t);
  const file = path.join(hub.dataDir, 'backups', 'test.egbackup'), passphrase = 'purple tractor seventeen lamps';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await createBackup({ dataDir: hub.dataDir, out: file, passphrase, app: 'test', N: 1024 });
  const restore = async (whileStopped) => {
    await confirmRestore(hub.dataDir, await prepareRestore({ dataDir: hub.dataDir, file, passphrase }));
    await hub.restart(whileStopped);
    assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
    await owner.refresh();
  };
  await phase('dosing');
  await phase('mixing');
  await hub.live(11); // saved
  const { ml } = (await get()).used.acid;
  await restore();
  let d = await get();
  assert.ok(d.used.acid.ml >= ml && d.used.acid.ml < 60 && !d.enabled, JSON.stringify(d.used));

  // The project was deleted, so nobody knows what was given since the backup.
  await owner.stepUp();
  ok(await owner.call('DELETE', P));
  await restore();
  d = await get();
  assert.deepEqual([d.used.acid.ml, d.used.feed_a.ml, d.enabled], [60, 400, false]);
  assert.equal(d.log[0].type, 'restored');
  assert.equal(id, P.split('/').at(-1));

  // On a new computer there is no data from today at all.
  await confirmRestore(hub.dataDir, await prepareRestore({ dataDir: hub.dataDir, file, passphrase }));
  await hub.restart(() => {
    for (const end of ['', '-wal', '-shm']) fs.rmSync(path.join(hub.dataDir, `enriched-gravity.db${end}`), { force: true });
  });
  assert.equal(inDatabase(hub, (db) => db.prepare('SELECT type FROM dosing_log ORDER BY id DESC').get().type), 'restored');
});

test('a backup that is newer than the data here counts as used up', async (t) => {
  const { hub, owner, get, phase } = await setUp(t);
  const file = path.join(hub.dataDir, 'backups', 'test.egbackup'), passphrase = 'purple tractor seventeen lamps';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await hub.live(11);
  const older = inDatabase(hub, (db) => db.prepare('SELECT state FROM dosing').get().state);
  await phase('dosing');
  await phase('mixing');
  await createBackup({ dataDir: hub.dataDir, out: file, passphrase, app: 'test', N: 1024 });
  await confirmRestore(hub.dataDir, await prepareRestore({ dataDir: hub.dataDir, file, passphrase }));
  // Like a second computer with an older copy of the project.
  await hub.restart(() => inDatabase(hub, (db) => {
    db.prepare('UPDATE dosing SET state = ?').run(older);
    db.exec('DELETE FROM dosing_log');
  }));
  assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
  await owner.refresh();
  assert.equal((await get()).used.acid.ml, 60);
});

test('when the disk is full, a dose is still written down later', async (t) => {
  const { hub, get, phase, until } = await setUp(t);
  await phase('dosing');
  inDatabase(hub, (db) => db.exec("CREATE TRIGGER full BEFORE INSERT ON dosing BEGIN SELECT RAISE(ABORT, 'disk full'); END"));
  await until((d) => d.status.phase === 'mixing', 'the dose ends all the same');
  assert.ok(!(await get()).log.some((e) => e.type === 'dose'));
  inDatabase(hub, (db) => db.exec('DROP TRIGGER full'));
  await hub.live(3);
  assert.equal((await get()).log.filter((e) => e.type === 'dose').length, 1);
});

test('which amounts hold after a restore, with two databases', () => {
  const plan = { feeds: [] }, dose = { output: 'acid', role: 'acid', wanted: 5, mlPerSec: 0.5, ran: 0, age: 0, told: 0, zero: 0, running: false, seen: false, before: { ph: 7, ec: 1 }, how: null }, line = (ts, type, data = {}) => [ts, type, JSON.stringify(data)];
  const make = (state, lines) => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec("INSERT INTO docs (col, id, data) VALUES ('projects', 'p', '{}')");
    db.prepare('INSERT INTO dosing (project, plan, state) VALUES (?, ?, ?)').run('p', JSON.stringify(plan), JSON.stringify({ ...newDosing(), ...state }));
    for (const l of lines) db.prepare('INSERT INTO dosing_log (project, ts, type, data) VALUES (?, ?, ?, ?)').run('p', ...l);
    return db;
  };
  const used = (here, backup) => {
    pauseDosing(backup);
    carryDosing(here, backup, 'x');
    const lost = JSON.parse(backup.prepare('SELECT state FROM dosing').get()?.state ?? 'null')?.used?.length !== 0;
    assert.equal(backup.prepare("SELECT count(*) AS n FROM dosing_log WHERE type = 'restored' AND ts > 100").get().n, lost ? 1 : 0);
    return lost;
  };
  const first = line(1, 'continued');
  assert.equal(used(make({}, [first]), make({}, [first])), false, 'the same');
  assert.equal(used(make({}, [first, line(2, 'by_hand', { output: 'base' })]), make({}, [first])), false, 'more has happened here');
  assert.equal(used(make({}, [first]), make({}, [first, line(2, 'dose', dose)])), true, 'the backup knows more');
  assert.equal(used(make({}, [first]), make({}, [first, line(2, 'restored')])), true, 'its amounts were lost before');
  const running = { phase: 'dosing', dose };
  assert.equal(used(make({}, [first, line(2, 'by_hand', { output: 'base' })]), make(running, [first])), true, 'another line is not that dose');
  assert.equal(used(make({}, [first, line(2, 'dose', { ...dose, ml: 5 })]), make(running, [first])), false, 'that dose was written down');
  assert.equal(used(make({}, [first]), make({ phase: 'x' }, [first])), true, 'the backup cannot be read');
  assert.equal(used(new DatabaseSync(':memory:'), make({}, [first])), true, 'nothing is known here');

  // Another version of the app, with its own database.
  const swap = (tried, next, undone, { on = 'x' } = {}) => {
    next.exec("UPDATE dosing SET enabled = 'x', previewed = 'x'");
    if (tried && on) tried.exec("UPDATE dosing SET enabled = 'x'");
    keepDosed(() => tried ?? assert.fail('damaged'), next, { undone });
    const r = next.prepare('SELECT * FROM dosing').get();
    return [r.enabled, JSON.parse(r.state).used.reduce((sum, e) => sum + e.ml, 0) ];
  };
  const given = () => make({ used: [{ output: 'acid', role: 'acid', feeds: 0, ml: 7, age: 0, span: 0 }] }, [first, line(2, 'dose', { ...dose, ml: 7 })]);
  assert.deepEqual(swap(given(), make({}, [first]), true), ['x', 7], 'an update that is undone: it goes on, and what was dosed counts');
  assert.deepEqual(swap(given(), make({}, [first]), true, { on: null }), [null, 7], 'the owner switched it off');
  assert.deepEqual(swap(given(), make({}, [first]), false), [null, 7], 'going back');
  for (const undone of [true, false]) {
    const [on, ml] = swap(null, make({}, [first]), undone);
    assert.ok(on === null && ml > 1000, 'nobody can tell');
  }
  // Of any version, damaged or empty: never an error, because then no version would start.
  const other = (change) => {
    const db = given();
    db.exec(change);
    return db;
  };
  assert.deepEqual(swap(other('DROP TABLE dosing; PRAGMA user_version = 1'), given(), true, { on: null }), ['x', 7], 'the version that was tried could not dose');
  for (const db of [other('DROP TABLE dosing_log'), other('DROP TABLE dosing'), other('ALTER TABLE dosing RENAME COLUMN state TO other'), new DatabaseSync(':memory:')]) {
    const [on, ml] = swap(db, make({}, [first]), true, { on: null });
    assert.ok(on === null && ml > 1000, 'nobody can tell');
  }
  assert.ok(swap(other("UPDATE dosing_log SET data = 'x' WHERE type = 'dose'"), make(running, [first]), true)[1] > 1000, 'a line that cannot be read');
  assert.equal(swap(other("UPDATE dosing SET plan = '{}'"), make({}, [first]), true)[0], null, 'another plan does not go on by itself');
  const version = given().prepare('PRAGMA user_version').get().user_version;
  assert.deepEqual(swap(other(`PRAGMA user_version = ${version - 1}`), make({}, [first]), true), [null, 7], 'nor after an older version that could dose');
  for (const undone of [true, false]) {
    const next = make({}, [first]);
    next.exec("UPDATE dosing SET enabled = 'x', previewed = 'x'; CREATE TRIGGER no_lines BEFORE INSERT ON dosing_log BEGIN SELECT RAISE(ABORT, 'no'); END");
    keepDosed(given, next, { undone });
    const r = next.prepare('SELECT enabled, state FROM dosing').get();
    assert.deepEqual([r.enabled, r.state], [null, 'null'], 'the log takes no lines: off, and nobody can tell');
  }
  // Again, as after a power cut.
  const back = make({}, [first]), tried = given(), close = tried.close.bind(tried);
  tried.close = () => {};
  assert.deepEqual(swap(tried, back, true), swap(tried, back, true));
  close();
});

/** The open alerts of these kinds, once the hub has had a look. */
async function alertsOf(owner, kinds, there) {
  for (let i = 0; ; i++) {
    const open = (await owner.call('GET', '/api/alerts')).data.open.filter((a) => kinds.includes(a.kind));
    if (!!open.length === there || i === 100) return open;
    await new Promise((r) => setTimeout(r, 100));
  }
}
const seconds = (n) => new Promise((r) => setTimeout(r, n * 1000));

test('dosing that waits for the owner raises an alert, and dosing that goes on by itself does not', async (t) => {
  const { hub, owner, ok, post, phase, get } = await setUp(t);
  await phase('dosing');
  await phase('mixing');
  await hub.cutOff();
  await seconds(2.5);
  assert.deepEqual(await alertsOf(owner, ['dosing', 'off'], false), [], 'cut off while it mixed');
  await phase('dosing');
  await hub.cutOff();
  const [a, ...more] = await alertsOf(owner, ['dosing', 'off'], true);
  assert.deepEqual([a.kind, a.subject, more.length], ['dosing', 'dosing', 0]);
  assert.match(a.detail, /hub restarted during a dose of pH down.*Continue.*check that every pump is off/i);
  await hub.cutOff();
  await seconds(2.5);
  assert.deepEqual((await alertsOf(owner, ['dosing'], true)).map((x) => x.id), [a.id], 'it stays the same alert');
  await hub.advance(MINUTE);
  await owner.stepUp();
  ok(await post('continue', { stopId: (await get()).stopId }));
  assert.deepEqual(await alertsOf(owner, ['dosing', 'off'], false), []);
});

test('the alert about a dose that was cut off stays during an emergency stop', async (t) => {
  const { hub, owner, P, ok, phase } = await setUp(t);
  await phase('dosing');
  await hub.cutOff();
  const [a] = await alertsOf(owner, ['dosing'], true);
  ok(await owner.call('POST', `${P}/stop`));
  await seconds(2.5);
  assert.deepEqual((await alertsOf(owner, ['dosing'], true)).map((x) => x.id), [a.id]);
});

test('dosing that the hub switched off raises an alert, and dosing that the owner switched off does not', async (t) => {
  const { hub, owner, P, ok, post, automation } = await setUp(t);
  ok(await post('off'));
  await seconds(2.5);
  assert.deepEqual(await alertsOf(owner, ['dosing', 'off'], false), []);
  ok(await post('on'));
  ok(await owner.call('POST', `${P}/stop`));
  await seconds(2.5);
  assert.deepEqual(await alertsOf(owner, ['dosing', 'off'], false), [], 'the emergency stop has an alert of its own');
  await hub.advance(MINUTE);
  await owner.stepUp();
  ok(await owner.call('POST', `${P}/stop/release`));
  await seconds(2.5);
  assert.deepEqual(await alertsOf(owner, ['dosing', 'off'], false), [], 'the owner knows of the press');
  ok(await post('on'));
  ok(await automation({ limits: { ...LIMITS, acid: held(24, 130) } }));
  const [a] = await alertsOf(owner, ['off'], true);
  assert.deepEqual([a.subject, a.simulated], ['dosing', true]);
  assert.match(a.detail, /channel or limit that it uses was changed/);
  ok(await post('preview'));
  ok(await post('on'));
  assert.deepEqual(await alertsOf(owner, ['off'], false), []);
});

test('a snooze is over with the stop it was for, and what the hub stopped or cannot read can be settled', async (t) => {
  const { hub, owner, P, ok, get, post, put, phase } = await setUp(t);
  const ALL = ['dosing', 'off', 'stop'], edit = (sql) => hub.restart(() => {
    const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'));
    db.exec(sql);
    db.close();
  });
  await phase('dosing');
  await hub.cutOff();
  const [first] = await alertsOf(owner, ['dosing'], true);
  ok(await owner.call('POST', `/api/alerts/${first.id}/snooze`, { minutes: 10_080 }));
  await owner.stepUp();
  ok(await post('continue', { stopId: (await get()).stopId }));
  assert.deepEqual(await alertsOf(owner, ['dosing'], false), []);
  await phase('dosing');
  await hub.cutOff();
  const [second] = await alertsOf(owner, ['dosing'], true);
  assert.deepEqual([second.id > first.id, second.snoozed], [true, null], 'another stop is news');
  await owner.stepUp();
  ok(await post('continue', { stopId: (await get()).stopId }));

  // The hub stops everything because it cannot read the limits. Dosing goes off with that, which nobody pressed.
  await edit("UPDATE automation SET doc = 'x'");
  assert.match((await alertsOf(owner, ['stop'], true))[0].detail, /cannot be read/);
  await owner.stepUp();
  ok(await owner.call('POST', `${P}/automation/reset`));
  await seconds(2.5);
  assert.equal((await alertsOf(owner, ['stop'], true))[0].detail, null, 'they can be read again');
  ok(await owner.call('POST', `${P}/stop/release`));
  const [off] = await alertsOf(owner, ['off'], true);
  ok(await owner.call('POST', `${P}/stop`));
  await seconds(2.5);
  assert.deepEqual((await alertsOf(owner, ['off'], true)).map((x) => x.id), [off.id], 'a stop does not settle it');
  assert.deepEqual([off.subject, /hub pressed the emergency stop/.test(off.detail)], ['dosing', true]);
  ok(await post('off'));
  assert.deepEqual(await alertsOf(owner, ['dosing', 'off'], false), [], 'the owner leaves it off, also during a stop');
  ok(await owner.call('POST', `${P}/stop/release`));
  assert.deepEqual(await alertsOf(owner, ALL, false), []);

  const read = (sql) => {
    const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'));
    const row = db.prepare(sql).get();
    db.close();
    return row;
  };
  await edit("UPDATE dosing SET plan = 'x', enabled = 1, off_reason = NULL");
  assert.deepEqual((await alertsOf(owner, ['off'], true)).map((a) => a.subject), ['plan']);
  await seconds(1);
  await hub.restart();
  await seconds(2.5);
  assert.equal((await get()).broken, true, 'the hub does not write over what it cannot read');
  const { plan, enabled, off_reason: reason } = read('SELECT plan, enabled, off_reason FROM dosing');
  assert.deepEqual([plan, enabled], ['x', null]);
  assert.match(reason, /could not be read for a while/, 'so an alert opens should it be readable again');
  assert.deepEqual((await alertsOf(owner, ['off'], true)).map((a) => a.subject), ['plan']);
  await owner.stepUp();
  ok(await put(null));
  assert.equal((await get()).broken, false);
  assert.deepEqual(await alertsOf(owner, ALL, false), [], 'and gives the plan up');
});

test('what the owner reads has the names of the pumps, and says when the batch is over', async (t) => {
  const { hub, owner, P, plan, ok, get, post, put, until } = await setUp(t);
  const call = async (key, label) => ok(await owner.call('PATCH', `${P}/channels/${key}`, { revision: ok(await owner.call('GET', P)).project.revision, channel: { label } }));
  const tooMuch = { ...plan, acid: pump('acid', 500, 600) };
  await call('acid', 'Lower the pH');
  assert.equal((await put(tooMuch)).data.message, 'Pump “Lower the pH”: one dose must be a number from 0.1 to 20 mL, for the 100 litres in the tank.');
  await call('base', 'Lower the pH');
  assert.match((await put(tooMuch)).data.message, /^Pump “Lower the pH \(acid\)”: one dose/, 'two of one name are told apart');
  assert.equal((await get()).isStopOn, false);
  ok(await owner.call('PATCH', `${P}/batches/${plan.batch}`, { finished: hub.now() }));
  await until((d) => /batch of this plan is finished or deleted/.test(d.status?.text), 'it says what is missing');
  await owner.stepUp();
  ok(await owner.call('POST', `${P}/stop`, {}));
  assert.equal((await get()).isStopOn, true);
});

test('dosing that an older hub switched on in an archived project stops, and stays off when it comes back', async (t) => {
  const { hub, owner, id, P, get } = await setUp(t);
  await hub.stop();
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  db.prepare("UPDATE docs SET data = json_set(data, '$.archived', 1) WHERE col = 'projects' AND id = ?").run(id);
  db.close();
  await hub.boot();
  await hub.live(3);
  assert.equal((await get()).enabled, false);
  assert.equal((await owner.call('POST', `${P}/archive`, { archived: false })).status, 200);
  await hub.live(3);
  assert.equal((await get()).enabled, false);
});
