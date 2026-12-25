// SPDX-License-Identifier: AGPL-3.0-or-later
// Sensors and outputs added, changed and removed by hand on live hardware, with a simulated controller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, NodeClient, MINUTE } from './support/hub.js';

async function setUp(t) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const base = `/api/projects/${id}`;
  await owner.call('PATCH', base, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const revision = async () => (await owner.call('GET', base)).data.project.revision;
  const send = async (method, path, body = {}) => (await owner.call(method, `${base}/channels${path}`, { revision: await revision(), ...body }));
  const add = async (channel) => assert.equal((await send('POST', '', { channel })).status, 200);
  const code = ({ status, data }) => (status === 200 ? 200 : data.error);
  return {
    hub, owner, base, node, add,
    edit: async (key, channel) => code(await send('PATCH', `/${key}`, { channel })),
    remove: async (key) => code(await send('POST', `/${key}/remove`)),
    command: async (channel, value) => { const r = await owner.call('POST', `${base}/commands`, { channel, value, source: 'live hardware' }); return r.status === 200 ? 200 : r.data.message; },
    sync: async (values = {}, more = {}) => (await node.sync({ values, ...more })).data,
  };
}
const motor = { key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 0, max: 100, step: 1 };

test('a new output is not commanded until the owner switches it', async (t) => {
  const { add, command, sync } = await setUp(t);
  await sync({}, { limits: 0 });
  await add(motor);
  for (let i = 0; i < 3; i++) assert.deepEqual((await sync({}, { limits: 0 })).commands, []);
  assert.equal(await command('motor', 40), 200);
  assert.deepEqual((await sync({}, { limits: 0 })).commands.map((c) => [c.channel, c.value]), [['motor', 40]]);
});

test('it is changed and removed only once the controller says that it is off', async (t) => {
  const { add, edit, remove, command, sync } = await setUp(t);
  await add(motor);
  await sync();
  assert.equal(await remove('motor'), 'output_not_off', 'a controller is there, and has not said anything');
  await command('motor', 40);
  const [on] = (await sync()).commands;
  assert.equal(await edit('motor', { max: 50 }), 'output_not_off', 'told, but not confirmed');
  await sync({ motor: 40 }, { acks: [on.id] });
  assert.deepEqual([await edit('motor', { max: 50 }), await edit('motor', { step: 2 }), await remove('motor'), await edit('motor', { label: 'Main motor' })], ['output_not_off', 'output_not_off', 'output_not_off', 200]);
  await command('motor', 0);
  assert.equal(await remove('motor'), 'output_not_off', '"off" is on its way');
  const [off] = (await sync({ motor: 40 })).commands;
  assert.equal(await remove('motor'), 'output_not_off');
  await sync({}, { acks: [off.id] });
  assert.equal(await edit('motor', { max: 50 }), 200);
  assert.equal(await remove('motor'), 'output_not_off', 'the confirmation was for the settings from before');
  await sync({ motor: 0 });
  assert.equal(await remove('motor'), 200);
  assert.deepEqual((await sync({ motor: 0 })).commands, []);
});

/** Runs the motor at `value`, confirmed and reported. */
async function runAt({ command, sync }, value) {
  assert.equal(await command('motor', value), 200);
  const { commands } = await sync({ motor: 0 });
  await sync({ motor: value }, { acks: commands.map((c) => c.id) });
  await sync({ motor: value });
}

