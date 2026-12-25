// SPDX-License-Identifier: AGPL-3.0-or-later
// Messages outside the app: what is in them, when they go, and where the hub refuses to send them. Every server here is
// a pretend one on this computer (see support/pretend-net.js). When something goes wrong on the way: notify-faults.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { message } from '../public/js/alert-words.js';
import { reachOf } from '../server/address.js';
import { carryWords, confirmRestore, createBackup, prepareRestore } from '../server/backup.js';
import { openDatabase } from '../tools/lib/database.js';
import { HOUR, MINUTE, NodeClient, SECOND } from './support/hub.js';
import { DB, HOME, PLAIN, WEB, certificate, noOpenssl, setUp, wait } from './support/messages.js';


test('a message says no more than the owner chose', () => {
  const a = { kind: 'high', project: 'p', projectName: 'Pump station', label: 'pH', value: 7.24, bound: 6.5, unit: 'pH', simulated: false };
  const text = (o, groups = { due: [a] }) => message(groups, o).text;
  assert.equal(text(), 'Something needs attention in Pump station.');
  assert.equal(text({ named: false }), 'Something needs attention in a project.');
  assert.equal(text({ detail: 1 }), 'Something needs attention in Pump station.\n- Pump station: pH is too high.');
  assert.match(text({ detail: 2 }), /too high\. Reached 7\.24 pH; the limit is 6\.5 pH\.$/);
  assert.doesNotMatch(text({ detail: 2, named: false }), /Pump/);
  assert.match(text({ detail: 1 }, { due: [{ ...a, label: 'Door', value: 1, bound: 0.5, unit: '', detail: 'Open' }] }), /: Door is “Open”\.$/);
  assert.equal(text({}, { due: [a, { ...a, project: 'q', projectName: 'Tank' }], over: [a] }), '2 things need attention in Pump station and Tank.\nAn alert is over in Pump station.');
  assert.equal(text({}, { open: [{ ...a, project: null }] }), 'Something still needs attention on the hub.');
  const many = text({ detail: 2 }, { due: Array.from({ length: 500 }, (_, i) => ({ ...a, project: `${i}`, projectName: '水'.repeat(80), label: '水'.repeat(200) })) });
  assert.ok(Buffer.byteLength(many) < 3500, `${Buffer.byteLength(many)} bytes`);
});

