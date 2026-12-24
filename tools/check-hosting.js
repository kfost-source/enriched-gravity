// SPDX-License-Identifier: AGPL-3.0-or-later
// Starts the hub the way docs/hosting.md does, in containers and with HTTPS on this computer, and checks
// what a visitor, equipment and the owner would notice. Then it removes everything again. Needs Docker.
//   node tools/check-hosting.js
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { freePort, totp } from './lib/hub.js';

const deploy = path.resolve(import.meta.dirname, '../deploy');
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: path.dirname(deploy), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1e8, ...opts });
if (fs.existsSync(path.join(deploy, '.env'))) throw new Error('There is a deploy/.env, so this may be a hub in use. Run the check in a fresh copy of the project.');
process.env.COMPOSE_PROJECT_NAME = 'enriched-gravity-check'; // its own containers and data
// Ports 80 and 443 may be in use where this runs. In the containers everything is as usual.
const port = await freePort();
process.env.EG_CHECK_HTTPS = String(port);
process.env.EG_CHECK_HTTP = String(await freePort());
process.env.BUILDKIT_PROGRESS = 'plain';
const compose = (...args) => run('docker', ['compose', '--file', 'deploy/compose.yaml', ...args]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let ca, cookies = {}, csrf;
function ask(method, url, { body, type = 'application/json', headers = {}, host = 'localhost' } = {}) {
  const sent = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', servername: 'localhost', port, method, path: url, ca, agent: false, timeout: 15_000, headers: { Host: host, ...(sent !== undefined && { 'Content-Type': type, 'Content-Length': Buffer.byteLength(sent) }), ...headers } }, (r) => {
      const parts = [];
      r.on('data', (c) => parts.push(c)).on('error', reject).on('end', () => resolve({ status: r.statusCode, headers: r.headers, data: Buffer.concat(parts) }));
    });
    req.on('error', reject).on('timeout', () => req.destroy(new Error('No answer in 15 seconds.'))).end(sent);
  });
}
async function owner(method, url, body) {
  const r = await ask(method, url, { body: method === 'GET' ? undefined : body ?? {}, headers: { Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '), Origin: 'https://localhost', 'X-EG-Request': 'fetch', ...(csrf && { 'X-EG-CSRF': csrf }) } });
  for (const c of r.headers['set-cookie'] || []) { const [k, v] = c.split(';')[0].split('='); if (v) cookies[k] = v; }
  const data = JSON.parse(r.data);
  assert.equal(r.status, 200, `${method} ${url}: ${data.message || data.error}`);
  return data;
}
async function ready() {
  for (const end = Date.now() + 60_000; ; await wait(250)) {
    const r = await ask('GET', '/api/health').catch((e) => e);
    if (r.status === 200) return;
    if (Date.now() > end) throw new Error(`The hub did not answer: ${r.status ?? r.message}`);
  }
}

let step = 'start';
const ok = (text) => { console.log(`ok    ${text}`); step = `after "${text}"`; };
try {
  const said = run('sh', ['deploy/setup.sh', 'https://LOCALHOST/']);
  const setupToken = /setup token: ([A-Z0-9-]+)/.exec(said)?.[1];
  assert.ok(setupToken, 'setup.sh did not show the setup token');
  for (const end = Date.now() + 30_000; !ca; await wait(250)) {
    try {
      ca = compose('exec', '-T', 'caddy', 'cat', '/data/caddy/pki/authorities/local/root.crt');
    } catch (e) {
      if (Date.now() > end) throw e;
    }
  }
  await ready();
  ok('setup.sh starts the hub, and its address answers over HTTPS');

  assert.doesNotMatch(String((await ask('GET', '/api/health', { host: 'other.example.org' })).data), /status/);
  const page = await ask('GET', '/');
  assert.ok(page.headers['strict-transport-security'] && page.headers['content-security-policy']);
  ok('it answers to its own name only, with the strict page policy');

  const password = crypto.randomBytes(18).toString('base64url');
  const { totpSecret } = await owner('POST', '/api/setup/begin', { setupToken, username: 'operator', password });
  await owner('POST', '/api/setup/complete', { setupToken, code: totp(totpSecret), deviceName: 'Check' });
  ({ csrf } = await owner('GET', '/api/state'));
  assert.ok(Object.keys(cookies).every((k) => k.startsWith('__Host-')));
  const { project } = await owner('POST', '/api/projects', { name: 'Workshop', tier: 1 });
  await owner('PATCH', `/api/projects/${project.id}`, { sim: false });
  const { link, secret } = await owner('POST', `/api/projects/${project.id}/links`, { name: 'Compressor' });
  const send = (bar) => ask('POST', `/api/in/${secret}`, { body: `pressure=${bar}`, type: 'text/plain' });
  assert.equal((await send(6.5)).status, 200);
  await owner('POST', `/api/links/${link.id}/fields`, { add: [{ name: 'pressure', label: 'Pressure', unit: 'bar', min: 0, max: 16 }] });
  assert.equal((await send(7.25)).status, 200);
  const reading = async () => (await owner('GET', `/api/projects/${project.id}`)).project.values.pressure?.v;
  assert.equal(await reading(), 7.25);
  ok('the owner signs up, and a reading sent to a secret address is on the dashboard');

  const visitors = (await owner('GET', '/api/security')).sessions.map((e) => e.ip).filter(Boolean);
  const inside = compose('exec', '-T', 'caddy', 'hostname', '-i').trim().split(/\s+/);
  assert.ok(visitors.length && !visitors.some((ip) => inside.includes(ip)), `the hub takes Caddy for the visitor: ${visitors[0]}`);
  ok('the hub sees who is visiting, not Caddy');

  const zip = await ask('GET', '/api/hardware.zip', { headers: { Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') } });
  assert.ok(zip.status === 200 && zip.data.subarray(0, 2).toString() === 'PK');
  ok('the programs for the equipment can be downloaded');

  compose('stop', 'hub');
  assert.ok((await send(8)).status >= 500);
  const log = compose('logs', '--no-color');
  assert.ok(!log.includes(secret) && !log.includes(password), 'a secret is in the log');
  assert.match(log, /"level":"error"|ERROR/, 'Caddy logged no error, so this proves nothing');
  ok('no secret address is in the log, even while the hub is down');

  compose('up', '--detach', '--force-recreate', '--wait');
  await ready();
  assert.equal((await owner('GET', `/api/projects/${project.id}`)).project.name, 'Workshop');
  assert.equal((await send(9)).status, 200);
  assert.equal(await reading(), 9);
  assert.equal(compose('exec', '-T', 'hub', 'id', '-u').trim(), '1000');
  ok('new containers keep the data, the sign-in and the address of the equipment');
} catch (e) {
  console.log(`FAIL  ${step}\n${e.stack}\n${e.stderr || ''}`);
  process.exitCode = 1;
} finally {
  compose('down', '--volumes', '--rmi', 'local');
  fs.rmSync(path.join(deploy, '.env'), { force: true });
}