test('an output that was told to run as slowly as 1 % of its range runs', async (t) => {
  for (const [max, value] of [[100, 1], [100, 0.5], [3000, 30]]) await t.test(`${value} of ${max}`, async (t) => {
    const all = await setUp(t), { hub, owner, base, add, edit, remove, command, sync } = all;
    await add({ ...motor, max, step: 0.5 });
    await runAt(all, value);
    const refused = async (when) => assert.deepEqual([await remove('motor'), await edit('motor', { max: max / 2 })], ['output_not_off', 'output_not_off'], when);
    await refused('running');
    await hub.restart();
    await owner.refresh();
    await refused('after a restart');
    await sync({ motor: value });
    await refused('and reported again');
    await command('motor', 0);
    const [off] = (await sync({ motor: value })).commands;
    assert.deepEqual([off.channel, off.value], ['motor', 0]);
    await sync({ motor: value });
    await refused('told to stop, but not confirmed');
    await sync({ motor: value }, { acks: [off.id] });
    await sync({ motor: value });
    assert.equal(await remove('motor'), 200, 'it confirmed "off" and reports what it reads at rest');
    assert.equal((await owner.call('GET', base)).status, 200);
  });
});

test('one that runs that slowly is stopped by an emergency stop and by leaving live hardware', async (t) => {
  for (const how of ['stop', 'simulation', 'both']) await t.test(how, async (t) => {
    const all = await setUp(t), { owner, base, add, remove, sync } = all;
    await add(motor);
    await runAt(all, 1);
    if (how !== 'stop') await owner.call('PATCH', base, { sim: true });
    if (how !== 'simulation') await owner.call('POST', `${base}/stop`, {});
    for (let i = 0; i < 3; i++) assert.deepEqual((await sync({ motor: 1 })).commands.filter((c) => c.channel === 'motor').map((c) => c.value), [0], `time ${i + 1}: until it confirms it`);
    if (how !== 'simulation') return;
    assert.equal(await remove('motor'), 'output_not_off');
    const [rest] = (await sync({ motor: 1 })).commands;
    await sync({ motor: 1 }, { acks: [rest.id] });
    assert.deepEqual((await sync({ motor: 1 })).commands, []);
    assert.equal(await remove('motor'), 200);
  });
});

test('one that is slow to start is not lost, and neither is one from just before a power cut', async (t) => {
  for (const cut of [false, true]) await t.test(cut ? 'power cut' : 'slow start', async (t) => {
    const { hub, owner, base, add, remove, command, sync } = await setUp(t);
    await add(motor);
    await sync({ motor: 0 });
    assert.equal(await command('motor', 1), 200);
    const [on] = (await sync({ motor: 0 })).commands;
    if (cut) {
      await hub.cutOff();
      await owner.refresh();
    } else await sync({ motor: 0 }, { acks: [on.id] });
    await sync({ motor: 0 });
    await sync({ motor: 1 });
    await sync({ motor: 1 });
    assert.equal(await remove('motor'), 'output_not_off');
    assert.equal((await owner.call('PUT', `${base}/design`, { channels: [{ ...motor, key: 'other' }] })).status, 409);
    await owner.call('PATCH', base, { sim: true });
    const [rest] = (await sync({ motor: 1 })).commands;
    assert.deepEqual([rest?.channel, rest?.value], ['motor', 0]);
    assert.equal(await remove('motor'), 'output_not_off');
  });
});

test('an output that was just told to run is still known after a power cut, also in Simulation', async (t) => {
  for (const value of [1, 40]) await t.test(String(value), async (t) => {
    const { hub, owner, base, add, remove, command, sync } = await setUp(t);
    await add(motor);
    await sync({ motor: 0 });
    await command('motor', value);
    await sync({ motor: 0 });
    await hub.cutOff();
    await owner.refresh();
    await owner.call('PATCH', base, { sim: true });
    const [rest] = (await sync({ motor: value })).commands;
    assert.deepEqual([rest?.channel, rest?.value], ['motor', 0]);
    assert.equal(await remove('motor'), 'output_not_off');
  });
});

