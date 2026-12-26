// SPDX-License-Identifier: AGPL-3.0-or-later
// A copy of a project begins with its design, and with nothing that runs, was measured or may be reached.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDatabase } from '../tools/lib/database.js';
import { Hub, NodeClient } from './support/hub.js';

const number = (key, max, value, unit = '') => ({ key, label: key, kind: 'sensor', type: 'number', unit, min: 0, max, sim: { model: 'constant', value } });
const output = (key, initial = 0) => ({ key, label: key, kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1, initial });
const CHANNELS = [number('ph', 14, 7.2), number('ec', 10, 1.5), number('level', 100, 80), { ...number('air', 50, 20, '°C'), warnHigh: 30 }, output('mixer', 1), output('acid'), output('base'), output('feed'), output('fan')];
const held = (sec, daily) => ({ safe: 0, maxOnSec: sec, restSec: 60, maxDailySec: daily, interlocks: [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 30, clear: 35 }] });
const pump = (out, doseMl, dailyMl, mlPerSec = 0.5) => ({ output: out, mlPerSec, doseMl, dailyMl });
const DAYS = [1, 2, 3, 4, 5, 6, 7];

const ok = (r) => (assert.equal(r.status, 200, JSON.stringify(r.data)), r.data);
const api = (owner, id) => {
  const base = `/api/projects/${id}`;
  return {
    base, get: async (what = '') => ok(await owner.call('GET', base + what)), post: (what, body = {}) => owner.call('POST', base + what, body),
    /** Save the automation or the dosing plan. */
    put: async (what, next) => owner.call('PUT', `${base}/${what}`, { base: (ok(await owner.call('GET', `${base}/${what}`))).base, ...next }),
  };
};

/** A project where everything is in use: schedules, a rule for a batch, and dosing. */
async function inUse(t) {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), from = api(owner, id);
  ok(await owner.call('PATCH', from.base, { name: 'First', description: 'The first one', brief: 'Beside the door' }));
  ok(await owner.call('PUT', `${from.base}/design`, { scene: { objects: [] }, channels: CHANNELS, guide: { title: 'Building it', steps: [{ id: 'cut', title: 'Cut' }, { id: 'glue', title: 'Glue' }] } }));
  ok(await from.post('/steps/cut', { done: true }));
  const { batch } = ok(await from.post('/batches', { plant: 'basil', stages: [{ id: 'one', name: 'One', days: 100, targets: { ph: [5.5, 6.5], ec: [1.2, 1.8], air_temp: [18, 24] } }] }));
  await owner.stepUp();
  const { doc } = await from.get('/automation');
  ok(await from.put('automation', { doc: { ...doc, timeZone: 'Europe/Berlin', limits: { acid: held(25, 130), base: held(25, 130), feed: held(40, 420), fan: { safe: 0, maxDailySec: 40_000 } }, programs: [
    { id: 's1', name: 'All day', type: 'schedule', on: true, output: 'fan', value: 1, days: DAYS, from: '00:00', to: '23:59' },
    { id: 'r1', name: 'Too warm', type: 'rule', on: true, output: 'fan', value: 1, sensor: 'air', when: 'above', target: { batch: batch.id, measure: 'air_temp', band: 1 } }] } }));
  ok(await from.post('/automation/preview'));
  const plan = {
    version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: batch.id, litres: 100, acid: pump('acid', 5, 60), base: pump('base', 5, 60),
    feeds: [pump('feed', 20, 400, 1)], mixSec: 120, steadySec: 30, oppositeSec: 14_400, maxDoses: 10, calibrateDays: 30,
  };
  ok(await from.put('dosing', { plan }));
  for (const probe of ['ph', 'ec']) ok(await from.post('/dosing/calibrations', { probe, note: 'two solutions' }));
  ok(await from.post('/dosing/preview'));
  await owner.stepUp();
  ok(await from.post('/automation/on'));
  ok(await from.post('/dosing/on'));
  await hub.live(3);
  return { hub, owner, id, from, batch };
}

