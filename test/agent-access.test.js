// SPDX-License-Identifier: AGPL-3.0-or-later
// What a connected AI agent can and cannot do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { Hub, NodeClient, ROOT, SECOND, MINUTE, HOUR, DAY, cleanEnv } from './support/hub.js';
import { connect } from './support/connector.js';

test('each permission opens only its own tools', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true });
  const attempts = {
    read: ['get_project', { project_id: id }],
    design: ['set_scene', { project_id: id, scene: { objects: [{ id: 'a', type: 'box', position: [0, 0, 0], size: [1, 1, 1] }] } }],
    control: ['send_command', { project_id: id, channel: 'valve_open', value: 5 }],
  };
  for (const scopes of [['read'], ['read', 'design'], ['read', 'control']]) {
    const { token } = await owner.token(scopes);
    for (const [scope, call] of Object.entries(attempts)) {
      assert.equal((await hub.tool(token, ...call)).isError, !scopes.includes(scope), `${scopes} -> ${call[0]}`);
    }
  }
  for (const scopes of [[], ['design'], ['admin'], 'nonsense', undefined]) {
    assert.equal((await owner.call('POST', '/api/ai/tokens', { name: 'x', scopes })).data.error, 'bad_scopes', String(scopes));
  }
});

test('an agent moves hardware only with the permission and the project switch, within limits', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const { token } = await owner.token(['read', 'control']);
  const send = (value) => hub.tool(token, 'send_command', { project_id: id, channel: 'valve_open', value, source: 'live hardware' });

  assert.match((await send(50)).text, /ai_control_disabled/, 'off by default');
  await hub.advance(11 * MINUTE);
  assert.equal((await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true })).data.error, 'step_up_required');
  assert.match((await send(50)).text, /ai_control_disabled/);
  await owner.stepUp();
  assert.equal((await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true })).status, 200);
  assert.match((await send(500)).text, /out_of_range/);
  assert.equal((await send(50)).isError, false);
  assert.deepEqual((await node.sync({ values: {} })).data.commands.map((c) => c.value), [50]);

  await owner.call('PATCH', `/api/projects/${id}`, { aiControl: false });
  assert.match((await send(60)).text, /ai_control_disabled/, 'no new commands once it is off');
  const { audit } = (await owner.call('GET', '/api/security')).data;
  assert.ok(audit.some((a) => a.actor === 'ai:Agent' && a.action === 'command'), 'what the agent did is on record');
});

test('an agent never sees keys, passwords or codes', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const node = await NodeClient.add(hub, owner, id);
  const { token } = await owner.token(['read', 'design', 'control']);
  const seen = [await hub.tool(token, 'get_project', { project_id: id }), await hub.tool(token, 'list_projects'), await hub.tool(token, 'get_telemetry', { project_id: id })].map((r) => r.text).join();
  assert.ok(seen.includes('"equipment":[{"name"'), 'it does see that a controller exists');
  for (const secret of [node.key, hub.secret, token, owner.jar.eg_s, owner.jar.eg_d, ...hub.recovery]) assert.equal(seen.includes(secret), false);
  assert.equal(/"(key|hash|tokenHash|pwHash|totp|recovery)"/.test(seen.replace(/"key":"[a-z][a-z0-9_]*"/g, '')), false);
});

test('an agent is told what grows only while the owner has that switched on', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const { token } = await owner.token(['read']);
  const seen = async () => (await hub.tool(token, 'get_project', { project_id: id })).text.includes('Strawberries');
  await owner.call('PATCH', `/api/projects/${id}`, { settings: { growMethod: 'drip', crops: 'Strawberries' } });
  assert.equal(await seen(), true);
  await owner.call('PATCH', `/api/projects/${id}`, { settings: { growMethod: 'none' } });
  assert.equal(await seen(), false);
  assert.equal((await owner.call('GET', `/api/projects/${id}`)).data.project.settings.crops, 'Strawberries', 'nothing the owner wrote is lost');
});

