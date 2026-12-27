// SPDX-License-Identifier: AGPL-3.0-or-later
// Looking at what has piled up: several alerts at once, the readings of removed sensors, and the older entries of the log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, NodeClient, MINUTE } from './support/hub.js';

async function setUp(t, sensors) {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), base = `/api/projects/${id}`;
  const revision = async () => (await owner.call('GET', base)).data.project.revision;
  for (const channel of sensors) assert.equal((await owner.call('POST', `${base}/channels`, { revision: await revision(), channel: { kind: 'sensor', min: 0, max: 50, ...channel } })).status, 200);
  await owner.call('PATCH', base, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const open = async () => (await owner.call('GET', '/api/alerts')).data.open;
  /** The same readings again and again, until there are so many alerts. */
  const until = async (values, n) => {
    for (let i = 0; i < 20 && (await open()).length < n; i++) {
      await node.sync({ values });
      await hub.live(10);
    }
    const now = await open();
    assert.equal(now.length, n, JSON.stringify(now.map((a) => [a.kind, a.subject])));
    return now;
  };
  const ack = (list) => owner.call('POST', '/api/alerts/seen', { alerts: list.map(({ id: a, detail, value, bound, recovering, snoozed }) => ({ id: a, detail, value, bound, recovering, snoozed })) });
  return { hub, owner, id, base, node, revision, open, until, ack };
}
const HOT = { unit: '°C', warnHigh: 30 };

test('several alerts are acknowledged at once, but none that came later', async (t) => {
  const x = await setUp(t, [{ key: 'north', label: 'North', ...HOT }, { key: 'south', label: 'South', ...HOT }, { key: 'west', label: 'West', ...HOT }]);
  const shown = await x.until({ north: 35, south: 35, west: 20 }, 2);
  await x.until({ north: 35, south: 35, west: 35 }, 3);
  assert.deepEqual((await x.ack(shown)).data, { acknowledged: 2, already: 0 });
  const now = await x.open();
  assert.equal(now.length, 3, 'all are still in the list');
  assert.deepEqual(now.filter((a) => !a.acked).map((a) => a.subject), ['west']);
  assert.deepEqual((await x.ack(shown)).data, { acknowledged: 0, already: 2 }, 'their time does not change');
  await x.hub.restart();
  assert.equal((await x.open()).filter((a) => a.acked).length, 2);
  for (const alerts of [undefined, [], {}, Array(201).fill({ id: 1 })]) assert.equal((await x.owner.call('POST', '/api/alerts/seen', { alerts })).status, 400);
  assert.deepEqual((await x.owner.call('POST', '/api/alerts/seen', { alerts: [null, 5, { id: {} }] })).data, { acknowledged: 0, already: 0 });
});

test('one that got worse, came back or was snoozed after the list was opened is not acknowledged with it', async (t) => {
  const x = await setUp(t, [{ key: 'north', label: 'North', ...HOT }, { key: 'south', label: 'South', ...HOT }]);
  const report = async (values, n = 3) => { for (let i = 0; i < n; i++) { await x.node.sync({ values }); await x.hub.live(10); } };
  const north = async () => (await x.open()).find((a) => a.subject === 'north');
  const shown = await x.until({ north: 31, south: 31 }, 2), only = shown.filter((a) => a.subject === 'north'), NONE = { acknowledged: 0, already: 0 };
  await report({ north: 49, south: 31.4 });
  assert.deepEqual((await x.ack(shown)).data, { acknowledged: 1, already: 0 }, 'the one that only moved a little');
  assert.equal((await north()).acked, null, '49 is not what the list showed');

  await report({ north: 20, south: 31 }, 1);
  await x.hub.live(2);
  const better = await north();
  assert.equal(better.recovering, true);
  await report({ north: 40, south: 31 }, 1);
  assert.equal((await north()).recovering, false);
  assert.deepEqual((await x.ack([better])).data, NONE, 'it had been getting better');

  const calm = await north();
  await x.owner.call('POST', `/api/alerts/${calm.id}/snooze`, { minutes: 60 });
  assert.deepEqual((await x.ack([calm])).data, NONE, 'snoozed elsewhere');
  await x.owner.call('POST', `/api/alerts/${calm.id}/snooze`, { minutes: 0 });
  assert.deepEqual((await x.ack([{ ...calm, bound: 35 }])).data, NONE, 'another limit');
  assert.deepEqual((await x.ack(only.map(({ id, detail }) => ({ id, detail })))).data, NONE, 'without what was shown');
  assert.deepEqual((await x.ack([calm])).data, { acknowledged: 1, already: 0 });
});

test('a silent sensor that spoke meanwhile is not acknowledged with the list', async (t) => {
  const x = await setUp(t, [{ key: 'north', label: 'North', ...HOT }, { key: 'south', label: 'South', ...HOT }]);
  await x.node.sync({ values: { north: 20, south: 20 } });
  const shown = await x.until({ south: 20 }, 1);
  assert.equal(shown[0].kind, 'silent');
  assert.deepEqual((await x.ack([{ ...shown[0], value: shown[0].value - MINUTE }])).data, { acknowledged: 0, already: 0 });
  assert.deepEqual((await x.ack(shown)).data, { acknowledged: 1, already: 0 });
});

