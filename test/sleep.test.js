// SPDX-License-Identifier: AGPL-3.0-or-later
// The computer of the hub sleeps. On some systems the stopwatch of a program stands still meanwhile, but
// pumps, people and controllers do not. Whatever the system, the time asleep has to count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newState, noteSent, step } from '../server/limits.js';
import { Hub, NodeClient, MINUTE, SECOND } from './support/hub.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A time zone in which it is about noon, so that no test runs over midnight. */
const noon = (at) => {
  const k = 12 - new Date(at).getUTCHours();
  return `Etc/GMT${k > 0 ? `-${k}` : k < 0 ? `+${-k}` : ''}`;
};

async function setUp(t, limits) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const base = `/api/projects/${id}`;
  if (limits) {
    const a = (await owner.call('GET', `${base}/automation`)).data;
    assert.equal((await owner.call('PUT', `${base}/automation`, { base: a.base, doc: { ...a.doc, timeZone: noon(hub.now()), limits: { refill: limits } } })).status, 200);
  }
  await owner.stepUp();
  await owner.call('PATCH', base, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const post = (what, body = {}) => owner.call('POST', `${base}/${what}`, body);
  const command = (value, more) => post('commands', { channel: 'refill', value, source: 'live hardware', ...more });
  const sync = async (refill, acks = []) => (await node.sync({ values: { refill }, acks })).data.commands.filter((c) => c.channel === 'refill');
  const clock = async () => (await owner.call('GET', base)).data.clock;
  return { hub, owner, base, post, command, sync, clock };
}

test('a press from before or during a sleep of the hub does not switch anything on after it', async (t) => {
  for (const kind of ['sleep', 'setClock']) { // a paused virtual machine only notices by its date and time
    const { hub, command, sync, clock } = await setUp(t);
    await sync(0);
    const seen = await clock();
    await hub[kind](5 * MINUTE);
    await wait(2500);
    for (const pressed of [seen, seen + 2 * SECOND]) assert.equal((await command(1, { pressed })).data.error, 'too_late', kind);
    assert.deepEqual(await sync(0), []);
    assert.equal((await command(1, { pressed: await clock() })).status, 200, 'the page has asked for the time again');
    assert.equal((await sync(0))[0].value, 1);
  }
});

test('"off" and the emergency stop work right through it', async (t) => {
  const { hub, command, post, sync, clock } = await setUp(t);
  await command(1);
  const [on] = await sync(0);
  await sync(1, [on.id]);
  const seen = await clock();
  await command(0, { pressed: seen });
  await hub.sleep(10 * MINUTE);
  await wait(1500);
  let [off] = await sync(1);
  assert.equal(off?.value, 0, 'given before it, and not confirmed');
  assert.equal((await command(0, { pressed: seen })).status, 200, 'an old one');
  [off] = await sync(1);
  await sync(0, [off.id]);
  await hub.sleep(MINUTE);
  assert.equal((await post('stop')).data.stop, true);
  assert.equal((await sync(1))[0]?.value, 0);
});

test('an "off" that waits for its confirmation is in the first answer after a long sleep', async (t) => {
  const { hub, command, sync } = await setUp(t);
  await command(1);
  const [on] = await sync(0);
  await sync(1, [on.id]);
  await command(0);
  await sync(1);
  await hub.sleep(20 * MINUTE);
  assert.equal((await sync(1))[0]?.value, 0);
});

test('the time asleep counts for the longest run and for the break', async (t) => {
  const { hub, command, sync } = await setUp(t, { maxOnSec: 120, minOffSec: 300 });
  await command(1);
  const [on] = await sync(0);
  await sync(1, [on.id]);
  await wait(1200);
  await sync(1);
  await hub.sleep(3 * MINUTE);
  await sync(1);
  await wait(1200);
  const [off] = await sync(1);
  assert.equal(off?.value, 0, 'it ran for longer than it may');
  await sync(0, [off.id]);
  await wait(1200);
  await sync(0);
  assert.equal((await command(1)).status, 409);
  await hub.sleep(6 * MINUTE);
  await sync(0);
  await wait(1200);
  assert.equal((await command(1)).status, 200, 'the break is over');
});

