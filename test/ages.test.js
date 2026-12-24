// SPDX-License-Identifier: AGPL-3.0-or-later
// Readings that are not from now: a program at the equipment repeats what it knows, with the age of each reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readings, timed } from '../server/link-format.js';
import { HOUR, Hub, MINUTE, NodeClient, SECOND } from './support/hub.js';

async function setUp(t) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id, 'Home program');
  const project = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project;
  const say = async (body) => { const r = await node.sync(body); assert.equal(r.status, 200, r.text); return r.data; };
  const samples = (channel) => {
    const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true });
    try {
      return db.prepare('SELECT ts, value FROM samples WHERE project = ? AND channel = ? ORDER BY ts').all(id, channel).map((r) => [r.ts, r.value]);
    } finally {
      db.close();
    }
  };
  const alerts = async (seconds, body) => { // the program goes on talking meanwhile
    for (let i = 0; i < seconds; i += 10) { await say(body(i)); await hub.live(10); }
    return (await owner.call('GET', '/api/alerts')).data.open.filter((a) => a.project === id).map((a) => `${a.kind} ${a.subject}`);
  };
  const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1500, `${what ?? 'time'}: ${a - b} ms off`);
  return { hub, owner, id, node, project, say, samples, alerts, near };
}

test('what counts as a reading with an age', () => {
  assert.deepEqual(timed(21.5, 9e5), { value: 21.5, t: 9e5 });
  assert.deepEqual(timed([21.5, 75], 9e5), { value: 21.5, t: 9e5 - 75_000 });
  assert.deepEqual(timed([true, null], 9e5), { value: true, t: null });
  for (const bad of [[], [21.5], [21.5, -1], [21.5, 1.5], [21.5, '75'], [21.5, 31 * 86_400], [21.5, 1e300], [21.5, undefined], [21.5, [1]], [21.5, 1, 2]]) assert.equal(timed(bad, 9e5), null, JSON.stringify(bad));
  const got = readings({ a: 1, b: [2, 5], c: [true, null], d: ['on', 5], e: [[1], 5], f: [3, -5], g: [{}, 1] }, 10_000);
  assert.deepEqual([...got].map(([k, r]) => [k, r.value, r.t]), [['a', 1, 10_000], ['b', 2, 5000], ['c', 1, null]]);
});

test('a reading from before gets its own time, and one that is repeated is no new one', async (t) => {
  const { hub, owner, id, project, say, samples, near } = await setUp(t);
  const stream = await owner.listen(t, id);
  await hub.advance(HOUR); // well after the switch to live hardware
  const at = hub.now() - 75 * SECOND;
  assert.equal((await say({ values: { water_temp: [21.5, 75], tank_level: 60 } })).accepted, 2);
  let p = await project();
  assert.equal(p.values.water_temp.v, 21.5);
  near(p.values.water_temp.t, at);
  near(p.values.tank_level.t, hub.now());
  const [first] = samples('water_temp').slice(-1), count = samples('water_temp').length;
  near(first[0], at, 'in the history');

  for (let age = 80; age <= 400; age += 20) {
    await hub.advance(20 * SECOND);
    await say({ values: { water_temp: [21.5, age + 15], tank_level: 60 } });
  }
  assert.equal(samples('water_temp').length, count, 'repeated');
  assert.ok(samples('tank_level').length > 10);
  near((await project()).values.water_temp.t, at);

  // The next one: the same value, but measured later. Then another value, and one that is older than that.
  await say({ values: { water_temp: [21.5, 100] } });
  await say({ values: { water_temp: [22, 40] } });
  await say({ values: { water_temp: [19, 90] } });
  assert.deepEqual(samples('water_temp').slice(count).map((r) => r[1]), [21.5, 22]);
  p = await project();
  assert.equal(p.values.water_temp.v, 22);
  // Two readings in quick succession: the first arrives as "now", the second five seconds later with its age.
  await say({ values: { water_temp: 23 } });
  await hub.advance(5 * SECOND);
  await say({ values: { water_temp: [24, 5] } });
  assert.equal((await project()).values.water_temp.v, 24);

  const told = stream.all.filter((e) => e.event === 'telemetry' && 'water_temp' in e.data.v);
  await stream.until(() => stream.all.some((e) => e.data.v?.water_temp === 24));
  assert.deepEqual(told.map((e) => e.data.v.water_temp), [21.5, 21.5, 22, 23, 24], 'open pages hear of new readings only');
  assert.ok(told.slice(0, 3).every((e) => e.data.old === true) && told[3].data.old === undefined);

  // After a start of the hub, the program says the same again.
  const all = samples('water_temp').length;
  await hub.restart();
  await owner.refresh();
  await say({ values: { water_temp: [24, 5] } });
  assert.equal((await project()).values.water_temp.v, 24);
  assert.equal(samples('water_temp').length, all, 'already in the history');
});

