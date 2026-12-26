// SPDX-License-Identifier: AGPL-3.0-or-later
// The hub's second address, for a phone or a Raspberry Pi in the same house: closed until the owner opens it, encrypted,
// and with every check that a public hub has. Here the network is this computer's own 127.0.0.0.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { authority, newKey } from '../server/certificate.js';
import { Browser, DAY, Hub, NodeClient, PASSWORD, atEnd, cleanEnv, removeDir, tempDir } from './support/hub.js';

const NETWORK = '127.0.0.0/8', NAME = 'workshop.local';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);

/** A claimed hub in a pretend network. `move` puts its computer into another one. */
async function start(t, lan = '127.0.0.1/8', env = {}) {
  const dir = tempDir(), file = path.join(dir, 'networks.json');
  atEnd(t, () => removeDir(dir));
  const move = (cidr, device = 'lan') => fs.writeFileSync(file, JSON.stringify(cidr ? { [device]: cidr } : {}));
  move(lan);
  const { hub, owner } = await Hub.claimed(t, { TEST_NETWORKS: file, NODE_OPTIONS: `--import ${pathToFileURL(path.join(import.meta.dirname, 'support/network.js')).href}`, ...env });
  return { hub, owner, move, dir };
}
async function opened(owner, body = {}) {
  await owner.stepUp();
  const r = await owner.call('POST', '/api/home/open', { network: NETWORK, device: 'lan', ...body });
  assert.equal(r.status, 200, r.text);
  return { ...r.data, ca: (await owner.call('GET', '/api/home/certificate')).text };
}
/** Another device: it knows the address and the authority's certificate, and nothing else. */
function device(home, { at = '127.0.0.1', origin = home.origin, from, onSent = () => {} } = {}) {
  const url = new URL(origin);
  return {
    origin,
    request: (method, where, { headers = {}, body, signal } = {}) => new Promise((resolve, reject) => {
      const req = https.request({ host: at, port: url.port, localAddress: from, servername: net.isIP(url.hostname) ? '' : url.hostname, ca: home.ca, method, path: where, agent: false, signal, headers: { Host: url.host, ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }), ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('error', reject);
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, text, data });
        });
      });
      req.on('error', reject);
      req.on('finish', onSent); // all of it has left
      req.end(body);
    }),
  };
}
/** Sign a new device in the whole way: its password and code, and the approval from the hub's computer. */
async function signedIn(hub, owner, home, more) {
  const phone = new Browser(device(home, more));
  const first = await phone.signIn(await hub.code(), { deviceName: 'Phone' });
  assert.equal(first.data.status, 'device_pending', first.text);
  const waiting = (await owner.call('GET', '/api/security')).data.devices.find((d) => d.name === 'Phone' && d.status === 'pending');
  await owner.stepUp();
  assert.equal((await owner.call('POST', `/api/devices/${waiting.id}/approve`, { code: first.data.approvalCode })).status, 200);
  assert.equal((await phone.call('POST', '/api/auth/continue', {})).status, 200);
  assert.equal((await phone.refresh()).authenticated, true);
  return phone;
}
const listens = (port, at = '127.0.0.1') => new Promise((resolve) => {
  const s = net.connect(port, at, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});

test('closed until the owner opens it with a code, then a phone signs in like any new device', async (t) => {
  const { hub, owner } = await start(t);
  const before = (await owner.call('GET', '/api/home')).data;
  assert.deepEqual([before.possible, before.on, before.works, before.networks.map((n) => n.network)], [true, false, false, [NETWORK]]);
  assert.equal(fs.existsSync(path.join(hub.dataDir, 'home-network.json')), false);
  await hub.advance(11 * 60_000);
  assert.equal((await owner.call('POST', '/api/home/open', { network: NETWORK, device: 'lan' })).data.error, 'step_up_required');
  assert.equal((await new Browser(hub).call('GET', '/api/home')).status, 401);
  await owner.stepUp();
  assert.equal((await owner.call('POST', '/api/home/open', { network: '10.0.0.0/8', device: 'lan' })).status, 409, 'only a network it is in');

  const home = await opened(owner);
  assert.match(home.origin, /^https:\/\/workshop\.local:\d+$/);
  assert.equal(home.plain, `https://127.0.0.1:${new URL(home.origin).port}`);
  const phone = await signedIn(hub, owner, home);
  for (const [name, value] of Object.entries(phone.jar)) assert.match(name, /^__Host-eg_/, value);
  const again = await phone.signIn(await hub.code());
  for (const c of again.headers['set-cookie']) assert.match(c, /; HttpOnly; SameSite=Strict;.*; Secure$/);
  assert.equal(again.headers['strict-transport-security'], undefined, 'other programs under this name may have no HTTPS');
  assert.equal(home.reached, false, 'the computer itself does not count');
  // The hub's own address is as it was.
  assert.equal((await owner.refresh()).home, home.origin);
  assert.ok(Object.keys(owner.jar).every((name) => /^eg_/.test(name)));
  assert.match((await owner.call('GET', '/api/security')).data.audit.map((a) => a.event ?? a.action).join(), /home_opened/);
  // By number it is another place for a browser, with the same certificate.
  assert.equal((await device(home, { origin: home.plain }).request('GET', '/')).status, 200);
});

test('what stays at the hub’s own address, and who is refused', async (t) => {
  const { hub, owner } = await start(t);
  const home = await opened(owner), d = device(home), host = new URL(home.origin).host, port = new URL(home.origin).port;
  for (const [method, url] of [['POST', '/api/setup/begin'], ['POST', '/api/setup/complete'], ['POST', '/mcp'], ['GET', '/mcp'], ['POST', '/oauth/token'], ['POST', '/oauth/register'], ['GET', '/oauth/authorize'],
    ['GET', '/.well-known/oauth-authorization-server'], ['GET', '/.well-known/oauth-protected-resource/mcp'], ['POST', '/api/in/abc'], ['GET', '/api/in/abc'], ['GET', '/api/online/here/abc']]) {
    assert.equal((await d.request(method, url, { headers: { 'Content-Type': 'application/json', Origin: home.origin, 'X-EG-Request': 'fetch' }, body: method === 'POST' ? '{}' : undefined })).status, 404, `${method} ${url}`);
  }
  assert.equal((await d.request('GET', '/api/health')).status, 200);
  for (const Host of [`localhost:${hub.port}`, `localhost:${port}`, `evil.example:${port}`, NAME, `${NAME}:${hub.port}`]) assert.equal((await d.request('GET', '/', { headers: { Host } })).status, 421, Host);
  assert.equal((await hub.request('GET', '/', { headers: { Host: host } })).status, 421, 'the other way round too');
  const phone = await signedIn(hub, owner, home);
  for (const Origin of [hub.origin, home.plain.replace('127.0.0.1', '127.0.0.2'), 'http://workshop.local', `https://${NAME}`, 'null', undefined]) assert.equal((await phone.call('POST', '/api/projects', { name: 'x' }, { Origin })).status, 403, Origin);
  assert.equal((await phone.call('POST', '/api/projects', { name: 'x' }, { 'X-EG-CSRF': 'x' })).status, 403);
  assert.equal((await phone.call('POST', '/api/home/open', { network: NETWORK, device: 'lan' })).status, 404, 'opening is for the hub’s computer');
  // Without encryption there is no answer.
  await assert.rejects(new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, headers: { Host: host } }, resolve).on('error', reject)));
  // Nobody can pretend to be somebody else, and the hub's limit for attempts counts here too.
  const thief = new Browser(d), said = [];
  for (let i = 0; i < 40; i++) said.push((await thief.call('POST', '/api/auth/login', { username: 'operator', password: 'wrong wrong wrong', code: '000000' }, { 'X-Forwarded-For': `203.0.113.${i}` })).status);
  assert.ok(said.includes(429), said.join());
});

