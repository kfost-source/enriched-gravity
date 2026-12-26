// SPDX-License-Identifier: AGPL-3.0-or-later
// An "off" that no controller has confirmed yet, with several controllers, and what limits and the emergency stop do meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { keepStops } from '../server/automation-restore.js';
import { forgetLastUsed } from '../server/older-copy.js';
import { Hub, MINUTE, NodeClient } from './support/hub.js';

const motor = { key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 0, max: 100, step: 1 };
const pump = { key: 'motor', label: 'Pump', kind: 'actuator', type: 'boolean' };

/** Live hardware with controllers A and B. */
async function setUp(t, channel = motor) {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), base = `/api/projects/${id}`;
  const design = async (...channels) => (await owner.call('PUT', `${base}/design`, { channels })).status;
  assert.equal(await design(channel), 200);
  await owner.call('PATCH', base, { sim: false });
  const pair = async (name) => {
    const node = await NodeClient.add(hub, owner, id, name);
    /** One sync. Resolves to what the motor is told. */
    const sync = async (v, acks = []) => {
      const r = await node.sync({ values: v === undefined ? {} : { motor: v }, acks });
      assert.equal(r.status, 200, r.text);
      return r.data.commands.filter((c) => c.channel === 'motor');
    };
    return { id: node.id, node, sync, told: async (v, acks) => (await sync(v, acks)).map((c) => Number(c.value)), confirm: async (v, after = v) => sync(after, (await sync(v)).map((c) => c.id)) };
  };
  return {
    hub, owner, base, design, pair, A: await pair('A'), B: await pair('B'),
    live: async (on) => assert.equal((await owner.call('PATCH', base, { sim: !on })).status, 200),
    /** A report counts as an answer up to 50 ms before the "off", as clocks go. So a moment passes first, or that is what the hub sees. */
    press: async (value, more = { source: 'live hardware' }) => { await hub.advance(100); const r = await owner.call('POST', `${base}/commands`, { channel: 'motor', value, ...more }); return r.status === 200 ? 200 : r.data.message; },
    limit: async (motor, more) => {
      await owner.stepUp();
      const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
      const r = await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, timeZone: hub.noonZone(), ...more, limits: { motor } } });
      assert.equal(r.status, 200, r.text);
    },
    /** An "off" of the owner that waits for a controller that has gone: A ran it, and B confirms. */
    async waitForA({ A, B }) {
      assert.equal(await this.press(40), 200);
      await A.confirm(0, 40);
      await B.sync(40);
      assert.equal(await this.press(0), 200);
      await B.confirm(40, 0);
      assert.deepEqual(await B.told(0), [], 'B is done');
    },
  };
}

test('an open "off" of an output that was taken out of the design in Simulation goes on in Live hardware', async (t) => {
  const { hub, A, B, press, live, design, owner, base } = await setUp(t);
  await A.sync(0);
  await B.sync();
  await press(0);
  await live(false);
  assert.equal(await design(), 200);
  await live(true);
  assert.deepEqual(await A.told(40), [0]);
  await hub.live(2);
  assert.deepEqual(await A.told(40), [0]);
  await hub.restart();
  assert.deepEqual(await A.told(40), [0], 'also after a restart');
  assert.deepEqual(await A.confirm(40), []);
  await B.confirm();
  assert.deepEqual([await A.told(40), await B.told()], [[], []], 'once it is confirmed, no more');
  assert.equal((await owner.call('GET', base)).data.project.channelDefs.length, 0);
});

test('an open "off" goes on when its output comes back into the design, in either source', async (t) => {
  for (const back of ['Live', 'Simulation']) await t.test(back, async (t) => {
    const { hub, A, press, live, design } = await setUp(t);
    await A.sync(0);
    await press(0);
    await live(false);
    await design();
    if (back === 'Live') await live(true);
    assert.deepEqual(await A.told(40), [0]);
    assert.equal(await design(motor), 200);
    if (back === 'Simulation') await live(true);
    await A.sync(40);
    await hub.live(1);
    const off = await A.sync(40);
    assert.deepEqual(off.map((c) => c.value), [0]);
    await A.sync(0, off.map((c) => c.id));
    await hub.live(12);
    assert.deepEqual(await A.told(0), []);
  });
});

test('on live hardware, a design cannot take an output away while its "off" is open', async (t) => {
  const { A, press, design } = await setUp(t);
  await A.sync(0);
  await press(0);
  assert.equal(await design(), 409);
  await A.confirm(0);
  assert.equal(await design(), 200);
});

test('in Simulation, a controller that reports the output is told, also when another one had it', async (t) => {
  const { A, B, press, live } = await setUp(t);
  await A.sync(0);
  await B.sync();
  await press(0);
  await live(false);
  assert.deepEqual(await B.told(40), [0]);
  await A.confirm(0);
  assert.deepEqual(await B.told(40), [0], 'the answer of A says nothing about B');
  await B.confirm(40);
  assert.deepEqual([await A.told(0), await B.told(40)], [[], []]);
});

test('what the owner presses in Simulation does not start the asking anew, and a new controller is asked, too', async (t) => {
  const { A, B, press, live, pair } = await setUp(t);
  await A.sync();
  await B.sync();
  await press(0);
  await live(false);
  let told = 0;
  for (let i = 0; i < 80; i++) {
    if (i % 10 === 5) await press(i % 20 === 5 ? 30 : 0, {});
    told += (await A.told()).length;
    await B.sync();
  }
  assert.equal(told, 60, 'given up');
  const C = await pair('C');
  assert.deepEqual(await C.told(), [0]);
  assert.deepEqual(await C.confirm(), []);
  assert.deepEqual(await A.told(), []);
  assert.deepEqual(await (await pair('D')).told(), [], 'it is confirmed now');
});

test('one report of "off" from each of two controllers is not two in a row', async (t) => {
  const { A, B, press, live } = await setUp(t);
  await A.sync(0);
  await press(0);
  await live(false);
  assert.deepEqual(await A.told(0), [0]);
  assert.deepEqual(await B.told(0), [0]);
  assert.deepEqual(await A.told(40), [0]);
});