test('after a night asleep, only the time since midnight belongs to the new day', () => {
  const doc = { sensors: {}, limits: { pump: { maxDailySec: 7200 } }, programs: [] }, channels = [{ key: 'pump', kind: 'actuator', type: 'boolean', min: 0, max: 1 }];
  const state = newState(), HOUR = 3600;
  const look = (elapsed, date, sec) => step(doc, channels, state, { elapsed: elapsed * 1000, at: { date, weekday: 1, sec }, readings: { pump: { v: 1, age: 0 } }, stop: false, programsOn: false, targets: {}, today: sec * 1000 });
  noteSent(state, 'pump', 1);
  look(0, '2026-03-09', 23 * HOUR);
  look(600, '2026-03-09', 23 * HOUR + 600);
  assert.equal(state.outs.pump.daily, 600_000);
  look(2 * HOUR, '2026-03-10', HOUR + 600);
  assert.equal(state.outs.pump.daily, (HOUR + 600) * 1000);
  assert.equal(state.outs.pump.run, (2 * HOUR + 600) * 1000, 'the run itself goes on');
  look(2 * HOUR, '2026-03-10', 60);
  assert.equal(state.outs.pump.daily, (3 * HOUR + 600) * 1000, 'a date set back frees nothing');
});

test('a new date and time does not shorten a break', async (t) => {
  const { hub, command, sync } = await setUp(t, { minOffSec: 300 });
  await command(1);
  const [on] = await sync(0);
  await sync(1, [on.id]);
  await wait(1200);
  await command(0);
  const [off] = await sync(1);
  await sync(0, [off.id]);
  await wait(1200);
  await sync(0);
  await hub.setClock(60 * MINUTE);
  await sync(0);
  await wait(1200);
  assert.equal((await command(1)).status, 409);
});

test('a schedule neither starts late nor runs too long after a sleep', async (t) => {
  const hhmm = (at) => new Date(at).toISOString().slice(11, 16);
  for (const [name, from, to, before, after] of [
    ['missed while asleep', 4, 8, 0, 0],
    ['ended while asleep', -5, 5, 1, 0],
    ['began while asleep and goes on', 4, 30, 0, 1],
    ['the whole time', -5, 30, 1, 1],
  ]) {
    const { hub, owner } = await Hub.claimed(t);
    const { id } = await owner.project();
    const url = `/api/projects/${id}`, value = async () => (await owner.call('GET', url)).data.project.values.refill?.v;
    const { doc, base } = (await owner.call('GET', `${url}/automation`)).data, t0 = hub.now();
    const program = { id: 'p', name: 'Refill', on: true, output: 'refill', value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: hhmm(t0 + from * MINUTE), to: hhmm(t0 + to * MINUTE) };
    assert.equal((await owner.call('PUT', `${url}/automation`, { base, doc: { ...doc, timeZone: 'UTC', programs: [program] } })).status, 200);
    await owner.call('POST', `${url}/automation/preview`, {});
    await owner.stepUp();
    assert.equal((await owner.call('POST', `${url}/automation/on`, {})).data.enabled, true);
    await wait(2200);
    assert.equal(await value(), before, name);
    await hub.sleep(12 * MINUTE);
    await wait(2200);
    assert.equal(await value(), after, name);
    if (after) {
      await hub.sleep(30 * MINUTE);
      await owner.refresh();
      await wait(2200);
      assert.equal(await value(), 0, `${name}, and over by now`);
    }
    await hub.stop();
  }
});

test('after a sleep, limits on requests start again and a silent controller is offline until it answers', async (t) => {
  const { hub, owner, base, sync } = await setUp(t);
  await sync(0);
  for (let i = 0; i < 10; i++) await owner.call('POST', '/api/auth/stepup', { code: '000000' });
  assert.equal((await owner.stepUp()).status, 429);
  const online = async () => (await owner.call('GET', base)).data.project.nodeList[0].online;
  await hub.sleep(16 * MINUTE);
  assert.equal((await owner.stepUp()).status, 200);
  assert.equal(await online(), false);
  await sync(0);
  assert.equal(await online(), true);
});