test('a long message leaves out reasons first, then names that are there twice, and never one of the first eight', () => {
  const stop = (i) => ({ kind: 'stop', project: `p${i}`, projectName: `Hall ${i} ${'with a long name '.repeat(5)}`, label: 'Emergency stop', detail: 'A long reason. '.repeat(12), simulated: true });
  const of = (from, n) => Array.from({ length: n }, (_, i) => stop(from + i));
  const { text } = message({ due: of(0, 4), open: of(4, 4), over: of(8, 3) }, { detail: 2 });
  for (let i = 0; i < 8; i++) assert.match(text, new RegExp(`- Simulation: Hall ${i} .*The emergency stop is on\\.`));
  assert.match(text, /And 3 more\.$/);
  const one = message({ due: [stop(1)] }, { detail: 2 }).text;
  assert.match(one, /A long reason/);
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
  const { id, ...said } = s.got[0].body;
  assert.match(id, /^[0-9a-f]{24}$/);
  assert.deepEqual(said, { app: 'Enriched Gravity', type: 'alert', title: 'Enriched Gravity', text: '2 things need attention in Line A and Line B.' });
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

test('a leak is sent once, also after a restart, and so is its end', async (t) => {
  const s = await setUp(t), id = await s.real('House');
  await s.on({ detail: 2, over: true });
  const { link, secret } = (await s.owner.call('POST', `/api/projects/${id}/links`, { name: 'Sensors' })).data;
  const say = async (leak) => assert.equal((await s.hub.request('POST', `/api/in/${secret}`, { body: JSON.stringify({ leak }) })).status, 200);
  await say(false);
  const { revision } = (await s.owner.call('POST', `/api/links/${link.id}/fields`, { add: [{ name: 'leak' }] })).data;
  assert.equal((await s.owner.call('PATCH', `/api/projects/${id}/channels/leak`, { revision, channel: { warnHigh: 0.5 } })).status, 200);
  await say(true);
  await s.hub.live(15);
  await s.pass(2 * MINUTE);
  await s.until(1);
  assert.match(s.got[0].body.text, /^Something needs attention in House\.\n- House: \S+ is on\. You are warned when it is in this state\. It is reported by Sensors \(leak\)\./);
  await s.pass(2 * HOUR, 30 * MINUTE);
  await s.hub.restart();
  await s.hub.live(15);
  await s.pass(20 * MINUTE);
  assert.equal(s.got.length, 1, 'it is still the same leak');
  await say(false);
  await s.hub.live(15);
  await s.pass(2 * MINUTE);
  await s.until(2);
  assert.match(s.got[1].body.text, /^An alert is over in House\.\n- House: \S+ was on\.$/);
  await s.hub.restart();
  await s.pass(20 * MINUTE);
  assert.equal(s.got.length, 2);
});

/** A house with a leak sensor on a link, which has said that it is dry. */
async function leakSensor(t) {
  const s = await setUp(t), id = await s.real('House'), file = (name) => path.join(s.hub.dataDir, name);
  const { link, secret } = (await s.owner.call('POST', `/api/projects/${id}/links`, { name: 'Sensors' })).data;
  const say = async (leak) => {
    assert.equal((await s.hub.request('POST', `/api/in/${secret}`, { body: JSON.stringify({ leak }) })).status, 200);
    await s.hub.live(15);
  };
  await say(false);
  const { revision } = (await s.owner.call('POST', `/api/links/${link.id}/fields`, { add: [{ name: 'leak' }] })).data;
  assert.equal((await s.owner.call('PATCH', `/api/projects/${id}/channels/leak`, { revision, channel: { warnHigh: 0.5 } })).status, 200);
  const alert = async () => (await s.alerts()).find((a) => a.subject === 'leak' && a.kind === 'high');
  return { s, id, say, alert, file };
}

test('a leak that is certain now is told, although the owner has seen that there may be one', async (t) => {
  const { s, say, alert, file } = await leakSensor(t);
  await s.on({ detail: 2 });
  await s.hub.restart(() => carryWords(file('none'), file(DB))); // as when a backup is restored on a new computer
  await s.hub.live(15);
  await s.pass(3 * MINUTE);
  await s.until(1);
  assert.match(s.got[0].body.text, /may be on\..*This is not certain/);
  const { id, maybe } = await alert();
  assert.equal(maybe, true);
  assert.equal((await s.owner.call('POST', `/api/alerts/${id}/acknowledge`)).status, 200);
  await say(true);
  await s.pass(3 * MINUTE);
  await s.until(2);
  assert.match(s.got[1].body.text, / is on\. .*It is reported by Sensors/);
  const after = await alert();
  assert.deepEqual([after.id, after.maybe, after.acked], [id, false, null]);
  await say(true);
  await s.pass(30 * MINUTE);
  assert.equal(s.got.length, 2, 'once');
});

test('a second device that reports the same leak is told, too', async (t) => {
  const { s, id, say, alert } = await leakSensor(t);
  await s.owner.stepUp();
  const box = new NodeClient(s.hub, (await s.owner.call('POST', `/api/projects/${id}/nodes`, { name: 'Box' })).data);
  assert.equal((await box.sync({ values: { leak: false } })).status, 200);
  await s.on({ detail: 2 });
  await say(true);
  await s.pass(3 * MINUTE);
  await s.until(1);
  await s.owner.call('POST', `/api/alerts/${(await alert()).id}/acknowledge`);
  await box.sync({ values: { leak: true } });
  await s.hub.live(15);
  await s.pass(3 * MINUTE);
  await s.until(2);
  assert.match(s.got[1].body.text, /reported by Sensors \(leak\), Box\. The alert ends when all of them/);
});

test('an older copy of the data that is put in place by hand: a sensor that was dry then may be wet', async (t) => {
  const { s, say, alert, file } = await leakSensor(t), db = openDatabase(file(DB));
  db.prepare('VACUUM INTO ?').run(file('before.db'));
  db.close();
  await say(true);
  assert.equal((await alert()).maybe, false);
  await s.hub.restart();
  await s.hub.restart(() => {
    for (const end of ['', '-wal', '-shm']) fs.rmSync(file(DB + end), { force: true });
    fs.copyFileSync(file('before.db'), file(DB));
  });
  await s.hub.live(30);
  assert.equal((await alert()).maybe, true);
});

test('several leaks in one message: each is named, and what to do is left to the app', () => {
  const leak = (i) => ({ kind: 'high', project: 'p', projectName: 'House', label: `Leak sensor in room ${i}`, value: 1, bound: 0.5, unit: '', detail: 'On', by: ['Zigbee at home (Water leak)'] });
  const { text } = message({ due: [1, 2, 3, 4, 5, 6].map(leak) }, { detail: 2 });
  for (const i of [1, 2, 3, 4, 5, 6]) assert.match(text, new RegExp(`room ${i} is on`));
  assert.ok(!text.includes('Hardware'));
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

test('a stop, and it fails: tried again every few minutes, an alert in the app, and then it works', async (t) => {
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
  await s.pass(2 * MINUTE);
  assert.equal(s.got.length, 3);
  s.answer = (req, res) => res.end();
  await s.pass(4 * MINUTE);
  await s.until(4);
  assert.ok(!(await s.alerts()).some((x) => x.kind === 'notify'));
  await s.pass(3 * HOUR, 30 * MINUTE);
  assert.equal(s.got.length, 4, 'once it arrived, it is done');
  assert.doesNotMatch(s.hub.log, /geheim|\/hook/, 'the log names no secret');
  assert.match(s.hub.log, /could not be sent/);
  assert.equal(destination.failing, false);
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
  assert.equal(slow.code, 'unanswered');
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
  assert.deepEqual(await say(`http://push.home:${s.port}/`, { lan: undefined }), [409, 'private_address']);
  assert.equal((await say('https://ntfy.example.org/topic', { type: 'ntfy' }))[0], 400, 'no topic in the address');
  for (const more of [{ detail: 3 }, { detail: '1' }, { named: 1 }, { over: null }, { remind: 1 }, { type: 'mail' }, { token: 'a b' }, { token: 'a\r\nX: y' }, { type: 'ntfy', address: `http://push.home:${s.port}/`, topic: 'a/b' }]) assert.equal((await s.add(more)).status, 400, JSON.stringify(more));
  assert.deepEqual(s.tried().filter((x) => x.startsWith('to ')), [], 'nothing was contacted');
  assert.deepEqual(await s.list(), []);
});

test('a name that leads elsewhere later is not followed there', async (t) => {
  const s = await setUp(t);
  const lan = (await s.add()).data.destination, web = (await s.add({ address: 'https://push.example.org/x', lan: undefined })).data.destination;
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
  const s = await setUp(t, { ...certificate(t), names: { 'wrong.example.org': [WEB] } });
  const { destination, topic } = (await s.add({ type: 'ntfy', address: `https://push.example.org:${s.port}`, lan: undefined, token: 'tk_geheim' })).data;
  assert.match(topic, /^eg-[a-z2-9]{24}$/);
  const test = async (d) => (await s.owner.call('POST', `/api/notify/${d.id}/test`)).data.destination.last.code;
  assert.equal(await test(destination), null);
  assert.deepEqual([s.got[0].path, s.got[0].headers.authorization, s.got[0].body.topic, s.got[0].body.title], ['/', 'Bearer tk_geheim', topic, 'Enriched Gravity']);
  const wrong = (await s.add({ address: `https://wrong.example.org:${s.port}/`, lan: undefined })).data.destination;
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
  const copy = () => { const db = openDatabase(file(DB)); db.prepare('VACUUM INTO ?').run(file('before.db')); db.close(); };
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
  const db = openDatabase(file(DB));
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