for (const how of ['a limit', 'the emergency stop']) test(`${how} reaches an output that was started at the device while an "off" waits for another controller`, async (t) => {
  const x = await setUp(t), { hub, owner, base, B, limit } = x;
  if (how === 'a limit') await limit({ maxOnSec: 60, restSec: 60 });
  await x.waitForA(x);
  await hub.live(61);
  assert.deepEqual(await B.told(40), [], 'somebody starts it at the device');
  if (how === 'a limit') for (let i = 0; i < 31; i++) {
    await hub.live(2);
    if (i < 28) assert.deepEqual(await B.told(40), [], 'it may run for a minute');
    else await B.sync(40);
  }
  else assert.equal((await owner.call('POST', `${base}/stop`)).status, 200);
  await hub.live(1);
  assert.deepEqual(await B.told(40), [0]);
  await B.confirm(40, 0);
  assert.deepEqual(await B.told(0), []);
  await hub.live(12);
  await B.sync(40); // and once more
  await hub.live(12);
  assert.deepEqual(await B.told(40), [0]);
});

test('an "off" that the hub gave only to be sure is dropped once the output is started at the device', async (t) => {
  const { hub, A, limit } = await setUp(t, pump);
  await A.sync(false);
  await A.sync(true);
  await hub.live(10);
  assert.deepEqual(await A.told([false, 5]), [0], 'this reply gets lost');
  assert.deepEqual(await A.told(true), [], 'somebody starts it');
  await hub.live(20);
  assert.deepEqual(await A.told(true), []);
  // But not one that a limit wants as well.
  await limit({ maxOnSec: 5, restSec: 60 });
  for (let i = 0; i < 4; i++) { await A.sync(true); await hub.live(2); }
  await hub.live(8);
  assert.deepEqual(await A.told([false, 3]), [0]);
  assert.deepEqual(await A.told(true), [0]);
});

test('a report of "off" from before is not enough to move the safe value', async (t) => {
  const { A, owner, base } = await setUp(t);
  await A.sync([0, 5]);
  await owner.stepUp();
  const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
  await A.sync([0, 5]);
  const put = () => owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { motor: { safe: 5 } } } });
  assert.equal((await put()).data.error, 'output_not_off');
  await A.sync(0);
  assert.equal((await put()).status, 200);
});

test('a confirmed "off" from before the clock was set back does not count again when the clock has caught up', async (t) => {
  const { hub, A, press, limit, owner, base } = await setUp(t, pump);
  await limit({ maxOnSec: 3600 });
  await A.sync(false);
  await press(0);
  await A.confirm(false);
  await hub.setClock(-MINUTE);
  await A.sync(true); // it runs from here on, and says so every 10 seconds
  await hub.live(1);
  const today = async () => (await owner.call('GET', `${base}/automation`)).data.outputs.motor.todayMs, before = await today();
  for (let i = 1; i <= 80; i++) {
    if (i % 10 === 0) await A.sync(true);
    await hub.live(1);
  }
  assert.ok((await today()) - before >= 80_000, `${(await today()) - before} ms of 80 s are counted`);
});

/** Nobody has ever reported the output, it was switched off, and then taken out of the design and brought back in Live hardware. */
async function backAfter(x, meanwhile) {
  const { A, B, press, live, design } = x;
  await A.sync();
  await B.sync();
  await press(0);
  await live(false);
  await design();
  await live(true);
  await meanwhile();
  assert.equal(await design(motor), 200);
}

test('that one controller was given up does not end an "off" for another one that is away', async (t) => {
  const x = await setUp(t), { hub, A, B } = x;
  await backAfter(x, async () => { for (let i = 0; i < 70; i++) await A.sync(); });
  for (let i = 0; i < 40; i++) { await A.sync(); await hub.live(10); }
  assert.deepEqual(await B.told(), [0]);
});

test('a controller that was only asked about an "off" does not count as the one that has the output', async (t) => {
  const x = await setUp(t), { hub, A, B, press } = x;
  await backAfter(x, () => A.sync());
  assert.equal(await press(40), 200);
  assert.deepEqual([await A.told(), await B.told()], [[], []], 'nobody knows which one has it');
  await hub.live(3);
  await press(0);
  assert.deepEqual([await A.told(), await B.told()], [[0], [0]]);
});

test('an "off" that waits for a controller that has gone does not switch off again what was started at another one', async (t) => {
  const x = await setUp(t), { hub, B } = x;
  await x.waitForA(x);
  await hub.live(61);
  for (let i = 0; i < 80; i++) { assert.deepEqual(await B.told(40), [], `after ${i * 10} s`); await hub.live(10); }
});

test('an "off" of an AI connection also reaches what runs again while the "off" of the owner waits', async (t) => {
  const x = await setUp(t), { hub, owner, base, B } = x;
  await owner.stepUp();
  assert.equal((await owner.call('PATCH', base, { aiControl: true })).status, 200);
  const { token } = await owner.token(['read', 'control']);
  await x.waitForA(x);
  await hub.live(61);
  assert.deepEqual(await B.told(40), []);
  await hub.tool(token, 'send_command', { project_id: base.split('/').pop(), channel: 'motor', value: 0 });
  assert.deepEqual(await B.told(40), [0]);
});

test('a late answer to an earlier "off" is no answer to the emergency stop', async (t) => {
  const { hub, owner, base, A, B, press } = await setUp(t);
  await press(40);
  await A.confirm(0, 40);
  await B.sync(40);
  await press(0);
  const ids = (await B.sync(40)).map((c) => c.id);
  assert.deepEqual(await B.told(0, ids), []);
  await owner.call('POST', `${base}/stop`);
  await hub.live(1);
  assert.deepEqual(await B.told(40, ids), [0]);
});

