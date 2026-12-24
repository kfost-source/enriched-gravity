// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end security and behaviour checks against a real server process.
// Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TANK } from '../tools/lib/designs.js';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { freePort } from './support/hub.js';

const PORT = await freePort();
const ORIGIN = `http://localhost:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-test-'));
const root = path.resolve(import.meta.dirname, '..');
let server, log = '';

before(async () => {
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'server/index.js')], {
    env: { ...process.env, EG_PORT: String(PORT), EG_DATA_DIR: dataDir, EG_SCRYPT_N: '16384', EG_ORIGIN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const out of [server.stdout, server.stderr]) out.on('data', (c) => (log += c));
  for (const deadline = Date.now() + 20_000; Date.now() < deadline && server.exitCode === null; ) {
    try {
      await fetch(ORIGIN + '/');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`the hub did not start:\n${log}`);
});
after(async () => {
  // Wait until the server is really gone: Windows cannot delete a database that is still open.
  if (server?.exitCode === null && server.signalCode === null) {
    const gone = once(server, 'exit');
    server.kill();
    await gone;
  }
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A minimal browser: keeps cookies, sends Origin and the anti-CSRF headers. */
class Browser {
  jar = {};
  csrf = null;
  async call(method, url, body, { origin = ORIGIN, marker = true, csrf = true } = {}) {
    const headers = { Cookie: Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      if (origin) headers.Origin = origin;
      if (marker) headers['X-EG-Request'] = 'fetch';
      if (csrf && this.csrf) headers['X-EG-CSRF'] = this.csrf;
    }
    const res = await fetch(ORIGIN + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split('; ');
      const [k, v] = pair.split('=');
      assert.ok(attrs.includes('HttpOnly') && attrs.includes('SameSite=Strict'), 'cookies are HttpOnly + SameSite=Strict');
      if (v) this.jar[k] = v;
      else delete this.jar[k];
    }
    const text = await res.text();
    return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
  }
  async refresh() {
    const s = (await this.call('GET', '/api/state')).data;
    this.csrf = s.csrf || null;
    return s;
  }
}

/** Runs Python without blocking this process: while blocked, it can't notice that the server closed an idle connection, and the next request fails. */
async function python(args, options) {
  const child = spawn('python3', args, { timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
  child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}

function totp(secretB32, counter) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secretB32) bits += A.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[19] & 15;
  return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
}
const step = () => Math.floor(Date.now() / 30000);
const PASSWORD = 'correct horse battery staple 42';
const owner = new Browser();
let secret;
let recovery;
let projectId;

test('every response carries hardening headers; unknown hosts are refused', async () => {
  const res = await fetch(ORIGIN + '/');
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal((await fetch(ORIGIN + '/../server/config.js')).status, 404);
  assert.equal((await fetch(ORIGIN + '/%2e%2e/package.json')).status, 404);
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/', headers: { Host: 'evil.example' } }, (r) => resolve(r.statusCode));
  });
  assert.equal(status, 421);
});

test('setup needs the console token, then closes for good', async () => {
  const token = fs.readFileSync(path.join(dataDir, 'setup-token.txt'), 'utf8').trim();
  assert.equal((await owner.refresh()).setupRequired, true);
  assert.equal((await owner.call('POST', '/api/setup/begin', { setupToken: 'wrong', username: 'kurt', password: PASSWORD })).status, 403);
  assert.equal((await owner.call('POST', '/api/setup/begin', { setupToken: token, username: 'kurt', password: 'short' })).status, 400);
  assert.match(token, /^[A-HJKMNP-Z2-9]{5}(-[A-HJKMNP-Z2-9]{5}){3}$/, 'no look-alike characters');
  // Typed by a person: case, dashes and stray spaces must not matter.
  const typed = `  ${token.toLowerCase().replaceAll('-', ' ')} `;
  const begin = await owner.call('POST', '/api/setup/begin', { setupToken: typed, username: 'kurt', password: PASSWORD });
  assert.equal(begin.status, 200);
  // Every attempt gets a fresh random authenticator secret (the QR code encodes this link),
  // and only the newest one can complete setup.
  const again = await owner.call('POST', '/api/setup/begin', { setupToken: token, username: 'kurt', password: PASSWORD });
  assert.match(again.data.totpSecret, /^[A-Z2-7]{32}$/, '160 random bits, base32');
  assert.notEqual(again.data.totpSecret, begin.data.totpSecret);
  assert.ok(again.data.otpauth.startsWith('otpauth://totp/') && again.data.otpauth.includes(`secret=${again.data.totpSecret}`));
  assert.equal((await owner.call('POST', '/api/setup/complete', { setupToken: token, code: totp(begin.data.totpSecret, step()) })).status, 400, 'a superseded secret is useless');
  secret = again.data.totpSecret;
  assert.equal((await owner.call('POST', '/api/setup/complete', { setupToken: token, code: '000000' })).status, 400);
  const done = await owner.call('POST', '/api/setup/complete', { setupToken: token, code: totp(secret, step()), deviceName: 'Test laptop' });
  assert.equal(done.status, 200);
  recovery = done.data.recoveryCodes;
  assert.equal(recovery.length, 10);
  assert.equal(fs.existsSync(path.join(dataDir, 'setup-token.txt')), false);
  assert.equal((await owner.call('POST', '/api/setup/begin', { setupToken: token, username: 'eve', password: PASSWORD })).status, 403);
  const s = await owner.refresh();
  assert.equal(s.authenticated, true);
  assert.equal(s.device.name, 'Test laptop');
});

test('cross-site and token-less writes are refused', async () => {
  const body = { name: 'x', tier: 1 };
  assert.equal((await owner.call('POST', '/api/projects', body, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await owner.call('POST', '/api/projects', body, { origin: null })).status, 403);
  assert.equal((await owner.call('POST', '/api/projects', body, { marker: false })).status, 403);
  assert.equal((await owner.call('POST', '/api/projects', body, { csrf: false })).status, 403);
  assert.equal((await new Browser().call('GET', '/api/projects')).status, 401);
});

test('a new device must be approved with the code it displays', async () => {
  const phone = new Browser();
  assert.equal((await phone.call('POST', '/api/auth/login', { username: 'kurt', password: 'wrong password 123', code: totp(secret, step() + 1) })).status, 401);
  const pending = await phone.call('POST', '/api/auth/login', { username: 'kurt', password: PASSWORD, code: totp(secret, step() + 1), deviceName: 'Phone' });
  assert.equal(pending.data.status, 'device_pending');
  assert.equal((await phone.refresh()).authenticated, false);
  assert.equal((await phone.call('POST', '/api/auth/continue')).status, 401);

  const sec = (await owner.call('GET', '/api/security')).data;
  const dev = sec.devices.find((d) => d.status === 'pending');
  assert.equal(dev.name, 'Phone');
  assert.equal(JSON.stringify(sec).includes(pending.data.approvalCode), false, 'the code is only shown on the new device');
  assert.equal((await owner.call('POST', `/api/devices/${dev.id}/approve`, { code: 'AAAAAA' })).status, 400);
  assert.equal((await owner.call('POST', `/api/devices/${dev.id}/approve`, { code: pending.data.approvalCode })).status, 200);

  assert.equal((await phone.call('POST', '/api/auth/continue')).status, 200);
  assert.equal((await phone.refresh()).authenticated, true);
  assert.equal((await phone.call('POST', '/api/auth/continue')).status, 401, 'continuation is single use');

  // Revoking the device ends its session immediately.
  assert.equal((await owner.call('POST', `/api/devices/${dev.id}/revoke`)).status, 200);
  assert.equal((await phone.call('GET', '/api/projects')).status, 401);

  // A recovery code is single-use break-glass that also enrols the device.
  const tablet = new Browser();
  assert.equal((await tablet.call('POST', '/api/auth/login', { username: 'kurt', password: PASSWORD, code: recovery[0] })).data.status, 'ok');
  const again = new Browser();
  assert.equal((await again.call('POST', '/api/auth/login', { username: 'kurt', password: PASSWORD, code: recovery[0] })).status, 401);
});

test('a new project starts empty, and a design is simulated at once', async () => {
  const res = await owner.call('POST', '/api/projects', { name: 'Balcony tank', tier: 1, settings: { viz: '3d' }, brief: 'test' });
  assert.equal(res.status, 200);
  projectId = res.data.project.id;
  assert.deepEqual([res.data.project.scene.objects, res.data.project.channelDefs], [[], []]);
  assert.equal((await owner.call('POST', '/api/projects', { name: 'x', tier: 1, start: 'constructor' })).status, 400);
  assert.equal((await owner.call('PUT', `/api/projects/${projectId}/design`, TANK)).status, 200);
  await new Promise((r) => setTimeout(r, 2300));
  const p = (await owner.call('GET', `/api/projects/${projectId}`)).data.project;
  assert.equal(typeof p.values.tank_level.v, 'number');
  const cmd = await owner.call('POST', `/api/projects/${projectId}/commands`, { channel: 'valve_open', value: 60 });
  assert.equal(cmd.data.status, 'acked');
  assert.equal((await owner.call('POST', `/api/projects/${projectId}/commands`, { channel: 'valve_open', value: 160 })).status, 400);
  assert.equal((await owner.call('POST', `/api/projects/${projectId}/commands`, { channel: 'tank_level', value: 5 })).status, 400);
});

test('designs are data: unknown fields, types and markup-bearing keys are rejected', async () => {
  const put = (design) => owner.call('PUT', `/api/projects/${projectId}/design`, design);
  const base = { id: 'a', type: 'box', position: [0, 0, 0], size: [1, 1, 1] };
  assert.equal((await put({ scene: { objects: [{ ...base, type: 'iframe' }] } })).status, 400);
  assert.equal((await put({ scene: { objects: [{ ...base, onclick: 'alert(1)' }] } })).status, 400);
  assert.equal((await put({ scene: { objects: [{ ...base, color: 'url(javascript:alert(1))' }] } })).status, 400);
  assert.equal((await put({ scene: { objects: [{ ...base, position: [0, 0, 1e9] }] } })).status, 400);
  assert.equal((await put({ scene: { objects: [base], script: 'x' } })).status, 400);
  assert.equal((await put({ channels: [{ key: 'Bad Key', kind: 'sensor' }] })).status, 400);
  const ok = await put({ scene: { objects: [{ ...base, label: '<img src=x onerror=alert(1)>' }] } });
  assert.equal(ok.status, 200); // stored as plain text; the UI only ever renders it with textContent
  assert.equal(ok.data.project.scene.objects[0].label, '<img src=x onerror=alert(1)>');
});

test('a rejected design leaves the live project and its running simulation alone', async () => {
  const get = async () => (await owner.call('GET', `/api/projects/${projectId}`)).data.project;
  assert.equal((await owner.call('POST', `/api/projects/${projectId}/commands`, { channel: 'valve_open', value: 60 })).data.status, 'acked');
  const before = await get();
  const channels = [{ key: 'other', kind: 'sensor' }];
  assert.equal((await owner.call('PUT', `/api/projects/${projectId}/design`, { channels, scene: { objects: 'nope' } })).status, 400);
  await new Promise((r) => setTimeout(r, 1200)); // at least one simulator step
  const p = await get();
  assert.deepEqual(p.channelDefs, before.channelDefs);
  assert.equal(p.revision, before.revision);
  assert.equal(p.values.valve_open.v, 60, 'the simulator was not reset');
});

async function mcp(token, method, params, id = 1) {
  const res = await fetch(ORIGIN + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: res.status, headers: res.headers, data: res.status === 200 ? await res.json() : null };
}

test('MCP endpoint: bearer auth, scoped tools, validated writes', async () => {
  const denied = await mcp(null, 'initialize', {});
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate'), /resource_metadata=/);
  assert.equal((await mcp('eg_' + 'x'.repeat(40), 'initialize', {})).status, 401);

  const created = await owner.call('POST', '/api/ai/tokens', { name: 'Test agent', scopes: ['read', 'design'] });
  const token = created.data.token;
  const init = await mcp(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.data.result.serverInfo.name, 'enriched-gravity');
  const tools = (await mcp(token, 'tools/list')).data.result.tools.map((t) => t.name);
  assert.ok(tools.includes('set_scene') && !tools.includes('send_command'));

  const call = (name, args) => mcp(token, 'tools/call', { name, arguments: args }).then((r) => r.data.result);
  assert.match((await call('get_design_guide', {})).content[0].text, /Enriched Gravity/);
  const scene = { title: 'From Claude', objects: [{ id: 't', type: 'tank', position: [0, 0, 0], size: [0.4, 0.5, 0.4], bind: { level: 'tank_level' } }], links: [] };
  const good = await call('set_scene', { project_id: projectId, scene });
  assert.equal(good.isError, false);
  const bad = await call('set_scene', { project_id: projectId, scene: { ...scene, html: '<script>' } });
  assert.equal(bad.isError, true);
  const refused = await call('send_command', { project_id: projectId, channel: 'valve_open', value: 10 });
  assert.equal(refused.isError, true);
  const p = (await owner.call('GET', `/api/projects/${projectId}`)).data.project;
  assert.equal(p.scene.title, 'From Claude');
  assert.equal(p.designedBy, 'ai:Test agent');

  await owner.call('DELETE', `/api/ai/tokens/${created.data.id}`);
  assert.equal((await mcp(token, 'tools/list')).status, 401);
});

test('hardware nodes: signed, replay-proof sync with signed command delivery', async () => {
  await owner.call('PATCH', `/api/projects/${projectId}`, { sim: false });
  const made = (await owner.call('POST', `/api/projects/${projectId}/nodes`, { name: 'ESP32' })).data;
  const { id } = made.node;
  const key = made.key;
  const sync = async (payload, { nonce = crypto.randomBytes(12).toString('base64url'), ts = Date.now(), k = key } = {}) => {
    const body = JSON.stringify(payload);
    const sig = crypto.createHmac('sha256', k).update(`v1:${id}:${ts}:${nonce}:${crypto.createHash('sha256').update(body).digest('hex')}`).digest('hex');
    const res = await fetch(ORIGIN + '/api/node/v1/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-EG-Node': id, 'X-EG-Timestamp': String(ts), 'X-EG-Nonce': nonce, 'X-EG-Signature': sig },
      body,
    });
    const text = await res.text();
    const replySig = crypto.createHmac('sha256', k).update(`v1:reply:${nonce}:${crypto.createHash('sha256').update(text).digest('hex')}`).digest('hex');
    return { status: res.status, data: JSON.parse(text), signed: res.headers.get('x-eg-signature') === replySig };
  };
  const first = await sync({ values: { tank_level: 42.5, valve_open: 10, not_a_channel: 1 } }, { nonce: 'fixed-nonce-0001' });
  assert.equal(first.status, 200);
  assert.equal(first.data.accepted, 2);
  assert.ok(first.signed, 'reply is signed with the node key');
  assert.equal((await sync({ values: {} }, { nonce: 'fixed-nonce-0001' })).status, 401, 'replay refused');
  assert.equal((await sync({ values: {} }, { k: 'wrong-key' })).status, 401);
  const skew = await sync({ values: {} }, { ts: Date.now() - 10 * 60_000 });
  assert.equal(skew.status, 401);
  assert.equal(typeof skew.data.serverTime, 'number');

  const cmd = (await owner.call('POST', `/api/projects/${projectId}/commands`, { channel: 'valve_open', value: 35, source: 'live hardware' })).data;
  assert.equal(cmd.status, 'pending');
  const next = await sync({ values: { tank_level: 42 } });
  assert.deepEqual(next.data.commands.map((c) => [c.channel, c.value]), [['valve_open', 35]]);
  assert.equal((await sync({ values: {}, acks: [cmd.id] })).data.commands.length, 0);
  const p = (await owner.call('GET', `/api/projects/${projectId}`)).data.project;
  assert.equal(p.values.tank_level.v, 42);
  assert.equal(p.nodeList[0].online, true);

  // A node may ask which channels its project defines (the client's --simulate mode uses this).
  assert.equal((await sync({ values: {} })).data.channels, undefined);
  const described = (await sync({ values: {}, describe: true })).data.channels;
  assert.ok(described.some((c) => c.key === 'valve_open' && c.kind === 'actuator'));
  assert.deepEqual(Object.keys(described[0]).sort(), ['initial', 'key', 'kind', 'max', 'min', 'type', 'warnHigh', 'warnLow'].filter((k) => described[0][k] !== undefined).sort());

  // The reference Python client, end to end: signed sync, verified reply, command applied.
  if (spawnSync('python3', ['--version']).status !== 0) return;
  const envFile = path.join(dataDir, 'node.env');
  fs.writeFileSync(envFile, `EG_URL=${ORIGIN}\nEG_NODE_ID=${id}\nEG_NODE_KEY=${key}\n`, { mode: 0o600 });
  await owner.call('POST', `/api/projects/${projectId}/commands`, { channel: 'valve_open', value: 60, source: 'live hardware' });
  const run = await python([path.join(root, 'hardware/eg_node.py'), '--env', envFile, '--simulate', '--once']);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /simulating \d+ channels/);
  assert.match(run.stdout + run.stderr, /ignored command for valve_open: it is from before/, 'given before this program started');
  const off = (await owner.call('POST', `/api/projects/${projectId}/commands`, { channel: 'valve_open', value: 0 })).data;
  assert.match((await python([path.join(root, 'hardware/eg_node.py'), '--env', envFile, '--simulate', '--once'])).stdout, /valve_open -> 0/, '"off" always counts');
  await sync({ values: {}, acks: [off.id] }); // with --once, the client itself never gets to confirm it
  const bad = await python([path.join(root, 'hardware/eg_node.py'), '--simulate', '--once'], { env: { ...process.env, EG_URL: ORIGIN, EG_NODE_ID: id, EG_NODE_KEY: 'not-the-key' } });
  assert.equal(bad.status, 1, 'a wrong key is refused');

  // Simulated hardware with one broken sensor and a jammed valve, against the real hub.
  const rig = path.join(dataDir, 'rig.py');
  fs.writeFileSync(rig, `import sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv.pop(1))
