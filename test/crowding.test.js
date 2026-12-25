// SPDX-License-Identifier: AGPL-3.0-or-later
// Nobody can use up what the owner needs, and nothing finishes for somebody who may no longer ask.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Hub, Browser, NodeClient, DAY, MINUTE, PASSWORD, begin } from './support/hub.js';
import { openDatabase } from '../tools/lib/database.js';

const from = (i) => ({ 'X-Forwarded-For': `203.0.113.${i % 250}` });

test('strangers cannot lock the owner out, and cannot borrow the allowance of a trusted browser', async (t) => {
  const { hub, owner } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const guess = (b, i) => b.call('POST', '/api/auth/login', { username: 'operator', password: 'x', code: '000000' }, from(i));
  const { data } = await owner.call('GET', '/api/security');
  const invented = [{}, { eg_d: data.devices[0].id }, { eg_d: 'x'.repeat(43) }, { eg_d: owner.jar.eg_d.slice(0, -1) }];
  const seen = [];
  for (let i = 0; i < 125; i++) {
    const b = new Browser(hub);
    b.jar = { ...invented[i % invented.length] };
    seen.push((await guess(b, i)).status);
  }
  assert.deepEqual([seen.indexOf(429), seen.at(-1)], [120, 429]);
  assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');

  for (let i = 0; i < 9; i++) assert.equal((await guess(owner, i)).status, 401);
  assert.equal((await guess(owner, 77)).status, 429, 'a trusted browser cannot guess for ever either');
});

test('the limits for signing in leave room for the owner on a new browser', async (t) => {
  const { hub, owner } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const at = (ip) => ({ 'X-Forwarded-For': ip });
  const signIn = (b, ip, code, password = PASSWORD) => b.call('POST', '/api/auth/login', { username: 'operator', password, code }, at(ip));
  for (let i = 0; i < 120; i++) assert.equal((await signIn(new Browser(hub), `203.0.113.${i}`, '000000', 'x')).status, 401);
  const refused = await signIn(new Browser(hub), '198.51.100.1', await hub.code());
  assert.equal(refused.status, 429, 'a right code from an address nobody knows waits');
  assert.match(refused.data.message, /recovery code/, 'and the answer says what still works');
  assert.equal((await signIn(new Browser(hub), '198.51.100.1', 'aaaa-bbbb-cccc')).status, 429, 'an invented recovery code earns nothing');

  assert.equal((await signIn(new Browser(hub), '198.51.100.2', hub.recovery[0])).data.status, 'ok');
  assert.equal((await signIn(new Browser(hub), '198.51.100.3', hub.recovery[0])).status, 429, 'nor does a used one');

  // Where the owner is signed in, another browser of theirs can ask for approval. Every device has an IPv6 address of its own.
  owner.csrf = null;
  assert.equal((await signIn(owner, '2001:db8:1:2:aaaa::1', await hub.code())).data.status, 'ok');
  assert.equal((await signIn(new Browser(hub), '2001:db8:1:3::1', await hub.code())).status, 429, 'another network');
  assert.equal((await signIn(new Browser(hub), '2001:db8:1:2:bbbb::7', await hub.code())).data.status, 'device_pending');
  await owner.refresh();
  await owner.call('POST', '/api/auth/logout', {});
  assert.equal((await signIn(new Browser(hub), '2001:db8:1:2:bbbb::7', await hub.code())).status, 429, 'only while the owner is signed in there');
});

test('a recovery code gives no more tries for the password, wherever they come from', async (t) => {
  const { hub } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const guess = (i, code, password = 'x') => new Browser(hub).call('POST', '/api/auth/login', { username: 'operator', password, code }, from(i));
  const seen = [];
  for (let i = 0; i < 40; i++) seen.push((await guess(i, hub.recovery[0])).status);
  assert.deepEqual([seen.indexOf(429), seen.at(-1)], [10, 429]);
  const waits = await guess(200, hub.recovery[0], PASSWORD);
  assert.equal(waits.status, 429);
  assert.match(waits.data.message, /Wait an hour/);
  assert.equal((await guess(200, hub.recovery[1], PASSWORD)).data.status, 'ok', 'the other codes are not affected');
});

