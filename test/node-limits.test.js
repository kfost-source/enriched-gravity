// SPDX-License-Identifier: AGPL-3.0-or-later
// Limits travel from a real hub to the real hardware client, signed. The hardware is simulated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { Hub, NodeClient, endWith } from './support/hub.js';

const sha256 = (x) => crypto.createHash('sha256').update(x).digest('hex');

async function setUp(t) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const url = `/api/projects/${id}/automation`;
  const put = async (limits, more) => {
    const { doc, base } = (await owner.call('GET', url)).data;
    const res = await owner.call('PUT', url, { base, doc: { ...doc, limits, ...more } });
    assert.equal(res.status, 200, res.text);
  };
  const ask = async (limits) => (await node.sync({ values: {}, limits })).data;
  return { hub, owner, id, node, put, ask };
}

test('a controller gets the limits once, signed for it alone, and again when anything changes', async (t) => {
  const { hub, owner, id, node, put, ask } = await setUp(t);
  await put({ valve_open: { maxOnSec: 60 } }, { timeZone: 'Asia/Tokyo' });
  const { limits, day } = await ask(0);
  const set = JSON.parse(limits.set);
  assert.deepEqual([set.version, set.project, set.stop, set.limits.valve_open], [1, id, false, { maxOnSec: 60, safe: 0 }]);
  assert.equal(limits.signature, crypto.createHmac('sha256', node.key).update(`v1:limits:${node.id}:${sha256(limits.set)}`).digest('hex'));
  assert.equal(day.date, new Intl.DateTimeFormat('sv', { timeZone: 'Asia/Tokyo' }).format(hub.now()));
  assert.ok(day.left > 0 && day.left <= 86_400);
  assert.equal((await ask(set.revision)).limits, undefined, 'not sent again');
  await put({ valve_open: { maxOnSec: 50 } });
  const next = JSON.parse((await ask(set.revision)).limits.set);
  assert.ok(next.revision > set.revision);
  await owner.call('POST', `/api/projects/${id}/stop`, {});
  assert.equal(JSON.parse((await ask(next.revision)).limits.set).stop, true);
  for (const odd of [undefined, null, 'x', -1, 1.5, {}]) {
    const reply = await node.sync({ values: {}, limits: odd });
    assert.deepEqual([reply.status, reply.data.limits, reply.data.day], [200, undefined, undefined], 'a client that does not take part');
  }
});

test('after an older backup was restored, its limits still count as newer', async (t) => {
  const { put, ask } = await setUp(t);
  await put({ valve_open: { maxOnSec: 60 } });
  const { revision } = JSON.parse((await ask(0)).limits.set);
  const later = revision + 1_000_000; // what the controller got from the hub before the restore
  const again = JSON.parse((await ask(later)).limits.set);
  assert.ok(again.revision > later);
  assert.deepEqual(again.limits, { valve_open: { maxOnSec: 60, safe: 0 }, refill: { safe: 0 } });
  assert.equal((await ask(again.revision)).limits, undefined, 'settled');
});

test('for an output whose safe value is not 0, a late press to that value is the one accepted', async (t) => {
  const { owner, id, node, put } = await setUp(t);
  await put({ valve_open: { safe: 100 } });
  const press = async (value) => (await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value, pressed: 1, source: 'live hardware' })).status;
  assert.deepEqual([await press(0), await press(100)], [409, 200]);
  assert.deepEqual((await node.sync({ values: {} })).data.commands.map((c) => c.value), [100]);
});

test('a design made in Simulation never reaches the controller', async (t) => {
  const { owner, id, node, put } = await setUp(t);
  await put({ valve_open: { maxOnSec: 600 } });
  const held = async (limits) => (await node.sync({ values: {}, limits })).data;
  const live = JSON.parse((await held(0)).limits.set);
  await owner.call('PATCH', `/api/projects/${id}`, { sim: true });
  await put({ valve_open: { maxOnSec: 600, safe: 100 } });
  assert.equal((await held(live.revision)).limits, undefined);
  assert.deepEqual(JSON.parse((await held(0)).limits.set), live, 'one that lost its set gets the one from before again');
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  assert.equal(JSON.parse((await held(live.revision)).limits.set).limits.valve_open.safe, 100, 'once it is live again, it does');
});