test('closing is one press, ends open connections, and also works from the phone', async (t) => {
  const { hub, owner } = await start(t);
  const { id } = await owner.project();
  let home = await opened(owner), phone = await signedIn(hub, owner, home);
  const { port } = new URL(home.origin);
  const stream = https.get({ host: '127.0.0.1', port, servername: NAME, ca: home.ca, path: `/api/projects/${id}/stream`, headers: { Host: `${NAME}:${port}`, Cookie: phone.cookie } });
  const ended = new Promise((resolve) => stream.on('response', (res) => { assert.equal(res.statusCode, 200); res.on('error', () => {}).on('close', resolve).resume(); }).on('error', resolve));
  const silent = net.connect(port, '127.0.0.1'), cut = new Promise((resolve) => silent.on('close', resolve).on('error', () => {}));
  await wait(300);
  await hub.advance(11 * 60_000); // no code is asked for
  assert.equal((await owner.call('POST', '/api/home/close', {})).data.on, false);
  await Promise.all([ended, cut]);
  assert.equal(await listens(port), false);
  assert.equal((await owner.refresh()).home, null);
  await hub.restart();
  assert.equal(await listens(port), false, 'also after a restart');

  const authority = home.ca;
  home = await opened(owner);
  assert.equal(home.ca, authority, 'the phone need not learn a new certificate');
  phone = await signedIn(hub, owner, home);
  const last = await phone.call('POST', '/api/home/close', {});
  assert.deepEqual([last.status, last.data.on], [200, false], 'the phone gets its answer');
  assert.equal(await listens(port), false);
  assert.notEqual((await opened(owner, { anew: true })).ca, authority);

  net.connect(port, '127.0.0.1').on('error', () => {}); // somebody who says nothing does not hold up a stop
  await wait(200);
  const from = Date.now();
  assert.equal(await hub.stopCleanly(), 0);
  assert.ok(Date.now() - from < 4000, `${Date.now() - from} ms`);
});