test('an output that stopped by itself and then went to another controller can be switched off', async (t) => {
  const { hub, owner, base, node, add, remove, command, sync } = await setUp(t);
  const other = await NodeClient.add(hub, owner, base.split('/').pop(), 'Second');
  await add(motor);
  await command('motor', 40);
  const [on] = (await sync({ motor: 0 })).commands;
  await sync({ motor: 40 }, { acks: [on.id] });
  await sync({ motor: 0 });
  await other.sync({ values: { motor: 0 } });
  await command('motor', 0);
  assert.equal(await remove('motor'), 'output_not_off');
  for (let i = 0; i < 65; i++) {
    await node.sync({ values: {} });
    const { commands } = (await other.sync({ values: { motor: 0 } })).data;
    if (commands.length) await other.sync({ values: { motor: 0 }, acks: commands.map((c) => c.id) });
    await hub.advance(10_000);
  }
  await node.sync({ values: {} });
  await other.sync({ values: { motor: 0 } });
  assert.equal(await remove('motor'), 200);
});

test('giving up on the controller from before does not end an "off" for the one that runs the output now', async (t) => {
  const { hub, owner, base, node, add, command, sync } = await setUp(t);
  const other = await NodeClient.add(hub, owner, base.split('/').pop(), 'Second');
  await add(motor);
  await command('motor', 40);
  const [on] = (await sync({ motor: 0 })).commands;
  await sync({ motor: 40 }, { acks: [on.id] });
  await sync({ motor: 0 });
  await other.sync({ values: { motor: 40 } });
  await command('motor', 0);
  for (let i = 0; i < 100; i++) {
    await node.sync({ values: {} });
    await hub.live(10);
  }
  const told = [];
  for (let i = 0; i < 3; i++) {
    told.push(...(await other.sync({ values: { motor: 40 } })).data.commands.filter((c) => c.channel === 'motor').map((c) => c.value));
    await hub.live(10);
  }
  assert.ok(told.length > 0 && told.every((v) => v === 0), 'it is still told to stop');
});

/** What the motor is told in each of these syncs. */
const toldIn = async (sync, times, v, hub) => {
  const out = [];
  for (let i = 0; i < times; i++) {
    out.push((await sync({ motor: v })).commands.filter((c) => c.channel === 'motor').map((c) => c.value));
    if (hub) await hub.live(10);
  }
  return out;
};

test('limits hold for an output that runs very slowly, until its controller confirms "off"', async (t) => {
  const { hub, owner, base, add, command, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 });
  const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
  await owner.stepUp();
  await sync({ motor: 0 });
  assert.equal((await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { motor: { maxOnSec: 60, restSec: 60 } } } })).status, 200);
  await sync({ motor: 0 });
  assert.equal(await command('motor', 1), 200);
  const [on] = (await sync({ motor: 0 })).commands;
  await sync({ motor: 1 }, { acks: [on.id] });
  assert.deepEqual((await toldIn(sync, 5, 1, hub)).flat(), [], 'it may run for a minute');
  const later = await toldIn(sync, 20, 1, hub);
  assert.ok(later.slice(2).every(([v]) => v === 0), 'then it is told to stop until that is confirmed');
  assert.match(String(await command('motor', 1)), /takes a break|only just/);
  const [off] = (await sync({ motor: 1 })).commands;
  await sync({ motor: 0.3 }, { acks: [off.id] });
  await toldIn(sync, 8, 0.3, hub);
  assert.deepEqual((await toldIn(sync, 5, 0.3, hub)).flat(), [], 'what it reads at rest is no running time');
  assert.equal(await command('motor', 1), 200, 'the break is over');
});

test('an output that was running and then slows down to almost "off" still counts after a power cut', async (t) => {
  const { hub, owner, base, add, command, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 });
  const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
  await owner.stepUp();
  assert.equal((await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { motor: { maxOnSec: 60, restSec: 60 } } } })).status, 200);
  for (const v of [40, 1]) {
    assert.equal(await command('motor', v), 200);
    const [on] = (await sync({ motor: v })).commands;
    if (v === 1) await hub.cutOff(); // the reply went out, and nothing else was written down
    else await sync({ motor: v }, { acks: [on.id] });
  }
  await owner.refresh();
  await toldIn(sync, 20, 1, hub);
  assert.match(String(await command('motor', 1)), /takes a break|only just/);
});

