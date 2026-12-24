// SPDX-License-Identifier: AGPL-3.0-or-later
// Messages outside the app: what is in them, when they go, and where the hub refuses to send them. Every server here is
// a pretend one on this computer (see support/pretend-net.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { message } from '../public/js/alert-words.js';
import { reachOf } from '../server/address.js';
import { confirmRestore, createBackup, prepareRestore } from '../server/backup.js';
import { HOUR, Hub, MINUTE, SECOND, removeDir, tempDir } from './support/hub.js';

const HOME = '192.168.7.20', WEB = '93.184.215.14', DB = 'enriched-gravity.db';
const PLAIN = { detail: 0, named: true, over: false, remind: 0 };
const noOpenssl = spawnSync('openssl', ['version']).status === 0 ? false : 'openssl is needed to make a certificate';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A hub, and a server at `push.home` that keeps what it gets. `answer(req, res)` can be replaced. */
async function setUp(t, { tls = null, names = {}, env = {} } = {}) {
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
  s.net = (names, there = [HOME, WEB]) => fs.writeFileSync(file, JSON.stringify({ names, there }));
  s.names = { 'push.home': [HOME], 'push.example.org': [WEB], ...names };
  s.net(s.names);
  s.tried = () => (fs.existsSync(`${file}.log`) ? fs.readFileSync(`${file}.log`, 'utf8').trim().split('\n') : []);
  s.forget = () => fs.rmSync(`${file}.log`, { force: true });
  Object.assign(s, await Hub.claimed(t, { TEST_NET: file, NODE_OPTIONS: `--import ${pathToFileURL(path.join(import.meta.dirname, 'support/pretend-net.js')).href}`, ...env }));
  await s.owner.stepUp();
  s.add = (more = {}) => s.owner.call('POST', '/api/notify', { type: 'webhook', address: `http://push.home:${s.port}/hook?key=geheim`, lan: true, ...PLAIN, ...more });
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

test('a message says no more than the owner chose', () => {
  const a = { kind: 'high', project: 'p', projectName: 'Pump station', label: 'pH', value: 7.24, bound: 6.5, unit: 'pH', simulated: false };
  const text = (o, groups = { due: [a] }) => message(groups, o).text;
  assert.equal(text(), 'Something needs attention in Pump station.');
  assert.equal(text({ named: false }), 'Something needs attention in a project.');
  assert.equal(text({ detail: 1 }), 'Something needs attention in Pump station.\n- Pump station: pH is too high.');
  assert.match(text({ detail: 2 }), /too high\. Reached 7\.24 pH; the limit is 6\.5 pH\.$/);
  assert.doesNotMatch(text({ detail: 2, named: false }), /Pump/);
  assert.equal(text({}, { due: [a, { ...a, project: 'q', projectName: 'Tank' }], over: [a] }), '2 things need attention in Pump station and Tank.\nAn alert is over in Pump station.');
  assert.equal(text({}, { open: [{ ...a, project: null }] }), 'Something still needs attention on the hub.');
  const many = text({ detail: 2 }, { due: Array.from({ length: 500 }, (_, i) => ({ ...a, project: `${i}`, projectName: '水'.repeat(80), label: '水'.repeat(200) })) });
  assert.ok(Buffer.byteLength(many) < 3500, `${Buffer.byteLength(many)} bytes`);
});

test('which addresses are on the internet, at home, or never used', () => {
  const all = {
    public: ['93.184.215.14', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111'],
    private: ['10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', 'fd12::1'],
    never: ['127.0.0.1', '127.9.9.9', '0.0.0.0', '169.254.169.254', '224.0.0.1', '255.255.255.255', '198.18.0.1', '::1', '::', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '::ffff:127.0.0.1', '::ffff:192.168.1.1', '::7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'fec0::1', 'x', ''],
  };
  for (const [reach, list] of Object.entries(all)) for (const ip of list) assert.equal(reachOf(ip), reach, ip);
});

test('off until the owner sets it up, then one message for each alert, bundled within a minute', async (t) => {
  const s = await setUp(t), [a, b] = [await s.real('Line A'), await s.real('Line B')];
  const { destination } = (await s.add()).data;
  assert.deepEqual([destination.enabled, destination.host, destination.lan, destination.plain], [false, `push.home:${s.port}`, true, true]);
  await s.press(a);
  await s.pass(3 * MINUTE);
  assert.equal(s.got.length, 0, 'nothing before it is switched on');
  assert.equal((await s.owner.call('POST', `/api/notify/${destination.id}/on`)).status, 200);
  await s.pass(3 * MINUTE);
  assert.equal(s.got.length, 0, 'nor about what was open already');

  await s.release(a);
  await s.press(a);
  await s.hub.live(20);
  await wait(100);
  assert.equal(s.got.length, 0, 'waits for others');
  await s.press(b);
  await s.pass(MINUTE);
  await s.until(1);
  assert.deepEqual(s.got[0].body, { app: 'Enriched Gravity', type: 'alert', title: 'Enriched Gravity', text: '2 things need attention in Line A and Line B.' });
  assert.equal(s.got[0].path, '/hook?key=geheim');
  await s.pass(6 * HOUR, 30 * MINUTE);
  assert.equal(s.got.length, 1, 'no reminder unless wanted');
  await s.hub.restart();
  await s.pass(20 * MINUTE);
  await s.hub.cutOff();
  await s.pass(20 * MINUTE);
  assert.equal(s.got.length, 1, 'and nothing twice after a restart');
});

test('acknowledged, snoozed, over, and reminders', async (t) => {
  const s = await setUp(t), [a, b] = [await s.real('Line A'), await s.real('Line B')];
  await s.on({ over: true, remind: 60 });
  const first = await s.press(a);
  await s.owner.call('POST', `/api/alerts/${first.id}/acknowledge`);
  const second = await s.press(b);
  await s.owner.call('POST', `/api/alerts/${second.id}/snooze`, { minutes: 60 });
  await s.pass(10 * MINUTE);
  assert.equal(s.got.length, 0);
  await s.pass(55 * MINUTE, 5 * MINUTE);
  await s.until(1);
  assert.equal(s.got[0].body.text, 'Something needs attention in Line B.', 'the snooze is over');
  await s.pass(65 * MINUTE, 5 * MINUTE);
  await s.until(2);
  assert.deepEqual([s.got[1].body.type, s.got[1].body.text], ['reminder', 'Something still needs attention in Line B.']);
  await s.owner.call('POST', `/api/alerts/${(await s.alerts()).find((x) => x.project === b).id}/acknowledge`);
  await s.pass(3 * HOUR, 30 * MINUTE);
  assert.equal(s.got.length, 2, 'no reminder of an acknowledged one');
  await s.release(b);
  await s.release(a);
  await s.pass(3 * MINUTE);
  await s.until(3);
  assert.deepEqual([s.got[2].body.type, s.got[2].body.text], ['over', 'An alert is over in Line B.'], 'only for one that was sent');
});

test('a simulation sends nothing, and an AI connection or a controller cannot reach any of it', async (t) => {
  const s = await setUp(t), p = await s.owner.project();
  const { destination } = await s.on();
  await s.press(p.id);
  await s.pass(3 * MINUTE);
  assert.equal(s.got.length, 0);
  const { token } = await s.owner.token(['read', 'design', 'control'].slice(0, 1));
  const auth = { Authorization: `Bearer ${token}` };
  for (const [method, url] of [['GET', '/api/notify'], ['POST', '/api/notify'], ['PUT', `/api/notify/${destination.id}`], ['POST', `/api/notify/${destination.id}/test`], ['POST', `/api/notify/${destination.id}/off`], ['DELETE', `/api/notify/${destination.id}`]]) {
    const r = await s.hub.json(method, url, {}, auth);
    assert.ok([401, 403].includes(r.status), `${method} ${url}: ${r.status}`);
  }
  const tools = (await s.hub.mcp(token, 'tools/list')).data.result.tools;
  assert.ok(!/ntfy|webhook|notify/i.test(JSON.stringify(tools)));
});

test('it fails: tried again more and more slowly, an alert in the app, and then it works', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  const { destination } = await s.on();
  s.answer = (req, res) => { res.statusCode = 503; res.end('no'); };
  await s.press(a);
  await s.pass(MINUTE);
  await s.until(1);
  assert.equal((await s.list())[0].last.code, 'refused');
  assert.ok(!(await s.alerts()).some((x) => x.kind === 'notify'), 'not after one');
  await s.pass(2 * MINUTE);
  await s.until(2);
  await s.pass(3 * MINUTE);
  assert.equal(s.got.length, 2);
  await s.pass(3 * MINUTE);
  await s.until(3);
  const shown = (await s.alerts()).find((x) => x.kind === 'notify');
  assert.deepEqual([shown.label, shown.project], [`push.home:${s.port}`, null]);
  await s.pass(26 * MINUTE);
  assert.equal(s.got.length, 3);
  s.answer = (req, res) => res.end();
  await s.pass(6 * MINUTE);
  await s.until(4);
  assert.ok(!(await s.alerts()).some((x) => x.kind === 'notify'));
  await s.pass(3 * HOUR, 30 * MINUTE);
  assert.equal(s.got.length, 4, 'once it arrived, it is done');
  assert.doesNotMatch(s.hub.log, /geheim|\/hook/, 'the log names no secret');
  assert.match(s.hub.log, /could not be sent/);
  assert.equal(destination.failing, false);
});

test('a server that is gone for days: old alerts are given up, new ones are not', async (t) => {
  const s = await setUp(t), [a, b] = [await s.real('Line A'), await s.real('Line B')];
  await s.on();
  s.net(s.names, []);
  await s.press(a);
  await s.pass(20 * HOUR, 30 * MINUTE);
  await s.owner.signIn(await s.hub.code());
  await s.owner.refresh();
  await s.press(b);
  await s.pass(6 * HOUR, 30 * MINUTE);
  assert.equal(s.got.length, 0);
  s.net(s.names);
  await s.pass(65 * MINUTE, 5 * MINUTE);
  await s.until(1);
  assert.equal(s.got[0].body.text, 'Something needs attention in Line B.');
});

test('a flood: twenty messages an hour at most, and the last one says so', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  await s.on();
  for (let i = 0; i < 24; i++) {
    await s.press(a);
    await s.hub.advance(61 * SECOND);
    await s.hub.live(1);
    await wait(100);
    await s.release(a);
  }
  assert.equal(s.got.length, 20);
  assert.match(s.got[19].body.text, /in an hour at the latest/);
  assert.doesNotMatch(s.got[18].body.text, /at the latest/);
  await s.press(a);
  await s.pass(HOUR, 5 * MINUTE);
  await s.until(21);
});

test('slow, endless and redirecting servers', async (t) => {
  const s = await setUp(t, { names: { 'other.home': ['192.168.7.99'] } });
  const { destination } = (await s.add()).data, test = async () => (await s.owner.call('POST', `/api/notify/${destination.id}/test`)).data.destination.last;
  s.answer = (req, res) => { res.writeHead(302, { Location: 'http://192.168.7.99/' }); res.end(); };
  s.forget();
  assert.equal((await test()).code, 'refused');
  assert.deepEqual(s.tried(), ['name push.home', `to ${HOME}`], 'the redirect is not followed');
  let sending = 0;
  s.answer = (req, res) => { const n = setInterval(() => { if (!res.destroyed) { res.write('x'.repeat(1e5)); sending++; } }, 5); res.on('close', () => clearInterval(n)); };
  assert.equal((await test()).code, null, 'the number was all that is needed');
  await wait(200);
  const before = sending;
  await wait(200);
  assert.equal(sending, before, 'the hub hung up');
  s.answer = () => {};
  const start = Date.now();
  const [slow, other] = await Promise.all([test(), wait(300).then(async () => { const at = Date.now(); await s.owner.call('GET', '/api/projects'); return Date.now() - at; })]);
  assert.equal(slow.code, 'unreached');
  assert.ok(Date.now() - start < 13_000 && other < 1000, `${Date.now() - start} ms, others waited ${other} ms`);
  await s.owner.call('POST', `/api/notify/${destination.id}/test`).then(() => (s.answer = (req, res) => res.end()));
  await test();
  const r = await s.owner.call('POST', `/api/notify/${destination.id}/test`);
  assert.equal(r.status, 429, 'five tests a minute');
});

test('addresses that the hub refuses', async (t) => {
  const s = await setUp(t, { names: { 'mixed.example.org': [`${WEB} 127.0.0.1`], 'local.example.org': ['127.0.0.1'], 'meta.example.org': ['169.254.169.254'], 'mapped.example.org': ['::ffff:10.0.0.1'] } });
  const say = async (address, more = {}) => { const r = await s.add({ address, ...more }); return [r.status, r.data.error?.code ?? r.data.error ?? r.data.code]; };
  for (const address of ['', 'x', 'ftp://push.home/', 'file:///etc/passwd', 'http://a:b@push.home/', 'http://push.home/#x', 'http://push.home:25/', 'http://127.0.0.1:9999/', 'http://localhost:9999/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]:9999/', 'http://[::ffff:10.0.0.1]/', 'http://169.254.169.254/', 'http://0.0.0.0:9999/',
    'http://local.example.org/', 'https://mixed.example.org/', 'http://meta.example.org/', 'http://mapped.example.org/', 'http://nowhere.example.org/', 'http://push.example.org/', `http://localhost:${s.hub.port}/`]) {
    const [status, code] = await say(address);
    assert.deepEqual([status, code], [400, 'bad_address'], address);
    await s.hub.advance(MINUTE / 5);
  }
  assert.deepEqual(await say(`http://push.home:${s.port}/`, { lan: false }), [409, 'private_address']);
  assert.equal((await say('https://ntfy.example.org/topic', { type: 'ntfy' }))[0], 400, 'no topic in the address');
  for (const more of [{ detail: 3 }, { detail: '1' }, { named: 1 }, { over: null }, { remind: 1 }, { type: 'mail' }, { token: 'a b' }, { token: 'a\r\nX: y' }, { type: 'ntfy', address: `http://push.home:${s.port}/`, topic: 'a/b' }]) assert.equal((await s.add(more)).status, 400, JSON.stringify(more));
  assert.deepEqual(s.tried().filter((x) => x.startsWith('to ')), [], 'nothing was contacted');
  assert.deepEqual(await s.list(), []);
});

test('a name that leads elsewhere later is not followed there', async (t) => {
  const s = await setUp(t);
  const lan = (await s.add()).data.destination, web = (await s.add({ address: 'https://push.example.org/x', lan: false })).data.destination;
  const test = async (d) => (await s.owner.call('POST', `/api/notify/${d.id}/test`)).data.destination.last.code;
  assert.equal(await test(lan), null);
  s.forget();
  s.net({ 'push.home': ['192.168.7.99'], 'push.example.org': [HOME] }, [HOME, WEB, '192.168.7.99']);
  assert.deepEqual([await test(lan), await test(web)], ['changed', 'private']);
  s.net({ 'push.home': ['127.0.0.1'] });
  assert.equal(await test(lan), 'blocked');
  assert.deepEqual(s.tried().filter((x) => x.startsWith('to ')), []);
  s.net({ 'push.home': [HOME, '127.0.0.1'] }); // the next answer would be another one
  for (let i = 0; i < 2 && s.tried().filter((x) => x.startsWith('to ')).length === 0; i++) await test(lan);
  assert.ok(s.tried().filter((x) => x.startsWith('to ')).every((x) => x === `to ${HOME}`), 'it goes to the address that was checked');
});

test('ntfy: the topic, the token, and only a right certificate', { skip: noOpenssl }, async (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const [key, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(dir, f));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=push.example.org', '-addext', 'subjectAltName=DNS:push.example.org', '-keyout', key, '-out', cert], { env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
  assert.equal(made.status, 0, String(made.stderr));
  const s = await setUp(t, { tls: { key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, names: { 'wrong.example.org': [WEB] }, env: { NODE_EXTRA_CA_CERTS: cert } });
  const { destination, topic } = (await s.add({ type: 'ntfy', address: `https://push.example.org:${s.port}`, lan: false, token: 'tk_geheim' })).data;
  assert.match(topic, /^eg-[a-z2-9]{24}$/);
  const test = async (d) => (await s.owner.call('POST', `/api/notify/${d.id}/test`)).data.destination.last.code;
  assert.equal(await test(destination), null);
  assert.deepEqual([s.got[0].path, s.got[0].headers.authorization, s.got[0].body.topic, s.got[0].body.title], ['/', 'Bearer tk_geheim', topic, 'Enriched Gravity']);
  const wrong = (await s.add({ address: `https://wrong.example.org:${s.port}/`, lan: false })).data.destination;
  assert.equal(await test(wrong), 'unreached');
  assert.equal(s.got.length, 1);

  for (const text of [JSON.stringify(await s.list()), (await s.owner.call('GET', '/api/security')).text ?? '', s.hub.log]) assert.ok(!text.includes(topic) && !text.includes('tk_geheim'));
  const raw = fs.readdirSync(s.hub.dataDir).filter((f) => f.startsWith(DB) || f === 'notified').map((f) => fs.readFileSync(path.join(s.hub.dataDir, f), 'latin1')).join('');
  assert.ok(!raw.includes(topic) && !raw.includes('tk_geheim'), 'both are only stored encrypted');
});

test('every change needs a fresh code, except switching off', async (t) => {
  const s = await setUp(t), { destination: d } = await s.on();
  await s.hub.advance(11 * MINUTE);
  for (const [method, url] of [['POST', ''], ['PUT', `/${d.id}`], ['POST', `/${d.id}/test`], ['POST', `/${d.id}/on`], ['DELETE', `/${d.id}`]]) assert.equal((await s.owner.call(method, `/api/notify${url}`, {})).status, 403, `${method} ${url}`);
  assert.equal((await s.owner.call('POST', `/api/notify/${d.id}/off`)).status, 200);
  await s.owner.stepUp();
  assert.equal((await s.owner.call('PUT', `/api/notify/${d.id}`, { ...PLAIN, detail: 2 })).data.destination.detail, 2);
  assert.equal((await s.add()).status, 200);
  assert.equal((await s.add()).status, 200);
  assert.equal((await s.add()).status, 409, 'three at most');
  assert.equal((await s.owner.call('DELETE', `/api/notify/${d.id}`)).status, 200);
  assert.equal((await s.list()).length, 2);
});

test('an older copy of the database: what was sent is not sent again, and off stays off', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), { destination: d } = await s.on(), other = (await s.on({ address: `http://push.home:${s.port}/other` })).destination;
  const file = (n) => path.join(s.hub.dataDir, n);
  const copy = () => { const db = new DatabaseSync(file(DB), { timeout: 5000 }); db.prepare('VACUUM INTO ?').run(file('before.db')); db.close(); };
  await s.press(a);
  await s.pass(MINUTE);
  await s.until(2);
  copy();
  await s.release(a);
  await s.press(a);
  await s.pass(MINUTE);
  await s.until(4);
  assert.equal((await s.owner.call('POST', `/api/notify/${other.id}/off`)).status, 200);
  await s.hub.restart(() => {
    for (const n of [DB, `${DB}-wal`, `${DB}-shm`]) fs.rmSync(file(n), { force: true });
    fs.copyFileSync(file('before.db'), file(DB));
  });
  assert.match(s.hub.log, /older copy/);
  assert.deepEqual((await s.list()).map((x) => [x.id, x.enabled]), [[d.id, true], [other.id, false]]);
  await s.pass(20 * MINUTE);
  // The hub pressed the stop itself this time. That is news, and the only message.
  await s.until(5);
  assert.equal(s.got[4].path, '/hook?key=geheim');
});

