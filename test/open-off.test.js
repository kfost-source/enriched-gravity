// SPDX-License-Identifier: AGPL-3.0-or-later
// An "off" that no controller has confirmed yet, with several controllers, and what limits and the emergency stop do meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
    return { id: node.id, sync, told: async (v, acks) => (await sync(v, acks)).map((c) => Number(c.value)), confirm: async (v, after = v) => sync(after, (await sync(v)).map((c) => c.id)) };
  };
  return {
    hub, owner, base, design, pair, A: await pair('A'), B: await pair('B'),
    live: async (on) => assert.equal((await owner.call('PATCH', base, { sim: !on })).status, 200),
    /** A report counts as an answer up to 50 ms before the "off", as clocks go. So a moment passes first, or that is what the hub sees. */
    press: async (value, more = { source: 'live hardware' }) => { await hub.advance(100); const r = await owner.call('POST', `${base}/commands`, { channel: 'motor', value, ...more }); return r.status === 200 ? 200 : r.data.message; },
    limit: async (motor, more) => {
      await owner.stepUp();
      const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
      const r = await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, ...more, limits: { motor } } });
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
  await limit({ maxOnSec: 3600 }, { timeZone: hub.noonZone() });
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