test('an output that ran slowly at one controller is not taken for running at the next one', async (t) => {
  const { hub, owner, base, node, add, command, sync } = await setUp(t), all = { command, sync };
  const other = await NodeClient.add(hub, owner, base.split('/').pop(), 'Second');
  await add(motor);
  await sync({ motor: 0 });
  await runAt(all, 1);
  await other.sync({ values: { motor: 0.3 } });
  await command('motor', 0);
  for (let i = 0; i < 3; i++) {
    const { commands } = (await other.sync({ values: { motor: 0.3 } })).data;
    await other.sync({ values: { motor: 0.3 }, acks: commands.map((c) => c.id) });
    await node.sync({ values: {} });
  }
  const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
  await owner.stepUp();
  assert.equal((await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { motor: { maxOnSec: 60, restSec: 60 } } } })).status, 200);
  for (let i = 0; i < 20; i++) {
    await other.sync({ values: { motor: 0.3 } });
    await node.sync({ values: {} });
    await hub.live(10);
  }
  assert.equal(await command('motor', 40), 200);
});

test('an emergency stop in Simulation reaches what somebody runs very slowly at the device', async (t) => {
  const { owner, base, add, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 });
  await owner.call('PATCH', base, { sim: true });
  assert.equal((await owner.call('POST', `${base}/stop`, {})).status, 200);
  assert.deepEqual(await toldIn(sync, 3, 1), [[0], [0], [0]]);
  const [off] = (await sync({ motor: 1 })).commands.filter((c) => c.channel === 'motor');
  await sync({ motor: 0.3 }, { acks: [off.id] });
  assert.deepEqual(await toldIn(sync, 2, 0.3), [[], []], 'confirmed');
  assert.deepEqual(await toldIn(sync, 1, 5), [[0]], 'started again');
  assert.deepEqual(await toldIn(sync, 1, 1), [[0]]);
});

test('an "off" that waited when the project left Live is done only when it is confirmed or reported exactly', async (t) => {
  const { owner, base, add, remove, command, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 });
  await command('motor', 0);
  await owner.call('PATCH', base, { sim: true });
  assert.deepEqual(await toldIn(sync, 3, 1), [[0], [0], [0]]);
  assert.equal(await remove('motor'), 'output_not_off');
  const [off] = (await sync({ motor: 1 })).commands;
  await sync({ motor: 0.3 }, { acks: [off.id] });
  assert.equal(await remove('motor'), 200);
});

test('an "off" that waited when the project left Live reaches the output, whatever it reports', async (t) => {
  for (const [name, v] of [['it was turned up at the device', 40], ['it is never reported', undefined]]) await t.test(name, async (t) => {
    const { owner, base, add, remove, command, sync } = await setUp(t);
    await add(motor);
    await sync({ motor: 0 });
    await command('motor', 0);
    await owner.call('PATCH', base, { sim: true });
    assert.deepEqual(await toldIn(sync, 4, v), [[0], [0], [0], [0]]);
    assert.equal(await remove('motor'), 'output_not_off');
    const [off] = (await sync({ motor: v })).commands;
    assert.deepEqual((await sync({ motor: v }, { acks: [off.id] })).commands, []);
    assert.deepEqual(await toldIn(sync, 2, v), [[], []], 'once it is confirmed, no more');
  });
});

