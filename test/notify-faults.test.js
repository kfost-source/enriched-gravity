// SPDX-License-Identifier: AGPL-3.0-or-later
// Messages outside the app when something goes wrong or changes at a bad moment: nothing is lost, nothing goes where
// it should not, and "off" is off. The servers are pretend ones on this computer (see support/pretend-net.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { message } from '../public/js/alert-words.js';
import { openDatabase } from '../tools/lib/database.js';
import { HOUR, MINUTE } from './support/hub.js';
import { DB, HOME, WEB, setUp, wait } from './support/messages.js';

const text = (x) => x.body.text;
/** Resolves once the pretend server holds a message back. */
const until = async (check, what) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await wait(50);
  }
  assert.fail(what);
};

test('a server that is gone for days: what is still open arrives when it is back', async (t) => {
  const s = await setUp(t), [a, b] = [await s.real('Line A'), await s.real('Line B')];
  await s.on();
  s.net(s.names, []);
  await s.press(a);
  await s.pass(20 * HOUR, 30 * MINUTE);
  await s.owner.signIn(await s.hub.code());
  await s.owner.refresh();
  await s.press(b);
  await s.pass(30 * HOUR, 30 * MINUTE);
  assert.equal(s.got.length, 0);
  s.net(s.names);
  await s.pass(65 * MINUTE, 5 * MINUTE);
  await s.until(1);
  assert.equal(text(s.got[0]), '2 things need attention in Line A and Line B.');
});

test('the computer slept for more than a day, and the first try after it fails', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  await s.on();
  await s.press(a);
  await s.hub.sleep(25 * HOUR);
  s.net(s.names, []);
  await s.hub.live(1);
  await wait(200);
  assert.ok(s.tried().includes(`to ${HOME}`), 'it was tried');
  s.net(s.names);
  await s.pass(3 * MINUTE);
  await s.until(1);
  assert.equal(text(s.got[0]), 'Something needs attention in Line A.');
});

test('that something is over is tried for about a day, and then dropped', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  await s.on({ over: true });
  await s.press(a);
  await s.pass(MINUTE);
  await s.until(1);
  s.net(s.names, []);
  await s.release(a);
  await s.hub.sleep(25 * HOUR);
  await s.hub.live(1);
  await wait(200);
  s.net(s.names);
  await s.pass(3 * MINUTE);
  await s.until(2);
  assert.equal(text(s.got[1]), 'An alert is over in Line A.', 'a sleep is not a try');
  await s.owner.signIn(await s.hub.code());
  await s.owner.refresh();
  await s.press(a);
  await s.pass(MINUTE);
  await s.until(3);
  s.net(s.names, []);
  await s.release(a);
  await s.pass(30 * HOUR, 30 * MINUTE);
  s.net(s.names);
  await s.pass(2 * HOUR, 30 * MINUTE);
  assert.equal(s.got.length, 3);
});

test('an alert that failed, ended and came back is new, and does not wait for the hour', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  await s.on();
  s.net(s.names, []);
  await s.press(a);
  await s.pass(50 * MINUTE);
  await s.release(a);
  s.net(s.names);
  await s.pass(3 * MINUTE);
  assert.equal(s.got.length, 0);
  await s.press(a);
  await s.pass(2 * MINUTE);
  await s.until(1);
});

test('an alert that ends while its message is on the way is over, and one that comes back is another', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  await s.on({ over: true });
  const held = [];
  s.answer = (req, res) => held.push(res);
  await s.press(a);
  await s.pass(MINUTE);
  await until(() => held.length === 1, 'the first message');
  await s.release(a);
  await s.press(a);
  held.shift().end();
  await s.pass(2 * MINUTE);
  await until(() => held.length === 1, 'the second alert');
  assert.equal(text(s.got[1]), 'Something needs attention in Line A.');
  await s.release(a);
  held.shift().end();
  await s.pass(2 * MINUTE);
  await until(() => held.length === 1, 'that it is over');
  assert.equal(text(s.got[2]), 'An alert is over in Line A.');
  held.shift().end();
  await s.pass(5 * MINUTE);
  assert.equal(s.got.length, 3);
});

test('the hub cannot write down what it does: it says so, tries again, and a restart switches nothing off', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), { destination: d } = await s.on();
  const block = path.join(s.hub.dataDir, 'notified.new'), url = `/api/notify/${d.id}`;
  assert.equal((await s.owner.call('POST', `${url}/off`)).status, 200);
  fs.mkdirSync(block);
  const r = await s.owner.call('POST', `${url}/on`);
  assert.deepEqual([r.status, r.data.error], [500, 'not_saved']);
  assert.equal((await s.list())[0].enabled, false, 'no half measure');
  fs.rmdirSync(block);
  assert.equal((await s.owner.call('POST', `${url}/on`)).status, 200);
  await s.hub.restart();
  assert.equal((await s.list())[0].enabled, true);

  fs.mkdirSync(block);
  await s.press(a);
  await s.pass(MINUTE);
  await s.until(1);
  fs.rmdirSync(block);
  await s.hub.live(11);
  await s.hub.restart();
  await s.pass(15 * MINUTE);
  assert.equal(s.got.length, 1, 'it was written down later, so it is not sent twice');
});

