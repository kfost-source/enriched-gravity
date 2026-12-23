// SPDX-License-Identifier: AGPL-3.0-or-later
// Limits on guessing and flooding, the browser protections, and the record of what happened.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Hub, Browser, NodeClient, ROOT, MINUTE } from './support/hub.js';

/** `allowed` calls get through, the next one gets 429. */
async function limited(allowed, call) {
  for (let i = 0; i < allowed; i++) assert.notEqual((await call(i)).status, 429, `call ${i + 1}`);
  assert.equal((await call(allowed)).status, 429, `call ${allowed + 1}`);
}

test('guessing codes and tokens is limited', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  await limited(10, () => owner.call('POST', '/api/auth/stepup', { code: '000000' }));
  assert.equal((await owner.stepUp()).status, 429, 'the right code waits too');
  await hub.advance(16 * MINUTE);
  assert.equal((await owner.stepUp()).status, 200);
  await limited(20, () => hub.mcp('eg_' + 'x'.repeat(43), 'ping'));
  await limited(60, () => hub.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'x' }));
});

test('guessing a password from many addresses is limited as well', async (t) => {
  const { hub } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const guess = (i) => new Browser(hub).call('POST', '/api/auth/login', { username: 'operator', password: 'x', code: '000000' }, { 'X-Forwarded-For': `198.51.100.${i}` });
  await limited(120, guess);
});

test('commands and controller messages are limited in number and size', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await limited(120, () => owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value: 1 }));
  const node = await NodeClient.add(hub, owner, id);
  await hub.advance(MINUTE);
  await limited(300, () => node.sync({ values: {} }));
  await hub.advance(MINUTE);
  assert.equal((await node.sync({ values: {}, pad: 'x'.repeat(31_000) })).status, 200);
  const big = await node.sync({ values: {}, pad: 'x'.repeat(33_000) }).then((r) => r.status, () => 'closed');
  assert.ok(big === 413 || big === 'closed', String(big));
});

test('every kind of answer carries the browser protections SECURITY.md lists', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types eg-offline";
  const expected = {
    'content-security-policy': csp,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'x-robots-tag': 'noindex, nofollow',
    'permissions-policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()',
  };
  for (const [method, url, status] of [['GET', '/', 200], ['GET', '/js/app.js', 200], ['GET', '/api/projects', 200], ['GET', '/api/none', 404], ['GET', '/none', 404], ['GET', '/mcp', 405]]) {
    const r = await owner.call(method, url);
    assert.equal(r.status, status, url);
    for (const [k, v] of Object.entries(expected)) assert.equal(r.headers[k], v, `${url}: ${k}`);
  }
  assert.equal((await owner.call('GET', '/api/projects')).headers['cache-control'], 'no-store');
});

test('sign-ins, failures and device changes are on record', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const phone = new Browser(hub);
  await phone.signIn('000000');
  await phone.signIn(hub.recovery[0]);
  const { devices } = (await owner.call('GET', '/api/security')).data;
  await owner.call('POST', `/api/devices/${devices.find((d) => !d.current).id}/revoke`, {});
  await owner.call('POST', '/api/auth/stepup', { code: '000000' });
  const { audit } = (await owner.call('GET', '/api/security')).data;
  for (const action of ['setup_complete', 'login_failed', 'login', 'device_trusted', 'device_revoked', 'stepup_failed']) {
    const entry = audit.find((a) => a.action === action);
    assert.ok(entry?.ts && entry.actor && entry.ip, action);
  }
});

test('passwords are hashed at full strength unless a test asks for less', () => {
  const config = fs.readFileSync(path.join(ROOT, 'server/config.js'), 'utf8');
  assert.match(config, /scryptN: Number\(env\.EG_SCRYPT_N\) \|\| 1 << 17/);
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.doesNotMatch(scripts.start, /EG_/);
});