test('a copy has the design and the settings, each switched off, and none of what happened', async (t) => {
  const { hub, owner, id, from, batch } = await inUse(t);
  ok(await owner.call('PATCH', from.base, { aiControl: true }));
  const before = { project: (await from.get()).project, automation: await from.get('/automation') };
  assert.ok(before.automation.enabled);
  assert.equal((await from.post('/copy', { name: ' ' })).data.error, 'bad_name');
  const made = ok(await from.post('/copy', { name: 'Second' })).project, copy = api(owner, made.id);
  assert.equal((await from.post('/copy', { name: 'second ' })).data.error, 'name_taken', 'pressed again');
  await hub.live(5);

  const check = async () => {
    const p = (await copy.get()).project;
    for (const k of ['description', 'brief', 'tier', 'settings', 'scene', 'channelDefs', 'safe']) assert.deepEqual(p[k], before.project[k], k);
    assert.deepEqual([p.name, p.sim, p.aiControl, p.revision, p.nodeList, p.linkList, p.plantRecords, p.takenAway], ['Second', true, false, 1, [], [], false, []]);
    assert.deepEqual(p.guide.steps.map((s) => [s.id, !!s.done]), [['cut', false], ['glue', false]]);
    const a = await copy.get('/automation'), d = await copy.get('/dosing');
    assert.deepEqual([a.enabled, a.previewed, a.offReason, a.log], [false, false, null, []]);
    assert.deepEqual([a.doc.limits, a.doc.sensors, a.doc.timeZone], [before.automation.doc.limits, before.automation.doc.sensors, 'Europe/Berlin']);
    assert.deepEqual(a.doc.programs.map((x) => [x.id, x.on, x.target?.batch]), [['s1', false, undefined], ['r1', false, 'b_none']]);
    assert.deepEqual([d.enabled, d.previewed, d.offReason, d.log, d.calibration, d.plan.batch, d.plan.litres], [false, false, null, [], { ph: null, ec: null }, 'b_none', 100]);
    assert.deepEqual(Object.values(d.used).map((u) => u.ml), [0, 0, 0]);
    assert.equal(p.values.fan?.v ?? 0, 0, 'nothing runs');
    assert.deepEqual((ok(await owner.call('GET', '/api/alerts'))).open.filter((x) => x.project === made.id), []);
  };
  await check();
  assert.ok((await from.get('/automation')).enabled, 'the first one goes on');
  assert.deepEqual((await from.get('/dosing')).plan.batch, batch.id);
  assert.ok((await from.get()).project.aiControl);

  await owner.stepUp();
  assert.equal((await copy.post('/automation/on')).data.error, 'nothing_to_run');
  assert.equal((await copy.post('/dosing/preview')).data.error, 'bad_plan');
  assert.equal((await copy.post('/dosing/on')).data.error, 'bad_plan');

  // One does not change the other, and nothing names the project or the batch it came from.
  ok(await copy.post('/commands', { channel: 'mixer', value: 0, source: 'simulation' }));
  await hub.live(2);
  assert.equal((await from.get()).project.values.mixer.v, 1);
  await hub.restart();
  await owner.stepUp();
  await check();
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  const rows = [db.prepare("SELECT data FROM docs WHERE id = ?").get(made.id), db.prepare('SELECT * FROM automation WHERE project = ?').get(made.id), db.prepare('SELECT * FROM dosing WHERE project = ?').get(made.id)];
  db.close();
  for (const row of rows) for (const word of [id, batch.id]) assert.ok(row && !JSON.stringify(row).includes(word), word);
});

test('the copy can be put to use, once each part was looked at', async (t) => {
  const { hub, owner, from } = await inUse(t), copy = api(owner, ok(await from.post('/copy', { name: 'Second' })).project.id);
  const { batch } = ok(await copy.post('/batches', { plant: 'basil', stages: [{ id: 'one', name: 'One', days: 100, targets: { ph: [5.5, 6.5], ec: [1.2, 1.8] } }] }));
  const { doc } = await copy.get('/automation');
  await owner.stepUp();
  ok(await copy.put('automation', { doc: { ...doc, programs: doc.programs.map((p) => ({ ...p, on: p.id === 's1' })) } }));
  assert.equal((await copy.post('/automation/on')).data.error, 'preview_first');
  ok(await copy.post('/automation/preview'));
  ok(await copy.post('/automation/on'));
  ok(await copy.put('dosing', { plan: { ...(await copy.get('/dosing')).plan, batch: batch.id } }));
  assert.equal((await copy.post('/dosing/on')).data.error, 'preview_first');
  ok(await copy.post('/dosing/preview'));
  ok(await copy.post('/dosing/on'));
  let text = '';
  for (let i = 0; i < 30 && !/calibrat/.test(text); i++) {
    await hub.live(10);
    ({ text } = (await copy.get('/dosing')).status);
  }
  assert.match(text, /calibrat/, 'its probes are others');
  assert.equal((await copy.get()).project.values.fan.v, 1);
});

test('a live project with a controller is copied without it, and an archived one can be copied', async (t) => {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), from = api(owner, id);
  ok(await owner.call('PATCH', from.base, { sim: false }));
  const node = await NodeClient.add(hub, owner, id);
  await node.sync({ values: { refill: 0, valve_open: 0, tank_level: 42 } });
  ok(await from.post('/links', { name: 'A scale' }));
  const made = ok(await from.post('/copy', { name: 'Second' })).project;
  assert.deepEqual([made.sim, made.nodeList, made.linkList], [true, [], []]);
  await node.sync({ values: { refill: 0, valve_open: 0, tank_level: 43 } });
  assert.notEqual((await api(owner, made.id).get()).project.values.tank_level?.v, 43);
  assert.equal((await from.get()).project.values.tank_level.v, 43);
  ok(await owner.call('PATCH', from.base, { sim: true }));
  await node.sync({ values: { refill: 0, valve_open: 0, tank_level: 43 } });
  ok(await from.post('/archive'));
  assert.ok(!ok(await from.post('/copy', { name: 'Third' })).project.archived);
  const { entries } = ok(await owner.call('GET', '/api/security/log'));
  assert.equal(entries.filter((e) => e.action === 'project_copied').length, 2);
});