test('one network counts as one address when signing in, however many addresses it has', async (t) => {
  const { hub } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const guess = async (ip) => (await new Browser(hub).call('POST', '/api/auth/login', { username: 'operator', password: 'x', code: '000000' }, { 'X-Forwarded-For': ip })).status;
  for (let i = 0; i < 10; i++) assert.equal(await guess(`2001:db8::${i + 1}`), 401);
  assert.equal(await guess('2001:0db8:0:0:ffff::1'), 429);
  assert.equal(await guess('2001:db8:0:1::1'), 401);
  for (let i = 0; i < 10; i++) assert.equal(await guess('192.0.2.1'), 401);
  assert.equal(await guess('::ffff:192.0.2.1'), 429, 'the same address in another form');
  assert.equal(await guess('0:0:0:0:0:ffff:c000:201'), 429);
  assert.equal(await guess('::ffff:192.0.2.2'), 401);
});

test('a port that a proxy adds to the address does not make it another place', async (t) => {
  const { hub, owner } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const guess = async (ip) => (await new Browser(hub).call('POST', '/api/auth/login', { username: 'operator', password: 'x', code: '000000' }, { 'X-Forwarded-For': ip })).status;
  for (const at of [(port) => `192.0.2.1:${port}`, (port) => `[2001:db8::1]:${port}`]) {
    for (let i = 0; i < 10; i++) assert.equal(await guess(at(40_000 + i)), 401);
    assert.equal(await guess(at(50_000)), 429);
  }
  assert.equal(await guess('192.0.2.1'), 429);
  assert.equal(await guess('[2001:db8::1]'), 429);
  assert.equal(await guess('2001:db8:0:1::1:4000'), 401, 'the end of an IPv6 address is not a port');
  const { audit } = (await owner.call('GET', '/api/security')).data;
  assert.deepEqual([...new Set(audit.filter((a) => a.action === 'login_failed').map((a) => a.ip))].sort(), ['192.0.2.1', '2001:db8:0:1::1:4000', '2001:db8::1']);
});

test('the other limits for strangers count an IPv6 network as one place, too', async (t) => {
  const hub = await Hub.start(t, { EG_TRUST_PROXY: '1' });
  const at = (i, net = 0) => ({ 'X-Forwarded-For': `2001:db8:0:${net}::${i + 1}` });
  const limits = {
    setup: [12, (h) => new Browser(hub).call('POST', '/api/setup/begin', { setupToken: 'x' }, h)],
    register: [10, (h) => hub.json('POST', '/oauth/register', {}, h)],
    pairing: [10, (h) => hub.json('POST', '/api/node/v1/pair', { code: 'x' }, h)],
    token: [60, (h) => hub.json('POST', '/oauth/token', { grant_type: 'x' }, h)],
    'access token': [20, (h) => hub.json('POST', '/mcp', {}, { Authorization: `Bearer ${'x'.repeat(43)}`, ...h })],
  };
  for (const [name, [most, ask]] of Object.entries(limits)) {
    for (let i = 0; i < most; i++) assert.notEqual((await ask(at(i))).status, 429, `${name} ${i}`);
    assert.equal((await ask(at(most))).status, 429, name);
    assert.notEqual((await ask(at(0, 1))).status, 429, `${name}: another network`);
  }
});

test('a fresh code cannot be guessed from many addresses with one sign-in', async (t) => {
  const { owner } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const guess = async (i) => (await owner.call('POST', '/api/auth/stepup', { code: '000000' }, from(i))).status;
  for (let i = 0; i < 10; i++) assert.equal(await guess(i), 400);
  assert.equal(await guess(11), 429);
});