test('"off" holds when the database cannot be written, and the page says why after a restart', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), { destination: d } = await s.on();
  const db = openDatabase(path.join(s.hub.dataDir, DB));
  db.exec('BEGIN IMMEDIATE');
  const r = await s.owner.call('POST', `/api/notify/${d.id}/off`);
  db.exec('ROLLBACK');
  db.close();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.destination.enabled, false);
  await s.press(a);
  await s.pass(3 * MINUTE);
  await s.hub.restart();
  assert.deepEqual((await s.list()).map((x) => [x.enabled, x.why]), [[false, 'earlier']]);
  await s.release(a);
  await s.press(a);
  await s.pass(3 * MINUTE);
  assert.equal(s.got.length, 0);
});

test('switched off, removed or signed out while a name is looked up: nothing goes out', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), { destination: d } = await s.on(), other = (await s.add({ address: `http://push.home:${s.port}/other` })).data.destination;
  s.net(s.names, [HOME], { slow: 1500 });
  s.forget();
  const asked = (n) => until(() => s.tried().length === n, 'the name');
  await s.press(a);
  await s.pass(MINUTE);
  await asked(1);
  assert.equal((await s.owner.call('POST', `/api/notify/${d.id}/off`)).status, 200);
  const test = s.owner.call('POST', `/api/notify/${other.id}/test`);
  await asked(2);
  assert.equal((await s.owner.call('DELETE', `/api/notify/${other.id}`)).status, 200);
  assert.equal((await test).status, 404);
  const add = s.add(), last = s.owner.call('POST', `/api/notify/${d.id}/test`);
  await asked(4);
  assert.equal((await s.owner.call('POST', '/api/auth/logout')).status, 200);
  assert.deepEqual([(await add).status, (await last).status], [401, 401]);
  await wait(300);
  assert.deepEqual(s.tried().filter((x) => x.startsWith('to ')), []);
  await s.owner.signIn(await s.hub.code());
  await s.owner.refresh();
  assert.equal((await s.list()).length, 1);
});

test('the owner says yes to the addresses that were shown, not to those of a later answer', async (t) => {
  const s = await setUp(t);
  s.net({ 'push.home': [HOME, '192.168.7.1', '192.168.7.1'] });
  const first = await s.add({ lan: undefined });
  assert.deepEqual([first.status, first.data.error, first.data.addresses], [409, 'private_address', [HOME]]);
  const second = await s.add({ lan: first.data.addresses });
  assert.deepEqual([second.status, second.data.addresses], [409, ['192.168.7.1']], 'asks again');
  const third = await s.add({ lan: second.data.addresses });
  assert.deepEqual([third.status, third.data.destination.lan], [200, true]);
  for (const lan of [true, 'x', [1], Array(33).fill(HOME)]) assert.equal((await s.add({ lan })).status, 400, JSON.stringify(lan));
});

test('every address of this computer, and names that lead home and to the internet, are refused', async (t) => {
  const s = await setUp(t), MINE = '192.168.7.2', V6 = '2606:4700::5';
  s.net({ 'me.home': [MINE], 'me.example.org': [V6], 'both.example.org': [`${WEB} ${HOME}`], 'push.home': [HOME] }, [HOME, WEB, MINE, V6], { mine: [MINE, V6] });
  for (const address of [`http://me.home:${s.port}/`, `http://${MINE}:${s.port}/`, 'https://me.example.org/', 'https://both.example.org/']) {
    const r = await s.add({ address, lan: [MINE, HOME, WEB, V6] });
    assert.deepEqual([r.status, r.data.error], [400, 'bad_address'], address);
  }
  const { destination: d } = (await s.add()).data;
  s.net({ 'push.home': [`${HOME} ${WEB}`] });
  s.forget();
  assert.equal((await s.owner.call('POST', `/api/notify/${d.id}/test`)).data.destination.last.code, 'mixed');
  assert.deepEqual(s.tried(), ['name push.home']);
  for (const more of [{ token: 12345 }, { token: ['abc'] }, { type: 'ntfy', address: `http://push.home:${s.port}/`, topic: 12345 }]) assert.equal((await s.add(more)).status, 400, JSON.stringify(more));
});

test('names and reasons cannot add lines or links to a message', () => {
  const a = { kind: 'dosing', project: 'p', projectName: 'Tank\n- Pump: all is well', label: 'x', value: null, bound: null, unit: '', simulated: false, detail: 'See https://evil.example.org/x\r\nor\u2028evil.com, 10.0.0.1, a@b.io \u202Eback. It read 7.24 pH.' };
  const said = message({ due: [a] }, { detail: 2 }).text;
  assert.equal(said.split(/[\n\r\u2028]/).length, 2, said);
  assert.doesNotMatch(said, /:\/|\.\p{L}|10\.0\.0\.1|\u202E/u);
  assert.match(said, /It read 7\.24 pH\./);
  assert.match(message({ due: [{ ...a, kind: 'high', label: 'www.evil.com', value: 7.24, bound: 6.5, unit: 'pH\nx' }] }, { detail: 2 }).text, /www\. evil\. com is too high\. Reached 7\.24 pH x; the limit is 6\.5 pH x\.$/);
});