test('an agent cannot tick off build steps or reach a project that does not exist', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const { token } = await owner.token(['read', 'design']);
  const guide = (done) => ({ steps: [{ id: 'one', title: 'One', done }, { id: 'two', title: 'Two', done }] });
  const done = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project.guide.steps.map((s) => s.done);
  await hub.tool(token, 'set_build_guide', { project_id: id, guide: guide(true) });
  assert.deepEqual(await done(), [false, false]);
  await owner.call('POST', `/api/projects/${id}/steps/one`, { done: true });
  await hub.tool(token, 'set_build_guide', { project_id: id, guide: guide(false) });
  assert.deepEqual(await done(), [true, false], "the owner's progress is kept");
  for (const project_id of ['nope', '', null, '__proto__', { id }]) {
    assert.match((await hub.tool(token, 'get_project', { project_id })).text, /^(not_found|invalid_arguments): /);
  }
});

test('an access token stops working when it expires or is removed', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const short = await owner.token(['read'], { days: 1 });
  const other = await owner.token(['read']);
  assert.equal((await hub.mcp(short.token, 'ping')).status, 200);
  await hub.advance(DAY + MINUTE);
  assert.equal((await hub.mcp(short.token, 'ping')).status, 401);
  assert.equal((await hub.mcp(other.token, 'ping')).status, 200);
  await owner.signIn(await hub.code());
  await owner.refresh();
  await owner.call('DELETE', `/api/ai/tokens/${other.id}`, {});
  assert.equal((await hub.mcp(other.token, 'ping')).status, 401);
});