test('an "off" of an AI connection is not answered by what a controller did before it', async (t) => {
  for (const reports of [true, false]) await t.test(reports ? 'reported' : 'not reported', async (t) => {
    const { hub, owner, base, A, B, press } = await setUp(t), say = (v) => (reports ? v : undefined);
    await owner.call('DELETE', `/api/nodes/${B.id}`);
    await owner.stepUp();
    assert.equal((await owner.call('PATCH', base, { aiControl: true })).status, 200);
    const { token } = await owner.token(['read', 'control']);
    await press(40);
    await A.confirm(say(0), say(40));
    await press(0);
    const ids = (await A.sync(say(40))).map((c) => c.id); // carried out, and the answer comes with the next sync
    assert.equal(ids.length, 1);
    await hub.live(1); // somebody starts it at the device
    await hub.tool(token, 'send_command', { project_id: base.split('/').pop(), channel: 'motor', value: 0 });
    const off = await A.sync(say(40), ids);
    assert.deepEqual(off.map((c) => c.value), [0]);
    await A.sync(say(0), off.map((c) => c.id));
    await hub.live(12);
    assert.deepEqual(await A.told(say(0)), [], 'and it ends');
  });
});

test('during a stop, a controller that does not report its output is asked again, also while another one is away', async (t) => {
  const { hub, owner, base, A, B } = await setUp(t);
  await A.sync();
  await B.sync();
  await owner.call('POST', `${base}/stop`);
  await B.confirm();
  await A.sync(); // told, and gone
  let told = 0;
  for (let i = 0; i < 12; i++) {
    await hub.live(10);
    told += (await B.told()).length;
  }
  assert.ok(told >= 10, `${told} times in two minutes`);
});

test('an answer that is repeated because replies were lost does not end the "off" of a stop', async (t) => {
  const { hub, owner, base, A, B, press } = await setUp(t);
  await A.sync();
  await B.sync();
  await press(0);
  const ids = (await B.sync()).map((c) => c.id);
  await B.sync(undefined, ids); // the reply is lost
  await hub.live(60);
  await owner.call('POST', `${base}/stop`);
  await hub.live(1);
  await B.sync(undefined, ids); // and this one
  let told = (await B.told(undefined, ids)).length;
  for (let i = 0; i < 6; i++) {
    await hub.live(10);
    told += (await B.told()).length;
  }
  assert.ok(told >= 5, `${told} times in a minute`);
});

test('the refusal says how to take out an output that no controller has', async (t) => {
  const { hub, owner, base, A, B, live, design } = await setUp(t);
  await owner.call('DELETE', `/api/nodes/${A.id}`);
  await B.sync(); // it only has sensors, and is away from now on
  await owner.call('POST', `${base}/stop`);
  await owner.stepUp();
  assert.equal((await owner.call('POST', `${base}/stop/release`)).status, 200);
  await hub.live(30);
  const r = await owner.call('PUT', `${base}/design`, { channels: [] });
  assert.equal(r.status, 409);
  assert.match(r.data.message, /not connected to any controller can be changed or removed in Simulation/);
  await live(false);
  assert.equal(await design(), 200);
  await live(true);
});

/** An AI connection that may switch things. Resolves to what sends its commands. */
async function agentOf({ hub, owner, base }) {
  await owner.stepUp();
  assert.equal((await owner.call('PATCH', base, { aiControl: true })).status, 200);
  const { token } = await owner.token(['read', 'control']);
  return async (value) => {
    await hub.advance(100);
    const r = await hub.tool(token, 'send_command', { project_id: base.split('/').pop(), channel: 'motor', value });
    assert.ok(!r.isError, r.text);
  };
}

test('of two controllers that report the same output, the answer of one does not end the "off" for the other', async (t) => {
  const { hub, A, B, press } = await setUp(t);
  await A.sync(0);
  await B.sync(0); // and somebody starts it at A
  await press(0);
  await B.confirm(0);
  assert.deepEqual(await A.told(40), [0]);
  await A.confirm(40, 0);
  await hub.live(12);
  assert.deepEqual([await A.told(0), await B.told(0)], [[], []]);
});

for (const how of ['the owner', 'an AI connection']) test(`an "off" of ${how} that waits for a controller that has gone is not said again to the others, also after a restart`, async (t) => {
  const x = await setUp(t), { hub, A, B, press } = x, agent = await agentOf(x);
  await press(40);
  await A.confirm(0, 40);
  await B.sync(40);
  await (how === 'the owner' ? press(0) : agent(0));
  await B.confirm(40, 0);
  await hub.live(61);
  const none = async (times) => { for (let i = 0; i < times; i++) { assert.deepEqual(await B.told(40), [], `round ${i}`); await hub.live(10); } };
  await none(40);
  await hub.restart();
  await none(4);
  await hub.cutOff();
  await none(4);
  assert.deepEqual(await A.told(), [0], 'the one that was gone is still asked');
});

test('a limit that waits for a controller that has gone does not switch off what was started later', async (t) => {
  const x = await setUp(t), { hub, A, B, press, limit } = x;
  await limit({ maxOnSec: 60, restSec: 20 });
  await press(40);
  await A.confirm(0, 40);
  await B.sync(40);
  for (let i = 0; i < 7; i++) { await hub.live(10); if (i < 6) await B.sync(40); }
  assert.deepEqual((await B.confirm(40, 0)).length, 0);
  for (let i = 0; i < 40; i++) { await hub.live(10); await B.sync(0); } // the command from back then has ended
  for (let i = 0; i < 5; i++) { assert.deepEqual(await B.told(40), [], `after ${i * 10} s`); await hub.live(10); }
  await hub.live(20);
  assert.deepEqual(await B.told(40), [0], 'but the limit holds');
});

test('an "off" of an AI connection goes on in Simulation, and is not said an hour later', async (t) => {
  const x = await setUp(t), { hub, A, B, live, owner } = x, agent = await agentOf(x);
  await owner.call('DELETE', `/api/nodes/${B.id}`);
  await A.sync();
  await agent(0);
  await live(false);
  assert.deepEqual(await A.told(), [0]);
  await A.confirm();
  await hub.live(3600);
  await live(true);
  await hub.live(2);
  assert.deepEqual(await A.told(40), []);
});

