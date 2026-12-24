// SPDX-License-Identifier: AGPL-3.0-or-later
// Once a controller has ever connected, a design keeps what "off" means for each output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { cleanEnv, Hub, NodeClient, ROOT, MINUTE } from './support/hub.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const motor = (more) => ({ key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 0, max: 100, step: 1, ...more });
const level = { key: 'level', label: 'Level', kind: 'sensor', type: 'number', min: 0, max: 100 };

async function setUp(t, { sim = true, connected = true, first = motor() } = {}) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = (await owner.call('POST', '/api/projects', { name: 'Motor', tier: 1 })).data.project;
  const base = `/api/projects/${id}`, { token } = await owner.token(['read', 'design']);
  const project = async () => (await owner.call('GET', base)).data.project;
  const owned = async (...channels) => { const r = await owner.call('PUT', `${base}/design`, { channels }); return r.status === 200 ? 200 : r.data; };
  const byAgent = async (...channels) => { const r = await hub.tool(token, 'set_channels', { project_id: id, channels }); return r.isError ? r.text : ''; };
  assert.equal(await owned(first), 200);
  if (!sim) await owner.call('PATCH', base, { sim: false });
  const node = connected ? await NodeClient.add(hub, owner, id) : null;
  if (node) await node.sync({ values: {}, limits: 0 });
  const put = async (limits) => {
    const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
    await owner.stepUp();
    return (await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits } })).status;
  };
  return {
    hub, owner, base, id, node, project, owned, byAgent, put,
    safe: async () => (await owner.call('GET', `${base}/automation`)).data.outputs.motor?.safe,
    limits: async () => (await owner.call('GET', `${base}/automation`)).data.doc.limits,
  };
}

for (const sim of [true, false]) {
  const where = sim ? 'Simulation' : 'Live';
  test(`${where}: a design whose range is without the old "off" is refused as a whole`, async (t) => {
    const { owned, safe, project } = await setUp(t, { sim });
    const before = await project();
    const no = await owned(motor({ min: 10 }), level);
    assert.equal(no.error, 'off_would_move');
    assert.match(no.message, /Motor.*0.*Automation tab/s);
    const after = await project();
    assert.deepEqual([after.revision, after.channelDefs], [before.revision, before.channelDefs]);
    assert.equal(await safe(), 0);
  });

  test(`${where}: a design whose range has the old "off" in it keeps it, and may change again`, async (t) => {
    const { hub, owned, safe, limits, node } = await setUp(t, { sim, first: motor({ min: 20 }) });
    assert.equal(await owned(motor({ min: 0 })), 200);
    assert.equal(await safe(), 20);
    if (!sim) assert.equal(JSON.parse((await node.sync({ values: {}, limits: 0 })).data.limits.set).limits.motor.safe, 20);
    await hub.restart();
    assert.equal(await safe(), 20, 'also after a restart');
    assert.equal((await owned(motor({ min: 30 }))).error, 'off_would_move');
    assert.equal(await owned(motor({ min: 20, max: 50 })), 200);
    assert.deepEqual([await safe(), await limits()], [20, {}], 'nothing has to be written down any more');
  });
}

test('an AI connection is held to it in Simulation, is told why, and can go on designing', async (t) => {
  const { byAgent, safe } = await setUp(t, { first: motor({ min: 20 }) });
  const no = await byAgent(motor({ min: 30 }));
  assert.match(no, /Motor.*20.*owner/s);
  assert.deepEqual(await byAgent(motor({ min: 0 })), '');
  assert.equal(await safe(), 20);
  assert.deepEqual(await byAgent(motor({ min: 5, label: 'Main motor' })), '', 'what the hub wrote down is no limit of the owner');
  assert.equal(await safe(), 20);
  assert.match((await byAgent({ ...motor(), safe: 0 })), /safe/, 'a design has no safe value in it');
  assert.equal(await safe(), 20);
});

test('an output that is removed and comes back has the same "off"', async (t) => {
  const { hub, owned, byAgent, safe, limits } = await setUp(t, { first: motor({ min: 20 }) });
  assert.equal(await owned(level), 200);
  await hub.restart();
  assert.equal((await owned(motor({ min: 30 }))).error, 'off_would_move');
  assert.equal(await owned(motor()), 200);
  assert.equal(await safe(), 20);
  assert.deepEqual(await byAgent(level), '', 'what the hub wrote down does not keep it from being removed');
  assert.deepEqual(await limits(), {});
  assert.deepEqual(await byAgent(motor({ min: 10 })), '');
  assert.equal(await safe(), 20);
});

test('it holds across Simulation and Live', async (t) => {
  const { owner, base, owned, safe } = await setUp(t, { sim: false, first: motor({ min: 20 }) });
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await owned(level), 200);
  await owner.call('PATCH', base, { sim: false });
  assert.equal((await owned(motor({ min: 30 }))).error, 'off_would_move');
  assert.equal(await owned(motor()), 200);
  assert.equal(await safe(), 20);
});

