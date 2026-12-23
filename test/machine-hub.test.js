// SPDX-License-Identifier: AGPL-3.0-or-later
// The owner's two requests to the simulated Nutrient Dosing Machine, in a running hub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, HOUR } from './support/hub.js';

async function setUp(t) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = (await owner.call('POST', '/api/projects', { name: 'Machine', tier: 3, start: 'ndm-v3' })).data.project, P = `/api/projects/${id}`;
  const get = async () => (await owner.call('GET', `${P}/machine`)).data;
  const ask = (body) => owner.call('POST', `${P}/machine/request`, body);
  const until = async (check, seconds, what) => {
    for (let s = 0; s < seconds; s += 5) {
      const m = await get();
      if (check(m)) return m;
      await hub.live(5);
    }
    return assert.fail(`did not happen: ${what}: ${JSON.stringify(await get())}`);
  };
  const waits = () => until((m) => m.state === 'IDLE' && !m.zones[0].goalRefused, 6 * 3600, 'the machine waits');
  return { hub, owner, id, P, get, ask, until, waits };
}

test('another goal and a batch: asked with a code, checked, and done only when the machine shows it', async (t) => {
  const { hub, owner, P, get, ask, until, waits } = await setUp(t);
  const listener = await owner.listen(t, P.split('/').at(-1));
  let m = await get();
  assert.deepEqual([m.linked, m.simulated, m.last, m.zones[3].kit, m.zones[3].name, m.zones[6].on], [true, true, null, false, 'Pepper', false]);
  await owner.stepUp();
  assert.match((await ask({ what: 'strength', zone: 1, value: 1.6 })).data.message, /busy/);
  assert.equal((await get()).last, null, 'a refused request is not one that was sent');

  await waits();
  await hub.advance(HOUR);
  assert.equal((await ask({ what: 'strength', zone: 1, value: 1.6 })).data.error, 'step_up_required');
  await owner.stepUp();
  await waits();
  for (const [bad, why] of [[{ value: 1.95 }, /from 0.5 to 1.9/], [{ value: '1.6' }, /from 0.5/], [{ zone: 9 }, /zones 1 to 8/], [{ zone: '1\nreset' }, /zones 1 to 8/], [{ what: 'ack' }, /cannot ask/], [{ line: 'reset' }, /Unknown field/]]) {
    const r = await ask({ what: 'strength', zone: 1, value: 1.6, ...bad });
    assert.ok(r.status >= 400 && why.test(r.data.message), JSON.stringify([bad, r.data]));
  }
  m = (await ask({ what: 'strength', zone: 1, value: 1.6 })).data;
  assert.deepEqual([m.last.status, m.last.value, m.zones[0].strength], ['done', 1.6, 1.6]);
  await listener.until(() => listener.all.find((e) => e.event === 'machine'));
  assert.match((await ask({ what: 'strength', zone: 1, value: 1.5 })).data.message, /10 minutes|busy/);
  // Another list of channels, also from an AI connection, is no other machine.
  const { project } = (await owner.call('GET', P)).data, isMachine = (c) => c.sim?.machine;
  for (const channels of [project.channelDefs, project.channelDefs.filter((c) => !isMachine(c)).concat({ key: 'x', label: 'x', kind: 'sensor', type: 'number', unit: '', min: 0, max: 1 }), project.channelDefs]) {
    const r = await owner.call('PUT', `${P}/design`, { scene: { objects: [] }, channels });
    assert.equal(r.status, 200, r.text);
    m = await get();
    if (channels.some(isMachine)) assert.deepEqual([m.last.status, m.zones[0].strength], ['done', 1.6]);
    else assert.equal(m.linked, false);
    await hub.live(4);
  }
  assert.match((await ask({ what: 'strength', zone: 1, value: 1.5 })).data.message, /10 minutes|busy/);

  // A batch for the zone whose tank it cannot see.
  await until((x) => x.state === 'IDLE' && !x.zones[3].sendRefused, 12 * 3600, 'a batch can be sent');
  await owner.stepUp();
  await until((x) => x.state === 'IDLE' && !x.zones[3].sendRefused, 12 * 3600, 'a batch can be sent');
  assert.match((await ask({ what: 'send', zone: 4 })).data.message, /confirm that a whole batch fits/);
  assert.match((await ask({ what: 'send', zone: 1, hasRoom: true })).data.message, /sensor kit/);
  m = (await ask({ what: 'send', zone: 4, hasRoom: true })).data;
  assert.equal(m.last.status, 'waiting');
  await hub.live(60); // nobody looks at the page meanwhile
  assert.equal((await get()).last.status, 'done');
  const { audit } = (await owner.call('GET', '/api/security')).data;
  assert.deepEqual(audit.filter((a) => a.action === 'machine_request').map((a) => a.detail.split(': ')[1]), ['sendnow 4 (simulated)', 'ec 1 1.60 (simulated)']);
});

test('live hardware, another project and an AI connection cannot ask the machine for anything', async (t) => {
  const { hub, owner, id, P, get, ask, waits } = await setUp(t);
  const plain = await owner.project();
  await owner.stepUp();
  assert.deepEqual((await owner.call('GET', `/api/projects/${plain.id}/machine`)).data, { has: false, linked: false });
  assert.equal((await owner.call('POST', `/api/projects/${plain.id}/machine/request`, { what: 'strength', zone: 1, value: 1 })).data.error, 'no_machine');
  await owner.call('PATCH', P, { aiControl: true });
  const { token } = await owner.token(['read', 'design', 'control']);
  for (const path of ['machine', 'machine/request']) assert.ok((await hub.json(path === 'machine' ? 'GET' : 'POST', `${P}/${path}`, path === 'machine' ? undefined : { what: 'strength', zone: 1, value: 1 }, { Authorization: `Bearer ${token}` })).status >= 400);
  const { result } = (await hub.mcp(token, 'tools/list')).data;
  assert.ok(!result.tools.some((x) => /machine/.test(x.name)));

  await waits();
  await owner.stepUp();
  await waits();
  await owner.call('POST', `${P}/stop`);
  assert.match((await ask({ what: 'strength', zone: 1, value: 1.6 })).data.message, /emergency stop/);
  assert.match((await get()).zones[0].goalRefused, /emergency stop/);
  await owner.stepUp();
  await owner.call('POST', `${P}/stop/release`);
  await owner.call('PATCH', P, { sim: false });
  assert.deepEqual(await get(), { has: true, linked: false });
  assert.equal((await ask({ what: 'strength', zone: 1, value: 1.6 })).data.error, 'no_machine');
  // Back in Simulation it is a new machine, which was never asked for anything.
  await owner.call('PATCH', P, { sim: true });
  assert.deepEqual([(await get()).linked, (await get()).last], [true, null]);
  const { project } = (await owner.call('GET', `/api/projects/${id}`)).data;
  assert.equal(project.values.zone_4_ec, undefined, 'no reading where there is no sensor');
  assert.ok(project.values.zone_1_ec.v > 0);
});