test('an "off" is not forgotten when the clock is set back', async (t) => {
  const { hub, A, B, press, owner } = await setUp(t);
  await owner.call('DELETE', `/api/nodes/${B.id}`);
  await A.sync(0);
  await hub.live(2);
  await press(0);
  await hub.setClock(-MINUTE);
  await hub.live(90);
  await hub.cutOff();
  await hub.live(2);
  await A.sync(40);
  await hub.live(1);
  assert.deepEqual(await A.told(40), [0]);
});

test('the emergency stop on live hardware reaches an output that is no longer in the design', async (t) => {
  const { hub, A, B, press, live, design, owner, base } = await setUp(t);
  await owner.call('DELETE', `/api/nodes/${B.id}`);
  await A.sync(0);
  await press(0);
  await live(false);
  await design({ ...motor, key: 'other' });
  await live(true);
  await A.confirm(40, 0);
  assert.deepEqual(await A.told(40), []);
  await owner.call('POST', `${base}/stop`);
  await hub.live(2);
  const { limits } = (await A.node.sync({ values: { motor: 40 }, limits: 0 })).data; // a controller takes only what is in its set
  const set = JSON.parse(limits.set);
  assert.ok(set.stop && set.channels.some((c) => c.key === 'motor') && set.limits.motor.safe === 0);
  assert.deepEqual([await A.told(40), await A.confirm(40, 0), await A.told(0)], [[0], [], []]);
});

test('an "off" of an AI connection is asked for until each controller has carried it out, also one that does not report', async (t) => {
  for (const how of ['power cut', 'wait']) await t.test(how, async (t) => {
    const x = await setUp(t), { hub, A, B, press } = x, agent = await agentOf(x);
    await press(40);
    await A.confirm(0, 40);
    await B.sync(40);
    await press(0);
    await A.confirm();
    await hub.live(1); // which is saved
    await agent(0); // somebody has started it at A
    if (how === 'power cut') await hub.cutOff(); // at once
    else for (let i = 0; i < 40; i++) await hub.live(10);
    await hub.live(2);
    assert.deepEqual(await A.told(), [0]);
  });
});

test('an earlier answer, repeated because a reply was lost, does not end an "off" that was asked for anew', async (t) => {
  const x = await setUp(t), { hub, A, B, press, owner } = x, agent = await agentOf(x);
  await owner.call('DELETE', `/api/nodes/${B.id}`);
  await A.sync(40);
  await press(0);
  const ids = (await A.sync(40)).map((c) => c.id);
  await hub.live(1);
  await agent(0);
  assert.equal((await A.sync(40, ids)).length, 1, 'this reply is lost');
  assert.deepEqual(await A.told(40, ids), [0]);
  assert.deepEqual(await A.told(40), [0]);
  await A.confirm(40, 0);
  await hub.live(12);
  assert.deepEqual(await A.told(0), []);
});

test('a valve that comes to rest at 2 % is closed, also while an earlier controller has not answered', async (t) => {
  const { hub, A, B, press, owner, base, limit } = await setUp(t);
  await limit({ maxOnSec: 3600 }, { timeZone: hub.noonZone() });
  await press(40);
  await A.confirm(0, 40);
  await B.sync(40);
  await press(0);
  for (let i = 0; i < 12; i++) { await B.confirm(2); await hub.live(5); }
  const time = async () => (await owner.call('GET', `${base}/automation`)).data.outputs.motor.todayMs, before = await time();
  for (let i = 0; i < 12; i++) { await B.sync(2); await hub.live(5); }
  assert.equal(await time(), before);
  await B.sync(40);
  await hub.live(5);
  assert.ok((await time()) > before, 'and it counts again when it opens');
});

for (const zero of [[0, 5], 0]) test(`an output whose controller refused to switch it on does not count as running, reported as ${JSON.stringify(zero)}`, async (t) => {
  const { hub, owner, base, press, limit } = await setUp(t), id = base.split('/').pop();
  for (const n of (await owner.call('GET', `${base}/nodes`)).data.nodes ?? []) await owner.call('DELETE', `/api/nodes/${n.id}`);
  const C = await NodeClient.add(hub, owner, id, 'C'), sync = async (more) => (await C.sync({ values: { motor: zero }, ...more })).data.commands;
  await limit({ maxOnSec: 3600 }, { timeZone: hub.noonZone() });
  await sync();
  await press(0);
  await sync({ acks: (await sync()).map((c) => c.id) });
  await press(40);
  const [on] = await sync();
  assert.equal(on.value, 40);
  await sync({ refused: { [on.id]: 'it is locked' } });
  await hub.live(1);
  const time = async () => (await owner.call('GET', `${base}/automation`)).data.outputs.motor.todayMs, before = await time();
  for (let i = 0; i < 6; i++) { await hub.live(10); await sync(); }
  assert.equal(await time(), before);
  if (zero === 0) assert.equal((await owner.call('PUT', `${base}/design`, { channels: [{ ...motor, max: 90 }] })).status, 200);
});

test('an output that creeps away from "off" counts as running until a second "off" is confirmed', async (t) => {
  const { hub, A, B, press, limit, owner, base } = await setUp(t);
  await owner.call('DELETE', `/api/nodes/${B.id}`);
  await limit({ maxOnSec: 3600 }, { timeZone: hub.noonZone() });
  await A.sync(40);
  await press(0);
  await A.confirm(40, 4);
  const time = async () => (await owner.call('GET', `${base}/automation`)).data.outputs.motor.todayMs, before = await time();
  for (let i = 0; i < 20; i++) { await A.sync(4.9); await hub.live(5); }
  assert.ok((await time()) - before > 80_000, `${(await time()) - before} ms of 100 s`);
});

/** A has gone and still has to answer an "off", B has carried it out. */
async function halfDone(t) {
  const x = await setUp(t);
  await x.waitForA(x);
  return x;
}
const asked = async ({ hub }, B, v) => {
  const told = [];
  for (let i = 0; i < 4; i++) { told.push(...await B.told(v)); await hub.live(5); }
  return told;
};

test('what a controller has carried out says nothing about another safe value that was set in Simulation', async (t) => {
  const x = await halfDone(t), { live, limit, B } = x;
  await live(false);
  await limit({ safe: 20 });
  await live(true);
  assert.ok((await asked(x, B, 0)).includes(20));
});