test('the password cannot be guessed by somebody who is signed in', async (t) => {
  const { owner } = await Hub.claimed(t);
  const guess = async () => (await owner.call('POST', '/api/auth/password', { current: 'a guess', next: 'another long passphrase 77' })).status;
  for (let i = 0; i < 10; i++) assert.equal(await guess(), 400);
  assert.equal(await guess(), 429);
});

test('a request does not finish once the sign-in or the connection behind it has ended', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id, token } = await owner.token(['read', 'design']);
  const headers = { Cookie: owner.cookie, Origin: hub.origin, 'X-EG-Request': 'fetch', 'X-EG-CSRF': owner.csrf };
  const agent = begin(hub, '/mcp', { Authorization: `Bearer ${token}` }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
  const slow = begin(hub, '/api/ai/tokens', headers, JSON.stringify({ name: 'x', scopes: ['read'] }));
  await new Promise((r) => setTimeout(r, 200));
  await owner.call('DELETE', `/api/ai/tokens/${id}`, {});
  assert.equal(await agent.end(), 401);
  await owner.call('POST', '/api/auth/logout', {});
  assert.equal(await slow.end(), 401);
});

test('changing the password shuts out whoever is signing in with the old one, and needs a live sign-in to the end', async (t) => {
  const { hub, owner } = await Hub.claimed(t, { EG_SCRYPT_N: String(2 ** 17) }); // slow, as in real use
  const next = 'another long passphrase 77', change = () => owner.call('POST', '/api/auth/password', { current: PASSWORD, next });
  // How long one password check takes here. The shortest counts, because a change must not be done before the logout.
  let one = Infinity;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    await owner.call('POST', '/api/auth/password', { current: 'wrong', next });
    one = Math.min(one, performance.now() - started);
  }
  const gone = change();
  await new Promise((r) => setTimeout(r, one * 1.4));
  await owner.call('POST', '/api/auth/logout', {});
  assert.equal((await gone).status, 401);

  owner.csrf = null;
  assert.equal((await owner.signIn(await hub.code())).data.status, 'ok', 'the password is still the old one');
  await owner.refresh();
  const changed = change();
  await new Promise((r) => setTimeout(r, one * 1.6));
  const other = new Browser(hub), late = other.signIn(hub.recovery[0]);
  assert.equal((await changed).status, 200);
  await late; // refused, or already done before the change, which then has to end it
  assert.equal((await other.call('GET', '/api/projects')).status, 401);
});

test('of two password changes at the same moment, only one counts', async (t) => {
  const { owner } = await Hub.claimed(t);
  const change = (next) => owner.call('POST', '/api/auth/password', { current: PASSWORD, next });
  const answers = await Promise.all([change('another long passphrase 77'), change('yet another passphrase 88')]);
  assert.equal(answers.filter((r) => r.status === 200).length, 1);
});

test('a revoked browser has no allowance of its own', async (t) => {
  const { hub, owner } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const old = new Browser(hub);
  assert.equal((await old.signIn(hub.recovery[0])).data.status, 'ok');
  const { data } = await owner.call('GET', '/api/security');
  await owner.call('POST', `/api/devices/${data.devices.find((d) => !d.current).id}/revoke`, {});
  const guess = (b, i) => b.call('POST', '/api/auth/login', { username: 'operator', password: 'x', code: '000000' }, from(i));
  for (let i = 0; i < 120; i++) await guess(new Browser(hub), i);
  assert.equal((await guess(old, 200)).status, 429);
});

test('a stranger is refused before anything large is taken in', async (t) => {
  const { hub } = await Hub.claimed(t);
  const { req, status } = begin(hub, '/mcp', {}, JSON.stringify({ pad: 'x'.repeat(700_000) }), 1000);
  assert.equal(await status, 401, 'answered while most of the request is still missing');
  req.on('error', () => {}).destroy();
});

