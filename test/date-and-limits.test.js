// SPDX-License-Identifier: AGPL-3.0-or-later
// The running time of a day goes by the date. A small computer without a battery for its clock can start with an old
// date after a power cut, until a time server tells it the right one. That must not free the limit a second time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, DAY } from './support/hub.js';

test('a power cut and an old date do not free the running time of a day', async (t) => {
  for (const jump of [0, -DAY, -3 * DAY, -400 * DAY]) {
    const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), P = `/api/projects/${id}`, what = `${jump / DAY} days`;
    const on = () => owner.call('POST', `${P}/commands`, { channel: 'refill', value: 1, source: 'simulation' });
    const signIn = async () => {
      // A date that went back may have ended the sign-in, and codes do not fit it.
      if (!(await owner.call('GET', '/api/state')).data.authenticated) { const r = await owner.signIn(hub.recovery.pop()); assert.equal(r.status, 200, `${what}: ${r.text}`); }
      await owner.refresh();
    };
    // Late in the day, the pretend minutes of this test could go past midnight.
    await hub.setClock((((12 * 3600_000 - (hub.now() % DAY)) % DAY) + DAY) % DAY);
    await signIn(); // that can be longer than a sign-in lasts
    await owner.stepUp();
    const { doc, base } = (await owner.call('GET', `${P}/automation`)).data;
    assert.equal((await owner.call('PUT', `${P}/automation`, { base, doc: { ...doc, limits: { refill: { maxDailySec: 30 } } } })).status, 200);
    assert.equal((await on()).status, 200);
    await hub.live(40);
    assert.equal((await on()).data.error, 'output_blocked');

    await hub.cutOff(jump);
    await hub.live(12);
    await signIn();
    assert.equal((await on()).data.error, 'output_blocked', `${what}: with the old date`);
    if (jump) await hub.setClock(-jump);
    await hub.live(2);
    await signIn();
    assert.equal((await on()).data.error, 'output_blocked', `${what}: with the right date`);
    await hub.advance(DAY);
    await hub.live(2);
    await signIn();
    assert.equal((await on()).status, 200, `${what}: on the next day`);
  }
});