test('what runs on the way back from Simulation is switched off, also if it was off before', async (t) => {
  const x = await halfDone(t), { hub, live, B } = x;
  await hub.live(5);
  await B.sync(40);
  await live(false);
  await hub.live(400);
  await live(true);
  assert.ok((await asked(x, B, 40)).includes(0));
});

test('an "off" that is confirmed is over, also when the project goes to Simulation at once', async (t) => {
  const { hub, A, B, press, live, owner } = await setUp(t);
  await owner.call('DELETE', `/api/nodes/${B.id}`);
  await A.sync(0);
  await hub.live(1);
  await press(0);
  await A.confirm(0);
  await live(false);
  assert.deepEqual([await A.told(40), await A.told(40)], [[], []]);
});

for (const how of ['answers', 'is deleted']) test(`once the controller that was gone ${how}, what was started later at another one still runs on`, async (t) => {
  const x = await halfDone(t), { hub, owner, A, B } = x;
  await hub.live(61);
  await B.sync(40);
  if (how === 'answers') await A.confirm();
  else await owner.call('DELETE', `/api/nodes/${A.id}`);
  assert.deepEqual(await asked(x, B, 40), []);
  await hub.live(20);
  assert.deepEqual(await asked(x, B, 40), []);
});

test('the emergency stop leaves alone what an AI connection made up in Simulation', async (t) => {
  const { hub, owner, base, A, live, design } = await setUp(t);
  await A.sync(0);
  await live(false);
  await design(motor, { ...motor, key: 'heater', min: 50 });
  await design(motor);
  await owner.call('POST', `${base}/stop`);
  await hub.live(1);
  const { commands } = (await A.node.sync({ values: { motor: 0, heater: 0 } })).data;
  assert.deepEqual(commands.filter((c) => c.channel === 'heater'), []);
});

/** Restarts as for an update. Resolves to what undoes it: the database from before is put back. */
async function tryUpdate(hub) {
  const db = path.join(hub.dataDir, fs.readdirSync(hub.dataDir).find((n) => n.endsWith('.db'))), before = path.join(hub.dataDir, 'before.sqlite');
  const using = (file, fn) => { const d = new DatabaseSync(file); try { return fn(d); } finally { d.close(); } };
  await hub.restart(() => using(db, (d) => d.exec(`VACUUM INTO '${before}'`)));
  return async () => {
    await hub.restart(() => {
      using(before, (d) => keepStops(() => new DatabaseSync(db, { readOnly: true }), d));
      for (const end of ['', '-wal', '-shm']) fs.rmSync(db + end, { force: true });
      fs.renameSync(before, db);
      forgetLastUsed(hub.dataDir);
    });
    await hub.live(2);
  };
}

// Somebody has started it again at a controller that carried out the "off" before.
const OFFS = {
  'an "off" of the owner': async ({ press }) => press(0),
  'an "off" of an AI connection': async (x) => x.agent(0),
  'the emergency stop': async ({ owner, base }) => owner.call('POST', `${base}/stop`),
  'a stop that is released at once': async ({ owner, base }) => {
    await owner.call('POST', `${base}/stop`);
    await owner.stepUp();
    assert.equal((await owner.call('POST', `${base}/stop/release`)).status, 200);
  },
};
for (const [name, off] of Object.entries(OFFS)) {
  test(`${name} also reaches a controller that carried out the one before and reports nothing`, async (t) => {
    for (const how of ['at once', 'after a restart', 'later']) await t.test(how, async (t) => {
      const x = await setUp(t), { hub, A, B, press, design } = x;
      x.agent = await agentOf(x);
      await press(40);
      await A.confirm(0, 40);
      await B.sync(40);
      await press(0);
      await A.confirm();
      await hub.live(12);
      if (how === 'after a restart') await hub.restart();
      await off(x);
      if (how === 'later') for (let i = 0; i < 38; i++) await hub.live(10);
      await hub.live(2);
      await B.confirm(40, 0); // the answer of the other one is not enough
      assert.equal(await design(), 409);
      assert.ok((await asked(x, A)).includes(0));
      await A.confirm();
      await hub.live(2);
      if (name !== 'the emergency stop') assert.deepEqual(await asked(x, A), [], 'and it is over once it is carried out');
    });
  });
  for (const reports of [true, false]) test(`${name}, given while an update was tried, still has to be carried out once the update is undone${reports ? '' : ', also by a controller that reports nothing'}`, async (t) => {
    const x = await setUp(t), { hub, B } = x;
    x.agent = await agentOf(x);
    await x.waitForA(x);
    await hub.live(12);
    const undo = await tryUpdate(hub);
    if (reports) await B.sync(40);
    await hub.live(2);
    await off(x);
    await hub.live(2);
    await undo();
    assert.ok((await asked(x, B, reports ? 40 : undefined)).includes(0));
  });
}
const off20 = ({ press, agent }, who) => (who === 'the owner' ? press(20) : agent(20));
/** Live hardware with a motor that runs at its only controller, and an AI connection. */
async function runningAtA(t) {
  const x = await setUp(t);
  x.agent = await agentOf(x);
  await x.owner.call('DELETE', `/api/nodes/${x.B.id}`);
  await x.press(40);
  await x.A.confirm(0, 40);
  await x.hub.live(2);
  return x;
}
for (const [name, before] of Object.entries({
  'when nothing was open before': async () => {},
  'after an "off" of the owner from before was carried out': async ({ press }) => press(0),
})) test(`an "off" of an AI connection, given while an update was tried, still has to be carried out once the update is undone, ${name}`, async (t) => {
  const x = await runningAtA(t), { hub, A, agent } = x;
  await before(x);
  await hub.live(2);
  const undo = await tryUpdate(hub);
  if (name.startsWith('after')) {
    await A.confirm(40, 0);
    await hub.live(12);
  }
  await A.sync(40);
  await hub.live(1);
  await agent(0);
  await hub.live(2);
  await undo();
  assert.ok((await asked(x, A, 40)).includes(0));
  await A.confirm(40, 0);
  await hub.live(12);
  assert.deepEqual(await asked(x, A, 40), [], 'and it is over once it is carried out');
});

