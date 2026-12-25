// SPDX-License-Identifier: AGPL-3.0-or-later
// Messages outside the app when something goes wrong or changes at a bad moment: nothing is lost, nothing goes where
// it should not, and "off" is off. The servers are pretend ones on this computer (see support/pretend-net.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { message } from '../public/js/alert-words.js';
import { openDatabase } from '../tools/lib/database.js';
import { HOUR, MINUTE, SECOND } from './support/hub.js';
import { DB, HOME, WEB, certificate, noOpenssl, setUp, wait } from './support/messages.js';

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
  const hidden = message({ due: [{ ...a, kind: 'high', label: 'evil.\u200Bcom e\u00ADvil.\u00ADcom \u{E0041}\u3164x mailto:a tel:+1 <!channel> @everyone', value: 1, bound: 2 }] }, { detail: 1 }).text;
  assert.match(hidden, /: evil\. com evil\. com x mailto: a tel: \+1 ‹!channel› @ everyone is too high\.$/);
  for (const label of ['نمی‌خواهم', 'ශ්‍රී', '👩‍🌾 👩🏽‍🌾 9 p.m.', 'pH 7.2: 12:30', 'Straße, 水 No. 3']) assert.ok(message({ due: [{ ...a, label, kind: 'high' }] }, { detail: 1 }).text.includes(`: ${label} is`), label);
  assert.doesNotMatch(message({ due: [{ ...a, label: 'evil.c\u200Dom', kind: 'high' }] }, { detail: 1 }).text, /\.c/);
  assert.match(message({ due: [{ ...a, kind: 'high', label: 'www.evil.com', value: 7.24, bound: 6.5, unit: 'pH\nx' }] }, { detail: 2 }).text, /www\. evil\. com is too high\. Reached 7\.24 pH x; the limit is 6\.5 pH x\.$/);
});

test('"over" is only said when the problem is over, not when nobody watches it any more', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), b = await s.real('Line B');
  await s.on({ over: true, detail: 1 });
  await s.press(a);
  await s.press(b);
  await s.pass(MINUTE);
  await s.until(1);
  assert.equal((await s.owner.call('PATCH', `/api/projects/${a}`, { sim: true })).status, 200);
  await s.pass(2 * MINUTE);
  await s.until(2);
  assert.deepEqual([s.got[1].body.type, text(s.got[1])], ['ended', 'An alert ended in Line A, but the problem may still be there.\n- Line A: The emergency stop was pressed. The project switched between simulation and hardware.']);
  await s.release(b);
  await s.pass(2 * MINUTE);
  await s.until(3);
  assert.equal(s.got[2].body.type, 'over');
});

test('switched on, and the database does not know it any more: the owner hears about it', async (t) => {
  const s = await setUp(t), first = (await s.add()).data.destination, file = (n) => path.join(s.hub.dataDir, n);
  const db = openDatabase(file(DB));
  db.prepare('VACUUM INTO ?').run(file('before.db'));
  db.close();
  const second = (await s.on({ address: `http://push.home:${s.port}/2` })).destination;
  assert.equal((await s.owner.call('POST', `/api/notify/${first.id}/on`)).status, 200);
  await s.hub.restart(() => {
    for (const n of [DB, `${DB}-wal`, `${DB}-shm`]) fs.rmSync(file(n), { force: true });
    fs.copyFileSync(file('before.db'), file(DB));
  });
  assert.match(s.hub.log, /Messages to push\.home:\d+ had been switched on/);
  const lost = async () => (await s.alerts()).filter((x) => x.kind === 'notify-off').map((x) => x.subject).sort();
  assert.deepEqual(await lost(), [first.id, second.id].sort());
  assert.equal((await s.owner.call('POST', `/api/notify/${second.id}/off`)).status, 200, 'also for one that is gone');
  await s.owner.stepUp();
  assert.equal((await s.owner.call('POST', `/api/notify/${first.id}/on`)).status, 200);
  assert.deepEqual(await lost(), []);
  await s.hub.restart(() => fs.rmSync(file('notified'))); // a start without the file writes down what is on
  assert.deepEqual(await lost(), []);
  assert.equal((await s.list())[0].enabled, true);
  await s.hub.restart(() => {
    const db = openDatabase(file(DB));
    db.exec("DELETE FROM docs WHERE col = 'notify'");
    db.close();
  });
  assert.deepEqual(await lost(), [first.id]);
  await s.on();
  assert.deepEqual(await lost(), [], 'added again, as the alert says');
});

test('a server that takes the message and never answers gets it five times, always with the same id', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  await s.on();
  s.answer = () => {};
  s.net(s.names, [HOME], { hurry: true });
  await s.press(a);
  await s.pass(MINUTE);
  for (let i = 1; i <= 5; i++) {
    await s.until(i);
    await wait(700);
    await s.hub.advance(61 * MINUTE);
    await s.hub.live(1);
  }
  await wait(500);
  assert.equal(s.got.length, 5);
  assert.match(s.got[0].body.id, /^[0-9a-f]{24}$/);
  assert.equal(new Set(s.got.map((x) => x.body.id)).size, 1);
  assert.ok((await s.alerts()).some((x) => x.kind === 'notify'), 'and the app says that they do not arrive');
});

test('one alert that comes and goes does not keep the others back', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), b = await s.real('Line B');
  await s.on();
  for (let i = 0; i < 22; i++) {
    await s.press(a);
    await s.hub.advance(61 * SECOND);
    await s.hub.live(1);
    await wait(100);
    await s.release(a);
  }
  assert.equal(s.got.length, 20);
  await s.press(b);
  await s.pass(2 * MINUTE);
  await s.until(21);
  assert.equal(text(s.got[20]), 'Something needs attention in Line B.');
});

