// SPDX-License-Identifier: AGPL-3.0-or-later
// Like open-off-random.test.js, with a real hub that is cut off at random moments. Many projects share it and take their turns
// together, so that one restart meets each of them at another point. To repeat or vary one: EG_SEED=7 node --test FILE
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, NodeClient } from './support/hub.js';

const PROJECTS = 20, FIRST = Number(process.env.EG_SEED) || 1;

/** The same chances every time. */
function dice(seed) {
  let a = seed * 7919;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A project with one motor at one of its two controllers. The other one doesn't have it. */
async function play(hub, owner, seed) {
  const random = dice(seed), chance = (p) => random() < p, boolean = seed % 2 === 1, says = chance(0.7), far = boolean ? 1 : 40;
  const motor = { key: 'motor', label: 'Motor', kind: 'actuator', ...(boolean ? { type: 'boolean' } : { type: 'number', min: 0, max: 100, step: 1 }) };
  const { id } = (await owner.call('POST', '/api/projects', { name: `Project ${seed}`, tier: 1 })).data.project, url = `/api/projects/${id}`;
  let isLive = true, has = true;
  const log = [], how = ['press', 'stop', 'limit'][seed % 3];
  const change = async (method, path, body, ok = [200]) => {
    const { status, data } = await owner.call(method, url + path, body);
    assert.ok(ok.includes(status), `${path} ${status} ${JSON.stringify(data)}`);
    return status === 200 || status === 201;
  };
  const design = async (want) => { if (await change('PUT', '/design', { channels: want ? [motor] : [] }, [200, 409])) has = want; };
  const live = async (want) => { if (await change('PATCH', '', { sim: !want })) isLive = want; };
  const press = async (value) => has && change('POST', '/commands', { channel: 'motor', value, source: isLive ? 'live hardware' : 'simulation' }, [200, 409]);
  await design(true);
  await live(true);
  const nodes = [];
  for (const name of ['A', 'B']) nodes.push(Object.assign(await NodeClient.add(hub, owner, id, name), { value: 0, acks: [] }));
  const sync = async (c, lossy) => {
    if (lossy && chance(0.15)) return;
    const mine = c === nodes[0], res = await c.sync({ values: mine && says ? { motor: boolean ? !!c.value : c.value } : {}, acks: c.acks });
    assert.equal(res.status, 200, res.text);
    if (lossy && chance(0.25)) return;
    c.acks = res.data.commands.map((x) => x.id);
    for (const x of res.data.commands) if (mine) { c.value = Number(x.value); log.push(`:= ${x.value}`); }
  };
  const both = async (lossy) => { for (const c of nodes) if (!lossy || chance(0.7)) await sync(c, lossy); };
  await both();
  return {
    both,
    async step() {
      const r = random();
      if (r < 0.2) log.push(`on ${await press(far)}`);
      else if (r < 0.3) log.push(`off ${await press(0)}`);
      else if (r < 0.4) log.push(`live ${!isLive} ${await live(!isLive)}`);
      else if (r < 0.5) { await design(!has); log.push(`in the design: ${has}`); }
      await both(true);
    },
    async wantOff() {
      if (!isLive) await live(true);
      if (!has) await design(true);
      if (how === 'limit') {
        const { base, doc } = (await owner.call('GET', `${url}/automation`)).data;
        await change('PUT', '/automation', { base, doc: { ...doc, limits: { motor: { maxOnSec: 10, restSec: 60 } } } });
      } else {
        if (chance(0.5)) nodes[0].value = far;
        if (how === 'stop') await change('POST', '/stop', {});
        else assert.ok(await press(0));
      }
      log.push(how);
    },
    async change() {
      if (how === 'press' && chance(0.4)) { await live(!isLive); log.push(`live ${isLive}`); }
      if (how === 'press' && chance(0.4)) { await design(!has); log.push(`in the design: ${has}`); }
      await both(true);
    },
    check: () => assert.equal(nodes[0].value, 0, `EG_SEED=${FIRST}, project ${seed}, ${how}, reported: ${says}\n${log.join('\n')}`),
  };
}

test('nothing goes on running after an "off", a limit or the emergency stop, although the hub is cut off again and again', async (t) => {
  const { hub, owner } = await Hub.claimed(t), random = dice(FIRST + 1e6), all = [];
  for (let i = 0; i < PROJECTS; i++) all.push(await play(hub, owner, FIRST * 100 + i));
  const turn = async (what, seconds) => {
    await Promise.all(all.map((p) => p[what]()));
    if (random() < 0.12) await hub.cutOff();
    else await hub.live(seconds);
  };
  for (let i = 0; i < 25; i++) await turn('step', 1 + Math.floor(random() * 4));
  await Promise.all(all.map((p) => p.wantOff()));
  if (random() < 0.5) await hub.cutOff();
  else await hub.live(1);
  for (let i = 0; i < 8; i++) await turn('change', 3);
  for (let i = 0; i < 10; i++) { // nobody touches anything any more, and nothing gets lost
    await Promise.all(all.map((p) => p.both()));
    await hub.live(3);
  }
  for (const p of all) p.check();
});
