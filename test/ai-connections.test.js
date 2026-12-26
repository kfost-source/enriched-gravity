// SPDX-License-Identifier: AGPL-3.0-or-later
// Connecting Claude and ChatGPT, checked with a local client that follows each
// service's documented sign-in. No real service is contacted: the OpenAI API is
// replaced inside the server process.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TANK } from '../tools/lib/designs.js';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentForRedirects, connectionLabel } from '../server/agents.js';
import { openDatabase } from '../tools/lib/database.js';

const PORT = 11000 + (process.pid % 3000) * 3; // three in a row, below the ports systems hand out themselves, and above 10080, which fetch refuses
const ORIGIN = `http://localhost:${PORT}`;
const MCP = `${ORIGIN}/mcp`;
const root = path.resolve(import.meta.dirname, '..');
const KEY = 'test-key-that-must-stay-on-the-server';
const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_CB = 'https://chatgpt.com/connector_platform_oauth_redirect';

// Stands in for api.openai.com. Any other outbound request from the server fails the test.
const STUB = `
globalThis.fetch = async (url, init) => {
  if (url !== 'https://api.openai.com/v1/responses') throw new Error('unexpected request');
  const b = JSON.parse(init.body);
  const last = b.input.at(-1).content;
  if (last === 'offline') throw new Error('connect failed with ' + init.headers.Authorization);
  if (last === 'bad key') return Response.json({ error: { message: 'Incorrect key ' + init.headers.Authorization } }, { status: 401 });
  if (last === 'refuse') return Response.json({ model: b.model, output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] });
  const text = JSON.stringify({ auth: init.headers.Authorization === 'Bearer ${KEY}', store: b.store, redirect: init.redirect, draft: b.instructions.includes('DRAFT-MARK') });
  return Response.json({ model: b.model, output: [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
};`;

const hubs = [];
async function startHub(port, env = {}, args = []) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-agents-'));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...args, path.join(root, 'server/index.js')], {
    env: { ...process.env, EG_PORT: String(port), EG_DATA_DIR: dataDir, EG_SCRYPT_N: '16384', EG_ORIGIN: '', EG_OPENAI_API_KEY: '', EG_OPENAI_MODEL: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const hub = { child, dataDir, origin: `http://localhost:${port}`, log: '' };
  child.stdout.on('data', (d) => (hub.log += d));
  child.stderr.on('data', (d) => (hub.log += d));
  hubs.push(hub);
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(hub.origin + '/');
      return hub;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`server did not start: ${hub.log}`);
}