test('a leak, and one whose reason has changed, need a look of their own', async (t) => {
  const x = await setUp(t, [{ key: 'north', label: 'North', ...HOT }, { key: 'leak', label: 'Leak', type: 'boolean', max: 1, warnHigh: 0.5 }]);
  const shown = await x.until({ north: 35, leak: 1 }, 2);
  assert.deepEqual((await x.ack(shown.map((a) => ({ ...a, detail: a.detail ?? 'something else' })))).data, { acknowledged: 0, already: 0 });
  assert.deepEqual((await x.ack(shown)).data, { acknowledged: 1, already: 0 });
  const leak = (await x.open()).find((a) => a.subject === 'leak');
  assert.equal(leak.acked, null);
  assert.equal((await x.owner.call('POST', `/api/alerts/${leak.id}/acknowledge`, { sources: leak.sources })).status, 200, 'by itself it can be');
});

test('the history of alerts is shown for one project', async (t) => {
  const x = await setUp(t, [{ key: 'north', label: 'North', ...HOT }]), other = await x.owner.project();
  await x.until({ north: 35 }, 1);
  await x.owner.call('POST', `${x.base}/channels/north/remove`, { revision: await x.revision() });
  await x.hub.live(3);
  const past = async (query) => (await x.owner.call('GET', `/api/alerts/history${query}`)).data.alerts.length;
  assert.deepEqual([await past(''), await past(`?project=${x.id}`), await past(`?project=${other.id}`)], [1, 1, 0]);
});

test('readings of a removed sensor can still be looked at, of the source in use only', async (t) => {
  const x = await setUp(t, [{ key: 'north', label: 'North', unit: '°C', max: 40 }]);
  const look = async () => {
    const { channels } = (await x.owner.call('GET', `${x.base}/removed`)).data;
    return [channels, (await x.owner.call('GET', `${x.base}/history?channel=north&minutes=60`)).data, (await x.owner.call('GET', `${x.base}/summary?channel=north&days=7&by=hour`)).data];
  };
  assert.deepEqual((await look())[0], []);
  for (const v of [20, 22]) {
    await x.node.sync({ values: { north: v } });
    await x.hub.advance(MINUTE);
  }
  assert.equal((await x.owner.call('POST', `${x.base}/channels/north/remove`, { revision: await x.revision() })).status, 200);
  const [[gone], points, sums] = await look();
  assert.deepEqual([gone.key, gone.label, gone.unit, gone.max, gone.type], ['north', 'North (removed)', '°C', 40, 'number']);
  assert.deepEqual(points.points.map((p) => p[1]), [20, 22]);
  assert.equal(sums.points.length > 0, true);
  assert.equal((await x.owner.call('GET', `${x.base}/history?channel=nothing`)).data.error, 'unknown_channel');
  assert.equal((await x.owner.call('GET', `${x.base}/summary`)).data.error, 'unknown_channel');
  await x.owner.call('PATCH', x.base, { sim: true });
  const [list, live] = await look();
  assert.deepEqual([list, live.error], [[], 'unknown_channel'], 'Simulation has none of it');
});

test('the log goes back to its beginning, page by page, and can be narrowed down', async (t) => {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project();
  for (let i = 0; i < 110; i++) await owner.call('PATCH', `/api/projects/${id}`, { sim: i % 2 === 1 });
  const { token } = await owner.token(['read']);
  await hub.tool(token, 'list_projects', {});
  const page = async (query = '') => (await owner.call('GET', `/api/security/log?${query}`)).data;
  const first = await page();
  assert.equal(first.entries.length, 100);
  assert.ok(first.more);
  const all = [...first.entries];
  for (let r = first; r.more;) all.push(...(r = await page(`before=${all.at(-1).id}`)).entries);
  assert.deepEqual(all.map((e) => e.id), all.map((e) => e.id).toSorted((a, b) => b - a));
  assert.equal(new Set(all.map((e) => e.id)).size, all.length);
  assert.ok(all.some((e) => e.action === 'setup_complete'));
  const ai = await page('who=ai');
  assert.ok(ai.entries.length && ai.entries.every((e) => e.actor.startsWith('ai:')), JSON.stringify(ai.entries));
  assert.ok((await page('who=owner')).entries.every((e) => ['owner', 'system'].includes(e.actor)));
  for (const bad of ['who=constructor', 'before=x', 'before=-1', 'before=1.5']) assert.equal((await owner.call('GET', `/api/security/log?${bad}`)).status, 400, bad);
  assert.equal((await hub.json('GET', '/api/security/log')).status, 401);
});

test('the list of projects says when equipment was last heard from', async (t) => {
  const x = await setUp(t, [{ key: 'north', label: 'North' }]), heard = async () => (await x.owner.call('GET', '/api/projects')).data.projects[0].heard;
  assert.equal(await heard(), null);
  await x.node.sync({ values: { north: 20 } });
  const at = x.hub.now();
  await x.hub.advance(30 * MINUTE);
  assert.ok(Math.abs(await heard() - at) < 5000);
});