test('an "off" of an AI connection, given while an update was tried, is also for a controller that was told to run meanwhile and reports nothing', async (t) => {
  const x = await setUp(t), { hub, A, B, press } = x, agent = await agentOf(x);
  await A.sync();
  await B.sync(0);
  await hub.live(2);
  const undo = await tryUpdate(hub);
  await A.sync(0);
  await press(40);
  await A.confirm(0, 40);
  await B.sync(40);
  await hub.live(2);
  await agent(0);
  await hub.live(2);
  await undo();
  await B.sync(40);
  await hub.live(2);
  assert.ok((await asked(x, B, 40)).includes(0));
  await B.confirm(40, 0);
  assert.ok((await asked(x, A)).includes(0));
});

for (const who of ['the owner', 'an AI connection']) for (const how of ['carried out', 'taken back']) test(`an "off" of ${who} that was ${how} while an update was tried is over once the update is undone`, async (t) => {
  const x = await runningAtA(t), { hub, A, press, agent, design } = x;
  await (who === 'the owner' ? press(0) : agent(0));
  await hub.live(2);
  const undo = await tryUpdate(hub);
  if (how === 'carried out') await A.confirm(40, 0);
  else {
    await A.sync(40);
    assert.equal(await press(40), 200);
  }
  await A.confirm(how === 'carried out' ? 0 : 40);
  await hub.live(12);
  await A.sync(40); // it is started at the device, or runs on
  await hub.live(2);
  await undo();
  assert.deepEqual(await asked(x, A, 40), []);
  assert.deepEqual(await asked(x, A, 40), []);
  await press(0);
  await A.confirm(40, 0);
  await hub.live(2);
  assert.equal(await design(), 200, 'nothing is left open');
});

