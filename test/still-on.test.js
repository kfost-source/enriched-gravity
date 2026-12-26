// SPDX-License-Identifier: AGPL-3.0-or-later
// Deleting a controller or a project: what may still run is switched off first, or named to the owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, NodeClient } from './support/hub.js';

/** Two outputs of the standard project, `refill` and `valve_open`, at one controller that carries out what it is told. */
async function setUp(t) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project(), base = `/api/projects/${id}`;
  await owner.call('PATCH', base, { sim: false });
  const node = await NodeClient.add(hub, owner, id), at = { refill: 0, valve_open: 0 };
  const beat = async (obeys = true) => {
    const { data } = await node.sync({ values: { ...at } });
    if (!obeys || !data.commands.length) return;
    for (const c of data.commands) at[c.channel] = c.value;
    await node.sync({ values: { ...at }, acks: data.commands.map((c) => c.id) });
  };
  const press = async (channel, value) => assert.equal((await owner.call('POST', `${base}/commands`, { channel, value, source: 'live hardware', pressed: await owner.pressTime(id) })).status, 200);
  const running = async (path = base) => (await owner.call('GET', `${path}/running`)).data.outputs.map((o) => `${o.key} ${o.reachable ? 'reachable' : 'unknown'}`);
  const remove = async (path = base, accepted) => { const r = await owner.call('DELETE', path, { accepted }); return r.data.error ?? r.status; };
  await beat();
  return { hub, owner, id, base, node, at, beat, press, running, remove, one: `/api/nodes/${node.id}` };
}

for (const what of ['project', 'controller']) {
  test(`a ${what} whose output runs is deleted only once "off" is confirmed`, async (t) => {
    const x = await setUp(t), path = what === 'project' ? x.base : x.one;
    await x.press('refill', 1);
    await x.beat();
    assert.deepEqual(await x.running(path), ['refill reachable']);
    assert.equal(await x.remove(path), 'outputs_not_off');
    assert.equal(await x.remove(path, ['refill']), 'outputs_not_off', 'agreeing is no way round it');
    await x.press('refill', 0);
    assert.equal(await x.remove(path), 'outputs_not_off', 'told, but not confirmed');
    await x.beat();
    assert.deepEqual(await x.running(path), []);
    assert.equal(await x.remove(path), 200);
  });
  test(`a ${what} that is out of reach can be deleted once its owner agrees to what may be on`, async (t) => {
    const x = await setUp(t), path = what === 'project' ? x.base : x.one;
    await x.press('refill', 1);
    await x.beat();
    await x.hub.advance(30_000);
    const list = await x.running(path);
    assert.ok(list.includes('refill unknown'), String(list));
    assert.equal(await x.remove(path), 'outputs_unknown');
    assert.equal(await x.remove(path, []), 'outputs_unknown');
    assert.equal(await x.remove(path, ['valve_open']), 'outputs_unknown', 'every one of them has to be named');
    assert.equal(await x.remove(path, list.map((k) => k.split(' ')[0])), 200);
  });
}

test('a press that the controller has not fetched yet counts as well', async (t) => {
  const x = await setUp(t);
  await x.press('refill', 1);
  assert.equal(await x.remove(), 'outputs_not_off');
});

test('a controller that answers but never confirms "off" does not lock its owner in', async (t) => {
  const x = await setUp(t);
  await x.press('refill', 1);
  await x.beat();
  await x.press('refill', 0);
  await x.beat(false);
  assert.deepEqual(await x.running(), ['refill reachable']);
  for (let i = 0; i < 20; i++) {
    await x.hub.advance(10_000);
    await x.beat(false);
  }
  assert.deepEqual(await x.running(), ['refill unknown']);
  await x.press('refill', 1); // it is wanted again, so the count starts again
  await x.beat();
  assert.deepEqual(await x.running(), ['refill reachable']);
});

test('the emergency stop does not get in the way, once it is carried out', async (t) => {
  const x = await setUp(t);
  await x.press('refill', 1);
  await x.beat();
  await x.owner.call('POST', `${x.base}/stop`);
  assert.equal(await x.remove(), 'outputs_not_off');
  await x.beat();
  await x.beat();
  assert.equal(await x.remove(), 200);
});

