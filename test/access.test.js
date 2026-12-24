// SPDX-License-Identifier: AGPL-3.0-or-later
// Who may call what. The list of endpoints is read from the server itself, so a new one is
// checked too. Whether a new signed-in action also needs a fresh code is for its author to say.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Hub, Browser, ROOT, MINUTE, tempDir, removeDir } from './support/hub.js';

// Endpoints that answer without a signed-in owner. Adding one is a security decision:
// 'public' is for the sign-in pages, 'open' for machines that prove who they are another way.
const WITHOUT_SIGN_IN = [
  'GET /api/online/here/:secret open',
  'GET /.well-known/oauth-authorization-server open',
  'GET /.well-known/oauth-protected-resource open',
  'GET /.well-known/oauth-protected-resource/mcp open',
  'GET /api/health open',
  'GET /mcp open',
  'DELETE /mcp open',
  'POST /mcp open',
  'POST /oauth/register open',
  'POST /oauth/token open',
  'POST /api/node/v1/sync open',
  'POST /api/node/v1/pair open',
  'GET /api/in/:secret open',
  'POST /api/in/:secret open',
  'PUT /api/in/:secret open',
  'GET /api/state public',
  'GET /api/auth/device-status public',
  'POST /api/auth/continue public',
  'POST /api/auth/login public',
  'POST /api/setup/begin public',
  'POST /api/setup/complete public',
];
// Endpoints that change who or what can reach the owner's systems (SECURITY.md, "Step-up").
const NEEDS_FRESH_CODE = [
  'POST /api/auth/password',
  'POST /api/auth/recovery-codes',
  'POST /api/devices/:id/approve',
  'POST /api/devices/:id/revoke',
  'DELETE /api/devices/:id',
  'POST /api/ai/pairing',
  'POST /api/ai/tokens',
  'DELETE /api/ai/tokens/:id',
  'POST /api/oauth/decision',
  'POST /api/projects/:id/nodes',
  'POST /api/projects/:id/pairing',
  'DELETE /api/nodes/:id',
  'POST /api/projects/:id/links',
  'POST /api/links/:id/secret',
  'DELETE /api/links/:id',
  'DELETE /api/projects/:id',
  'POST /api/backups',
  'POST /api/backups/:id/download',
  'DELETE /api/backups/:id',
  'POST /api/restore/upload',
  'POST /api/restore',
  'DELETE /api/restore',
];

const dataDir = tempDir();
for (const k of Object.keys(process.env)) if (k.startsWith('EG_')) delete process.env[k];
process.env.EG_DATA_DIR = dataDir;
const { db } = await import('../server/store.js');
after(() => {
  db.close(); // Windows cannot delete an open database
  removeDir(dataDir);
});

const routes = [];
const index = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
for (const [, name] of index.matchAll(/^register[A-Za-z]+\(route\)|^import .* from '\.\/([\w-]+)\.js'/gm)) {
  if (!name) continue;
  const module = await import(`../server/${name}.js`);
  for (const [key, fn] of Object.entries(module)) {
    if (/^register[A-Z]/.test(key)) fn((method, pattern, opts) => routes.push({ method, pattern, auth: opts.auth, name: `${method} ${pattern}` }));
  }
}
const url = (r) => r.pattern.replace(/:[a-zA-Z]+/g, 'x');
const guarded = routes.filter((r) => r.auth === 'session' || r.auth === 'sudo');

test('only the known endpoints answer without a sign-in', () => {
  assert.doesNotMatch(index, /^\s*route\(/m, 'endpoints are added in a register function, where this test sees them');
  assert.ok(routes.length >= 45, `found ${routes.length} endpoints`);
  assert.deepEqual(routes.filter((r) => !guarded.includes(r)).map((r) => `${r.name} ${r.auth}`).sort(), [...WITHOUT_SIGN_IN].sort());
});

test('sensitive endpoints ask for a fresh authenticator code', () => {
  const sudo = routes.filter((r) => r.auth === 'sudo').map((r) => r.name);
  assert.deepEqual(NEEDS_FRESH_CODE.filter((r) => !sudo.includes(r)), []);
});

test('every guarded endpoint, over the wire', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const stranger = new Browser(hub);
  // One address may make 600 requests a minute, so each round starts in a fresh minute.
  const each = async (fn) => {
    await hub.advance(MINUTE);
    for (const r of guarded) await fn(r, r.method === 'GET' ? undefined : {});
  };

  await t.test('refuses a visitor who is not signed in', () =>
    each(async (r, body) => assert.equal((await stranger.call(r.method, url(r), body)).status, 401, r.name)));

  await t.test('refuses another website', () =>
    each(async (r, body) => {
      assert.equal((await owner.call(r.method, url(r), body, { 'Sec-Fetch-Site': 'cross-site' })).data.error, 'cross_site', r.name);
      if (r.method === 'GET') return;
      assert.equal((await owner.call(r.method, url(r), body, { Origin: 'https://evil.example' })).data.error, 'bad_origin', r.name);
      assert.equal((await owner.call(r.method, url(r), body, { Origin: undefined })).data.error, 'bad_origin', r.name);
    }));

  await t.test('refuses a write without the anti-forgery header and token', () =>
    each(async (r, body) => {
      if (r.method === 'GET') return;
      assert.equal((await owner.call(r.method, url(r), body, { 'X-EG-Request': undefined })).data.error, 'csrf', r.name);
      assert.equal((await owner.call(r.method, url(r), body, { 'X-EG-CSRF': undefined })).data.error, 'csrf', r.name);
      assert.equal((await owner.call(r.method, url(r), body, { 'X-EG-CSRF': 'x'.repeat(32) })).data.error, 'csrf', r.name);
    }));

  await t.test('refuses a sensitive action once the last code is 10 minutes old', async () => {
    await hub.advance(11 * MINUTE);
    await each(async (r, body) => {
      if (r.auth === 'sudo') assert.equal((await owner.call(r.method, url(r), body)).data.error, 'step_up_required', r.name);
    });
  });

  await t.test('and the owner still gets in', async () => {
    assert.equal((await owner.call('GET', '/api/projects')).status, 200);
  });
});

test('only the owner and approved connections learn the version of the hub', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal((await owner.call('GET', '/api/state')).data.version, version);
  const stranger = new Browser(hub), hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } } };
  for (const [method, path, body] of [['GET', '/'], ['GET', '/api/state'], ['GET', '/api/health'], ['GET', '/api/nothing'], ['GET', '/.well-known/oauth-authorization-server'], ['GET', '/.well-known/oauth-protected-resource'], ['POST', '/mcp', hello]]) {
    const r = await stranger.call(method, path, body);
    assert.ok(!JSON.stringify([r.headers, r.text, r.data]).includes(`"${version}"`) && !`${r.text}`.includes(version), `${method} ${path}`);
  }
});