for (const who of ['the owner', 'an AI connection']) {
  const start = async (t) => {
    const x = await runningAtA(t);
    x.off = () => (who === 'the owner' ? x.press(0) : x.agent(0));
    return x;
  };
  test(`an "off" of ${who} that was carried out in Simulation is over, also when an update is undone later`, async (t) => {
    const x = await start(t), { hub, A, live, off } = x;
    await off();
    await live(false);
    await A.confirm(40, 0);
    await hub.live(2);
    await live(true);
    await A.sync(40);
    await hub.live(2);
    const undo = await tryUpdate(hub);
    await A.sync(40);
    await hub.live(2);
    await undo();
    assert.deepEqual(await asked(x, A, 40), []);
  });
  // On live hardware, one of an AI connection then looks as if it might still be open, so that is told once more.
  for (const back of who === 'the owner' ? [true, false] : [false]) test(`an "off" of ${who} that was carried out in Simulation while an update was tried is over${back ? ', also back on live hardware' : ''}`, async (t) => {
    const x = await start(t), { hub, A, live, off } = x;
    await off();
    await hub.live(2);
    const undo = await tryUpdate(hub);
    await live(false);
    await A.confirm(40, 0);
    await hub.live(2);
    if (back) await live(true);
    await hub.live(2);
    await undo();
    assert.deepEqual(await asked(x, A, 40), []);
  });
  for (const back of [true, false]) test(`what was being switched off again when an update is undone is told, after an "off" of ${who}${back ? ', also back on live hardware' : ''}`, async (t) => {
    const x = await start(t), { hub, A, press, live, off } = x;
    await off();
    await hub.live(2);
    const undo = await tryUpdate(hub);
    await A.confirm(40, 0);
    await hub.live(12);
    await press(40);
    await A.confirm(0, 40);
    await hub.live(2);
    await live(false);
    await hub.live(2);
    if (back) await live(true);
    await hub.live(2);
    await undo();
    assert.ok((await asked(x, A, 40)).includes(0));
  });
  test(`an "off" of ${who} is not over for a controller that was deleted while an update was tried`, async (t) => {
    const x = await setUp(t), { hub, owner, A, B, press } = x, agent = await agentOf(x);
    await press(40);
    await A.confirm(0, 40);
    await B.sync(40);
    await (who === 'the owner' ? press(0) : agent(0));
    await B.confirm(40, 0);
    await hub.live(12);
    const undo = await tryUpdate(hub);
    await B.sync(0);
    assert.equal((await owner.call('DELETE', `/api/nodes/${A.id}`)).status, 200);
    for (const s of [3, 12, 2]) {
      await hub.live(s);
      await B.sync(0);
    }
    await undo();
    assert.ok((await asked(x, A)).includes(0));
  });
  for (const from of ['live hardware', 'Simulation']) test(`an "off" of ${who} is not over for a deleted controller that never reported the output, from before in ${from}`, async (t) => {
    const x = await setUp(t), { hub, owner, A, B, press, live } = x, agent = await agentOf(x);
    await A.sync();
    await B.sync();
    await (who === 'the owner' ? press(0) : agent(0));
    if (from === 'Simulation') await live(false);
    await hub.live(2);
    const undo = await tryUpdate(hub);
    await B.confirm();
    assert.equal((await owner.call('DELETE', `/api/nodes/${A.id}`)).status, 200);
    for (const s of [3, 12, 2]) {
      await hub.live(s);
      await B.confirm();
    }
    await undo();
    assert.ok((await asked(x, A)).includes(0));
  });
  test(`an "off" of ${who} that was over does not stop what the owner has started since, also if another controller was deleted`, async (t) => {
    const x = await setUp(t), { hub, owner, A, B, press } = x, agent = await agentOf(x);
    await press(40);
    await A.confirm(0, 40);
    await B.sync(40);
    await (who === 'the owner' ? press(0) : agent(0));
    await hub.live(2);
    const undo = await tryUpdate(hub);
    await A.confirm(40, 0);
    await B.confirm(40, 0);
    await hub.live(2);
    assert.equal((await owner.call('DELETE', `/api/nodes/${A.id}`)).status, 200);
    await hub.live(12);
    await press(40);
    await B.confirm(0, 40);
    await hub.live(2);
    await undo();
    assert.deepEqual(await asked(x, B, 40), []);
  });
  test(`an "off" of ${who} after one that was over in Simulation is compared with the "off" that counts now`, async (t) => {
    const x = await start(t), { hub, A, press, live, limit, off } = x;
    await off();
    await live(false);
    await hub.live(2);
    const undo = await tryUpdate(hub);
    await live(true);
    await hub.live(2);
    await A.confirm(40, 0);
    await hub.live(12);
    await undo();
    await limit({ safe: 20 });
    await live(true);
    await hub.live(2);
    const again = await tryUpdate(hub);
    await press(60);
    await A.confirm(0, 60);
    await hub.live(2);
    await off20(x, who);
    await hub.live(2);
    await again();
    assert.ok((await asked(x, A, 60)).includes(20));
  });
  test(`an "off" of ${who} on live hardware is told to both controllers when an undone update leads back to Simulation`, async (t) => {
    const x = await setUp(t), { hub, A, B, press, live } = x, agent = await agentOf(x);
    await live(false);
    await hub.live(2);
    const undo = await tryUpdate(hub);
    await live(true);
    await A.sync(0);
    await B.sync(0);
    await press(40);
    await A.confirm(0, 40);
    await B.confirm(0, 40);
    await hub.live(2);
    await (who === 'the owner' ? press(0) : agent(0));
    await A.confirm(40, 0);
    await hub.live(2);
    await undo();
    await A.sync(0);
    assert.ok((await asked(x, B)).includes(0));
  });
  test(`an "off" of ${who}, given while an update was tried, is also for a controller that was deleted before it answered`, async (t) => {
    const x = await setUp(t), { hub, owner, A, B, press, design } = x, agent = await agentOf(x);
    await press(40);
    await A.confirm(0, 40);
    await B.confirm(0, 40);
    await hub.live(2);
    const undo = await tryUpdate(hub);
    await A.sync(40);
    await B.sync(40);
    await (who === 'the owner' ? press(0) : agent(0));
    await B.confirm(40, 0);
    assert.equal((await owner.call('DELETE', `/api/nodes/${A.id}`)).status, 200);
    for (const s of [3, 12, 2]) {
      await hub.live(s);
      await B.sync(0);
    }
    await undo();
    assert.ok((await asked(x, A, 40)).includes(0));
    await A.confirm(40, 0);
    await hub.live(22);
    assert.deepEqual(await asked(x, B, 40), [], 'the other one had done it, and was started since');
    await press(0);
    await B.confirm(40, 0);
    await A.confirm(0);
    await hub.live(22);
    assert.deepEqual([await asked(x, A, 0), await asked(x, B, 0)], [[], []], 'and then it is over');
    assert.equal(await design(), 200);
  });
  test(`an "off" of ${who} is the "off" that counts again, if an undone update had another one`, async (t) => {
    const x = await start(t), { hub, A, press, limit } = x;
    const undo = await tryUpdate(hub);
    await A.sync(40);
    await press(0);
    await A.confirm(40, 0);
    await hub.live(12);
    await limit({ safe: 20 });
    await press(40);
    await A.confirm(0, 40);
    await hub.live(2);
    await off20(x, who);
    await hub.live(2);
    await undo();
    const told = await asked(x, A, 40);
    assert.ok(told.length && told.every((v) => v === 0), `${told}`);
    await A.confirm(40, 0);
    await hub.live(12);
    assert.deepEqual(await asked(x, A, 0), [], 'and then it is over');
  });
  test(`an "off" of ${who} on live hardware that was used for the first time while an update was tried goes on`, async (t) => {
    const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), base = `/api/projects/${id}`;
    await owner.call('PUT', `${base}/design`, { channels: [motor] });
    const node = await NodeClient.add(hub, owner, id, 'A');
    const sync = async (v, acks = []) => (await node.sync({ values: v === undefined ? {} : { motor: v }, acks })).data.commands;
    await sync();
    const agent = await agentOf({ hub, owner, base }), undo = await tryUpdate(hub);
    assert.equal((await owner.call('PATCH', base, { sim: false })).status, 200);
    await sync(0);
    await hub.advance(100);
    const press = (value) => owner.call('POST', `${base}/commands`, { channel: 'motor', value, source: 'live hardware' });
    assert.equal((await press(40)).status, 200);
    await sync(40, (await sync(0)).map((c) => c.id));
    await hub.advance(100);
    await (who === 'the owner' ? press(0) : agent(0));
    await hub.live(2);
    await undo();
    assert.deepEqual((await sync()).map((c) => Number(c.value)), [0]);
  });
}

test('once the "off" of an AI connection was carried out while an update was tried, the design can be changed, also if the controller reports nothing', async (t) => {
  const x = await runningAtA(t), { hub, A, agent, design } = x;
  await agent(0);
  await hub.live(2);
  const undo = await tryUpdate(hub);
  await A.confirm();
  await hub.live(12);
  await undo();
  await A.sync();
  assert.equal(await design(), 200);
});

test('an "off" that was open in Simulation, and carried out while an update was tried, is over', async (t) => {
  const x = await runningAtA(t), { hub, A, press, live } = x;
  await press(0);
  await live(false);
  await A.sync(40);
  await hub.live(2);
  const undo = await tryUpdate(hub);
  await A.confirm(40, 0);
  await hub.live(3);
  await undo();
  assert.deepEqual(await asked(x, A, 40), []);
});

for (const answers of [true, false]) test(`what runs again on the way back from a short look at Simulation is switched off, ${answers ? 'also if the other controller answers first' : 'while the other controller is away'}`, async (t) => {
  const x = await halfDone(t), { hub, A, B, live } = x;
  await hub.live(12);
  await B.sync(40);
  await live(false);
  await hub.live(3);
  await live(true);
  if (answers) await A.confirm(0);
  assert.ok((await asked(x, B, 40)).includes(0));
});

