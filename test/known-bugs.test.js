// SPDX-License-Identifier: AGPL-3.0-or-later
// Documented promises the app does not keep yet. "todo" lets these fail without failing the
// run. Fixing one: remove its "todo", and it guards the fix from then on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, NodeClient, SECOND } from './support/hub.js';

async function live(t) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const patch = (body) => owner.call('PATCH', `/api/projects/${id}`, body);
  await patch({ sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const delivered = async () => (await node.sync({ values: {} })).data.commands.map((c) => c.value);
  return { hub, owner, id, patch, node, delivered };
}

test('a command from before a switch to simulation never reaches the hardware', async (t) => {
  const { owner, id, patch, delivered } = await live(t);
  assert.equal((await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value: 70, source: 'live hardware' })).status, 200);
  await patch({ sim: true });
  await patch({ sim: false });
  assert.deepEqual(await delivered(), []);
});

for (const [name, stop] of [
  ['switching AI control off', ({ patch }) => patch({ aiControl: false })],
  ['removing the agent', ({ owner }, agent) => owner.call('DELETE', `/api/ai/tokens/${agent.id}`, {})],
]) {
  test(`${name} cancels what the agent already sent`, async (t) => {
    const app = await live(t);
    await app.patch({ aiControl: true });
    const agent = await app.owner.token(['read', 'control']);
    assert.equal((await app.hub.tool(agent.token, 'send_command', { project_id: app.id, channel: 'valve_open', value: 77, source: 'live hardware' })).isError, false);
    await stop(app, agent);
    assert.deepEqual(await app.delivered(), []);
  });
}

test('simulated values are not shown as readings from live hardware', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value: 60 });
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { token } = await owner.token(['read']);
  const seen = JSON.parse((await hub.tool(token, 'get_telemetry', { project_id: id })).text);
  assert.deepEqual([seen.source, seen.latest], ['live hardware', {}]);
});

test('a waiting command is checked against limits narrowed since', async (t) => {
  const { owner, id, delivered } = await live(t);
  assert.equal((await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value: 90, source: 'live hardware' })).status, 200);
  await owner.call('PUT', `/api/projects/${id}/design`, { channels: [{ key: 'valve_open', kind: 'actuator', min: 0, max: 20 }] });
  assert.deepEqual(await delivered(), []);
});

test('ending a sign-in also ends its live view at once', async (t) => {
  const { owner, id } = await live(t);
  const events = await owner.listen(t, id);
  await owner.call('POST', '/api/auth/logout', {});
  await events.until(() => events.closed);
});

test('any old renewal token ends the whole connection, not only the last one', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { connect } = await import('./support/connector.js');
  const { exchange, code, refresh } = await connect(hub, owner);
  const first = (await exchange(await code())).data;
  const second = (await refresh(first.refresh_token)).data;
  await hub.advance(SECOND);
  const third = (await refresh(second.refresh_token)).data;
  assert.equal((await refresh(first.refresh_token)).status, 400);
  assert.equal((await hub.mcp(third.access_token, 'ping')).status, 401);
});
