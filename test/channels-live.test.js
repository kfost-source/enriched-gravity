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