test('a close that cannot be written down is one all the same, or the owner is told', async (t) => {
  const { hub, owner } = await start(t);
  const file = path.join(hub.dataDir, 'home-network.json'), { port } = new URL((await opened(owner)).origin);
  fs.mkdirSync(path.join(`${file}.new`, 'x'), { recursive: true }); // stands in for a disk that takes nothing more
  assert.equal((await owner.call('POST', '/api/home/close', {})).status, 200);
  assert.equal(fs.existsSync(file), false, 'so it stays closed after a restart');
  fs.rmSync(`${file}.new`, { recursive: true });
  await opened(owner);
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'x'), { recursive: true });
  const r = await owner.call('POST', '/api/home/close', {});
  assert.deepEqual([r.status, r.data.error], [500, 'not_saved']);
  assert.match(r.data.message, /closed now.*opens again/s);
  assert.equal(await listens(port), false);
  assert.equal((await owner.call('GET', '/api/security')).data.audit.filter((a) => (a.event ?? a.action) === 'home_closed').length, 2);
});

test('it comes back after a restart, follows the network, and nobody has to install anything again', async (t) => {
  const { hub, owner, move } = await start(t);
  const home = await opened(owner), { port } = new URL(home.origin);
  const phone = await signedIn(hub, owner, home);
  await hub.restart();
  assert.equal((await phone.refresh()).authenticated, true);
  move(null); // the Wi-Fi is off, or this is another one
  await hub.live(1);
  assert.equal(await listens(port), false);
  const away = (await owner.call('GET', '/api/home')).data;
  assert.deepEqual([away.on, away.works], [true, false]);
  move('127.9.0.1/16');
  await hub.live(1);
  assert.equal((await owner.call('GET', '/api/home')).data.works, false, 'closed in any other network');
  move('127.0.0.1/8', 'tun0'); // a VPN with the same numbers
  await hub.live(1);
  assert.equal((await owner.call('GET', '/api/home')).data.works, false);
  assert.equal(await listens(port), false);
  if (process.platform !== 'darwin') { // there is no other address on a Mac
    move('127.0.0.2/8'); // a new address from the router
    await hub.live(1);
    await wait(200);
    assert.equal(await listens(port), false);
    assert.equal((await phone.hub.request('GET', '/').catch((e) => e.code)), 'ECONNREFUSED');
    const there = new Browser(device(home, { at: '127.0.0.2' }));
    there.jar = phone.jar;
    assert.equal((await there.refresh()).authenticated, true, 'the name, the certificate and the sign-in stay');
    assert.equal((await owner.call('GET', '/api/home')).data.plain, `https://127.0.0.2:${port}`);
  }
  // Years later the next certificate takes over by itself.
  move('127.0.0.1/8');
  await hub.live(1);
  await wait(200);
  const ends = () => new Promise((resolve, reject) => { const req = https.get({ host: '127.0.0.1', port, ca: home.ca, servername: NAME, rejectUnauthorized: false, agent: false, headers: { Host: `${NAME}:${port}` } }, (res) => { resolve(Date.parse(res.socket.getPeerCertificate().valid_to)); res.resume(); }).on('error', reject); });
  const first = await ends();
  assert.ok(first - Date.now() < 825 * DAY && first - Date.now() > 790 * DAY);
  await hub.advance(780 * DAY);
  await hub.live(1);
  await wait(200);
  assert.equal(await ends() - first, 730 * DAY);
});