test('"off" also holds while the connection is being made', { skip: noOpenssl }, async (t) => {
  const s = await setUp(t, certificate(t)), calls = [];
  const slow = net.createServer((c) => { c.on('error', () => {}).pause(); calls.push(c); }); // on the way to the real one
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  t.after(() => { for (const c of calls) c.destroy(); slow.close(); });
  const { destination: d } = (await s.add({ address: `https://push.example.org:${slow.address().port}/`, lan: undefined })).data;
  const go = async (meanwhile) => {
    const n = calls.length, test = s.owner.call('POST', `/api/notify/${d.id}/test`);
    await until(() => calls.length > n, 'a connection');
    await meanwhile?.();
    const on = net.connect(s.port, '127.0.0.1').on('error', () => {});
    calls.at(-1).pipe(on).pipe(calls.at(-1));
    return test;
  };
  assert.equal((await go()).data.destination.last.code, null);
  assert.equal(s.got.length, 1);
  assert.equal((await go(() => s.owner.call('DELETE', `/api/notify/${d.id}`))).status, 404);
  await wait(300);
  assert.equal(s.got.length, 1);
});

test('an alert that was snoozed before messages were switched on is sent when the snooze ends', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), x = await s.press(a);
  await s.owner.call('POST', `/api/alerts/${x.id}/snooze`, { minutes: 60 });
  await s.on();
  await s.pass(50 * MINUTE, 10 * MINUTE);
  assert.equal(s.got.length, 0);
  await s.pass(15 * MINUTE, 5 * MINUTE);
  await s.until(1);
});

test('a server that takes messages and hangs up gets no more than others', async (t) => {
  const s = await setUp(t), a = await s.real('Line A');
  await s.on();
  s.answer = (req) => req.socket.destroy();
  await s.press(a);
  await s.pass(8 * HOUR, 20 * MINUTE);
  assert.equal(s.got.length, 5);
  assert.equal(new Set(s.got.map((x) => x.body.id)).size, 1);
  await s.owner.signIn(await s.hub.code());
  await s.owner.refresh();
  for (let i = 0; i < 24; i++) {
    await s.release(a);
    await s.press(a);
    await s.hub.advance(61 * SECOND);
    await s.hub.live(1);
    await wait(80);
  }
  assert.equal(s.got.length, 25, 'twenty in this hour');
  assert.ok(new Set(s.got.map((x) => x.body.id)).size > 10, 'another alert has another id');
});

test('other alerts that come and go do not use up the tries of one that is over', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), b = await s.real('Line B');
  await s.on({ over: true });
  await s.press(a);
  await s.pass(MINUTE);
  await s.until(1);
  s.net(s.names, []);
  await s.release(a);
  for (let i = 0; i < 30; i++) {
    await s.press(b);
    await s.pass(MINUTE);
    await s.release(b);
  }
  s.net(s.names);
  await s.pass(65 * MINUTE, 5 * MINUTE);
  await s.until(2);
  assert.match(text(s.got[1]), /over in .*Line A/);
});

test('a dosing pump that nobody stops goes out at once, also in Simulation, and first in a message', async (t) => {
  const s = await setUp(t), p = await s.owner.project({ name: 'Line A' }), detail = '"acid" runs although it should be off. Cut its power.';
  await s.on({ detail: 2 });
  await s.hub.restart(() => {
    const db = openDatabase(path.join(s.hub.dataDir, DB));
    db.prepare("INSERT INTO alerts (project, kind, subject, simulated, label, unit, opened, detail) VALUES (?, 'pump', 'dosing', 1, 'A dosing pump', '', ?, ?)").run(p.id, s.hub.now(), detail);
    db.close();
  });
  await s.hub.live(1);
  await s.until(1);
  assert.equal(text(s.got[0]), `Something needs attention in Line A.\n- Simulation: Line A: A dosing pump runs although it should be off. ${detail}`);
  const one = { project: 'p', projectName: 'Tank', label: 'pH', value: 7, bound: 6, simulated: false };
  assert.match(message({ due: [...Array(9).fill({ ...one, kind: 'high' }), { ...one, kind: 'pump' }] }, { detail: 1 }).text.split('\n')[1], /dosing pump runs/);
});

test('an error answer counts too: the message can have arrived behind a proxy', async (t) => {
  const s = await setUp(t), a = await s.real('Line A'), b = await s.real('Line B');
  await s.on();
  const answer = (status) => { s.answer = (req, res) => { res.statusCode = status; res.end(); }; };
  answer(502);
  for (let i = 0; i < 25; i++) {
    await s.press(a);
    await s.hub.advance(61 * SECOND);
    await s.hub.live(1);
    await wait(80);
    await s.release(a);
  }
  assert.equal(s.got.length, 20, 'twenty in an hour');
  await s.press(b);
  await s.pass(2 * MINUTE);
  assert.ok(s.got.length > 20, 'another alert is not held back');

  // "No answer in time" from a proxy is like none at all, but a server that is out of order is tried for as long as it takes.
  for (const [status, most] of [[504, 5], [502, 8]]) {
    await s.release(b);
    await s.pass(HOUR, 10 * MINUTE);
    answer(status);
    s.got.length = 0;
    await s.press(b);
    await s.pass(8 * HOUR, 20 * MINUTE);
    assert.ok(status === 504 ? s.got.length === most : s.got.length >= most, `${status}: ${s.got.length}`);
    await s.owner.signIn(await s.hub.code());
    await s.owner.refresh();
  }
  s.answer = (req, res) => res.end();
  const before = s.got.length;
  await s.pass(3 * HOUR, 20 * MINUTE);
  assert.equal(s.got.length, before + 1, 'and then it arrives');
});