test('an open "off" that no controller reports waits for each of them, and keeps its age', async (t) => {
  const { hub, owner, base, node, add, remove, command, sync } = await setUp(t);
  const other = await NodeClient.add(hub, owner, base.split('/').pop(), 'Second');
  const of = async (n, more) => (await n.sync({ values: {}, limits: 0, ...more })).data.commands;
  await add(motor);
  await of(node);
  await of(other);
  await command('motor', 0);
  await hub.live(60);
  await owner.call('PATCH', base, { sim: true });
  await hub.advance(MINUTE);
  const [a] = await of(node), left = hub.now() - a.issued;
  assert.ok(left >= 1.9 * MINUTE && left < 3 * MINUTE, `given ${left} ms ago`);
  assert.deepEqual(await of(node, { acks: [a.id] }), [], 'it has answered');
  assert.equal(await remove('motor'), 'output_not_off', 'the other one may have it');
  const [b] = await of(other);
  assert.deepEqual([b.channel, b.value], ['motor', 0]);
  await hub.setClock(-60 * MINUTE);
  const [again] = await of(other);
  assert.ok(again.issued <= hub.now() + 1000, 'never from the future');
  await owner.stepUp();
  assert.equal((await owner.call('DELETE', `/api/nodes/${other.id}`)).status, 200);
  await of(node);
  assert.equal(await remove('motor'), 200, 'the one that was waited for is gone');
});

test('without an open "off", an output that somebody started at the device is left alone in Simulation', async (t) => {
  const { owner, base, add, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 });
  await owner.call('PATCH', base, { sim: true });
  assert.deepEqual(await toldIn(sync, 4, 40), [[], [], [], []]);
  assert.deepEqual(await toldIn(sync, 2, 1), [[], []]);
});

test('one old report of 0 after "off" is not taken for the answer', async (t) => {
  for (const how of ['Simulation', 'Live']) await t.test(how, async (t) => {
    const all = await setUp(t), { hub, owner, base, add, remove, command, sync } = all;
    await add(motor);
    await runAt(all, 1);
    if (how === 'Simulation') await owner.call('PATCH', base, { sim: true });
    else await command('motor', 0);
    await sync({ motor: 1 }); // this reply gets lost
    await sync({ motor: 0 });
    await hub.live(400);
    assert.ok((await toldIn(sync, 6, 1, hub)).flat().length > 1, 'still told to stop');
    assert.equal(await remove('motor'), 'output_not_off');
  });
});

test('a device that reads a little above 0 at rest counts as off when it was not told to run', async (t) => {
  const { add, remove, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0.3 });
  assert.equal(await remove('motor'), 200);
});

test('a controller that is ahead of a restored hub has to take over the new settings, too', async (t) => {
  const { hub, add, edit, command, sync } = await setUp(t);
  await add(motor);
  const ahead = hub.now() + 60 * MINUTE;
  await sync({ motor: 0 }, { limits: 0 });
  assert.equal(await edit('motor', { max: 50 }), 200);
  const { limits } = await sync({ motor: 0 }, { limits: ahead }), next = JSON.parse(limits.set).revision;
  assert.ok(next > ahead);
  assert.match(String(await command('motor', 10)), /not taken over the new settings/);
  await sync({ motor: 0 }, { limits: next });
  assert.equal(await command('motor', 10), 200);
});

test('an output with limits says how to remove it', async (t) => {
  const { owner, base, add, remove, command, sync } = await setUp(t);
  await add({ key: 'pump', label: 'Air pump', kind: 'actuator', type: 'boolean' });
  await sync({ pump: 1 });
  const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
  await owner.stepUp();
  await sync({ pump: 1 });
  assert.equal((await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { pump: { safe: 1 } } } })).status, 200);
  await sync({ pump: 1 });
  const { revision } = (await owner.call('GET', base)).data.project;
  const { data } = await owner.call('POST', `${base}/channels/pump/remove`, { revision });
  assert.equal(data.error, 'design_conflict');
  assert.match(data.message, /Air pump has limits of its own\. Open “Limits”.*choose off as its safe value and save\. Then switch it off, and remove it\./);
  // And that works.
  const now = (await owner.call('GET', `${base}/automation`)).data;
  await owner.stepUp();
  await sync({ pump: 1 });
  assert.equal((await owner.call('PUT', `${base}/automation`, { base: now.base, doc: { ...now.doc, limits: {} } })).status, 200);
  await command('pump', 0);
  const off = (await sync({ pump: 1 })).commands.filter((c) => c.channel === 'pump');
  await sync({ pump: 0 }, { acks: off.map((c) => c.id) });
  assert.equal(await remove('pump'), 200);
});

