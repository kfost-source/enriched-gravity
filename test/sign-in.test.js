// SPDX-License-Identifier: AGPL-3.0-or-later
// Sign-in, devices and sessions over time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, Browser, PASSWORD, SECOND, MINUTE, HOUR, DAY } from './support/hub.js';

test('a password alone, or a code alone, is not enough', async (t) => {
  const { hub } = await Hub.claimed(t);
  const b = new Browser(hub);
  const code = await hub.code();
  assert.equal((await b.signIn('')).status, 401);
  assert.equal((await b.signIn('000000')).status, 401);
  assert.equal((await b.signIn(code, { password: 'not the password' })).status, 401);
  assert.equal((await b.signIn(code, { username: 'someone' })).status, 401);
  assert.equal((await b.signIn(code, { password: { $ne: 1 } })).status, 400);
  assert.equal((await b.signIn(code)).data.status, 'device_pending', 'the code itself was good');
});

test('an authenticator code works once, and not after it is too old', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const code = await hub.code();
  assert.equal((await owner.signIn(code)).data.status, 'ok');
  assert.equal((await owner.signIn(code)).status, 401, 'replayed');
  const old = await hub.code();
  await hub.advance(2 * MINUTE);
  assert.equal((await owner.signIn(old)).status, 401, 'too old');
});

test('guessing is slowed down, then allowed again', async (t) => {
  const { hub } = await Hub.claimed(t);
  const b = new Browser(hub);
  for (let i = 0; i < 10; i++) assert.equal((await b.signIn('000000', { password: `guess number ${i}` })).status, 401);
  assert.equal((await b.signIn(await hub.code())).status, 429, 'even the right password waits');
  await hub.advance(16 * MINUTE);
  assert.equal((await b.signIn(await hub.code())).status, 200);
});

test('a session ends after 8 idle hours, and after 14 days even when used', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  await hub.advance(8 * HOUR - MINUTE);
  assert.equal((await owner.call('GET', '/api/projects')).status, 200);
  await hub.advance(8 * HOUR + MINUTE);
  assert.equal((await owner.call('GET', '/api/projects')).status, 401);

  await owner.signIn(await hub.code());
  await owner.refresh();
  for (let h = 0; h < 14 * 24 - 7; h += 7) {
    await hub.advance(7 * HOUR);
    assert.equal((await owner.call('GET', '/api/projects')).status, 200, `after ${h + 7} hours`);
  }
  await hub.advance(7 * HOUR);
  assert.equal((await owner.call('GET', '/api/projects')).status, 401);
});

test('a stolen session cookie is useless without its device, and a stolen device without a session', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { eg_s, eg_d } = owner.jar;
  const thief = new Browser(hub);
  thief.jar = { eg_d };
  assert.equal((await thief.call('GET', '/api/projects')).status, 401);
  thief.jar = { eg_s, eg_d: 'x'.repeat(43) };
  assert.equal((await thief.call('GET', '/api/projects')).status, 401);
});

test('signing out, ending a session and changing the password take effect at once', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const tablet = new Browser(hub);
  assert.equal((await tablet.signIn(hub.recovery[0], { deviceName: 'Tablet' })).data.status, 'ok');
  await tablet.refresh();

  const { sessions } = (await owner.call('GET', '/api/security')).data;
  assert.equal((await owner.call('DELETE', `/api/sessions/${sessions.find((s) => !s.current).id}`)).status, 200);
  assert.equal((await tablet.call('GET', '/api/projects')).status, 401);

  assert.equal((await tablet.signIn(hub.recovery[1])).data.status, 'ok');
  const next = 'another long passphrase 77';
  assert.equal((await owner.call('POST', '/api/auth/password', { current: 'wrong', next })).status, 400);
  assert.equal((await owner.call('POST', '/api/auth/password', { current: PASSWORD, next: 'short' })).status, 400);
  assert.equal((await owner.call('POST', '/api/auth/password', { current: PASSWORD, next })).status, 200);
  assert.equal((await tablet.call('GET', '/api/projects')).status, 401, 'other devices are signed out');
  assert.equal((await owner.call('GET', '/api/projects')).status, 200, 'this one stays');

  const cookie = owner.jar.eg_s;
  await owner.call('POST', '/api/auth/logout', {});
  owner.jar.eg_s = cookie;
  assert.equal((await owner.call('GET', '/api/projects')).status, 401, 'the old cookie is dead');
  assert.equal((await owner.signIn(await hub.code())).status, 401, 'the old password is dead');
  assert.equal((await owner.signIn(await hub.code(), { password: next })).data.status, 'ok');
});

