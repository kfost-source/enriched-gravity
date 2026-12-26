// SPDX-License-Identifier: AGPL-3.0-or-later
// Another authenticator in place of the present one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, Browser, NodeClient, PASSWORD, MINUTE, totp } from './support/hub.js';

const begin = (b, code, password = PASSWORD) => b.call('POST', '/api/auth/authenticator/begin', { password, code });
const complete = (b, id, code) => b.call('POST', '/api/auth/authenticator/complete', { id, code });
const signedIn = async (b) => (await b.call('GET', '/api/projects')).status === 200;

test('the new one counts only after it has shown a code, and then nothing from before does', async (t) => {
  const { hub, owner } = await Hub.claimed(t), codes = hub.recovery;
  const phone = new Browser(hub), late = new Browser(hub), waiting = new Browser(hub);
  await phone.signIn(codes[0]);
  await phone.refresh();
  assert.equal((await waiting.signIn(await hub.code())).data.status, 'device_pending');
  // Approved with a code of the old one, but it has not gone on yet.
  const ask = (await late.signIn(await hub.code(), { deviceName: 'Late' })).data;
  await owner.stepUp();
  const { id: lateId } = (await owner.call('GET', '/api/security')).data.devices.find((d) => d.name === 'Late');
  assert.equal((await owner.call('POST', `/api/devices/${lateId}/approve`, { code: ask.approvalCode })).status, 200);
  const { id: project } = await owner.project(), node = await NodeClient.add(hub, owner, project), { token } = await owner.token(['read']);

  const { data: next } = await begin(owner, await hub.code());
  assert.match(next.otpauth, new RegExp(`secret=${next.totpSecret}&`));
  assert.equal((await owner.stepUp()).status, 200, 'the old one still counts');
  assert.ok(await signedIn(phone));
  assert.equal((await complete(owner, next.id, await hub.code())).status, 400, 'a code of the old one shows nothing');
  const shown = totp(next.totpSecret, hub.now()), r = await complete(owner, next.id, shown);
  assert.equal(r.status, 200);
  assert.equal(new Set(r.data.recoveryCodes).size, 10);

  assert.ok(await signedIn(owner), 'this sign-in goes on');
  assert.ok(!(await signedIn(phone)), 'the others have ended');
  assert.equal((await late.call('POST', '/api/auth/continue', {})).status, 401);
  assert.equal((await waiting.call('GET', '/api/auth/device-status')).data.status, 'unknown');
  assert.equal((await owner.stepUp()).status, 400, 'the old one is worth nothing');
  assert.equal((await phone.signIn(await hub.code())).status, 401);
  assert.equal((await phone.signIn(codes[1])).status, 401, 'nor are the old recovery codes');
  assert.equal((await phone.signIn(shown)).status, 401, 'a code that was shown works once');
  assert.equal((await phone.signIn(totp(next.totpSecret, hub.now()))).data.status, 'ok');
  assert.equal((await new Browser(hub).signIn(r.data.recoveryCodes[0])).data.recoveryLeft, 9);
  assert.equal((await node.sync({ values: { tank_level: 50 } })).status, 200, 'controllers stay connected');
  assert.ok(token);
  const log = (await owner.call('GET', '/api/security')).data.audit.map((a) => a.action);
  assert.ok(log.includes('authenticator_begun') && log.includes('authenticator_changed'));

  await hub.restart();
  await hub.advance(MINUTE);
  assert.equal((await phone.signIn(totp(next.totpSecret, hub.now()))).data.status, 'ok', 'also after a restart');
});

test('being signed in is not enough: the password, and the old one or a recovery code', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  assert.equal((await begin(owner, '')).status, 400);
  assert.equal((await begin(owner, undefined)).status, 400);
  assert.equal((await begin(owner, '000000')).data.error, 'bad_code');
  const code = await hub.code();
  assert.equal((await begin(owner, code, 'not the password 1')).data.error, 'bad_password');
  assert.equal((await begin(owner, code)).status, 200, 'a wrong password did not use the code up');
  assert.equal((await begin(owner, code)).data.error, 'bad_code', 'each works once');
  assert.equal((await begin(owner, hub.recovery[0])).status, 200);
  assert.equal((await begin(owner, hub.recovery[0])).data.error, 'bad_code');
  assert.equal((await begin(new Browser(hub), hub.recovery[1])).status, 401, 'nobody signed in');
  assert.equal((await owner.call('GET', '/api/security')).data.recoveryLeft, 9);
});

test('guessing is limited, at both steps', async (t) => {
  const { hub, owner } = await Hub.claimed(t), { data: next } = await begin(owner, await hub.code());
  for (let i = 0; i < 10; i++) assert.equal((await complete(owner, next.id, '000000')).status, 400);
  assert.equal((await complete(owner, next.id, totp(next.totpSecret, hub.now()))).status, 429);
  assert.equal((await complete(owner, next.id, totp(next.totpSecret, hub.now()))).status, 409, 'it has to begin again');
  await hub.advance(16 * MINUTE);
  for (let i = 0; i < 10; i++) assert.equal((await begin(owner, '000000')).data.error, 'bad_code');
  assert.equal((await begin(owner, await hub.code())).status, 429);
});