test('a reading of unknown age is shown, but not saved, and nothing goes by it', async (t) => {
  const { hub, owner, id, project, say, samples, near } = await setUp(t);
  const { base, doc } = (await owner.call('GET', `/api/projects/${id}/automation`)).data;
  const limits = { refill: { interlocks: [{ sensor: 'water_temp', block: 'above', at: 30, clear: 25 }] } };
  assert.equal((await owner.call('PUT', `/api/projects/${id}/automation`, { base, doc: { ...doc, limits } })).status, 200);
  const refill = async () => (await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: 1, source: 'live hardware' })).data;
  const before = samples('water_temp').length;
  await say({ values: { water_temp: [21.5, null], refill: false } });
  await hub.live(2);
  const { v, t: at, since } = (await project()).values.water_temp;
  assert.deepEqual([v, at], [21.5, null]);
  near(since, hub.now() - 2000);
  assert.equal(samples('water_temp').length, before);
  assert.match((await refill()).message, /unknown age/);
  // Known, but too old for this limit. Then fresh.
  await say({ values: { water_temp: [21.5, 90], refill: false } });
  await hub.live(2);
  assert.match((await refill()).message, /stopped sending/);
  for (let i = 0; i < 4; i++) { await say({ values: { water_temp: [21.5 + i, 3], refill: false } }); await hub.live(10); }
  assert.equal((await refill()).error, undefined);
  // The same value without an age: what is known about it still holds. Another value does not.
  const known = (await project()).values.water_temp;
  await say({ values: { water_temp: [known.v, null] } });
  assert.deepEqual((await project()).values.water_temp, known);
  await say({ values: { water_temp: [33, null] } });
  assert.deepEqual([(await project()).values.water_temp.v, (await project()).values.water_temp.t], [33, null]);
  await say({ values: { water_temp: [33, 4] } });
  near((await project()).values.water_temp.t, hub.now() - 4000);
});

test('a reading from before the switch to live hardware does not count as simulated', async (t) => {
  const { hub, project, say, samples, near } = await setUp(t);
  const before = samples('water_temp').length;
  await say({ values: { water_temp: [35, 600] } });
  near((await project()).values.water_temp.t, hub.now() - 600_000);
  assert.equal(samples('water_temp').length, before);
});

test('silent is a sensor that its program no longer names, not one that speaks once an hour', async (t) => {
  const { hub, owner, id, say, alerts, project } = await setUp(t);
  const rest = { refill: false, tank_level: 60 };
  await hub.advance(HOUR);
  assert.deepEqual(await alerts(300, (i) => ({ values: { ...rest, water_temp: [21.5, 1800 + i] } })), []);
  // The last thing it said still counts: too low is too low, also twenty minutes later.
  await hub.advance(HOUR);
  await alerts(10, () => ({ values: { ...rest, tank_level: [10, 1800], water_temp: [21.5, 1800] } }));
  assert.deepEqual(await alerts(60, (i) => ({ values: { ...rest, tank_level: [9, 1200 + i], water_temp: [21.5, 1810 + i] } })), ['low tank_level']);
  assert.deepEqual((await alerts(180, () => ({ values: { ...rest, tank_level: 60 } }))).sort(), ['silent water_temp']);
  // An unknown age is no silence either.
  assert.deepEqual(await alerts(180, () => ({ values: { ...rest, water_temp: [20, null] } })), []);

  // The same for what the program has found by itself.
  const found = [{ name: 'shed/temperature', unit: '°C', type: 'number' }];
  await say({ values: rest, found });
  const [link] = (await owner.call('GET', `/api/projects/${id}/links`)).data.links;
  await owner.call('POST', `/api/links/${link.id}/fields`, { add: [{ name: 'shed/temperature' }] });
  const hourly = (i) => ({ values: { ...rest, water_temp: 20 }, readings: { 'shed/temperature': [4 + Math.floor(i / 1800), i % 1800] } });
  assert.deepEqual(await alerts(3600, hourly), []);
  const p = await project();
  assert.ok(p.quiet.shed_temperature >= 2 * HOUR && p.quiet.shed_temperature < 4 * HOUR, 'the page knows how often it speaks');
  assert.deepEqual(await alerts(180, () => ({ values: { ...rest, water_temp: 20 }, readings: {} })), ['silent shed_temperature']);
  assert.deepEqual(await alerts(180, () => ({ values: { ...rest, water_temp: 20 }, readings: { 'shed/temperature': [7, null] } })), []);
  assert.equal((await project()).values.shed_temperature.t, null);
});

test('an old report cannot show that an output has stopped, but may show that it runs', async (t) => {
  const { hub, owner, id, say } = await setUp(t);
  await hub.advance(HOUR);
  const command = (value) => owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value, source: 'live hardware' });
  await say({ values: { refill: false } });
  await command(1);
  const [on] = (await say({ values: { refill: false } })).commands;
  await say({ values: { refill: true }, acks: [on.id] });
  // The connection to the device is lost, and the program only knows that it was off five minutes ago.
  await say({ values: { refill: [false, 300] } });
  await say({ values: { refill: [false, null] } });
  await owner.call('PATCH', `/api/projects/${id}`, { sim: true, confirm: true });
  const told = async (values, acks) => (await say({ values, acks })).commands.map((c) => [c.channel, c.value]);
  assert.deepEqual(await told({ refill: [false, 300] }), [['refill', 0]], 'it goes on being told to stop');
  assert.deepEqual(await told({ refill: false }), [], 'until it says so itself');

  // In an emergency stop, also what may have been switched on at the device.
  await owner.call('POST', `/api/projects/${id}/stop`);
  assert.deepEqual(await told({ refill: [true, 45] }), [['refill', 0]]);
  assert.deepEqual(await told({ refill: [true, null] }), [['refill', 0]]);
  assert.deepEqual(await told({ refill: [false, 45] }), []);
});