test('an old report that it is off does not count', async (t) => {
  const { hub, add, remove, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 });
  await hub.advance(MINUTE);
  assert.equal(await remove('motor'), 'output_not_off');
  await sync({ motor: 0 });
  assert.equal(await remove('motor'), 200);
});

test('after its range or safe value changed, it runs again only once its controller has the new settings', async (t) => {
  const { hub, owner, base, add, edit, command, sync } = await setUp(t);
  await add(motor);
  const take = async (held, values = { motor: 0 }) => { const { limits } = await sync(values, { limits: held }); return limits ? JSON.parse(limits.set).revision : held; };
  let held = await take(0);
  await take(held);
  assert.equal(await command('motor', 10), 200);
  await command('motor', 0);
  const { commands: [off] } = await sync({ motor: 0 }, { limits: held });
  await sync({ motor: 0 }, { limits: held, acks: off ? [off.id] : [] });
  assert.equal(await edit('motor', { max: 50 }), 200);
  assert.match(await command('motor', 10), /not taken over the new settings/);
  await hub.restart();
  await owner.refresh();
  assert.match(await command('motor', 10), /not taken over the new settings/, 'also after a restart');
  assert.equal(await command('motor', 0), 200, '"off" always may');
  const next = await take(held);
  assert.ok(next > held);
  assert.match(await command('motor', 10), /not taken over/, 'sent, but not taken over');
  await take(next);
  assert.equal(await command('motor', 10), 200);

  const put = async (safe) => {
    const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
    await owner.stepUp();
    return owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { motor: { safe } } } });
  };
  await sync({ motor: 10 }, { limits: next });
  assert.equal((await put(5)).data.error, 'output_not_off');
  await command('motor', 0);
  const { commands } = await sync({ motor: 0 }, { limits: next });
  await sync({ motor: 0 }, { limits: next, acks: commands.map((c) => c.id) });
  assert.equal((await put(5)).status, 200);
  assert.match(await command('motor', 10), /not taken over/);
  held = await take(next, { motor: 5 });
  await take(held, { motor: 5 });
  assert.equal(await command('motor', 10), 200);
});

test('in Simulation, an "off" that real hardware has not confirmed keeps the output', async (t) => {
  const { owner, base, add, remove, command, sync } = await setUp(t);
  await add(motor);
  await command('motor', 40);
  const { commands: [on] } = await sync();
  await sync({ motor: 40 }, { acks: [on.id] });
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await remove('motor'), 'output_not_off');
  await sync({ motor: 0 });
  assert.equal(await remove('motor'), 'output_not_off', 'only now it is told to rest');
  await sync({ motor: 0 });
  assert.equal(await remove('motor'), 'output_not_off', 'that reply can have got lost');
  await sync({ motor: 0 });
  assert.equal(await remove('motor'), 200);
});

test('in Simulation, a real "off" is done once the controller says so, also when the output did not run', async (t) => {
  const { owner, base, add, remove, command, sync } = await setUp(t);
  await add(motor);
  await command('motor', 40);
  const { commands: [on] } = await sync();
  await sync({ motor: 40 }, { acks: [on.id] });
  await command('motor', 0);
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await remove('motor'), 'output_not_off', 'pressed, but not confirmed');
  const [rest] = (await sync({ motor: 40 })).commands;
  assert.deepEqual([rest.channel, rest.value], ['motor', 0]);
  await sync({}, { acks: [rest.id] }); // an output that is never reported
  assert.equal(await remove('motor'), 200);
});

test('an "off" of an emergency stop is done in Simulation, too, once the controller reports it', async (t) => {
  const { owner, base, add, remove, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 });
  assert.equal((await owner.call('POST', `${base}/stop`, {})).status, 200);
  await owner.call('PATCH', base, { sim: true });
  await owner.stepUp();
  assert.equal((await owner.call('POST', `${base}/stop/release`, {})).status, 200);
  await sync({ motor: 0 });
  assert.equal(await remove('motor'), 'output_not_off', 'the first report may be an old one');
  await sync({ motor: 0 });
  assert.equal(await remove('motor'), 200);
});

