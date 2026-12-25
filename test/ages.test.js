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
  assert.deepEqual(timed([true, 31 * 86_400], 9e5), { value: true, t: null }, 'too long ago to go by it');
  for (const bad of [[], [21.5], [21.5, -1], [21.5, 1.5], [21.5, '75'], [21.5, 1e300], [21.5, undefined], [21.5, [1]], [21.5, 1, 2]]) assert.equal(timed(bad, 9e5), null, JSON.stringify(bad));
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

  await stream.until(() => stream.all.some((e) => e.data.v?.water_temp === 24)); // it can come after the reply to the program
  const told = stream.all.filter((e) => e.event === 'telemetry' && 'water_temp' in e.data.v);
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

test('one message is enough for an alert, if its program goes on repeating it', async (t) => {
  const { hub, alerts } = await setUp(t);
  const rest = { refill: false, water_temp: 21.5 };
  await hub.advance(HOUR);
  assert.deepEqual(await alerts(60, () => ({ values: { ...rest, tank_level: 60 } })), []);
  assert.deepEqual(await alerts(40, (i) => ({ values: { ...rest, tank_level: [10, i + 2] } })), [], 'not for a moment');
  assert.deepEqual(await alerts(60, (i) => ({ values: { ...rest, tank_level: [10, i + 42] } })), ['low tank_level']);
  assert.deepEqual(await alerts(120, (i) => ({ values: { ...rest, tank_level: [60, i + 2] } })), [], 'and for its end');
});

test('a reading does not look newer after the clock was set back', async (t) => {
  const { hub, owner, project, say, near } = await setUp(t);
  await hub.advance(6 * HOUR);
  const measured = hub.now() - 3 * HOUR, body = (at) => ({ values: { tank_level: 60, water_temp: [21.5, Math.round((hub.now() - at) / 1000)] } });
  for (let i = 0; i < 3; i++) { await say(body(measured)); await hub.live(5); }
  near((await project()).values.water_temp.t, measured);
  await hub.setClock(-2 * HOUR);
  await owner.refresh();
  for (let i = 0; i < 3; i++) { await say(body(measured - 2 * HOUR)); await hub.live(5); }
  near((await project()).values.water_temp.t, measured - 2 * HOUR, 'three hours old, as before');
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
  assert.deepEqual(await told({ refill: [false, 45] }), [['refill', 0]], 'it may have been switched on since');
  const [stop] = (await say({ values: { refill: [false, 50] } })).commands;
  assert.deepEqual(await told({ refill: [false, 55] }, [stop.id]), []);
  assert.deepEqual(await told({ refill: [false, 60] }), [], 'it has confirmed that');
  assert.deepEqual(await told({ refill: [true, 2] }), [['refill', 0]]);
});

/** A pump that reports with an age, under a limit of two minutes. `at(state, ms)`: since when it says so. */
async function pump(t, limits = { maxOnSec: 120, minOffSec: 10 }) {
  const all = await setUp(t), { hub, owner, id, say } = all, sent = [];
  const { base, doc } = (await owner.call('GET', `/api/projects/${id}/automation`)).data;
  assert.equal((await owner.call('PUT', `/api/projects/${id}/automation`, { base, doc: { ...doc, timeZone: hub.noonZone(), limits: { refill: limits } } })).status, 200);
  await hub.advance(HOUR);
  const pump = {
    ...all, sent,
    command: async (value) => { const r = await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value, source: 'live hardware' }); return r.data.message ?? 'ok'; },
    /** Goes on for so many seconds with what `reading` gives at each second. It confirms every command, whatever the pump does. */
    async run(seconds, reading, stopAt = () => false) {
      let acks = pump.acks || [];
      for (let i = 0; i < seconds; i += 5) {
        const { commands } = await say({ values: { refill: reading() }, acks });
        acks = commands.map((c) => c.id);
        sent.push(...commands.map((c) => c.value));
        if (stopAt(commands)) break;
        await hub.live(5);
      }
      pump.acks = acks;
    },
    since: (value, at) => () => { const age = Math.floor((hub.now() - at) / 1000); return age < 2 ? value : [value, age]; },
  };
  return pump;
}

test('a pump that is switched on at the device is stopped by its limit, also if its report is old', async (t) => {
  for (const unknown of [false, true]) {
    await t.test(unknown ? 'nobody knows how old' : 'with its age', async (t) => {
      const { hub, command, run, since, sent } = await pump(t);
      await run(20, () => false);
      assert.equal(await command(0), 'ok'); // confirmed once
      await run(20, () => false);
      assert.ok(sent.includes(0));
      sent.length = 0;
      const on = since(true, hub.now());
      await run(100, unknown ? () => [true, null] : on);
      assert.deepEqual(sent, [], 'not yet');
      await run(60, unknown ? () => [true, null] : on, (list) => list.length);
      assert.deepEqual(sent, [0], 'after two minutes');
    });
  }
});