test('what a controller refuses is shown with its reason, but an "off" goes on until it is confirmed', async (t) => {
  const { hub, owner, id, node, put } = await setUp(t);
  await put({ valve_open: { maxOnSec: 600 } });
  const ids = async () => (await node.sync({ values: { valve_open: 0 } })).data.commands.map((c) => c.id);
  const send = async (value) => (await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value, pressed: (await owner.call('GET', `/api/projects/${id}`)).data.clock, source: 'live hardware' })).status;
  const heard = await owner.listen(t, id);
  assert.equal(await send(40), 200);
  const [on] = await ids();
  assert.deepEqual((await node.sync({ values: {}, refused: { [on]: 'it is <b>too</b> warm\u0007', c_other: 'x' } })).status, 200);
  const last = await heard.until(() => heard.all.find((e) => e.event === 'command' && e.data.status === 'expired'));
  assert.deepEqual([last.data.id, last.data.why.includes('\u0007'), last.data.why.startsWith('it is')], [on, false, true]);
  assert.deepEqual(await ids(), [], 'not sent again');
  assert.equal(await send(0), 200);
  const [off] = await ids();
  await node.sync({ values: {}, refused: { [off]: 'no' } });
  assert.deepEqual(await ids(), [off]);
  for (const odd of [null, 'x', [1], { [off]: null }, { [off]: {} }, { [off]: 7 }]) assert.equal((await node.sync({ values: {}, refused: odd })).status, 200);
});

test('the hardware client enforces a limit set in the hub after the hub is gone', { timeout: 60_000 }, async (t) => {
  const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
  if (!python) return t.skip('Python 3.8 or newer is not available');
  const { hub, owner, id, node, put } = await setUp(t);
  await put({ valve_open: { maxOnSec: 4, restSec: 4 } });
  const rig = `import sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv.pop(1))
import eg_node
state = {"valve_open": 0}
def apply(channel, value):
    state[channel] = value
    print(f"{channel} {value}\\n", end="", flush=True)  # in one piece: the client prints from another thread
eg_node.read_sensors = lambda: dict(state)
eg_node.apply_command = apply
eg_node.fail_safe = lambda: state.update(valve_open=0) or print("safe\\n", end="", flush=True)
eg_node.FAIL_SAFE_AFTER = 1000
sys.exit(eg_node.main())`;
  const client = spawn(python, ['-c', rig, path.join(import.meta.dirname, '..', 'hardware'), '--interval', '0.5', '--limits-file', path.join(hub.dataDir, 'node.limits.json')],
    { env: { ...process.env, EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: node.key }, stdio: ['ignore', 'pipe', 'pipe'] });
  endWith(t, client);
  let out = '';
  for (const stream of [client.stdout, client.stderr]) stream.on('data', (d) => (out += d));
  const until = async (what) => {
    for (let i = 0; i < 300 && !what.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, what);
  };
  await until(/limits are in force/);
  await new Promise((r) => setTimeout(r, 4_500)); // the break after a start
  await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value: 70, source: 'live hardware' });
  await until(/valve_open 70/);
  const on = performance.now();
  await hub.stop();
  assert.doesNotMatch(out, /valve_open 0/, 'still open when the hub went away');
  await until(/valve_open 0/);
  const ran = performance.now() - on;
  assert.ok(ran > 3_000 && ran < 6_000, `${ran} ms`);
  await until(/sync failed/);
  await until(/it has run for as long as it may/); // the client logs from a thread of its own, so this can come a moment later
});
