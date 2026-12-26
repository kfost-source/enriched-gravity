// SPDX-License-Identifier: AGPL-3.0-or-later
// Commands and readings between the hub and simulated controllers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, NodeClient, SECOND, MINUTE, HOUR } from './support/hub.js';

async function live(t) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const command = (channel, value, source = 'live hardware') => owner.call('POST', `/api/projects/${id}/commands`, { channel, value, source });
  const values = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project.values;
  return { hub, owner, id, node, command, values };
}
const sent = (reply) => reply.data.commands.map((c) => [c.channel, c.value]);

test('a command that was not collected within 30 seconds never fires', async (t) => {
  const { hub, node, command } = await live(t);
  await command('valve_open', 40);
  await hub.advance(29 * SECOND);
  assert.deepEqual(sent(await node.sync({ values: {} })), [['valve_open', 40]]);
  await command('valve_open', 60);
  await hub.advance(31 * SECOND);
  assert.deepEqual(sent(await node.sync({ values: {} })), []);
});

test('only the newest command for a channel is delivered, and only once', async (t) => {
  const { node, command } = await live(t);
  await command('valve_open', 10);
  await command('valve_open', 90);
  await command('refill', true);
  assert.deepEqual(sent(await node.sync({ values: {} })), [['valve_open', 90], ['refill', 1]]);
  assert.deepEqual(sent(await node.sync({ values: {} })), []);
});

test('commands outside the limits of a channel are refused', async (t) => {
  const { node, command } = await live(t);
  for (const v of [-1, 100.01, 1e308, '50', null, [50], {}]) assert.equal((await command('valve_open', v)).status, 400, JSON.stringify(v));
  assert.equal((await command('refill', 0.5)).status, 400, 'on/off only');
  assert.equal((await command('tank_level', 50)).data.error, 'not_an_actuator');
  assert.equal((await command('nothing', 1)).status, 404);
  assert.equal((await command('__proto__', 1)).status, 404);
  assert.deepEqual(sent(await node.sync({ values: {} })), []);
});

test('each controller only gets commands for the channels it reports', async (t) => {
  const { hub, owner, id, node, command } = await live(t);
  const pump = await NodeClient.add(hub, owner, id, 'Pump board');
  await node.sync({ values: { valve_open: 0 } });
  await pump.sync({ values: { refill: false } });
  await command('valve_open', 30);
  await command('refill', true);
  assert.deepEqual(sent(await pump.sync({ values: { refill: false } })), [['refill', 1]]);
  assert.deepEqual(sent(await node.sync({ values: { valve_open: 0 } })), [['valve_open', 30]]);
});

test('one controller cannot confirm a command that went to another', async (t) => {
  const { hub, owner, id, node, command } = await live(t);
  const other = await NodeClient.add(hub, owner, id, 'Other');
  await node.sync({ values: { valve_open: 0 } });
  const events = await owner.listen(t, id);
  const { id: cid } = (await command('valve_open', 30)).data;
  await node.sync({ values: { valve_open: 0 } });
  const statuses = () => events.all.filter((e) => e.event === 'command' && e.data.id === cid).map((e) => e.data.status);
  await other.sync({ values: { water_temp: 21 }, acks: [cid] });
  await other.sync({ values: { water_temp: 22 } }); // once this has arrived, so has anything from the message before it
  await events.until(() => events.all.some((e) => e.event === 'telemetry' && e.data.v.water_temp === 22));
  assert.deepEqual(statuses(), ['pending', 'sent']);
  await node.sync({ values: { valve_open: 30 }, acks: [cid] });
  await events.until(() => statuses().includes('acked'));
});

test('altered, replayed, forged and removed controllers are refused', async (t) => {
  const { owner, id, hub, node, values } = await live(t);
  assert.equal((await node.sync({ values: { tank_level: 10 } })).signed, true);
  const forged = [
    { sent: JSON.stringify({ values: { tank_level: 99 } }) },
    { key: 'x'.repeat(43) },
    { id: 'n_unknown' },
    { nonce: 'short' },
  ];
  for (const f of forged) {
    const r = await node.sync({ values: { tank_level: 98 } }, f);
    assert.equal(r.status, 401);
    assert.equal(r.data.error, 'node_unauthorized');
  }
  const nonce = 'only-once-0001';
  assert.equal((await node.sync({ values: { tank_level: 11 } }, { nonce })).status, 200);
  assert.equal((await node.sync({ values: { tank_level: 11 } }, { nonce })).data.error, 'replayed');
  // Kept until its timestamp is too old to be accepted anyway.
  const ts = hub.now();
  await node.sync({ values: {} }, { nonce: 'only-once-0002', ts });
  await hub.advance(85 * SECOND);
  await new Promise((r) => setTimeout(r, 1500)); // the hub clears out what it no longer needs every second
  assert.equal((await node.sync({ values: {} }, { nonce: 'only-once-0002', ts })).data.error, 'replayed');
  await hub.advance(10 * SECOND);
  assert.equal((await node.sync({ values: {} }, { nonce: 'only-once-0002', ts })).data.error, 'clock_skew');
  assert.equal((await values()).tank_level.v, 11, 'none of it reached the dashboard');

  // The hub's time is only given to a controller that proved it has the key, and is signed.
  const early = await node.sync({ values: {} }, { ts: hub.now() - 5 * MINUTE });
  assert.equal(early.signed, true);
  assert.ok(Math.abs(early.data.serverTime - hub.now()) < 5000);
  assert.equal((await node.sync({ values: {} }, { ts: 0, key: 'x'.repeat(43) })).data.serverTime, undefined);

  assert.equal((await owner.call('DELETE', `/api/nodes/${node.id}`, {})).status, 200);
  assert.equal((await node.sync({ values: {} })).status, 401);
  assert.equal((await owner.call('GET', `/api/projects/${id}`)).data.project.nodeList.length, 0);
});