test('its key stays where it is, and other data or another computer starts closed', async (t) => {
  const { hub, owner } = await start(t);
  const home = await opened(owner), file = path.join(hub.dataDir, 'home-network.json'), { port } = new URL(home.origin);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /PRIVATE/, 'sealed with the master key');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(home.ca, /PRIVATE/);
  assert.doesNotMatch(hub.log + JSON.stringify((await owner.call('GET', '/api/home')).data), /PRIVATE|"key"/);
  assert.doesNotMatch(fs.readFileSync(path.join(import.meta.dirname, '../server/backup.js'), 'utf8'), /home-network/, 'it is in no backup, and a restore does not touch it');

  await hub.restart(() => fs.writeFileSync(file, text.replace(/"key": "[^"]{8}/, '"key": "AAAAAAAA')));
  assert.equal(await listens(port), false, 'a key that cannot be opened');
  assert.match(hub.log, /stays closed/);
  for (const damaged of ['', '{}', 'null', '{"on":true}', text.replace('"certs"', '"other"'), text.replace(/"cert": "[^"]{60}/g, '"cert": "x')]) {
    await hub.restart(() => fs.writeFileSync(file, damaged)); // the hub itself starts, whatever is in there
    assert.equal(await listens(port), false, damaged.slice(0, 40));
  }
  assert.notEqual((await opened(owner)).ca, home.ca);

  // The file next to a hub that nobody has set up yet: whoever claims it has not opened anything.
  const other = await Hub.start(t, hub.env);
  await other.restart(() => { for (const f of ['home-network.json', 'master.key']) fs.copyFileSync(path.join(hub.dataDir, f), path.join(other.dataDir, f)); });
  assert.equal(JSON.parse(fs.readFileSync(path.join(other.dataDir, 'home-network.json'), 'utf8')).on, false);
});

test('outsiders and a flood from one device are dropped before the hub does any work', { skip: process.platform === 'darwin' && 'a Mac has only one such address' }, async (t) => {
  const { owner } = await start(t, '127.0.0.1/29');
  const home = await opened(owner, { network: '127.0.0.0/29' }), { port } = new URL(home.origin);
  await assert.rejects(device(home, { from: '127.0.0.9' }).request('GET', '/'));
  assert.equal((await device(home, { from: '127.0.0.3' }).request('GET', '/')).status, 200);
  assert.equal((await owner.call('GET', '/api/home')).data.reached, true);
  const all = Array.from({ length: 60 }, () => net.connect({ port, host: '127.0.0.1', localAddress: '127.0.0.3' }).on('error', () => {}));
  atEnd(t, () => all.forEach((s) => s.destroy()));
  await wait(500);
  assert.equal(all.filter((s) => s.destroyed || s.readableEnded).length, 20);
  assert.equal((await device(home, { from: '127.0.0.4' }).request('GET', '/')).status, 200, 'others still get in');
});

/** An open connection of a device, on which nothing is read until somebody asks for it. */
const line = (t, home, from) => new Promise((resolve, reject) => {
  const url = new URL(home.origin);
  const s = tls.connect({ port: url.port, host: '127.0.0.1', localAddress: from, servername: NAME, ca: home.ca }, () => resolve(Object.assign(s, { ask: (n, where = '/') => s.write(`GET ${where} HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`.repeat(n)) })));
  s.on('error', reject);
  atEnd(t, () => s.destroy());
});
const ends = (s, ms = 3000) => new Promise((resolve) => { s.on('close', () => resolve(true)).on('error', () => {}); setTimeout(() => resolve(false), ms).unref(); });