test('what somebody sends as a controller is not taken in, or understood, before it is known to be one', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const node = await NodeClient.add(hub, owner, (await owner.project()).id);
  const headers = { 'X-EG-Node': 'n_invented', 'X-EG-Timestamp': String(hub.now()), 'X-EG-Nonce': 'x'.repeat(16), 'X-EG-Signature': '0'.repeat(64) };
  const { req, status } = begin(hub, '/api/node/v1/sync', headers, 'x'.repeat(30_000), 1000);
  assert.equal(await status, 401, 'answered while most of the request is still missing');
  req.on('error', () => {}).destroy();
  assert.equal((await node.sync({}, { sent: 'not JSON' })).status, 401, 'the signature comes first');
  assert.equal((await node.sync(5)).status, 400, 'and a controller has to make sense too');
});

test('an agent that asks for a lot does not hold up the hub', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id, channelDefs: [{ key: channel }] } = await owner.project();
  await hub.stop();
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  db.prepare(`INSERT INTO samples (project, channel, ts, value) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000) SELECT ?, ?, ? + i * 10000, 5 FROM n`).run(id, channel, hub.now() - 8 * DAY);
  db.close();
  await hub.boot();
  const { token } = await owner.token(['read']);
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_telemetry', arguments: { project_id: id, channel, minutes: 43_200 } } };
  let done = false;
  const batch = hub.json('POST', '/mcp', Array(20).fill(call), { Authorization: `Bearer ${token}` }).then((r) => ((done = true), r));
  let between = 0;
  for (; !done; between++) await hub.request('GET', '/');
  assert.ok(between >= 4, `others are served in between (${between})`);
  assert.equal((await batch).data.length, 20);

  // One long chart, too, leaves room for a press on "off".
  let drawn = false, presses = 0;
  const chart = owner.call('GET', `/api/projects/${id}/history?channel=${channel}&from=${hub.now() - 50 * DAY}&to=${hub.now()}`).then((r) => ((drawn = true), r));
  for (; !drawn; presses++) await hub.request('GET', '/');
  assert.ok(presses >= 8, `others are served during one chart (${presses})`);
  assert.ok((await chart).data.means.reduce((n, m) => n + m[2], 0) > 50_000);
  const told = JSON.parse((await hub.tool(token, 'get_telemetry', { project_id: id, channel, minutes: 43_200 })).text);
  assert.ok(told.history.length <= 600 && told.history_averages.reduce((n, m) => n + m[2], 0) > 50_000, 'an agent gets fair averages too');

  for (let i = 0; i < 99; i++) await hub.tool(token, 'list_projects');
  assert.match((await hub.tool(token, 'list_projects')).text, /rate_limited/);
  await hub.advance(MINUTE);
  assert.equal((await hub.tool(token, 'list_projects')).isError, false);
});

test('values of the wrong kind are refused, not an error in the hub', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const { token } = await owner.token(['read', 'design', 'control']);
  const odd = { toString: 1, valueOf: 1 };
  const answers = [
    ...await Promise.all(['authorization_code', 'refresh_token'].map((grant_type) => hub.json('POST', '/oauth/token', { grant_type, code: odd, refresh_token: odd, code_verifier: odd }))),
    await owner.call('POST', '/api/auth/stepup', { code: odd }),
    await owner.call('POST', '/api/oauth/inspect', { client_id: odd }),
    await owner.call('POST', '/api/oauth/decision', { client_id: odd }),
    await owner.call('POST', '/api/restore', { passphrase: 'x', backup: odd }),
    await owner.call('POST', `/api/projects/${id}/commands`, { channel: odd, value: 1 }),
    await owner.call('POST', '/api/projects', { name: 'x', tier: odd }),
    await owner.call('POST', '/api/setup/begin', { setupToken: odd }),
  ];
  for (const r of answers) assert.ok(r.status >= 400 && r.status < 500, `${r.status} ${r.text}`);
  assert.equal((await hub.mcp(token, 'tools/call', { name: odd })).data.error.code, -32602);
  assert.equal((await owner.call('POST', '/api/ai/tokens', { scopes: ['read'], days: odd })).status, 200, 'as if no number of days was given');
  assert.match((await hub.tool(token, 'get_project', { project_id: odd })).text, /not_found/);
  assert.match((await hub.tool(token, 'get_telemetry', { project_id: id, channel: odd })).text, /unknown_channel/);
  assert.equal((await hub.tool(token, 'get_telemetry', { project_id: id, channel: 'valve_open', minutes: odd })).isError, false);
  assert.match((await hub.tool(token, 'send_command', { project_id: id, channel: odd, value: 1 })).text, /ai_control_disabled/);
  await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true });
  assert.match((await hub.tool(token, 'send_command', { project_id: id, channel: odd, value: 1 })).text, /unknown_channel/);
  const waiting = new Browser(hub);
  await waiting.signIn(await hub.code());
  const pending = (await owner.call('GET', '/api/security')).data.devices.find((d) => d.status === 'pending');
  await owner.stepUp();
  assert.equal((await owner.call('POST', `/api/devices/${pending.id}/approve`, { code: odd })).status, 400);
  assert.doesNotMatch(hub.log, /rror/);
});