fault = sys.argv.pop(1)
import eg_node
def broken(*_): raise OSError("simulated fault")
eg_node.read_sensors = lambda: {"tank_level": lambda: 33, "water_temp": broken if fault == "sensor" else 20}
eg_node.LIMITS = {"valve_open": {"maxOnSec": None}}
eg_node.apply_command = broken
eg_node.fail_safe = lambda: print("safe")
sys.exit(eg_node.main())
`);
  const faulty = (fault) => python([rig, path.join(root, 'hardware'), fault, '--env', envFile, '--once']);
  const sensor = await faulty('sensor');
  assert.match(sensor.stderr, /sensor fault: water_temp: OSError: simulated fault/);
  assert.equal((await owner.call('GET', `/api/projects/${projectId}`)).data.project.values.tank_level.v, 33, 'the working sensor still arrives');
  await owner.call('POST', `/api/projects/${projectId}/commands`, { channel: 'valve_open', value: 0 });
  const valve = await faulty('valve');
  assert.match(valve.stderr, /command failed: OSError: simulated fault/);
  assert.deepEqual([sensor, valve].map((r) => [r.status, r.stdout.match(/^safe/gm).length]), [[1, 3], [1, 3]], 'safe on start, on the fault and on stop');
});

test('OAuth for Claude connectors: pairing window, consent, PKCE, refresh rotation', async () => {
  const form = (url, params) => fetch(ORIGIN + url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  const register = () => fetch(ORIGIN + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) });
  const meta = await (await fetch(ORIGIN + '/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  assert.equal((await register()).status, 403, 'registration is closed by default');
  await owner.call('POST', '/api/ai/pairing', { open: true });
  const client = await (await register()).json();
  assert.match(client.client_id, /^egc_/);

  const verifier = crypto.randomBytes(40).toString('base64url');
  const req = {
    client_id: client.client_id,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    response_type: 'code',
    state: 'xyz',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'read design',
  };
  assert.equal((await owner.call('POST', '/api/oauth/inspect', { ...req, redirect_uri: 'https://evil.example/cb' })).status, 400);
  assert.equal((await owner.call('POST', '/api/oauth/inspect', req)).data.client.redirectHost, 'claude.ai');
  assert.equal((await new Browser().call('POST', '/api/oauth/decision', { ...req, approve: true, grant: ['read'] })).status, 401);
  const decision = await owner.call('POST', '/api/oauth/decision', { ...req, approve: true, grant: ['read', 'design'] });
  const back = new URL(decision.data.redirect);
  assert.equal(back.searchParams.get('state'), 'xyz');
  const code = back.searchParams.get('code');

  const exchange = { grant_type: 'authorization_code', code, client_id: client.client_id, redirect_uri: req.redirect_uri };
  assert.equal((await form('/oauth/token', { ...exchange, code_verifier: 'x'.repeat(50) })).status, 400, 'wrong PKCE verifier');
  assert.equal((await form('/oauth/token', { ...exchange, code_verifier: verifier })).status, 400, 'a code is single use even after a failed attempt');

  const d2 = await owner.call('POST', '/api/oauth/decision', { ...req, approve: true, grant: ['read', 'design'] });
  const tok = await (await form('/oauth/token', { ...exchange, code: new URL(d2.data.redirect).searchParams.get('code'), code_verifier: verifier })).json();
  assert.equal(tok.token_type, 'Bearer');
  assert.equal((await mcp(tok.access_token, 'tools/list')).status, 200);

  const refreshed = await (await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: client.client_id })).json();
  assert.equal((await mcp(tok.access_token, 'tools/list')).status, 401, 'old access token dies on rotation');
  assert.equal((await mcp(refreshed.access_token, 'tools/list')).status, 200);
  assert.equal((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.refresh_token })).status, 400, 'reuse is detected');
  assert.equal((await mcp(refreshed.access_token, 'tools/list')).status, 401, 'and the whole grant is revoked');
});

test('sensitive actions need a recent authenticator check; sign-out ends the session', async () => {
  const sec = (await owner.call('GET', '/api/security')).data;
  assert.ok(sec.audit.some((a) => a.action === 'device_trusted'));
  assert.equal((await owner.call('POST', '/api/auth/stepup', { code: '123456' })).status, 400);
  assert.equal((await owner.call('POST', '/api/auth/logout')).status, 200);
  assert.equal((await owner.call('GET', '/api/projects')).status, 401);
});
