// SPDX-License-Identifier: AGPL-3.0-or-later
// For the tests of messages outside the app: a hub, and a pretend server that takes its messages.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hub, MINUTE, SECOND, removeDir, tempDir } from './hub.js';

export const HOME = '192.168.7.20', WEB = '93.184.215.14', DB = 'enriched-gravity.db';
export const PLAIN = { detail: 0, named: true, over: false, quiet: false, remind: 0 };
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const noOpenssl = spawnSync('openssl', ['version']).status === 0 ? false : 'openssl is needed to make a certificate';
/** For setUp(): the server speaks HTTPS as push.example.org, and the hub trusts its certificate. */
export function certificate(t) {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const [key, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(dir, f));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=push.example.org', '-addext', 'subjectAltName=DNS:push.example.org,DNS:push.home', '-keyout', key, '-out', cert], { env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
  assert.equal(made.status, 0, String(made.stderr));
  return { tls: { key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, env: { NODE_EXTRA_CA_CERTS: cert } };
}

/** A hub, and a server at `push.home` that keeps what it gets. `answer(req, res)` can be replaced. */
export async function setUp(t, { tls = null, names = {}, env = {} } = {}) {
  const dir = tempDir(), file = path.join(dir, 'net.json');
  t.after(() => removeDir(dir));
  const got = [], s = { got, answer: (req, res) => res.end('ok') };
  const take = (req, res) => {
    let text = '';
    req.on('data', (c) => (text += c)).on('end', () => {
      got.push({ path: req.url, headers: req.headers, body: JSON.parse(text) });
      s.answer(req, res);
    });
  };
  const server = tls ? https.createServer(tls, take) : http.createServer(take), open = new Set();
  server.on('connection', (c) => open.add(c.on('error', () => {})));
  server.on('tlsClientError', () => {});
  t.after(() => { for (const c of open) c.destroy(); server.close(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  s.port = server.address().port;
  s.net = (names, there = [HOME, WEB], more = {}) => fs.writeFileSync(file, JSON.stringify({ names, there, ...more }));
  s.names = { 'push.home': [HOME], 'push.example.org': [WEB], ...names };
  s.net(s.names);
  s.tried = () => (fs.existsSync(`${file}.log`) ? fs.readFileSync(`${file}.log`, 'utf8').trim().split('\n') : []);
  s.forget = () => fs.rmSync(`${file}.log`, { force: true });
  Object.assign(s, await Hub.claimed(t, { TEST_NET: file, NODE_OPTIONS: `--import ${pathToFileURL(path.join(import.meta.dirname, 'pretend-net.js')).href}`, ...env }));
  await s.owner.stepUp();
  s.add = (more = {}) => s.owner.call('POST', '/api/notify', { type: 'webhook', address: `http://push.home:${s.port}/hook?key=geheim`, lan: [HOME], ...PLAIN, ...more });
  s.on = async (more) => {
    const r = await s.add(more);
    assert.equal(r.status, 200, r.text);
    assert.equal((await s.owner.call('POST', `/api/notify/${r.data.destination.id}/on`)).status, 200);
    return r.data;
  };
  s.list = async () => (await s.owner.call('GET', '/api/notify')).data.destinations;
  /** A project with real hardware, so that its alerts count. */
  s.real = async (name) => {
    const p = await s.owner.project({ name });
    assert.equal((await s.owner.call('PATCH', `/api/projects/${p.id}`, { sim: false })).status, 200);
    return p.id;
  };
  s.alerts = async () => (await s.owner.call('GET', '/api/alerts')).data.open;
  s.press = async (id) => {
    assert.equal((await s.owner.call('POST', `/api/projects/${id}/stop`)).status, 200);
    await s.hub.live(2);
    return (await s.alerts()).find((a) => a.kind === 'stop' && a.project === id);
  };
  s.release = async (id) => {
    await s.owner.stepUp();
    assert.equal((await s.owner.call('POST', `/api/projects/${id}/stop/release`)).status, 200);
    await s.hub.live(2);
  };
  /** Let time pass, a stretch at a time, with a moment for messages after each. */
  s.pass = async (ms, step = MINUTE) => {
    for (let left = ms; left > 0; left -= step) {
      await s.hub.advance(Math.min(step, left) - SECOND);
      await s.hub.live(1);
      await wait(60);
    }
  };
  s.until = async (n) => {
    for (let i = 0; i < 100 && got.length < n; i++) await wait(50);
    assert.equal(got.length, n, JSON.stringify(got.map((x) => x.body)));
  };
  return s;
}