test('a pump that has stopped by itself does not go on counting while its report gets older', async (t) => {
  const { hub, command, run, since, sent, owner, id } = await pump(t, { maxOnSec: 120 });
  await run(10, () => false);
  assert.equal(await command(1), 'ok');
  await run(10, () => false, (list) => list.length);
  await run(35, since(true, hub.now()));
  await run(600, since(false, hub.now()));
  assert.deepEqual(sent, [1], 'nothing had to be stopped');
  const { outputs } = (await owner.call('GET', `/api/projects/${id}/automation`)).data;
  assert.ok(outputs.refill.todayMs < 60_000, `it ran for half a minute, not ${outputs.refill.todayMs / 1000} s`);
  assert.equal(await command(1), 'ok');
});

test('an old "off" does not hide a pump that was switched on since', async (t) => {
  for (const [name, later] of [['from before the command', -20 * SECOND], ['from just before the controller carried it out', SECOND]]) {
    await t.test(name, async (t) => {
      const { hub, command, run, since, sent } = await pump(t);
      await run(20, () => false);
      const off = since(false, hub.now() + later);
      assert.equal(await command(1), 'ok');
      await run(100, off); // it confirms, but says nothing new
      assert.deepEqual(sent, [1]);
      await run(60, off, (list) => list.some((c) => c.value === 0));
      assert.deepEqual(sent, [1, 0], 'it may well be running');
    });
  }
});

test('an "off" that was confirmed before the clock was set back does not count for what comes after it', async (t) => {
  for (const aged of [false, true]) {
    await t.test(aged ? 'with an age' : 'from now', async (t) => {
      const { hub, owner, command, run, sent } = await pump(t);
      await run(10, () => false);
      assert.equal(await command(1), 'ok');
      await run(20, () => true);
      assert.equal(await command(0), 'ok');
      await run(20, () => false);
      assert.deepEqual(sent.splice(0), [1, 0]);
      await hub.setClock(-3 * HOUR);
      await owner.refresh();
      await run(10, () => false);
      await run(100, () => (aged ? [true, 2] : true));
      assert.deepEqual(sent, [], 'switched on at the device');
      await run(60, () => (aged ? [true, 2] : true), (list) => list.length);
      assert.deepEqual(sent, [0], 'after two minutes');
    });
  }
});

test('only an "off" from now, or one that was confirmed, ends the running time of an output', async (t) => {
  const { hub, command, run, since, sent } = await pump(t, { maxOnSec: 30 });
  const forms = { now: () => (value) => () => value, '20 s ago': () => (value) => since(value, hub.now() - 20 * SECOND), '5 min ago': () => (value) => since(value, hub.now() - 5 * MINUTE), unknown: () => (value) => () => [value, null] };
  for (const [on, isOn] of Object.entries(forms)) for (const [off, isOff] of Object.entries(forms)) {
    const what = `on: ${on}, off: ${off}`;
    // It was switched off by the owner, and that was long ago.
    await command(0);
    await run(15, () => false);
    await hub.advance(10 * MINUTE);
    await run(5, () => false);
    await hub.advance(6 * MINUTE);
    sent.length = 0;
    await run(10, isOn()(true));
    const says = isOff()(false);
    if (off === 'now') {
      await run(60, says);
      assert.deepEqual(sent, [], what);
      continue;
    }
    await run(60, says, (list) => list.length);
    assert.deepEqual(sent, [0], what);
    await run(60, says);
    assert.deepEqual(sent, [0], `${what}: confirmed, so it is not told again`);
  }
});

test('an "off" that is a little old is confirmed at once, if nobody wants the output to run', async (t) => {
  const { hub, command, run, sent, owner, id } = await pump(t, { maxDailySec: 1800 });
  await run(10, () => true);
  assert.equal(await command(0), 'ok');
  await run(10, () => false);
  await run(5, () => true); // sent before the controller carried out the "off", and late
  sent.length = 0;
  await run(HOUR / SECOND, () => [false, 3]);
  assert.deepEqual(sent, [0], 'once');
  const today = async () => (await owner.call('GET', `/api/projects/${id}/automation`)).data.outputs.refill.todayMs;
  assert.ok(await today() < 60_000, `${await today() / 1000} s`);

  // Switched on, and it has not reported yet that it runs. An "off" from before does not take that back.
  assert.equal(await command(1), 'ok');
  sent.length = 0;
  await run(40, () => [false, 3]);
  await run(20, () => [true, 3]);
  await run(300, () => [false, 3]);
  assert.deepEqual(sent, [1]);
  assert.ok(await today() > 300_000, 'nobody knows that it has stopped');
  assert.equal(await command(0), 'ok');
  await run(10, () => [false, 3]);
  const after = await today();
  await run(60, () => [false, 3]);
  assert.equal(await today(), after);
  await hub.advance(SECOND);
});