test('it belongs to the sign-in that began it, for a while', async (t) => {
  const { hub, owner } = await Hub.claimed(t), other = new Browser(hub);
  await other.signIn(hub.recovery[0]);
  await other.refresh();
  const first = (await begin(owner, await hub.code())).data;
  assert.equal((await complete(other, first.id, totp(first.totpSecret, hub.now()))).status, 409);
  const second = (await begin(owner, await hub.code())).data;
  assert.equal((await complete(owner, first.id, totp(first.totpSecret, hub.now()))).status, 409, 'only the last one that was begun');
  await hub.advance(16 * MINUTE);
  assert.equal((await complete(owner, second.id, totp(second.totpSecret, hub.now()))).status, 409, 'too late');
  assert.equal((await owner.stepUp()).status, 200, 'nothing has changed');
});

test('an answer that got lost can be asked for again, with the same code only', async (t) => {
  const { hub, owner } = await Hub.claimed(t), { data: next } = await begin(owner, await hub.code());
  const code = totp(next.totpSecret, hub.now());
  await complete(owner, next.id, code);
  assert.equal((await complete(owner, next.id, '000000')).data.error, 'counts_already');
  const again = await complete(owner, next.id, code);
  assert.equal(again.status, 200);
  assert.equal((await new Browser(hub).signIn(again.data.recoveryCodes[0])).data.status, 'ok');
  assert.equal((await complete(owner, next.id, code)).data.error, 'counts_already', 'one of them was used, so somebody has them');
});

/** A new one that counts, and the code it was shown with. */
async function replaced(t) {
  const { hub, owner } = await Hub.claimed(t), { data: next } = await begin(owner, await hub.code()), code = totp(next.totpSecret, hub.now());
  const { data } = await complete(owner, next.id, code);
  return { hub, owner, next, code, codes: data.recoveryCodes };
}

test('nobody is told that the old one counts when it does not', async (t) => {
  const { hub, owner, next, code } = await replaced(t);
  const wrong = /present authenticator still counts/;
  await hub.advance(MINUTE);
  for (let i = 0; i < 12; i++) {
    const { status, data } = await complete(owner, next.id, totp(next.totpSecret, hub.now()));
    assert.equal(status, 409);
    assert.match(data.message, /new authenticator counts already/);
  }
  assert.equal((await complete(owner, next.id, code)).status, 200, 'the lost answer, a minute later');
  await hub.advance(16 * MINUTE);
  assert.equal((await complete(owner, next.id, code)).data.error, 'counts_already');
  await hub.restart();
  const { data } = await complete(owner, next.id, code);
  assert.equal(data.error, 'unknown');
  assert.doesNotMatch(data.message, wrong);
});

test('asking again undoes nothing that happened since', async (t) => {
  const { hub, owner, next, code } = await replaced(t), other = new Browser(hub);
  await hub.advance(MINUTE);
  const later = totp(next.totpSecret, hub.now());
  assert.equal((await other.signIn(later)).data.status, 'device_pending');
  assert.equal((await complete(owner, next.id, code)).status, 200);
  assert.equal((await owner.call('POST', '/api/auth/stepup', { code: later })).status, 400, 'a code that was used stays used');
  assert.equal((await other.call('GET', '/api/auth/device-status')).data.status, 'pending', 'nor does whoever asked since have to ask again');
  await hub.advance(MINUTE);
  assert.equal((await owner.call('POST', '/api/auth/stepup', { code: totp(next.totpSecret, hub.now()) })).status, 200);
  const { recoveryCodes } = (await owner.call('POST', '/api/auth/recovery-codes', {})).data;
  assert.equal((await complete(owner, next.id, code)).data.error, 'counts_already', 'the owner has made other codes');
  assert.equal((await other.signIn(recoveryCodes[0])).data.status, 'ok');
});

test('whoever begins with the last recovery code and is cut off can still make new ones', async (t) => {
  const { hub, owner } = await Hub.claimed(t), other = new Browser(hub);
  for (const c of hub.recovery.slice(1)) assert.equal((await other.signIn(c)).data.status, 'ok');
  await hub.advance(20 * MINUTE);
  assert.equal((await owner.call('POST', '/api/auth/recovery-codes', {})).data.error, 'step_up_required');
  const { status, data } = await begin(owner, hub.recovery[0]);
  assert.equal(status, 200);
  assert.equal(data.recoveryLeft, 0);
  await hub.restart();
  assert.equal((await owner.call('POST', '/api/auth/recovery-codes', {})).data.recoveryCodes?.length, 10);
});