test('a new range never moves "off", and a mistaken safe value is undone without running the output', async (t) => {
  const { owner, base, add, edit, sync } = await setUp(t);
  await add(motor);
  await add({ key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' });
  const rest = () => sync({ motor: 0, pump: 0 });
  await rest();
  assert.equal(await edit('motor', { min: 10 }), 'off_would_move');
  assert.equal(await edit('motor', { max: 50 }), 200);
  const put = async (limits) => {
    const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
    await owner.stepUp(); // takes half a minute
    await rest();
    return (await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits } })).status;
  };
  assert.equal(await put({ pump: { safe: 1 } }), 200);
  assert.equal(await put({}), 200, 'it never ran');
});

test('a lower range keeps "off" where it is', async (t) => {
  const { owner, base, add, edit, sync } = await setUp(t);
  await add({ ...motor, min: 20 });
  await sync({ motor: 20 });
  assert.equal(await edit('motor', { min: 0 }), 200);
  const { doc } = (await owner.call('GET', `${base}/automation`)).data;
  assert.equal(doc.limits.motor.safe, 20);
  assert.equal(JSON.parse((await sync({ motor: 20 }, { limits: 0 })).limits.set).limits.motor.safe, 20);
});

test('"off" is still known after an output was removed by hand, and after its controller was deleted', async (t) => {
  const { owner, base, node, add, edit, remove, sync } = await setUp(t);
  const pump = { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' };
  await add({ ...motor, min: 20 });
  await add(pump);
  await sync({ motor: 20, pump: 0 });
  assert.equal(await remove('motor'), 200);
  const design = async (min) => { const r = await owner.call('PUT', `${base}/design`, { channels: [{ ...motor, min }, pump] }); return r.data.error ?? r.status; };
  assert.equal(await design(30), 'off_would_move');
  assert.equal(await design(0), 200);
  const safe = async () => (await owner.call('GET', `${base}/automation`)).data.outputs.motor.safe;
  assert.equal(await safe(), 20);
  await sync({ motor: 20, pump: 0 });
  await owner.stepUp();
  assert.equal((await owner.call('DELETE', `/api/nodes/${node.id}`)).status, 200);
  assert.equal(await edit('motor', { min: 30 }), 'off_would_move');
  assert.equal(await edit('motor', { min: 10 }), 200);
  assert.equal(await safe(), 20);
});

test('removed and back again in Simulation, an output still waits until its controller has the new settings', async (t) => {
  const { owner, base, add, edit, remove, command, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 }, { limits: 1000 });
  assert.equal(await edit('motor', { max: 50 }), 200);
  const waits = async () => assert.match(String(await command('motor', 10)), /has not taken over the new settings/);
  await waits();
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await remove('motor'), 200);
  assert.equal((await owner.call('PUT', `${base}/design`, { channels: [{ ...motor, max: 50 }] })).status, 200);
  await owner.call('PATCH', base, { sim: false });
  await waits();
});

test('in Simulation, a report from before the last "on" took effect does not confirm "off"', async (t) => {
  const { owner, base, add, remove, command, sync } = await setUp(t);
  await add(motor);
  await command('motor', 40);
  const { commands: [on] } = await sync({ motor: 0 });
  await command('motor', 0);
  await owner.call('PATCH', base, { sim: true });
  assert.equal((await sync({ motor: 0 })).commands.length, 1, 'told to rest, whatever it reports');
  const again = (await sync({ motor: 40 }, { acks: [on.id] })).commands;
  assert.deepEqual(again.map((c) => [c.channel, c.value]), [['motor', 0]]);
  assert.equal(await remove('motor'), 'output_not_off');
  await sync({ motor: 0 });
  await sync({ motor: 0 });
  assert.equal(await remove('motor'), 200);
});