test('odd readings are ignored, good ones in the same message are kept', async (t) => {
  const { node, values } = await live(t);
  const before = await values();
  const r = await node.sync({ values: { tank_level: 55.55555, water_temp: 'warm', outflow: null, valve_open: 1e10, refill: true, not_mine: 1 } });
  assert.equal(r.data.accepted, 2);
  const v = await values();
  assert.deepEqual([v.tank_level.v, v.refill.v], [55.5556, 1]);
  assert.deepEqual([v.water_temp, v.outflow, v.valve_open], [before.water_temp, before.outflow, before.valve_open]);
  for (const odd of [[], 'x', 5, null]) assert.equal((await node.sync({ values: odd, acks: odd })).status, 200);
});

test('in simulation, readings from hardware are ignored and it gets no commands', async (t) => {
  const { owner, id, node, command, values } = await live(t);
  await node.sync({ values: { tank_level: 12 } });
  await command('valve_open', 70);
  await owner.call('PATCH', `/api/projects/${id}`, { sim: true });
  const r = await node.sync({ values: { tank_level: 1 } });
  assert.deepEqual([r.data.mode, r.data.accepted, r.data.commands], ['simulation', 0, []]);
  assert.equal((await command('valve_open', 80, 'simulation')).data.status, 'acked', 'the simulator took it');
  assert.notEqual((await values()).tank_level.v, 1);
});

test('the live stream shows readings as they arrive and ends with the project', async (t) => {
  const { hub, owner, id, node } = await live(t);
  const events = await owner.listen(t, id);
  await events.until(() => events.all.some((e) => e.event === 'hello'));
  await node.sync({ values: { tank_level: 77 } });
  await events.until(() => events.all.some((e) => e.event === 'telemetry' && e.data.v.tank_level === 77));
  assert.equal((await owner.call('DELETE', `/api/projects/${id}`, {})).status, 200);
  await events.until(() => events.closed);
  assert.equal((await node.sync({ values: {} })).status, 401, 'its controllers are gone too');
});

test('the live stream begins with what an open page may have missed', async (t) => {
  const { hub, owner, id, node } = await live(t);
  // As public/js/views/project.js compares it with the project it has read.
  const read = async () => { const p = (await owner.call('GET', `/api/projects/${id}`)).data.project; return [p.revision, p.updated, p.safe, p.safeUnknown, p.nodeList.map((n) => [n.id, n.name, n.online, n.refusedLimits]), p.linkList.map((l) => [l.id, l.name, l.online])]; };
  const told = async () => { const s = await owner.listen(t, id), { data } = await s.until(() => s.all.find((e) => e.event === 'hello')); s.res.destroy(); return data.facts; };
  const seen = [];
  const same = async (what) => { const now = await told(); assert.deepEqual(now, await read(), what); assert.ok(!seen.includes(JSON.stringify(now)), `${what} makes no difference`); seen.push(JSON.stringify(now)); };
  await same('at first');
  await hub.advance(SECOND);
  await owner.call('PATCH', `/api/projects/${id}`, { name: 'Another name' });
  await same('a new name');
  const { data: { base, doc } } = await owner.call('GET', `/api/projects/${id}/automation`);
  await owner.stepUp();
  assert.equal((await owner.call('PUT', `/api/projects/${id}/automation`, { base, doc: { ...doc, limits: { valve_open: { safe: 100 } } } })).status, 200);
  await same('another safe value');
  await node.sync({ values: {}, refusedLimits: 'too_large' });
  await same('a controller that cannot keep the limits');
  await hub.advance(30 * SECOND);
  await same('a controller that is gone');
  await node.sync({ values: {} });
  await same('a controller that is back');
  await owner.call('POST', `/api/projects/${id}/nodes`, { name: 'Second' });
  await same('one more controller');
  const { secret } = (await owner.call('POST', `/api/projects/${id}/links`, { name: 'Compressor' })).data;
  await same('equipment with an address');
  await fetch(`${hub.origin}/api/in/${secret}?pressure=6`);
  await same('its first reading');
});