test('a restored backup has the places, but sends nothing until the owner switches them on', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), { destination: d } = await s.on(), dataDir = s.hub.dataDir, file = path.join(dataDir, 'b.egbackup'), passphrase = 'a long passphrase for tests 9';
  await createBackup({ dataDir, out: file, passphrase, app: 'test', N: 1 << 14 });
  await s.press(a);
  await s.pass(MINUTE);
  await s.until(1);
  await s.hub.restart(async () => confirmRestore(dataDir, await prepareRestore({ dataDir, file, passphrase })));
  await s.owner.signIn(await s.hub.code());
  await s.owner.refresh();
  await s.owner.stepUp();
  assert.deepEqual((await s.list()).map((x) => [x.id, x.enabled, x.why]), [[d.id, false, 'restored']]);
  await s.press(a);
  await s.pass(3 * MINUTE);
  assert.equal(s.got.length, 1);
  assert.equal((await s.owner.call('POST', `/api/notify/${d.id}/test`)).data.destination.last.code, null, 'its secrets came with the backup');
});

test('a stop that the hub pressed itself does not wait a minute', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  await s.on({ detail: 2 });
  const file = (n) => path.join(s.hub.dataDir, n);
  const db = new DatabaseSync(file(DB), { timeout: 5000 });
  db.prepare('VACUUM INTO ?').run(file('before.db'));
  db.close();
  await s.hub.restart(); // moves the mark on
  await s.hub.restart(() => {
    for (const n of [DB, `${DB}-wal`, `${DB}-shm`]) fs.rmSync(file(n), { force: true });
    fs.copyFileSync(file('before.db'), file(DB));
  });
  await s.until(1);
  assert.match(s.got[0].body.text, /Line A: The emergency stop is on\. .*older copy/);
  assert.ok(a);
});