function totp(b32) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...b32].map((ch) => A.indexOf(ch).toString(2).padStart(5, '0')).join('');
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const d = crypto.createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))).update(msg).digest();
  return String((d.readUInt32BE(d[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

/** Claims a hub as its owner; returns a signed-in same-origin caller. */
async function claim(hub) {
  const jar = {};
  let csrf;
  const call = async (method, url, body) => {
    const headers = { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (method !== 'GET') Object.assign(headers, { 'Content-Type': 'application/json', Origin: hub.origin, 'X-EG-Request': 'fetch' });
    if (csrf) headers['X-EG-CSRF'] = csrf;
    const res = await fetch(hub.origin + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = c.split('; ')[0].split('=');
      jar[k] = v;
    }
    return { status: res.status, data: await res.json() };
  };
  const setupToken = fs.readFileSync(path.join(hub.dataDir, 'setup-token.txt'), 'utf8').trim();
  const { data } = await call('POST', '/api/setup/begin', { setupToken, username: 'owner', password: 'correct horse battery staple 42' });
  assert.equal((await call('POST', '/api/setup/complete', { setupToken, code: totp(data.totpSecret), deviceName: 'Test' })).status, 200);
  csrf = (await call('GET', '/api/state')).data.csrf;
  return call;
}

let owner;
let projectId;
before(async () => {
  owner = await claim(await startHub(PORT, { EG_TRUST_PROXY: '1' }));
  projectId = (await owner('POST', '/api/projects', { name: 'Tank', tier: 1 })).data.project.id;
  await owner('PUT', `/api/projects/${projectId}/design`, TANK);
});
after(async () => {
  for (const { child } of hubs) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  for (const { dataDir } of hubs) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const pair = (agent) => owner('POST', '/api/ai/pairing', { open: true, agent });
let caller = 0; // registration is limited per address, so each one comes from its own
const register = async (uri, name) => {
  const res = await fetch(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${++caller}` }, body: JSON.stringify({ client_name: name, redirect_uris: [uri], token_endpoint_auth_method: 'none' }) });
  return { status: res.status, data: await res.json() };
};
const tokenCall = async (params) => {
  const res = await fetch(`${ORIGIN}/oauth/token`, { method: 'POST', body: new URLSearchParams(params) });
  return { status: res.status, data: await res.json() };
};
const verifier = crypto.randomBytes(40).toString('base64url');
const authRequest = (clientId, uri, extra = {}) => ({
  client_id: clientId, redirect_uri: uri, response_type: 'code', state: 's1', scope: 'read design', resource: MCP,
  code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...extra,
});
const approve = async (req, grant = ['read', 'design']) => {
  const r = await owner('POST', '/api/oauth/decision', { ...req, approve: true, grant });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return new URL(r.data.redirect);
};
const redeem = (req, code, extra = {}) => tokenCall({ grant_type: 'authorization_code', code, client_id: req.client_id, redirect_uri: req.redirect_uri, code_verifier: verifier, resource: MCP, ...extra });
const rpc = async (token, method, params) => {
  const res = await fetch(MCP, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { status: res.status, headers: res.headers, data: await res.json() };
};
const tool = async (token, name, args = {}) => (await rpc(token, 'tools/call', { name, arguments: args })).data.result;
const connect = async (agent, uri, name, grant) => {
  await pair(agent);
  const { data } = await register(uri, name);
  const req = authRequest(data.client_id, uri);
  const tokens = (await redeem(req, (await approve(req, grant)).searchParams.get('code'))).data;
  assert.ok(tokens.access_token, JSON.stringify(tokens));
  return { req, tokens };
};
const connections = async () => (await owner('GET', '/api/ai/connections')).data;
const revokeAll = async () => {
  for (const t of (await connections()).tokens) await owner('DELETE', `/api/ai/tokens/${t.id}`);
};

test('a service is recognised by its exact return address, never by its name', () => {
  assert.equal(agentForRedirects([CLAUDE_CB]), 'claude');
  assert.equal(agentForRedirects([CHATGPT_CB]), 'chatgpt');
  assert.equal(agentForRedirects(['https://chatgpt.com/connector/oauth/abc_123-X']), 'chatgpt');
  for (const uris of [
    [], null, [CLAUDE_CB, CHATGPT_CB], [CHATGPT_CB, 'https://evil.example/cb'], [`${CLAUDE_CB}?next=https://evil.example`], [`${CLAUDE_CB}/`], [`${CLAUDE_CB}\n`],
    ['https://claude.ai.evil.example/api/mcp/auth_callback'], ['https://claude.ai:8443/api/mcp/auth_callback'], ['http://claude.ai/api/mcp/auth_callback'],
    ['https://chatgpt.com/connector/oauth/../../evil'], ['https://chatgpt.com/connector/oauth/'], ['https://chatgpt.com/share/x'],
  ]) assert.equal(agentForRedirects(uris), null, JSON.stringify(uris));
  assert.equal(connectionLabel({ kind: 'oauth', agent: null, name: 'ChatGPT' }), 'Other app: ChatGPT');
  assert.equal(connectionLabel({ kind: 'static', agent: 'claude', name: 'My laptop' }), 'Claude: My laptop');
});

for (const [agent, name, uri] of [['claude', 'Claude', CLAUDE_CB], ['chatgpt', 'ChatGPT', CHATGPT_CB]]) {
  test(`${name}: from the first 401 to a labelled design, with the same limits`, async () => {
    // Discovery, the way both services document it.
    const first = await rpc(null, 'initialize', {});
    assert.equal(first.status, 401);
    const challenge = first.headers.get('www-authenticate');
    assert.match(challenge, /scope="read design"/, 'control is never suggested');
    const res = await (await fetch(/resource_metadata="([^"]+)"/.exec(challenge)[1])).json();
    assert.equal(res.resource, MCP);
    const as = await (await fetch(`${res.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.issuer, res.authorization_servers[0]);
    assert.equal(as.authorization_response_iss_parameter_supported, true);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
    assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
    assert.equal(as.client_id_metadata_document_supported, undefined);

    assert.equal((await register(uri, name)).status, 403, 'registration is closed by default');
    const { req, tokens } = await connect(agent, uri, 'Some self-chosen name');
    assert.equal((await connections()).pairingUntil, 0, 'the window closes once paired');
    const [conn] = (await connections()).tokens;
    assert.deepEqual([conn.agent, conn.label, conn.scopes], [agent, name, ['read', 'design']]);

    const init = (await rpc(tokens.access_token, 'initialize', { protocolVersion: '2025-06-18' })).data.result;
    assert.equal(init.protocolVersion, '2025-06-18');
    const { tools } = (await rpc(tokens.access_token, 'tools/list')).data.result;
    assert.deepEqual(tools.map((t) => t.name).sort(), ['create_project', 'get_alerts', 'get_automation', 'get_design_guide', 'get_dosing', 'get_project', 'get_telemetry', 'list_projects', 'propose_automation', 'set_build_guide', 'set_channels', 'set_scene']);
    for (const t of tools) {
      const reads = !/^(set|create|propose)_/.test(t.name);
      assert.equal(t.annotations.readOnlyHint, reads, t.name);
      assert.deepEqual(t.securitySchemes, [{ type: 'oauth2', scopes: reads ? ['read'] : ['read', 'design'] }]);
      assert.deepEqual(t._meta.securitySchemes, t.securitySchemes);
    }

    const scene = { title: 'T', objects: [{ id: 't', type: 'tank', position: [0, 0, 0], size: [1, 1, 1] }], links: [] };
    assert.equal((await tool(tokens.access_token, 'set_scene', { project_id: projectId, scene })).isError, false);
    assert.equal((await tool(tokens.access_token, 'send_command', { project_id: projectId, channel: 'valve_open', value: 1 })).isError, true);
    assert.equal((await owner('GET', `/api/projects/${projectId}`)).data.project.designedBy, `ai:${name}`);
    const { audit } = (await owner('GET', '/api/security')).data;
    assert.ok(audit.some((a) => a.actor === `ai:${name}` && a.action === 'design_updated'));
    assert.ok(audit.some((a) => a.actor === `ai:${name}` && a.action === 'oauth_connected'));

    // Coming back after a revoke: the service still knows its client id, but needs a window again.
    await revokeAll();
    assert.equal((await rpc(tokens.access_token, 'tools/list')).status, 401);
    assert.equal((await owner('POST', '/api/oauth/inspect', req)).data.error, 'pairing_required');
    await pair(agent === 'claude' ? 'chatgpt' : 'claude');
    assert.equal((await owner('POST', '/api/oauth/inspect', req)).data.error, 'pairing_required', 'a window for the other service does not count');
    await pair(agent);
    const again = (await redeem(req, (await approve(req)).searchParams.get('code'))).data;
    assert.equal((await rpc(again.access_token, 'tools/list')).status, 200);
    await revokeAll();
  });
}

test('a new connection replaces the old one only if the owner says so, and only one of the same service', async () => {
  const first = await connect('claude', CLAUDE_CB, 'x'), other = await connect('chatgpt', CHATGPT_CB, 'x');
  const list = (await connections()).tokens, old = list.find((t) => t.agent === 'claude'), chat = list.find((t) => t.agent === 'chatgpt');
  const alive = async (c) => (await rpc(c.tokens.access_token, 'ping')).status;
  await pair('claude');
  assert.deepEqual((await owner('POST', '/api/oauth/inspect', first.req)).data.earlier.map((t) => t.id), [old.id]);
  const approved = async (replaces) => {
    await pair('claude');
    const r = await owner('POST', '/api/oauth/decision', { ...first.req, approve: true, grant: ['read'], replaces });
    return { tokens: (await redeem(first.req, new URL(r.data.redirect).searchParams.get('code'))).data };
  };
  const second = await approved([]);
  assert.deepEqual([await alive(first), await alive(second), await alive(other)], [200, 200, 200]);
  const third = await approved([old.id, chat.id, 'nonsense']);
  assert.deepEqual([await alive(first), await alive(second), await alive(third), await alive(other)], [401, 200, 200, 200]);
  await revokeAll();
});

test('both services: hardware needs the permission and the project switch', async () => {
  for (const [agent, uri] of [['claude', CLAUDE_CB], ['chatgpt', CHATGPT_CB]]) {
    const { tokens } = await connect(agent, uri, 'x', ['read', 'control']);
    const list = (await rpc(tokens.access_token, 'tools/list')).data.result.tools;
    assert.equal(list.find((t) => t.name === 'send_command').annotations.readOnlyHint, false);
    const send = () => tool(tokens.access_token, 'send_command', { project_id: projectId, channel: 'valve_open', value: 20 });
    assert.match((await send()).content[0].text, /ai_control_disabled/);
    await owner('PATCH', `/api/projects/${projectId}`, { aiControl: true });
    assert.equal((await send()).isError, false);
    await owner('PATCH', `/api/projects/${projectId}`, { aiControl: false });
    assert.match((await send()).content[0].text, /ai_control_disabled/);
    await revokeAll();
  }
});

test('a window opened for one service refuses everything else', async () => {
  assert.equal((await owner('POST', '/api/ai/pairing', { open: true, agent: 'constructor' })).status, 400);
  await pair('chatgpt');
  assert.equal((await register(CLAUDE_CB, 'Claude')).status, 403);
  assert.equal((await register('https://evil.example/cb', 'ChatGPT')).status, 403);
  assert.equal((await register(CHATGPT_CB, 'ChatGPT')).status, 201);
  await owner('POST', '/api/ai/pairing', { open: false });
  assert.equal((await register(CHATGPT_CB, 'ChatGPT')).status, 403);

  // An app that registered earlier cannot use a later window meant for another service.
  await pair();
  const { data } = await register('https://app.example/cb', 'Early bird');
  const req = authRequest(data.client_id, 'https://app.example/cb');
  assert.equal((await owner('POST', '/api/oauth/inspect', req)).status, 200);
  await pair('claude');
  assert.equal((await owner('POST', '/api/oauth/inspect', req)).data.error, 'pairing_required');
  assert.equal((await owner('POST', '/api/oauth/decision', { ...req, approve: true, grant: ['read'] })).data.error, 'pairing_required');
  await owner('POST', '/api/ai/pairing', { open: false });
});

test('revoking also cancels an approval the app has not used yet', async () => {
  const { req } = await connect('chatgpt', CHATGPT_CB, 'x');
  const code = (await approve(req, ['read', 'control'])).searchParams.get('code');
  await revokeAll();
  assert.equal((await redeem(req, code)).data.error, 'invalid_grant');
  assert.equal((await connections()).tokens.length, 0);
});

// The one exception, an answer that was lost on the way, is in ai-renewal.test.js.
test('once the newest token is in use, any spent refresh token ends the connection, however old it is', async () => {
  const refresh = async (token) => tokenCall({ grant_type: 'refresh_token', refresh_token: token });
  for (const age of [1, 2, 5]) {
    const { tokens } = await connect('chatgpt', CHATGPT_CB, 'x');
    const other = await connect('claude', CLAUDE_CB, 'x');
    const issued = [tokens];
    for (let i = 0; i < age; i++) issued.push((await refresh(issued.at(-1).refresh_token)).data);
    const latest = issued.at(-1);
    assert.equal((await rpc(latest.access_token, 'ping')).status, 200);
    // A made-up token is refused without touching anyone's connection.
    assert.equal((await refresh(`egrt_${'x'.repeat(65)}`)).data.error, 'invalid_grant');
    assert.equal((await rpc(latest.access_token, 'ping')).status, 200);

    assert.equal((await refresh(tokens.refresh_token)).data.error, 'invalid_grant');
    assert.equal((await rpc(latest.access_token, 'ping')).status, 401, `${age} renewals old`);
    assert.equal((await refresh(latest.refresh_token)).status, 400);
    assert.equal((await rpc(other.tokens.access_token, 'ping')).status, 200, 'other connections carry on');
    await revokeAll();
  }
});

test('strangers registering during a window cannot lock the owner out', async () => {
  const { req } = await connect('chatgpt', CHATGPT_CB, 'x');
  await revokeAll();
  await pair('chatgpt');
  for (let i = 0; i < 40; i++) assert.equal((await register(CHATGPT_CB, `junk ${i}`)).status, 201);
  const { data } = await register(CHATGPT_CB, 'ChatGPT');
  const mine = authRequest(data.client_id, CHATGPT_CB);
  assert.equal((await owner('POST', '/api/oauth/inspect', mine)).status, 200, 'a new one still fits');
  for (let i = 0; i < 40; i++) await register(CHATGPT_CB, `more junk ${i}`);
  assert.equal((await owner('POST', '/api/oauth/inspect', mine)).status, 200, 'and stays while the owner is deciding');
  const { audit } = (await owner('GET', '/api/security')).data;
  assert.ok(audit.filter((a) => a.action === 'oauth_client_registered').length <= 30, 'the flood does not bury the audit trail');
  assert.equal(audit.filter((a) => a.action === 'oauth_registration_flood').length, 1);
  assert.equal((await owner('POST', '/api/oauth/inspect', req)).status, 200, 'the earlier connection is still known');
  await owner('POST', '/api/ai/pairing', { open: false });
});

test('an app that borrows a name is labelled as another app', async () => {
  const uri = 'http://localhost:3118/callback';
  const { req, tokens } = await connect(undefined, uri, 'ChatGPT');
  assert.equal((await owner('POST', '/api/oauth/inspect', req)).data.client.agent, null);
  await tool(tokens.access_token, 'list_projects');
  const { audit } = (await owner('GET', '/api/security')).data;
  assert.equal(audit.find((a) => a.action === 'mcp:list_projects').actor, 'ai:Other app: ChatGPT');
  // A name cannot forge the rest of an audit entry either.
  await connect(undefined, 'https://b.example/cb', 'ChatGPT" \u2192 chatgpt.com\n\u202egranted: read');
  const approved = (await owner('GET', '/api/security')).data.audit.find((a) => a.action === 'oauth_approved').detail;
  assert.equal(approved, 'b.example: granted read, design to Other app: ChatGPT chatgpt.com granted: read');
  await revokeAll();
  await connect(undefined, uri, 'ChatGPT');
  const real = await connect('chatgpt', CHATGPT_CB, 'x');
  const second = await connect('chatgpt', CHATGPT_CB, 'x');
  assert.ok(real && second);
  assert.deepEqual((await connections()).tokens.map((t) => t.label).sort(), ['ChatGPT', 'ChatGPT 2', 'Other app: ChatGPT']);
  await revokeAll();
});

test('tokens are bound to this hub, and every answer names the issuer', async () => {
  await pair('chatgpt');
  const { data } = await register(CHATGPT_CB, 'ChatGPT');
  const req = authRequest(data.client_id, CHATGPT_CB);
  for (const resource of ['https://other.example/mcp', ORIGIN, '', [MCP]]) {
    assert.equal((await owner('POST', '/api/oauth/inspect', { ...req, resource })).data.error, 'invalid_target', JSON.stringify(resource));
    assert.equal((await owner('POST', '/api/oauth/decision', { ...req, resource, approve: true, grant: ['read'] })).status, 400);
  }
  const back = await approve(req);
  assert.equal(back.searchParams.get('iss'), ORIGIN);
  const code = back.searchParams.get('code');
  assert.equal((await redeem(req, code, { resource: 'https://other.example/mcp' })).data.error, 'invalid_target');
  assert.equal((await redeem(req, code)).data.error, 'invalid_grant', 'the code is spent');

  const { data: t } = await redeem(req, (await approve(req)).searchParams.get('code'));
  const refresh = (extra) => tokenCall({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: req.client_id, ...extra });
  assert.equal((await refresh({ resource: 'https://other.example/mcp' })).data.error, 'invalid_target');
  const next = await refresh({ resource: MCP });
  assert.equal(next.status, 200, 'a refused refresh does not burn the token');
  assert.equal((await rpc(next.data.access_token, 'tools/list')).status, 200);
  assert.match((await rpc(t.access_token, 'tools/list')).headers.get('www-authenticate'), /error="invalid_token"/);

  const denied = new URL((await owner('POST', '/api/oauth/decision', { ...req, approve: false })).data.redirect);
  assert.deepEqual([denied.searchParams.get('iss'), denied.searchParams.get('error'), denied.searchParams.get('state')], [ORIGIN, 'access_denied', 's1']);
  await revokeAll();
});

test('connections made by version 0.1.0 keep working, get honest labels and end properly', async () => {
  const hub = await startHub(PORT + 2);
  const call = await claim(hub);
  const stop = async () => { const exited = once(hub.child, 'exit'); hub.child.kill(); await exited; };
  await stop();
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  const put = (col, doc) => db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(col, doc.id, JSON.stringify(doc));
  const later = Date.now() + 3_600_000;
  const old = Date.now() - 100 * 86_400_000;
  put('oauthClients', { id: 'egc_old', name: 'ChatGPT', redirectUris: [CLAUDE_CB], created: old, ip: 'x' });
  put('oauthClients', { id: 'egc_foo', name: 'Foo', redirectUris: ['https://app.example/cb'], created: old, ip: 'x' });
  put('tokens', { id: 't_foo', kind: 'oauth', name: 'Foo', clientId: 'egc_foo', scopes: ['read'], created: old - 1, lastUsed: 0, hash: sha('f'), refreshHash: sha('g'), expires: later, refreshExpires: later });
  put('tokens', { id: 't_old', kind: 'oauth', name: 'ChatGPT', clientId: 'egc_old', scopes: ['read'], created: old, lastUsed: 0, hash: sha('egat_'.padEnd(40, 'a')), refreshHash: sha('r'), expires: later, refreshExpires: later });
  db.close();

  const back = await startHub(PORT + 2, { EG_DATA_DIR: hub.dataDir });
  const ask = () => fetch(`${back.origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${'egat_'.padEnd(40, 'a')}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  assert.equal((await ask()).status, 200);
  const { tokens } = (await call('GET', '/api/ai/connections')).data;
  assert.deepEqual(tokens.map((t) => [t.label, t.agent]), [['Claude', 'claude'], ['Other app: Foo', null]]);
  await call('DELETE', '/api/ai/tokens/t_old');
  // An old-style refresh token still renews, and is still recognised once it is spent.
  const renew = async (refresh_token) => (await fetch(`${back.origin}/oauth/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token }) })).json();
  const one = await renew('g');
  const two = await renew(one.refresh_token);
  assert.ok(two.access_token);
  assert.equal((await renew('g')).error, 'invalid_grant');
  assert.equal((await renew(two.refresh_token)).error, 'invalid_grant', 'the connection has ended');
  assert.equal((await ask()).status, 401);
  const req = { ...authRequest('egc_old', CLAUDE_CB), resource: `${back.origin}/mcp` };
  assert.equal((await call('POST', '/api/oauth/inspect', req)).data.error, 'pairing_required');
  await call('POST', '/api/ai/pairing', { open: true, agent: 'claude' });
  assert.equal((await call('POST', '/api/oauth/inspect', req)).status, 200, 'still known after a revoke');
});

test('in-app ChatGPT is off by default, even when another tool has an OpenAI key', async () => {
  const { data } = await owner('GET', '/api/ai/assistant');
  assert.equal(data.providers.some((p) => p.id === 'chatgpt'), false);
  const ask = (provider) => owner('POST', '/api/ai/brainstorm', { provider, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal((await ask('chatgpt')).data.error, 'assistant_unavailable');
  assert.equal((await ask('other')).status, 400);
});

test('in-app ChatGPT: the key stays on the server', async () => {
  const hub = await startHub(PORT + 1, { EG_OPENAI_API_KEY: KEY }, ['--import', `data:text/javascript,${encodeURIComponent(STUB)}`]);
  const call = await claim(hub);
  const info = (await call('GET', '/api/ai/assistant')).data;
  assert.equal(info.providers.find((p) => p.id === 'chatgpt').name, 'ChatGPT');
  const ask = (content) => call('POST', '/api/ai/brainstorm', { provider: 'chatgpt', draft: 'DRAFT-MARK', messages: [{ role: 'user', content }] });
  const replies = [info, await ask('hello'), await ask('refuse'), await ask('bad key'), await ask('offline')];
  assert.deepEqual(JSON.parse(replies[1].data.reply), { auth: true, store: false, redirect: 'error', draft: true });
  assert.equal(replies[2].data.refused, true);
  assert.equal(replies[3].data.error, 'assistant_auth');
  assert.equal(replies[4].data.error, 'assistant_offline');
  assert.equal(JSON.stringify(replies).includes(KEY), false, 'not in any reply');
  assert.equal(hub.log.includes(KEY), false, 'not in the log');
  for (const f of fs.readdirSync(hub.dataDir)) assert.equal(fs.readFileSync(path.join(hub.dataDir, f)).includes(KEY), false, `not in ${f}`);
});