test('a new safe value is not accepted on a report from before the last command', async (t) => {
  const { owner, base, add, command, sync } = await setUp(t);
  await add(motor);
  await command('motor', 40);
  const { commands: [on] } = await sync({ motor: 0 });
  await owner.stepUp();
  await sync({ motor: 40 }, { acks: [on.id] });
  await command('motor', 90);
  const { commands: [more] } = await sync({ motor: 40 });
  await sync({}, { acks: [more.id] });
  const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
  const put = () => owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { motor: { safe: 40 } } } });
  assert.equal((await put()).data.error, 'output_not_off');
  await sync({ motor: 40 });
  assert.equal((await put()).status, 200);
});

test('what was changed in Simulation has to reach the controller before the output runs', async (t) => {
  const { owner, base, add, edit, command, sync } = await setUp(t);
  await add(motor);
  const take = async (held) => { const { limits } = await sync({ motor: 0 }, { limits: held }); return limits ? JSON.parse(limits.set).revision : held; };
  const held = await take(0);
  await take(held);
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await edit('motor', { max: 50 }), 200);
  await owner.call('PATCH', base, { sim: false });
  await take(held);
  assert.match(await command('motor', 40), /not taken over the new settings/);
  await take(await take(held));
  assert.equal(await command('motor', 40), 200);
});

test('with two controllers, one that never answers does not keep the output for good', async (t) => {
  const { hub, owner, base, add, remove, command, node } = await setUp(t);
  const other = await NodeClient.add(hub, owner, base.split('/').pop(), 'Second');
  await add(motor);
  const both = async () => {
    const { commands } = (await node.sync({ values: {} })).data;
    await node.sync({ values: {}, acks: commands.map((c) => c.id) });
    await other.sync({ values: {} });
  };
  await command('motor', 0);
  await both();
  assert.equal(await remove('motor'), 'output_not_off');
  for (let i = 0; i < 80; i++) {
    await both();
    await hub.advance(10_000);
  }
  await hub.live(3); // the hub gives up asking
  await hub.advance(6 * MINUTE); // and the last "off" that it sent ends
  await both();
  assert.equal(await remove('motor'), 200);
});

test('a report from before the clock was set back does not count', async (t) => {
  const { hub, add, remove, sync } = await setUp(t);
  await add(motor);
  await sync({ motor: 0 });
  await hub.advance(MINUTE);
  await hub.setClock(-60 * MINUTE);
  assert.equal(await remove('motor'), 'output_not_off');
});

test('an open "off" is said on while its output is taken out of the design in Simulation and brought back, also after a restart', async (t) => {
  const { hub, owner, base, add, command, sync } = await setUp(t), revision = async () => (await owner.call('GET', base)).data.project.revision;
  const design = async (channels) => assert.equal((await owner.call('PUT', `${base}/design`, { channels })).status, 200);
  await add(motor);
  await sync({ motor: 0 });
  await command('motor', 0);
  await owner.call('PATCH', base, { sim: true });
  await design([]);
  const told = async (v) => (await toldIn(sync, 1, v))[0];
  assert.deepEqual(await told(), [0]);
  await hub.restart();
  assert.deepEqual(await told(40), [0]);
  const { changes: [gone] } = (await owner.call('GET', `${base}/changes`)).data;
  assert.equal((await owner.call('POST', `${base}/changes/${gone.id}/back`, { revision: await revision() })).status, 200);
  assert.equal((await owner.call('GET', base)).data.project.values.motor.v, 0);
  assert.deepEqual(await told(40), [0]);
  await owner.call('PATCH', base, { sim: false });
  await sync({ motor: 40 });
  await hub.live(1); // automation looks once a second
  const { commands: [off] } = await sync({ motor: 40 });
  assert.deepEqual([off?.channel, off?.value], ['motor', 0], 'on live hardware, too');
  await sync({ motor: 0 }, { acks: [off.id] });
  assert.deepEqual(await told(0), []);
});