test('what still runs after going to Simulation counts, what is only simulated does not', async (t) => {
  const x = await setUp(t);
  await x.press('refill', 1);
  await x.beat();
  await x.owner.call('PATCH', x.base, { sim: true });
  assert.deepEqual(await x.running(), ['refill reachable']);
  assert.equal(await x.remove(), 'outputs_not_off');
  await x.beat();
  await x.beat();
  await x.owner.call('POST', `${x.base}/commands`, { channel: 'refill', value: 1, source: 'simulation', pressed: x.hub.now() });
  assert.deepEqual(await x.running(), []);
  assert.equal(await x.remove(), 200);
});

test('a controller that has nothing to do with a running output can go', async (t) => {
  const x = await setUp(t), other = await NodeClient.add(x.hub, x.owner, x.id, 'Weather');
  await other.sync({ values: { tank_level: 50 } });
  await x.press('refill', 1);
  await x.beat();
  assert.deepEqual(await x.running(`/api/nodes/${other.id}`), []);
  assert.equal(await x.remove(`/api/nodes/${other.id}`), 200);
  const never = await NodeClient.add(x.hub, x.owner, x.id, 'New');
  assert.equal(await x.remove(`/api/nodes/${never.id}`), 200, 'one that never connected');
  assert.equal(await x.remove(), 'outputs_not_off');
});

test('a project without equipment is deleted as before', async (t) => {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project();
  await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: 1, source: 'simulation', pressed: hub.now() });
  assert.equal((await owner.call('DELETE', `/api/projects/${id}`)).status, 200);
});

/** Its controller goes on for minutes, and the hub says "off" to it as often as it likes. */
async function goOn(x, says, n = 20) {
  for (let i = 0; i < n; i++) {
    await x.hub.live(10);
    await says();
  }
}

test('a controller that confirms "off" but goes on reporting "on" does not lock its owner in', async (t) => {
  const x = await setUp(t);
  await x.press('refill', 1);
  await x.beat();
  const stuck = async () => {
    const { data } = await x.node.sync({ values: { refill: 1, valve_open: 0 } });
    if (data.commands.length) await x.node.sync({ values: { refill: 1, valve_open: 0 }, acks: data.commands.map((c) => c.id) });
  };
  await x.press('refill', 0);
  await stuck();
  await stuck();
  assert.deepEqual(await x.running(), ['refill reachable'], 'it may still be on its way');
  await goOn(x, stuck, 8);
  assert.deepEqual(await x.running(), ['refill unknown']);
  assert.equal(await x.remove(), 'outputs_unknown');
  await x.node.sync({ values: { refill: 0, valve_open: 0 } });
  await x.hub.live(1200);
  await x.beat();
  x.at.refill = 1; // long after, somebody starts it at the device
  await x.beat();
  await goOn(x, () => x.beat(false), 8);
  assert.deepEqual(await x.running(), ['refill reachable'], 'that one can be switched off');
});

for (const how of ['the project went to Simulation', 'the output was taken out of the design']) {
  test(`a controller that never confirms "off" does not lock its owner in after ${how}`, async (t) => {
    const x = await setUp(t);
    await x.press('refill', 1);
    await x.beat();
    await x.owner.call('PATCH', x.base, { sim: true });
    if (how.includes('design')) {
      const { channelDefs } = (await x.owner.call('GET', x.base)).data.project;
      assert.equal((await x.owner.call('PUT', `${x.base}/design`, { scene: { version: 1, title: 'Bare', objects: [], links: [] }, channels: channelDefs.filter((c) => c.kind === 'actuator' && c.key !== 'refill') })).status, 200);
      const { data } = await x.owner.call('GET', x.base);
      await x.owner.call('PATCH', x.base, { sim: false, seen: data.project.takenAwayPrint });
    }
    await x.beat(false);
    assert.deepEqual((await x.running()).filter((o) => o.startsWith('refill')), ['refill reachable']);
    await goOn(x, () => x.beat(false));
    assert.deepEqual((await x.running()).filter((o) => o.startsWith('refill')), ['refill unknown']);
    assert.equal(await x.remove(x.base, ['refill', 'valve_open']), 200);
  });
}

test('a second controller with the same output does not stand in for one that is gone', async (t) => {
  const x = await setUp(t), B = await NodeClient.add(x.hub, x.owner, x.id, 'Second');
  await x.press('refill', 1);
  await x.beat();
  await x.owner.call('PATCH', x.base, { sim: true });
  await x.hub.advance(30_000);
  await B.sync({ values: { refill: 0, valve_open: 0 } });
  assert.deepEqual(await x.running(), ['refill unknown']);
  assert.equal(await x.remove(x.base, ['refill']), 200);
});
