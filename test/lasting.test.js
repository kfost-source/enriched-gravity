// SPDX-License-Identifier: AGPL-3.0-or-later
// What is said about a sensor long after its readings: an alert without new ones, and the downloads once it was removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, NodeClient, MINUTE } from './support/hub.js';
import { words } from '../public/js/alert-words.js';

async function setUp(t, sensors) {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), base = `/api/projects/${id}`;
  const revision = async () => (await owner.call('GET', base)).data.project.revision;
  for (const channel of sensors) assert.equal((await owner.call('POST', `${base}/channels`, { revision: await revision(), channel: { kind: 'sensor', min: 0, max: 50, ...channel } })).status, 200);
  await owner.call('PATCH', base, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const remove = async (key) => assert.equal((await owner.call('POST', `${base}/channels/${key}/remove`, { revision: await revision() })).status, 200);
  return { hub, owner, base, node, remove };
}

test('an alert says since when no reading has come, and forgets that with the next one', async (t) => {
  const { hub, owner, node } = await setUp(t, [{ key: 'bench', label: 'Bench', unit: '°C', warnHigh: 30 }]);
  const alert = async () => (await owner.call('GET', '/api/alerts')).data.open.find((a) => a.subject === 'bench' && a.kind === 'high');
  const hot = async () => { await node.sync({ values: { bench: 35 } }); await hub.live(10); };
  for (let i = 0; i < 12 && !(await alert()); i++) await hot();
  await hot();
  const before = await alert();
  assert.equal(before.unheard, null);
  assert.equal(words(before)[0], 'Bench is too high');
  const last = hub.now();
  await hub.advance(30 * MINUTE);
  await hub.live(2);
  const after = await alert();
  assert.ok(Math.abs(after.unheard - last) < 60_000, `${after.unheard} is not about ${last}`);
  const [title, text] = words(after, undefined, (x) => (x === after.unheard ? 'Monday' : '?'));
  assert.equal(title, 'Bench was too high');
  assert.match(text, /^No reading has come since Monday, so nobody can say how it is now\. Reached 35 °C; the limit is 30 °C\.$/);
  await hot();
  assert.equal((await alert()).unheard, null);
});

test('a removed sensor keeps its name and unit in the downloads', async (t) => {
  const { hub, owner, base, node, remove } = await setUp(t, [{ key: 'south', label: 'South bench', unit: '°C' }, { key: 'one', label: 'Tank', unit: 'cm' }, { key: 'two', label: 'Tank', unit: 'cm' }]);
  for (let i = 0; i < 3; i++) {
    await node.sync({ values: { south: 21, one: 5, two: 6 } });
    await hub.advance(10_000);
  }
  for (const key of ['south', 'one', 'two']) await remove(key);
  const { text } = await owner.call('GET', `${base}/export?what=readings&days=7&tz=UTC`);
  assert.match(text, /,South bench \(removed\),21,°C/);
  assert.match(text, /,"Tank \(one, removed\)",5,cm/);
  assert.match(text, /,"Tank \(two, removed\)",6,cm/);
});
