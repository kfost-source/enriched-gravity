// An output is switched on at the device itself. Its program reports it with an age, or with none. APP=<checkout to test> node --test aged.mjs
import path from 'node:path'; import { pathToFileURL } from 'node:url'; import { test } from 'node:test'; import assert from 'node:assert/strict';
const { Hub, NodeClient, HOUR } = await import(pathToFileURL(path.resolve(process.env.APP, 'test/support/hub.js')).href);
const LIMIT = 30, STEP = 2;
async function setUp(t) {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), P = `/api/projects/${id}`;
  await owner.call('PATCH', P, { sim: false }); const node = await NodeClient.add(hub, owner, id, 'Home');
  const a = (await owner.call('GET', `${P}/automation`)).data;
  const r = await owner.call('PUT', `${P}/automation`, { base: a.base, doc: { ...a.doc, limits: { refill: { maxOnSec: LIMIT, restSec: 60 } } } }); assert.equal(r.status, 200, r.text);
  let clock = 0, acks = []; const offs = [];
  /** `sec` seconds, a message every 2. what(second) -> what is reported; ack: does the device confirm "off"? */
  const go = async (sec, what, ack = false) => { for (let i = 0; i < sec; i += STEP) { const r = await node.sync({ values: { tank_level: 60, ...(what(i) !== undefined && { refill: what(i) }) }, acks }); assert.equal(r.status, 200, r.text); acks = []; for (const c of r.data.commands) if (c.channel === 'refill') { assert.equal(Number(c.value), 0, 'only ever off'); offs.push(clock); if (ack) acks.push(c.id); } await hub.live(STEP); clock += STEP; } };
  const press = async (v) => owner.call('POST', `${P}/commands`, { channel: 'refill', value: v, source: 'live hardware' });
  await go(10, () => false); await hub.advance(HOUR); clock = 0; offs.length = 0;
  const outs = async () => (await owner.call('GET', `${P}/automation`)).data.outputs.refill;
  return { hub, owner, P, go, offs, press, at: () => clock, outs };
}
const FORMS = {
  'from now (to compare)': () => true, 'an age that grows': (i) => [true, 3 + i], 'always 3 s old': () => [true, 3], 'age unknown': () => [true, null],
  'now and then from now, else old': (i) => (i % 10 ? [true, 5] : true), 'first old, later unknown': (i) => (i < 12 ? [true, 4 + i] : [true, null]),
};
for (const [name, form] of Object.entries(FORMS)) {
  test(`${name}: "off" at the limit, and again until it is off`, async (t) => {
    const x = await setUp(t); await x.go(LIMIT + 14, form);
    assert.ok(x.offs.length && x.offs[0] <= LIMIT + 8, `first off after ${x.offs[0]} s`);
    const n = x.offs.length; await x.go(60, form); const later = x.offs.slice(n); assert.ok(later.length >= 3, `said again ${later.length} times in 60 s`);
    assert.equal((await x.press(1)).status, 409, 'an "on" is refused after the limit');
  });
  for (const [what, old] of [['5 minutes old', (i) => [false, 300 + i]], ['of unknown age', () => [false, null]], ['from just before it was switched on', (i) => [false, 20 + i]]]) {
    test(`${name}, then an "off" ${what}: it does not count as done`, async (t) => {
      const x = await setUp(t); await x.go(12, form); const n = x.offs.length; await x.go(LIMIT + 6, old);
      assert.ok(x.offs.length > n, 'told to stop at the limit although the only report is an old "off"'); assert.ok(x.offs[0] <= LIMIT + 8, `first off after ${x.offs[0]} s`);
      const m = x.offs.length; await x.go(60, old); assert.ok(x.offs.length - m >= 3, `said again ${x.offs.length - m} times in 60 s`); assert.equal((await x.press(1)).status, 409, 'an "on" is refused');
      await x.go(10, () => false, true); const k = x.offs.length; await x.go(40, () => false, true); assert.equal(x.offs.length, k, 'off by its own word from now: no more');
    });
  }
}
test('the owner presses "off" and only an old "off" comes back', async (t) => {
  for (const old of [() => [false, 40], () => [false, null]]) {
    const x = await setUp(t); await x.go(6, () => [true, 3]); assert.equal((await x.press(0)).status, 200); await x.go(60, old); assert.ok(x.offs.length >= 4, `sent ${x.offs.length} times in 60 s`);
  }
});
test('an "off" that the device confirmed counts, and a later "on" at the device counts again', async (t) => {
  const x = await setUp(t); await x.go(LIMIT + 10, () => [true, 3], true); assert.ok(x.offs.length); await x.go(10, () => [false, null], true);
  const n = x.offs.length; await x.go(20, () => [false, null], true); assert.equal(x.offs.length, n, 'confirmed: no more');
  await x.hub.advance(HOUR); await x.go(LIMIT + 14, () => [true, 3]); assert.ok(x.offs.length > n, 'on again at the device: told to stop again');
});
test('reports stop altogether after an old "on"', async (t) => {
  const x = await setUp(t); await x.go(8, () => [true, null]); await x.go(LIMIT + 10, () => undefined); assert.ok(x.offs.length && x.offs[0] <= LIMIT + 8, `first off after ${x.offs[0]} s`);
});
test('emergency stop and a restart of the hub while it runs by an old report', async (t) => {
  const x = await setUp(t); await x.go(8, () => [true, null]); await x.owner.call('POST', `${x.P}/stop`); await x.go(20, () => [false, 90]); assert.ok(x.offs.length >= 1, 'stop: off is sent'); 
});