for (const [name, off] of Object.entries(OFFS)) test(`${name} still reaches a controller that has not answered the one before, if none reports the output`, async (t) => {
  for (const isGone of [true, false]) await t.test(isGone ? 'the other one is gone' : 'the other one answers again', async (t) => {
    const x = await setUp(t), { hub, A, B, press, design } = x;
    x.agent = await agentOf(x);
    await A.sync();
    await B.sync();
    await press(0);
    await B.confirm();
    await hub.live(12);
    await off(x);
    for (let i = 0; i < 4; i++) { if (!isGone) await B.confirm(); await hub.live(5); }
    assert.equal(await design(), 409);
    assert.ok((await asked(x, A)).includes(0));
  });
});
test('a repeated "off" does not count as running time of an output that is off', async (t) => {
  const x = await halfDone(t), { hub, owner, base, B, press, limit } = x;
  await limit({ maxOnSec: 600, maxDailySec: 1200, restSec: 60 });
  for (let i = 0; i < 8; i++) { await hub.live(10); await B.confirm([0, 5]); }
  const time = async () => (await owner.call('GET', `${base}/automation`)).data.outputs.motor.todayMs, before = await time();
  await press(0);
  for (let i = 0; i < 6; i++) { await hub.live(10); await B.sync([0, 5]); } // its answers are lost
  await hub.live(300);
  assert.equal(await time(), before);
});

test('a controller that never answers a second "off" does not end it for another one that is away', async (t) => {
  const { hub, A, B, press, design } = await setUp(t);
  await A.sync();
  await B.sync();
  await press(0);
  await B.confirm();
  await hub.live(12);
  await press(0);
  for (let i = 0; i < 75; i++) { await B.sync(); await hub.live(5); }
  assert.equal(await design(), 409);
  assert.deepEqual(await A.told(), [0]);
});

for (const reports of [true, false]) test(`a second "off" of an AI connection, given while an update was tried, reaches everybody once the update is undone${reports ? '' : ', also who reports nothing'}`, async (t) => {
  const x = await setUp(t), { hub, A, B, press } = x, agent = await agentOf(x);
  await press(40);
  await A.confirm(0, 40);
  await B.sync(40);
  await agent(0);
  await B.confirm(40, 0);
  await hub.live(12);
  const undo = await tryUpdate(hub);
  await agent(0);
  await hub.live(2);
  await undo();
  assert.ok((await asked(x, B, reports ? 40 : undefined)).includes(0));
});

test('an "off" of the owner, given while an update was tried, also reaches who carried out that of an AI connection before', async (t) => {
  const x = await setUp(t), { hub, A, B, press } = x, agent = await agentOf(x);
  await press(40);
  await A.confirm(0, 40);
  await B.sync(40);
  await agent(0);
  await B.confirm(40, 0);
  await hub.live(12);
  const undo = await tryUpdate(hub);
  await press(0);
  await hub.live(2);
  await undo();
  assert.ok((await asked(x, B)).includes(0));
});

for (const how of ['a short look at', 'a long time in', 'a restart in']) test(`who has to answer a second "off" still has to after ${how} Simulation`, async (t) => {
  const x = await setUp(t), { hub, A, B, press, live, design } = x;
  await press(40);
  await B.confirm(0, 40);
  await A.sync(40);
  await press(0);
  await B.confirm(40, 0);
  await hub.live(12);
  await press(0);
  await live(false);
  if (how === 'a long time in') for (let i = 0; i < 40; i++) await hub.live(10);
  else if (how === 'a restart in') await hub.restart();
  await hub.live(2);
  await live(true);
  await A.confirm(40, 0);
  await hub.live(2);
  assert.equal(await design(), 409);
  assert.ok((await asked(x, B)).includes(0));
  await B.confirm();
  await A.confirm(0);
  await hub.live(2);
  assert.deepEqual([await asked(x, A, 0), await asked(x, B)], [[], []], 'and then it is over');
  assert.equal(await design(), 200);
});

for (const how of ['a restart', 'a long time', 'a look at Simulation']) test(`an "off" of an AI connection reaches both of two controllers that report nothing, also after ${how}`, async (t) => {
  const x = await setUp(t), { hub, A, B, live } = x, agent = await agentOf(x);
  await A.sync();
  await B.sync();
  await agent(0);
  await B.confirm();
  await hub.live(3);
  if (how === 'a restart') await hub.restart();
  else if (how === 'a long time') for (let i = 0; i < 40; i++) await hub.live(10);
  else { await live(false); await hub.live(2); await live(true); }
  await hub.live(2);
  assert.ok((await asked(x, A)).includes(0));
  await A.confirm();
  await B.confirm();
  await hub.live(2);
  assert.deepEqual([await asked(x, A), await asked(x, B)], [[], []], 'and then it is over');
});

for (const who of ['the owner', 'an AI connection']) for (const how of ['a restart', 'a look at Simulation']) test(`an "off" of ${who} ends for a controller that never says anything about the output, also after ${how}`, async (t) => {
  const x = await setUp(t), { hub, A, B, press, live, design } = x, agent = await agentOf(x);
  await A.sync();
  await B.sync();
  await (who === 'the owner' ? press(0) : agent(0));
  await B.confirm();
  await hub.live(3);
  if (how === 'a restart') await hub.restart();
  else { await live(false); await hub.live(2); await live(true); }
  for (let i = 0; i < 130; i++) { await A.sync(); await B.confirm(); await hub.live(5); }
  assert.deepEqual([await asked(x, A), await asked(x, B)], [[], []]);
  assert.equal(await design(), 200);
});

test('a controller that was given up is remembered while another one has to answer', async (t) => {
  const x = await setUp(t), { hub, owner, A, B, press, pair, design } = x, C = await pair('C');
  await A.sync(0);
  await B.sync();
  await press(40);
  assert.deepEqual(await A.told(0), [40]);
  await C.confirm(0, 40);
  await press(0);
  await B.confirm();
  await C.confirm(40, 0);
  await hub.live(12);
  await press(0);
  await owner.call('DELETE', `/api/nodes/${C.id}`);
  for (let i = 0; i < 70; i++) { await A.sync(); await hub.live(5); }
  for (let i = 0; i < 70; i++) { await B.sync(); await hub.live(5); }
  assert.equal(await design(), 200);
});