test('strangers in the network cannot use up what the owner needs', { skip: process.platform === 'darwin' && 'a Mac has only one such address' }, async (t) => {
  const { hub, owner } = await start(t);
  const home = await opened(owner), model = '/models/ndm-v3-light.bin';
  const phone = await signedIn(hub, owner, home, { from: '127.0.0.3' });
  // Large files are for the owner's devices.
  assert.equal((await device(home).request('GET', model)).status, 403);
  assert.equal((await phone.hub.request('GET', model, { headers: { Cookie: phone.cookie } })).status, 200);
  // Somebody who asks and reads no answer loses the connection.
  const greedy = await line(t, home, '127.0.0.5');
  greedy.ask(50, '/js/views/project.js');
  assert.equal(await ends(greedy.resume()), true);
  // Nor does anything get past the count: what Node would answer by itself, and bodies without an end.
  for (const [i, request] of ['GET / HTTP/1.1\r\nHost: HOST\r\nExpect: x', 'POST / HTTP/1.1\r\nHost: HOST\r\nTransfer-Encoding: chunked', 'POST / HTTP/1.1\r\nHost: HOST\r\nContent-Length: 65537', 'POST / HTTP/1.1\r\nHost: HOST\r\nContent-Length: 65536'].entries()) {
    const s = await line(t, home, `127.0.0.${20 + i}`);
    s.resume().write(`${request.replace('HOST', new URL(home.origin).host)}\r\n\r\n`);
    assert.equal(await ends(s, 2000), true, request);
  }
  const unnamed = await line(t, home, '127.0.0.24'), told = new Promise((resolve) => unnamed.once('data', (d) => resolve(String(d))));
  unnamed.write('GET / HTTP/1.1\r\n\r\n');
  assert.match(await told, /^HTTP\/1\.1 421 /, 'the hub itself says no');
  // All connections of the phone's address are taken, as by a page that is open on it. The phone still gets in.
  const all = await Promise.all(Array.from({ length: 40 }, () => line(t, home, '127.0.0.3')));
  assert.equal((await phone.refresh()).authenticated, true);
  all.forEach((s) => s.destroy());
  // A flood of requests from one device ends there, and only there.
  const url = new URL(home.origin), agent = new https.Agent({ keepAlive: true, maxSockets: 10 });
  atEnd(t, () => agent.destroy());
  const ask = () => new Promise((resolve) => https.get({ host: '127.0.0.1', port: url.port, localAddress: '127.0.0.6', servername: NAME, ca: home.ca, agent, path: '/robots.txt', headers: { Host: url.host } }, (res) => res.on('end', () => resolve(res.statusCode)).resume()).on('error', () => resolve('cut')));
  const got = (await Promise.all(Array.from({ length: 1300 }, ask))).filter((x) => x === 'cut').length;
  assert.ok(got >= 90, `${got} cut`);
  assert.equal(await ask(), 'cut');
  assert.equal((await phone.refresh()).authenticated, true);
  assert.equal((await device(home, { from: '127.0.0.7' }).request('GET', '/')).status, 200);
  // Wrong codes for pairing are counted for each address there, and close no code that the owner is using.
  const { id } = await owner.project(), { code } = (await owner.call('POST', `/api/projects/${id}/pairing`)).data;
  const pair = (from, guess) => device(home, { from }).request('POST', '/api/node/v1/pair', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: guess, name: 'Cellar' }) });
  const said = [];
  for (let i = 0; i < 130; i++) said.push((await pair(`127.0.1.${1 + (i % 13)}`, 'AAAA-BBBB-CCCC')).status);
  assert.deepEqual([...new Set(said)], [403]);
  assert.equal((await pair('127.0.1.1', code)).status, 429);
  assert.equal((await pair('127.0.0.8', code)).status, 200);
});

test('an approved phone and a controller still get in when strangers have used up what they share', { skip: process.platform === 'darwin' && 'a Mac has only one such address' }, async (t) => {
  const { hub, owner } = await start(t);
  const home = await opened(owner), { port } = new URL(home.origin);
  const phone = await signedIn(hub, owner, home, { from: '127.0.0.3' });
  const { id } = await owner.project(), controller = await NodeClient.add(device(home, { from: '127.0.0.4' }), owner, id);
  controller.hub.now = () => hub.now();
  await hub.restart();
  assert.equal((await controller.sync({ values: {} })).status, 200);
  const forged = new NodeClient(Object.assign(device(home, { from: '127.0.0.8' }), { now: () => hub.now() }), { node: { id: controller.id }, key: 'x' });
  assert.equal((await forged.sync({ values: {} })).status, 401);
  const knock = (from) => new Promise((resolve) => { const s = net.connect({ port, host: '127.0.0.1', localAddress: from }, () => s.end()).on('error', () => {}).on('close', resolve).resume(); }); // the hub hangs up
  // Some may be gone before the hub looks at them and are not counted. So this goes on until no stranger gets in, nor anybody
  // who only says to be the controller.
  let refused = false;
  for (let round = 0; round < 12 && !refused; round++) {
    for (let i = 0; i < 1000; i += 100) await Promise.all(Array.from({ length: 100 }, (_, k) => knock(`127.0.2.${1 + ((i + k) % 40)}`)));
    refused = await forged.sync({ values: {} }).then(() => false, () => true);
  }
  assert.equal(refused, true, 'no stranger gets in for a while');
  assert.equal((await phone.refresh()).authenticated, true);
  assert.equal((await controller.sync({ values: {} })).status, 200);
});