test('a new device: approval expires, wrong codes run out, revoked stays out', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const pendingId = async () => (await owner.call('GET', '/api/security')).data.devices.find((d) => d.status === 'pending')?.id;

  const phone = new Browser(hub);
  let shown = (await phone.signIn(await hub.code())).data.approvalCode;
  let id = await pendingId();
  await hub.advance(16 * MINUTE);
  await owner.stepUp();
  assert.equal((await owner.call('POST', `/api/devices/${id}/approve`, { code: shown })).status, 404, 'too late');

  shown = (await phone.signIn(await hub.code())).data.approvalCode;
  id = await pendingId();
  for (let i = 0; i < 5; i++) assert.equal((await owner.call('POST', `/api/devices/${id}/approve`, { code: 'AAA-AAA' })).status, 400);
  assert.equal((await owner.call('POST', `/api/devices/${id}/approve`, { code: shown })).status, 429, 'the right code no longer helps');
  assert.equal(await pendingId(), undefined, 'and the request is gone');

  shown = (await phone.signIn(await hub.code())).data.approvalCode;
  id = await pendingId();
  assert.equal((await owner.call('POST', `/api/devices/${id}/approve`, { code: shown })).status, 200);
  await hub.advance(6 * MINUTE);
  assert.equal((await phone.call('POST', '/api/auth/continue', {})).status, 401, 'the shortcut lasts five minutes');
  assert.equal((await phone.signIn(await hub.code())).data.status, 'ok', 'the approved device signs in normally');

  await owner.stepUp();
  await owner.call('POST', `/api/devices/${id}/revoke`, {});
  assert.equal((await phone.call('GET', '/api/projects')).status, 401);
  assert.equal((await phone.signIn(await hub.code())).data.status, 'device_pending', 'it has to be approved again');
});

test('a device that waits for approval may use a recovery code instead, and its request ends', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const phone = new Browser(hub);
  const devices = async () => (await owner.call('GET', '/api/security')).data.devices;
  const { approvalCode } = (await phone.signIn(await hub.code())).data, { id } = (await devices()).find((d) => d.status === 'pending');
  assert.equal((await phone.signIn('aaaa-bbbb-cccc')).status, 401);
  assert.equal((await phone.signIn(hub.recovery[0], { password: 'not the password 1' })).status, 401);
  assert.equal((await phone.call('GET', '/api/auth/device-status')).data.status, 'pending', 'wrong ones change nothing');
  assert.equal((await phone.signIn(hub.recovery[0])).data.status, 'ok', 'a wrong password did not use the code up');
  assert.deepEqual((await devices()).map((d) => d.status), ['trusted', 'trusted'], 'the same device, not one more');
  await owner.stepUp();
  assert.equal((await owner.call('POST', `/api/devices/${id}/approve`, { code: approvalCode })).status, 404, 'nothing is waiting any more');
  await phone.refresh();
  await phone.call('POST', '/api/auth/logout', {});
  assert.equal((await phone.call('POST', '/api/auth/continue', {})).status, 401, 'signed out, it needs a password again');
  assert.equal((await phone.signIn(hub.recovery[0])).status, 401, 'the code is used up');

  const other = new Browser(hub);
  await other.signIn(await hub.code());
  let tries = 0;
  while ((await other.signIn('aaaa-bbbb-cccc')).status === 401) assert.ok(++tries < 10, 'guessing goes on');
  assert.equal((await other.signIn(await hub.code())).status, 429, 'waiting gives no more tries than signing in does');
  assert.equal((await other.signIn(hub.recovery[1])).data.status, 'ok', 'but a real recovery code has a limit of its own');
});

