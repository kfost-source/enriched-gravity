// SPDX-License-Identifier: AGPL-3.0-or-later
// The reminder to make a backup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, PASSWORD, DAY } from './support/hub.js';

test('after a month without a backup the hub asks, and again a month later', async (t) => {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project();
  const pass = async (days) => {
    await hub.advance(days * DAY);
    await owner.signIn(await hub.code());
    await owner.refresh();
  };
  const state = async () => (await owner.call('GET', '/api/backups')).data;
  assert.deepEqual([(await state()).due, (await state()).last], [false, null], 'a new hub');
  await pass(31);
  assert.equal((await state()).due, true, 'there has never been one');
  assert.equal((await owner.call('POST', '/api/backups/later')).status, 200);
  assert.equal((await state()).due, false);
  await pass(31);
  assert.equal((await state()).due, true);

  assert.equal((await owner.call('POST', '/api/backups', { passphrase: 'five unrelated words go here', password: PASSWORD })).status, 202);
  let now;
  for (let i = 0; i < 200 && (now = await state()).job.running; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(now.job.error, undefined);
  assert.equal(now.due, false);
  assert.ok(now.last);
  await owner.call('DELETE', `/api/backups/${now.backups[0].id}`);
  assert.equal((await state()).last, now.last, 'it was made, even if it is only kept elsewhere now');
  await hub.restart();
  await pass(31);
  assert.equal((await state()).due, true);
  await owner.stepUp();
  await owner.call('DELETE', `/api/projects/${id}`);
  assert.equal((await state()).due, false, 'nothing to lose');
});

test('a time from a clock that was ahead does not keep the reminder away for longer', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  await owner.project();
  const state = async () => (await owner.call('GET', '/api/backups')).data;
  const signIn = async () => { await owner.signIn(hub.recovery.pop()); await owner.refresh(); };
  await hub.advance(400 * DAY);
  await signIn();
  assert.equal((await owner.call('POST', '/api/backups', { passphrase: 'five unrelated words go here', password: PASSWORD })).status, 202);
  for (let i = 0; i < 200 && (await state()).job.running; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await owner.call('POST', '/api/backups/later')).status, 200);
  const ahead = (await state()).last;
  assert.ok(ahead);
  await hub.setClock(-400 * DAY); // it is right again
  await signIn();
  const now = await state();
  assert.ok(now.last < ahead - 399 * DAY);
  assert.equal(now.due, false);
  await hub.advance(31 * DAY);
  await signIn();
  assert.equal((await state()).due, true);
});