test('signing in during a flood of wrong passwords: who waits gets an answer, and who has left is passed over', { skip: process.platform === 'darwin' && 'a Mac has only one such address' }, async (t) => {
  const { hub, owner } = await start(t, undefined, { EG_SCRYPT_N: '131072' }); // each check takes as long as in real use
  const home = await opened(owner);
  const attempt = (from, body, signal) => device(home, { from }).request('POST', '/api/auth/login', { signal, headers: { Origin: home.origin, 'X-EG-Request': 'fetch', 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'operator', password: 'wrong wrong wrong', code: '000000', ...body }) })
    .then((r) => r.status, () => 'cut');
  const flood = (n, net, signal) => Array.from({ length: n }, (_, i) => attempt(`127.0.${net}.${1 + (i % 12)}`, {}, signal));
  const failed = async () => (await owner.call('GET', '/api/security')).data.audit.filter((a) => (a.event ?? a.action) === 'login_failed').length;

  const leave = new AbortController(), [code] = hub.recovery, gone = flood(20, 3, leave.signal);
  await wait(500);
  gone.push(attempt('127.0.4.1', { password: PASSWORD, code }, leave.signal));
  await wait(500);
  leave.abort();
  assert.equal((await Promise.all(gone)).at(-1), 'cut');
  const phone = new Browser(device(home, { from: '127.0.4.2' })), r = await phone.signIn(code);
  assert.deepEqual([r.status, r.data.status], [200, 'ok'], 'the recovery code was not used up');
  assert.ok(await failed() < 20, 'nobody checked the passwords of those who had left');

  // Longer than a stranger's connection may be silent, and than a code from the app counts.
  const waiting = flood(60, 5);
  await wait(500);
  const sent = Promise.withResolvers(), signingIn = new Browser(device(home, { from: '127.0.6.1', onSent: sent.resolve })).signIn(await hub.code());
  await Promise.race([sent.promise, signingIn]);
  for (let i = 0; i < 2; i++) await owner.call('GET', '/api/security'); // answered after what had left before it, so the code has arrived
  await hub.advance(2 * 60_000);
  const other = await signingIn;
  assert.deepEqual([other.status, other.data.status], [200, 'device_pending'], other.text);
  assert.deepEqual([...new Set(await Promise.all(waiting))], [401]);
});

test('a hub with a public address, or in a container, has no second one', async (t) => {
  for (const env of [{ EG_ORIGIN: 'https://hub.example.org', EG_TRUST_PROXY: '1' }, { EG_HOST: '0.0.0.0' }]) {
    const { owner } = await Hub.claimed(t, env);
    assert.equal((await owner.call('GET', '/api/home')).data.possible, false);
    await owner.stepUp();
    assert.equal((await owner.call('POST', '/api/home/open', { network: NETWORK, device: 'lan' })).status, 409);
  }
});

test('the program for a Raspberry Pi knows the hub by the download alone', { skip: !python && 'needs Python 3.8+' }, async (t) => {
  const { hub, owner, dir } = await start(t);
  const home = await opened(owner), { id } = await owner.project();
  const get = async (name) => {
    fs.writeFileSync(path.join(dir, `${name}.zip`), Buffer.from(await (await fetch(`${hub.origin}/api/hardware.zip`, { headers: { Cookie: owner.cookie } })).arrayBuffer()));
    assert.equal(spawnSync(python, ['-m', 'zipfile', '-e', path.join(dir, `${name}.zip`), path.join(dir, name)]).status, 0);
    return path.join(dir, name, 'enriched-gravity', 'hardware');
  };
  const { code } = (await owner.call('POST', `/api/projects/${id}/pairing`)).data;
  const pair = (from, url) => spawnSync(python, ['-c', 'import sys; sys.path.insert(0, sys.argv[1]); import home; print(home.pair(sys.argv[2], sys.argv[3], "Cellar"))', from, url, code], { encoding: 'utf8', env: cleanEnv({ PYTHONDONTWRITEBYTECODE: '1' }) });
  const good = await get('open');
  await owner.call('POST', '/api/home/close', {});
  const without = await get('closed');
  assert.equal(fs.existsSync(path.join(without, 'hub-certificate.pem')), false);
  await opened(owner);
  assert.match(pair(without, home.plain).stderr, /download the program again/, 'the computer itself does not trust it');
  const r = pair(good, home.plain);
  assert.match(r.stdout, /EG_NODE_KEY=/, r.stderr);
  assert.match(r.stdout, new RegExp(`EG_URL=${home.plain}`));
  fs.writeFileSync(path.join(good, 'hub-certificate.pem'), 'cut off');
  assert.match(pair(good, home.plain).stderr, /hub-certificate\.pem is damaged\. Download/);
});