test('another kind of output follows the same rule', async (t) => {
  const { owned, safe, put } = await setUp(t);
  const relay = { key: 'motor', label: 'Motor', kind: 'actuator', type: 'boolean' };
  assert.equal(await owned(relay), 200, '0 is off for both');
  assert.equal((await owned(motor({ min: 1 }))).error, 'off_would_move');
  assert.equal(await owned(motor({ min: -10 })), 200);
  assert.equal(await put({ motor: { safe: 1 } }), 200);
  assert.equal((await owned(relay)).error, 'off_would_move', '1 of 100 is not the same as on');
  assert.equal(await put({}), 200);
  assert.equal(await owned(relay), 200);
  assert.equal(await put({ motor: { safe: 1 } }), 200);
  assert.equal((await owned(motor())).error, 'off_would_move');
  assert.equal(await safe(), 1);
});

test('the owner moves "off" on the Automation tab, and a design keeps that too', async (t) => {
  const { owned, put, safe } = await setUp(t);
  assert.equal(await put({ motor: { safe: 10 } }), 200);
  assert.equal(await owned(motor({ min: 10 })), 200);
  assert.equal(await safe(), 10);
  assert.equal(await owned(motor({ min: 0 })), 200);
  assert.equal(await safe(), 10);
});

test('many outputs, many designs and the order of the settings are no trouble', async (t) => {
  const { hub, owner, base, owned, byAgent, put, limits } = await setUp(t, { first: motor({ min: 20 }) });
  const many = (n, more, from = 0) => Array.from({ length: n }, (_, i) => motor({ key: `out_${i + from}`, label: `Output ${i + from}`, ...more }));
  assert.equal(await owned(motor({ min: 20 }), ...many(45, { min: 20 })), 200);
  assert.equal(await owned(motor(), ...many(45)), 200);
  const { doc } = (await owner.call('GET', `${base}/automation`)).data;
  assert.equal(Object.keys(doc.limits).length, 46);
  assert.equal(await put({ ...doc.limits, out_1: { safe: 20, maxOnSec: 60 } }), 200);
  assert.equal(await owned(motor(), ...many(45), level), 200);
  assert.deepEqual(Object.keys(await limits()), Object.keys(doc.limits), 'the same order');
  await hub.restart();
  const { broken, stop } = (await owner.call('GET', `${base}/automation`)).data;
  assert.deepEqual([broken, stop], [false, false]);
  assert.equal(await put({}), 200);
  await owner.call('PATCH', base, { sim: false }); // from here on, a controller may have it
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await owned(level), 200);
  for (let i = 1; i < 7; i++) assert.equal(await byAgent(...many(75, {}, i * 100)), '');
  assert.equal(await owned(level), 200, 'nobody gets stuck');
  assert.equal((await owned(motor({ min: 20 }))).error, 'off_would_move', 'and it is still known');
  assert.equal(await owned(motor()), 200);
});

test('what the owner set is the owner\'s, also where the hub had the same value', async (t) => {
  const { owned, byAgent, put } = await setUp(t, { first: motor({ min: 20 }) });
  await owned(level);
  await owned(motor({ min: 20 }));
  assert.equal(await put({ motor: { safe: 20 } }), 200);
  assert.match(await byAgent(motor({ min: 20, max: 50 })), /The owner has set limits/);
});

test('real hardware is still remembered after its output came back and went again in Simulation', async (t) => {
  const { owner, base, node, owned, byAgent } = await setUp(t, { sim: false, first: motor({ min: 20 }) });
  assert.equal(await owned(level), 200);
  await node.sync({ values: {} });
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await byAgent(motor({ min: 20 })), '');
  assert.equal(await byAgent(level), '');
  for (let i = 1; i < 7; i++) assert.equal(await byAgent(...Array.from({ length: 75 }, (_, n) => motor({ key: `out_${i}_${n}` }))), '');
  assert.match(await byAgent(motor({ min: 30 })), /safe value/);
});

for (const live of [false, true]) {
  test(`many made-up outputs do not push a real one out of memory, ${live ? 'from the owner on live hardware' : 'from an AI connection in Simulation'}`, async (t) => {
    const { owner, base, node, owned, byAgent } = await setUp(t, { sim: false, first: motor({ min: 20 }) });
    const send = async (...channels) => { const r = await (live ? owned : byAgent)(...channels); return r === 200 ? '' : r.message ?? r; };
    assert.equal(await owned(level), 200);
    await node.sync({ values: {} });
    if (!live) await owner.call('PATCH', base, { sim: true });
    for (let i = 1; i < 7; i++) {
      for (const min of [5, 0]) assert.equal(await send(...Array.from({ length: 75 }, (_, n) => motor({ key: `out_${i}_${n}`, min }))), '');
    }
    assert.equal(await send(level), '');
    assert.match(await send(motor({ min: 30 })), /safe value/);
  });
}