test('a valve that comes to rest just above "off" is off, also if all of its reports are a little old', async (t) => {
  const { hub, owner, id, say } = await setUp(t);
  const valve = { key: 'valve', label: 'Valve', kind: 'actuator', type: 'number', unit: '%', min: 0, max: 100, step: 1 };
  assert.equal((await owner.call('PUT', `/api/projects/${id}/design`, { channels: [valve] })).status, 200);
  const automation = async () => (await owner.call('GET', `/api/projects/${id}/automation`)).data, { base, doc } = await automation();
  assert.equal((await owner.call('PUT', `/api/projects/${id}/automation`, { base, doc: { ...doc, limits: { valve: { maxOnSec: 60, minOffSec: 10 } } } })).status, 200);
  const sent = [];
  let acks = [];
  const run = async (seconds, value) => {
    for (let i = 0; i < seconds; i += 5) {
      const { commands } = await say({ values: { valve: [value, 3] }, acks });
      acks = commands.map((c) => c.id);
      sent.push(...commands.map((c) => c.value));
      await hub.live(5);
    }
  };
  const command = async (value) => (await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve', value, source: 'live hardware' })).status;
  await run(10, 2);
  assert.equal(await command(50), 200);
  await run(30, 50);
  assert.equal(await command(0), 200);
  await run(60, 2);
  sent.length = 0;
  await run(300, 2);
  assert.deepEqual(sent, []);
  assert.ok((await automation()).outputs.valve.todayMs < 90_000);
  assert.equal(await command(50), 200, 'it may run again');
});

test('an output whose controller was replaced while it ran is off when the new controller says so', async (t) => {
  const { hub, owner, id, command, run, since, sent } = await pump(t);
  await run(10, () => false);
  assert.equal(await command(1), 'ok');
  await run(30, () => true);
  await owner.stepUp();
  const next = await NodeClient.add(hub, owner, id, 'New program'), state = async () => (await owner.call('GET', `/api/projects/${id}/automation`)).data.outputs.refill;
  let acks = [];
  const runNext = async (seconds) => {
    for (let i = 0; i < seconds; i += 5) {
      const { status, data } = await next.sync({ values: { refill: [false, 3] }, acks });
      assert.equal(status, 200);
      acks = data.commands.map((c) => c.id);
      await hub.live(5);
    }
  };
  await runNext(180);
  assert.equal((await state()).refused, null);
  assert.equal(await command(1), 'ok');
  assert.equal(await command(0), 'ok');
  await runNext(20);

  // The old one is back, and still runs it. It is told to stop, and counts until it has.
  sent.length = 0;
  const on = since(true, hub.now() - 10 * SECOND);
  await run(5, on);
  assert.deepEqual(sent, [0]);
});

test('a report from before that cannot be true does not keep a command from its controller', async (t) => {
  const { owner, id, command, say } = await pump(t);
  assert.equal(await command(1), 'ok');
  const [on] = (await say({ values: {} })).commands;
  assert.equal(on.value, 1);
  assert.equal((await owner.call('POST', `/api/projects/${id}/stop`)).status, 200);
  const { commands, accepted } = await say({ values: { refill: [2e9, 3] }, acks: [on.id] });
  assert.equal(accepted, 0);
  assert.equal(commands.find((c) => c.channel === 'refill')?.value, 0);
});

test('an "off" that got lost is said again, also if nobody pressed it', async (t) => {
  const { hub, owner, id, say } = await pump(t, { maxDailySec: 1800 });
  const lost = async (seconds) => {
    let offs = 0;
    for (let i = 0; i < seconds; i += 5) { offs += (await say({ values: { refill: [false, 3] } })).commands.length ? 1 : 0; await hub.live(5); }
    return offs;
  };
  await say({ values: { refill: true } }); // at the device itself
  await hub.live(5);
  assert.ok(await lost(20) > 0);
  for (const how of ['the controller did not confirm it in time', 'the hub was cut off']) {
    if (how === 'the hub was cut off') await hub.restart(); else await hub.advance(10 * MINUTE);
    await lost(5);
    assert.ok(await lost(20) > 0, how);
  }
  let acks = [], last;
  for (let i = 0; i < 1800; i += 5) {
    ({ commands: last } = await say({ values: { refill: [false, 3] }, acks }));
    acks = last.map((c) => c.id);
    await hub.live(5);
  }
  assert.deepEqual(last, []);
  assert.equal((await owner.call('GET', `/api/projects/${id}/automation`)).data.outputs.refill.refused, null);
});

test('a report from before an "on" does not take that back, however late it comes', async (t) => {
  const { command, run, sent } = await pump(t);
  await run(60, () => false);
  assert.equal(await command(1), 'ok');
  await run(5, () => [false, 3]);
  await run(5, () => [true, 40]); // it had run before, for a moment
  await run(90, () => [false, 3]);
  assert.deepEqual(sent, [1], 'it may still have to start');
  await run(60, () => [false, 3], (list) => list.length);
  assert.deepEqual(sent, [1, 0], 'until its limit');
});