test('history: sampled every ten seconds, and kept only as long as the project says', async (t) => {
  const { hub, owner, id, node } = await live(t);
  await owner.call('PATCH', `/api/projects/${id}`, { settings: { retentionDays: 1 } });
  const points = async (minutes) => (await owner.call('GET', `/api/projects/${id}/history?channel=tank_level&minutes=${minutes}`)).data.points.map((p) => p[1]);
  await hub.advance(11 * SECOND); // clear of anything the simulator recorded before the switch to live
  const before = await points(30);
  await node.sync({ values: { tank_level: 1 } });
  await node.sync({ values: { tank_level: 2 } });
  await hub.advance(11 * SECOND);
  await node.sync({ values: { tank_level: 3 } });
  assert.deepEqual(await points(30), [...before, 1, 3]);
  await hub.advance(25 * 60 * MINUTE);
  await hub.stopCleanly();
  await hub.boot(); // old samples are cleared at start-up and then hourly
  await owner.signIn(await hub.code());
  await owner.refresh();
  assert.deepEqual(await points(60 * 24 * 7), []);
});

test('a clock that was ahead and is set right does not lock controllers out', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id, 'Stays'), lost = await NodeClient.add(hub, owner, id, 'Goes');
  await hub.setClock(3 * HOUR);
  for (const n of [node, lost]) assert.equal((await n.sync({ values: {} })).status, 200);
  await hub.setClock(-3 * HOUR);
  for (let i = 0; i < 290; i++) await node.sync({ values: {} });
  await hub.advance(61 * SECOND); // a new minute, so the count starts over
  for (let i = 0; i < 20; i++) assert.equal((await node.sync({ values: {} })).status, 200, `request ${i + 1} of the next minute`);
  const nodes = (await owner.call('GET', `/api/projects/${id}`)).data.project.nodeList;
  assert.deepEqual(nodes.map((n) => [n.name, n.online]).sort(), [['Goes', false], ['Stays', true]]);
  await hub.setClock(3 * HOUR - 61 * SECOND); // the very time it was last heard from
  await node.sync({ values: {} });
  const again = (await owner.call('GET', `/api/projects/${id}`)).data.project.nodeList;
  assert.deepEqual(again.map((n) => [n.name, n.online]).sort(), [['Goes', false], ['Stays', true]], 'not back because the date is');
});

test('the wait after too many requests goes on while the computer of the hub sleeps', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const node = await NodeClient.add(hub, owner, id);
  let status = 200;
  for (let i = 0; i < 301; i++) ({ status } = await node.sync({ values: {} }));
  assert.equal(status, 429);
  await hub.sleep(61 * SECOND);
  assert.equal((await node.sync({ values: {} })).status, 200);
});

test('what a controller sends and the project does not have is offered, and nothing is added by itself', async (t) => {
  const { hub, owner, id, node } = await live(t);
  const project = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project, unused = async () => (await project()).nodeList[0].unused;
  const before = (await project()).channelDefs, stream = await owner.listen(t, id);
  await node.sync({ values: { tank_level: 50, refill: false } });
  assert.deepEqual(await unused(), []);
  const values = { tank_level: 50, fan: false, room: [21.5, 75], 'not a key': 1, Big: 1, text: 'x', none: null, __proto__x: 1 };
  await node.sync({ values, outputs: ['fan'] });
  assert.deepEqual(await unused(), [{ key: 'fan', type: 'boolean', kind: 'actuator' }, { key: 'room', type: 'number', kind: 'sensor' }]);
  const told = () => stream.all.filter((e) => e.event === 'nodes').length;
  await stream.until(told);
  const news = told();
  for (const outputs of [['fan'], ['fan']]) await node.sync({ values, outputs });
  for (const fan of [1, true, 0, false]) await node.sync({ values: { ...values, fan }, outputs: ['fan'] });
  assert.equal(told(), news, 'an open page is told once');
  assert.equal((await unused())[0].type, 'boolean');
  await hub.advance(11 * SECOND);
  await node.sync({ values: { fan: false } });
  assert.deepEqual((await unused())[0], { key: 'fan', type: 'boolean', kind: null }, 'an older program does not say what it is');
  assert.deepEqual((await project()).channelDefs, before);
  await node.sync({ values: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i])), outputs: 'k1' });
  assert.equal((await unused()).length, 40);
  await hub.advance(2 * MINUTE);
  assert.deepEqual(await unused(), [], 'gone with the controller');
  // With more than fit, each one that is added or has gone makes room.
  const many = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`m${i}`, i])), last = async () => (await unused()).some((u) => u.key === 'm40');
  await node.sync({ values: many });
  assert.deepEqual([(await unused()).length, await last()], [40, false]);
  assert.equal((await owner.call('POST', `/api/projects/${id}/channels`, { revision: (await project()).revision, channel: { key: 'm3', kind: 'sensor', type: 'number', label: 'M3', min: 0, max: 100 } })).status, 200);
  await node.sync({ values: many });
  assert.deepEqual([(await unused()).length, await last()], [40, true]);
  await hub.advance(2 * MINUTE);
  await node.sync({ values, outputs: ['fan'] });
  assert.equal((await owner.call('PATCH', `/api/projects/${id}`, { sim: true })).status, 200);
  await node.sync({ values, outputs: ['fan'] });
  assert.equal((await unused()).length, 2, 'in Simulation too');
});