test('names cannot break a history or read as something else', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const { token } = await owner.token(['read', 'design']);
  const set = (channel) => hub.tool(token, 'set_channels', { project_id: id, channels: [channel] });
  assert.match((await set({ key: 'constructor', kind: 'sensor' })).text, /reserved word/);
  assert.equal((await set({ key: 'pump', kind: 'actuator', label: 'Pump \u202eno\u2066 \u200fx\u061c\u200b\ufeff' })).isError, false);
  assert.equal((await owner.call('GET', `/api/projects/${id}`)).data.project.channelDefs[0].label, 'Pump no x');
});

test('whatever else comes from the same address, the owner can switch off and the controller hears it', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const node = await NodeClient.add(hub, owner, id);
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { token } = await owner.token(['read']);
  const flood = async (call) => {
    let last;
    for (let i = 0; i < 26; i++) last = (await Promise.all(Array.from({ length: 25 }, call))).at(-1);
    return last.status;
  };
  const stranger = new Browser(hub);
  stranger.jar = { eg_s: 'x'.repeat(43), eg_d: 'x'.repeat(43) };
  assert.equal(await flood(() => hub.mcp(token, 'ping')), 429);
  assert.equal(await flood(() => stranger.call('GET', '/api/session')), 429, 'an invented cookie earns nothing');
  assert.equal(await flood(() => node.sync({}, { key: 'not the key' })), 401);
  for (let i = 0; i < 12; i++) await stranger.signIn('000000', { password: 'x' });

  assert.equal((await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value: 0, source: 'live hardware' })).status, 200);
  const { status, data } = await node.sync({ values: {} });
  assert.equal(status, 200);
  assert.deepEqual(data.commands.map((c) => c.value), [0]);
  assert.equal((await hub.request('GET', '/api/health')).status, 200);
  await owner.call('POST', '/api/auth/logout', {});
  assert.equal((await owner.signIn(await hub.code())).data.status, 'ok', 'and sign in again from a trusted browser');
});

test('one sign-in has a limit too', async (t) => {
  const { owner } = await Hub.claimed(t);
  const seen = [];
  for (let i = 0; i < 25; i++) seen.push(...(await Promise.all(Array.from({ length: 25 }, () => owner.call('GET', '/api/session')))).map((r) => r.status));
  assert.equal(seen.at(-1), 429);
});

test('a page elsewhere on the same host cannot use up the allowance of the owner', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const status = async (site) => (await hub.request('GET', '/api/state', { headers: { Cookie: owner.cookie, 'Sec-Fetch-Site': site } })).status;
  const seen = [];
  for (let i = 0; i < 610; i++) seen.push(await status('same-site'));
  assert.deepEqual([seen[0], seen.at(-1)], [403, 429]);
  assert.equal(await status('same-origin'), 200);
});