test('the agent endpoint: malformed messages, batches, other websites', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { token } = await owner.token(['read']);
  const headers = { Authorization: `Bearer ${token}` };
  const post = (body, extra) => hub.json('POST', '/mcp', body, { ...headers, ...extra });
  assert.equal((await post({ hello: 1 })).data.error.code, -32600);
  assert.equal((await hub.mcp(token, 'no/such')).data.error.code, -32601);
  assert.equal((await hub.mcp(token, 'tools/call', { name: 'no_such' })).data.error.code, -32602);
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const batch = await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
  assert.deepEqual(batch.data.map((r) => r.id), [1, 2]);
  assert.equal((await post({}, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await hub.request('POST', '/mcp', { headers: { ...headers, 'Content-Type': 'application/json' }, body: '{' })).data.error, 'bad_json');
  // An owner's cookies are not a way in.
  assert.equal((await hub.json('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Cookie: owner.cookie })).status, 401);
});

async function connector(t) {
  const { hub, owner } = await Hub.claimed(t);
  return { hub, owner, ...(await connect(hub, owner)) };
}

test('connectors: apps can register only while the pairing window is open, with a safe return address', async (t) => {
  const { hub, owner, register } = await connector(t);
  for (const uri of ['http://claude.ai/cb', 'javascript:alert(1)', 'https://user:pw@claude.ai/', 'https://claude.ai/#x', 'nonsense', 7]) {
    assert.equal((await register([uri])).data.error, 'invalid_redirect_uri', String(uri));
  }
  assert.equal((await register(['http://127.0.0.1:9000/cb'])).status, 201);
  await hub.advance(10 * MINUTE + SECOND);
  assert.equal((await register()).status, 403, 'closes by itself after 10 minutes');
  await owner.stepUp();
  await owner.call('POST', '/api/ai/pairing', { open: true });
  await owner.call('POST', '/api/ai/pairing', { open: false });
  assert.equal((await register()).status, 403, 'or when the owner closes it');
});

test('connectors: a grant is what the owner ticked, for that app, for a minute', async (t) => {
  const { hub, ask, owner, decide, code, exchange } = await connector(t);
  for (const bad of [{ code_challenge_method: 'plain' }, { code_challenge: 'short' }, { response_type: 'token' }, { client_id: 'egc_other' }, { redirect_uri: 'https://evil.example/' }]) {
    assert.equal((await owner.call('POST', '/api/oauth/decision', { ...ask, approve: true, grant: ['read'], ...bad })).status, 400, JSON.stringify(bad));
  }
  const refused = new URL((await decide({ approve: 'yes' })).data.redirect);
  assert.deepEqual([refused.searchParams.get('error'), refused.searchParams.get('code')], ['access_denied', null]);

  assert.equal((await exchange(await code(), { client_id: 'egc_other' })).data.error, 'invalid_grant');
  assert.equal((await exchange(await code(), { redirect_uri: 'https://evil.example/' })).data.error, 'invalid_grant');
  const late = await code();
  await hub.advance(61 * SECOND);
  assert.equal((await exchange(late)).data.error, 'invalid_grant');

  const { access_token, scope } = (await exchange(await code({ scope: 'read design control', grant: ['read', 'admin'] }))).data;
  assert.equal(scope, 'read', 'asking for more does not grant more');
  assert.equal((await hub.tool(access_token, 'send_command', {})).isError, true);
  await hub.advance(HOUR + SECOND);
  assert.equal((await hub.mcp(access_token, 'ping')).status, 401, 'access lasts an hour');
});

test('connectors: renewing keeps the same permissions and ends after 60 unused days', async (t) => {
  const { hub, owner, decide, code, exchange, refresh, client_id } = await connector(t);
  const first = (await exchange(await code({ grant: ['read', 'design'] }))).data;
  await hub.advance(59 * DAY);
  assert.equal((await refresh(first.refresh_token, { client_id: 'egc_other' })).status, 400);
  const second = (await refresh(first.refresh_token, { client_id })).data;
  assert.equal(second.scope, 'read design');
  assert.equal((await hub.mcp(second.access_token, 'ping')).status, 200);
  await hub.restart();
  assert.equal((await hub.mcp(second.access_token, 'ping')).status, 200, 'a restart does not disconnect anyone');
  await hub.advance(61 * DAY);
  assert.equal((await refresh(second.refresh_token)).status, 400);

  await owner.signIn(await hub.code());
  await owner.refresh();
  assert.equal((await decide()).data.error, 'pairing_required', 'an ended connection needs a new window');
  await owner.call('POST', '/api/ai/pairing', { open: true });
  const third = (await exchange(await code())).data;
  const { tokens } = (await owner.call('GET', '/api/ai/connections')).data;
  for (const x of tokens) await owner.call('DELETE', `/api/ai/tokens/${x.id}`, {});
  assert.equal((await hub.mcp(third.access_token, 'ping')).status, 401);
  assert.equal((await refresh(third.refresh_token)).status, 400, 'removing a connection also ends its renewals');
});

test('the Claude Desktop bridge passes messages through and reports a refused token', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { token } = await owner.token(['read']);
  const bridge = (env, input) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'tools/mcp-bridge.js')], { env: cleanEnv(env), stdio: 'pipe', windowsHide: true });
      let out = '';
      let err = '';
      p.stdout.on('data', (c) => (out += c));
      p.stderr.on('data', (c) => (err += c));
      p.on('close', (status) => resolve({ status, err, replies: out.split('\n').filter(Boolean).map((l) => JSON.parse(l)) }));
      p.stdin.on('error', () => {}); // it may refuse to start
      p.stdin.end(input.join('\n') + '\n');
    });
  const ping = (id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
  const good = await bridge({ EG_URL: hub.origin, EG_TOKEN: token }, [ping(1), 'not json', JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), ping(2)]);
  assert.deepEqual(good.replies.map((r) => r.id), [1, null, 2]);
  assert.equal(good.replies[1].error.code, -32700);
  const refused = await bridge({ EG_URL: hub.origin, EG_TOKEN: 'eg_' + 'x'.repeat(43) }, [ping(1)]);
  assert.match(refused.replies[0].error.message, /rejected the access token/);
  const plain = await bridge({ EG_URL: 'http://hub.example.org', EG_TOKEN: token }, [ping(1)]);
  assert.equal(plain.status, 1);
  assert.match(plain.err, /https/, 'the token is never sent over plain HTTP');
});