test('the program takes no other website for the hub, even if somebody had the authority’s key', { skip: !python && 'needs Python 3.8+' }, async (t) => {
  const dir = tempDir(), now = Date.now(), key = newKey();
  const ca = authority({ title: 'Enriched Gravity', name: NAME, first: '127.0.0.0', mask: '255.255.255.0', from: now - DAY, to: now + 9 * DAY });
  const cert = (names, addresses) => ({ key: key.privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: ca.sign({ names, addresses, key, from: now - DAY, to: now + DAY }) });
  const site = https.createServer({ ...cert([NAME], []), SNICallback: (name, done) => done(null, tls.createSecureContext(cert([name], []))) }, (_req, res) => res.end('{}'));
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  atEnd(t, () => { site.closeAllConnections(); site.close(); removeDir(dir); });
  fs.copyFileSync(path.join(import.meta.dirname, '../hardware/eg_node.py'), path.join(dir, 'eg_node.py'));
  fs.writeFileSync(path.join(dir, 'hub-certificate.pem'), ca.cert);
  const code = `import socket, sys; sys.path.insert(0, sys.argv[1]); import eg_node
tls = eg_node.Node("https://" + sys.argv[3], "-", "-").tls
tls.wrap_socket(socket.create_connection(("127.0.0.1", int(sys.argv[2]))), server_hostname=sys.argv[3]); print("trusted")`;
  const ask = (name) => new Promise((resolve) => execFile(python, ['-c', code, dir, String(site.address().port), name], { env: cleanEnv({ PYTHONDONTWRITEBYTECODE: '1' }) }, (_e, out, err) => resolve(out + err)));
  assert.match(await ask(NAME), /trusted/);
  assert.match(await ask('www.example.org'), /CERTIFICATE_VERIFY_FAILED/);
});

const openssl = !spawnSync('openssl', ['version']).error;
test('the authority counts for this hub and nothing else', { skip: !openssl && 'needs openssl' }, (t) => {
  const dir = tempDir(), now = Date.now(), key = newKey();
  atEnd(t, () => removeDir(dir));
  const ca = authority({ title: 'Enriched Gravity', name: NAME, first: '192.168.7.0', mask: '255.255.255.0', from: now - DAY, to: now + 9 * DAY });
  const put = (name, text) => (fs.writeFileSync(path.join(dir, name), text), path.join(dir, name)), authorityFile = put('ca.pem', ca.cert);
  const verdict = (names, addresses) => {
    const file = put('one.pem', ca.sign({ names, addresses, key, from: now - DAY, to: now + DAY }));
    return spawnSync('openssl', ['verify', '-x509_strict', '-purpose', 'sslserver', '-CAfile', authorityFile, file], { encoding: 'utf8' });
  };
  assert.equal(verdict([NAME], ['192.168.7.20']).status, 0, verdict([NAME], ['192.168.7.20']).stderr);
  for (const [names, addresses] of [[['www.example.org'], []], [['example.local'], []], [[NAME, 'example.org'], []], [[], ['192.168.8.20']], [[], ['8.8.8.8']]]) {
    assert.match(verdict(names, addresses).stderr + verdict(names, addresses).stdout, /permitted subtree violation/, `${names} ${addresses}`);
  }
  assert.match(spawnSync('openssl', ['x509', '-in', authorityFile, '-noout', '-text'], { encoding: 'utf8' }).stdout, /Name Constraints: critical/);
});