test('real hardware is still remembered after the owner set another safe value and took it back', async (t) => {
  const { owner, base, node, owned, byAgent, put } = await setUp(t, { sim: false, first: motor({ min: 20 }) });
  assert.equal(await owned(level), 200);
  await node.sync({ values: {} });
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await owned(motor({ min: 20 })), 200);
  assert.equal(await put({ motor: { safe: 40 } }), 200);
  assert.equal(await put({}), 200);
  assert.equal(await byAgent(level), '');
  for (let i = 1; i < 7; i++) assert.equal(await byAgent(...Array.from({ length: 75 }, (_, n) => motor({ key: `out_${i}_${n}` }))), '');
  assert.match(await byAgent(motor({ min: 60 })), /safe value/);
});

test('a safe value that joins other limits does not make the next small change look like a new setting', async (t) => {
  const { owner, base, owned, put } = await setUp(t, { first: motor({ min: 20 }) });
  assert.equal(await put({ motor: { maxOnSec: 600 } }), 200);
  assert.equal(await owned(motor()), 200);
  const before = (await owner.call('GET', `${base}/automation`)).data;
  assert.equal(before.doc.limits.motor.safe, 20);
  assert.equal(await put(before.doc.limits), 200);
  assert.equal((await owner.call('GET', `${base}/automation`)).data.base, before.base);
});

test('the key of a sensor may become an output', async (t) => {
  const { owner, base, owned, put } = await setUp(t, { sim: false });
  assert.equal(await owned(motor(), level), 200);
  assert.equal(await put({ motor: { interlocks: [{ sensor: 'level', block: 'below', at: 10, clear: 20 }] } }), 200);
  await owner.call('PATCH', base, { sim: true });
  assert.equal(await put({}), 200);
  assert.equal(await owned(motor(), motor({ key: 'level', min: 10 })), 200);
});

test('the reason says how it can be done, and that works', async (t) => {
  const { owned, put, safe } = await setUp(t, { first: motor({ min: 20 }) });
  const relay = { key: 'motor', label: 'Motor', kind: 'actuator', type: 'boolean' };
  assert.match((await owned(relay)).message, /contains both 20 and 0/);
  assert.match((await owned(motor({ max: 10 }))).message, /contains both 20 and the new value/);
  assert.equal(await owned(motor()), 200);
  assert.equal(await put({ motor: { safe: 0 } }), 200);
  assert.equal(await owned(relay), 200);
  assert.equal(await owned(motor({ max: 10 })), 200);
  assert.equal(await safe(), 0);
});

test('without a controller, "off" is worked out from the range as before', async (t) => {
  const { owned, safe, hub, owner, id } = await setUp(t, { connected: false });
  assert.equal(await owned(motor({ min: 10 })), 200);
  assert.equal(await safe(), 10);
  const node = await NodeClient.add(hub, owner, id);
  assert.equal(await owned(motor({ min: 20 })), 200, 'it has a key, but never connected');
  await node.sync({ values: {} });
  assert.equal((await owned(motor({ min: 30 }))).error, 'off_would_move');
  await owner.stepUp();
  assert.equal((await owner.call('DELETE', `/api/nodes/${node.id}`)).status, 200);
  assert.equal((await owned(motor({ min: 30 }))).error, 'off_would_move', 'one was there once');
});

test('eg_node.py switches nothing on by itself when a design changes (simulated)', { timeout: 60_000 }, async (t) => {
  const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
  if (!python) return t.skip('Python 3.8 or newer is not available');
  for (const [from, to] of [[0, 10], [20, 0], [-100, 0]]) {
    const { hub, owner, id, owned } = await setUp(t, { sim: false, connected: false, first: motor({ min: from }) });
    const node = await NodeClient.add(hub, owner, id), rest = Math.max(from, 0);
    const run = spawn(python, [path.join(ROOT, 'test/support/motor_run.py')], { env: cleanEnv({ EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: node.key, LIMITS_FILE: path.join(hub.dataDir, 'limits.json'), MOTOR_REST: String(rest) }) });
    t.after(() => run.kill());
    let said = '';
    for (const s of [run.stdout, run.stderr]) s.on('data', (d) => (said += d));
    for (let i = 0; i < 200 && !/limits are in force/.test(said); i++) await wait(50);
    assert.match(said, /limits are in force/);
    assert.equal((await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'motor', value: rest, source: 'live hardware' })).status, 200);
    await wait(1500); // "off" is confirmed
    said = '';
    await owned(motor({ min: to }));
    await wait(2500);
    assert.doesNotMatch(said, /motor is at/, `${from} to ${to}:\n${said}`);
    run.kill();
    await hub.stop();
  }
});

test('a connection that may change a range may also change the value the output starts with', async (t) => {
  const { owned, byAgent, project, safe } = await setUp(t, { first: motor({ min: 20, initial: 80 }) });
  assert.equal(await byAgent(motor({ min: 0, initial: 80 })), '');
  assert.equal(await safe(), 20, 'the hub has written it down');
  assert.equal(await byAgent(motor({ min: 10, max: 50, initial: 30 })), '');
  const { channelDefs } = await project();
  assert.equal(channelDefs[0].initial, 30);
  assert.equal(await owned(...channelDefs), 200, 'what was saved can be sent again');
});