test('an approved device stays approved when the answer to its first sign-in gets lost', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const phone = new Browser(hub);
  const { approvalCode } = (await phone.signIn(await hub.code())).data;
  const { id } = (await owner.call('GET', '/api/security')).data.devices.find((d) => d.status === 'pending');
  await owner.stepUp();
  await owner.call('POST', `/api/devices/${id}/approve`, { code: approvalCode });
  const before = { ...phone.jar };
  assert.equal((await phone.call('POST', '/api/auth/continue', {})).status, 200);
  phone.jar = before; // as if the answer never came
  assert.equal((await phone.call('GET', '/api/auth/device-status')).data.status, 'trusted');
  assert.equal((await phone.call('POST', '/api/auth/continue', {})).status, 401, 'that way in works once');
  assert.equal((await phone.signIn(await hub.code())).data.status, 'ok', 'no second approval');
});

test('a browser stays trusted when the answer to a sign-in gets lost, until the new cookie is used', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const status = async (b) => (await b.call('GET', '/api/auth/device-status')).data.status;
  const first = { ...owner.jar };
  for (let i = 0; i < 2; i++) { // twice in a row, too
    assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
    if (i === 0) owner.jar = { ...first };
  }
  const old = new Browser(hub);
  old.jar = { eg_d: first.eg_d };
  assert.equal(await status(old), 'trusted', 'the hub cannot know yet whether the new one arrived');
  old.jar.eg_s = owner.jar.eg_s;
  assert.equal((await old.call('GET', '/api/projects')).status, 401, 'but the old one opens nothing');
  owner.csrf = null;
  assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
  old.jar = { eg_d: first.eg_d };
  assert.equal(await status(old), 'unknown', 'only the one that was sent last');
  const before = owner.jar.eg_d;
  assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
  assert.equal((await owner.refresh()).authenticated, true);
  old.jar = { eg_d: before };
  assert.equal(await status(old), 'unknown', 'the new one arrived, so the old one is worth nothing');
  assert.equal((await old.signIn(await hub.code())).data.status, 'device_pending');
  await hub.restart();
  assert.equal(await status(old), 'pending');
  old.jar = { eg_d: before };
  assert.equal(await status(old), 'unknown', 'also after a restart');
});

test('new recovery codes replace the old ones, and each works once', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const fresh = (await owner.call('POST', '/api/auth/recovery-codes', {})).data.recoveryCodes;
  assert.equal(new Set(fresh).size, 10);
  assert.equal((await new Browser(hub).signIn(hub.recovery[0])).status, 401);
  assert.equal((await new Browser(hub).signIn(fresh[0].toUpperCase().replaceAll('-', ' '))).data.recoveryLeft, 9);
  assert.equal((await new Browser(hub).signIn(fresh[0])).status, 401);
});

test('setup token: guessing is limited and the same token survives a restart', async (t) => {
  const hub = await Hub.start(t);
  const token = hub.setupToken();
  await hub.restart();
  assert.equal(hub.setupToken(), token);
  const b = new Browser(hub);
  const begin = (setupToken) => b.call('POST', '/api/setup/begin', { setupToken, username: 'operator', password: PASSWORD });
  for (let i = 0; i < 12; i++) assert.equal((await begin(`wrong-${i}`)).status, 403);
  assert.equal((await begin(token)).status, 429);
  await hub.advance(16 * MINUTE);
  assert.equal((await begin(token)).status, 200);
  await hub.advance(16 * MINUTE);
  assert.equal((await b.call('POST', '/api/setup/complete', { setupToken: token, code: '123456' })).status, 409, 'an unfinished setup expires');
});

test('a sign-in, its device and a fresh code survive a restart', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  await hub.restart();
  assert.equal((await owner.refresh()).authenticated, true);
  assert.equal((await owner.stepUp()).status, 200);
  await hub.advance(30 * SECOND);
  assert.equal((await new Browser(hub).call('POST', '/api/setup/begin', { setupToken: 'x' })).data.error, 'setup_closed');
});
