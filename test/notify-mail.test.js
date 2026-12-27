// SPDX-License-Identifier: AGPL-3.0-or-later
// Messages by e-mail. The mail server is a pretend one on this computer (see support/pretend-net.js), so none goes to a real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDERS } from '../public/js/mail-providers.js';
import { compose, isAddress, isHost, isLogin, isPassword } from '../server/notify-mail.js';
import { HOUR, MINUTE } from './support/hub.js';
import { mailServer, readMail } from './support/mail-server.js';
import { DB, HOME, PLAIN, WEB, certificate, noOpenssl, setUp } from './support/messages.js';

const PASSWORD = 'sehr geheim ü"1';
/** A hub that can send through push.example.org. */
async function withMail(t, options = {}, server = {}) {
  const c = certificate(t), m = await mailServer(t, c.tls, server), s = await setUp(t, { ...c, ...options });
  s.m = m;
  s.mails = (names = s.names, there = [HOME, WEB], more = {}) => s.net(names, there, { mail: m.port, ...more });
  s.mails();
  s.addMail = (more = {}) => s.owner.call('POST', '/api/notify', { type: 'email', host: 'push.example.org', from: 'hub@example.org', to: 'me@example.net', password: PASSWORD, ...PLAIN, ...more });
  s.test = async (d) => (await s.owner.call('POST', `/api/notify/${d.id}/test`)).data.destination.last.code;
  s.untilMail = async (n) => {
    for (let i = 0; i < 100 && m.mail.length < n; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(m.mail.length, n, m.said.join('\n'));
  };
  return s;
}

test('no field can hold a line break, a second address or a command', () => {
  for (const ok of ['a@b.org', "o'neil+hub_1@mail.example.co.uk", 'a.b@xn--bcher-kva.example']) assert.ok(isAddress(ok), ok);
  for (const bad of [null, 5, ['a@b.org'], '', 'a', 'a@b', 'a@b.org\n', 'a@b.org\r\nRCPT TO:<x@y.org>', 'a\r@b.org', 'a@b.org>', '<a@b.org>', 'a b@c.org', 'a@b.org,c@d.org', 'a@b.org c', '"a"@b.org', '.a@b.org', 'a.@b.org', 'a..b@c.org', 'a@b..org', 'a@-b.org', 'a@[127.0.0.1]', 'a@1.2.3.4', 'ä@b.org', 'a@b@c.org', `${'a'.repeat(65)}@b.org`, `a@${'b.'.repeat(130)}org`, 'a\0@b.org', 'a\u2028@b.org']) assert.ok(!isAddress(bad), JSON.stringify(bad));
  for (const ok of ['smtp.example.org', 'mail.home.arpa']) assert.ok(isHost(ok), ok);
  for (const bad of [undefined, 'localhost', '127.0.0.1', '127.1', '0x7f.0x1', '1.2.3.0xffffffffff', '::1', '[::1]', 'a.org:25', 'a.org/', 'a.org\n', 'a b.org', 'x@a.org', 'a.org.', 'smtp.example.org#']) assert.ok(!isHost(bad), String(bad));
  for (const bad of ['', 'a b', 'a\n', 'a\r\nb', 'ä', 'x'.repeat(255), null]) assert.ok(!isLogin(bad), JSON.stringify(bad));
  assert.ok(isPassword(PASSWORD));
  for (const bad of ['', 'a\nb', 'a\r', 'a\0b', '\x7f', 'x'.repeat(301), {}]) assert.ok(!isPassword(bad), JSON.stringify(bad));
  for (const p of PROVIDERS) assert.ok(isHost(p.host) && p.help.startsWith('https://'), p.id);
});

test('a message holds whatever its text says, and only the usual lines above it', () => {
  const text = `.\r\n.\nBcc: x@y.org\n\n${'水🚰'.repeat(600)}\r\n.\r\nQUIT`;
  const m = compose({ from: 'a@b.org', to: 'c@d.org', subject: 'Enriched Gravity: test', text, id: 'abc_-1', urgent: true }, new Date(Date.UTC(2026, 0, 2, 3, 4, 5)));
  const lines = m.split('\r\n'), { head, text: back } = readMail(lines);
  assert.deepEqual(head, ['From: Enriched Gravity <a@b.org>', 'To: <c@d.org>', 'Subject: Enriched Gravity: test', 'Date: Fri, 02 Jan 2026 03:04:05 +0000', 'Message-ID: <eg-abc_-1@b.org>', 'Importance: high', 'Auto-Submitted: auto-generated', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64']);
  assert.equal(back, `${text.replace(/\r?\n/g, '\r\n')}\r\n`);
  assert.ok(lines.every((x) => x.length <= 78 && !/[\r\n]/.test(x)) && !lines.slice(head.length).some((x) => x.startsWith('.')));
  assert.ok(m.endsWith('\r\n'));
  for (const bad of [{ subject: 'a\r\nBcc: x@y.org' }, { subject: 'ü' }, { id: 'a>\r\n' }, { to: 'x' }, { from: 'a@b.org\n' }]) assert.throws(() => compose({ from: 'a@b.org', to: 'c@d.org', subject: 'x', text: '', id: 'a', ...bad }), JSON.stringify(bad));
});

test('e-mail: set up, a test, an alert, and nothing secret is stored or shown', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), a = await s.real('Halle ü'), r = await s.addMail({ detail: 1 });
  assert.equal(r.status, 200, r.text);
  const d = r.data.destination;
  assert.deepEqual([d.type, d.host, d.to, d.enabled, d.lan, d.plain, d.token], ['email', 'push.example.org', 'me@example.net', false, false, false, false]);
  assert.equal(await s.test(d), null);
  await s.untilMail(1);
  assert.deepEqual(s.m.said.slice(0, 5), ['EHLO [127.0.0.1]', `AUTH PLAIN ${Buffer.from(`\0hub@example.org\0${PASSWORD}`).toString('base64')}`, 'MAIL FROM:<hub@example.org>', 'RCPT TO:<me@example.net>', 'DATA']);
  const first = readMail(s.m.mail[0]);
  assert.ok(first.head.includes('Subject: Enriched Gravity: test') && /^This is a test/.test(first.text));

  assert.equal((await s.owner.call('POST', `/api/notify/${d.id}/on`)).status, 200);
  await s.press(a);
  await s.pass(MINUTE);
  await s.untilMail(2);
  const { head, text } = readMail(s.m.mail[1]);
  assert.ok(head.includes('Subject: Enriched Gravity: needs attention'));
  assert.match(text, /^Something needs attention in Halle ü\.\r\n- Halle ü: The emergency stop is on\./);
  assert.equal((await s.list())[0].last.code, null);
  await s.pass(20 * MINUTE);
  assert.equal(s.m.mail.length, 2, 'once');

  const pass64 = Buffer.from(`\0hub@example.org\0${PASSWORD}`).toString('base64');
  const audit = JSON.stringify((await s.owner.call('GET', '/api/security')).data);
  const raw = fs.readdirSync(s.hub.dataDir).filter((f) => f.startsWith(DB) || f === 'notified').map((f) => fs.readFileSync(path.join(s.hub.dataDir, f), 'utf8')).join('');
  for (const x of [PASSWORD, 'geheim', pass64, 'hub@example.org', 'me@example.net']) for (const [where, all] of [['log', s.hub.log], ['audit log', audit], ['data', raw]]) assert.ok(!all.includes(x), `${x} is in the ${where}`);
  assert.ok(!JSON.stringify(await s.list()).includes('geheim'));
});

test('what a mail server can say no to, each named', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), d = (await s.addMail()).data.destination;
  const says = async (what, answer, code) => {
    s.m.answer = (line) => (line.startsWith(what) ? answer : undefined);
    assert.equal(await s.test(d), code, `${what}: ${answer}`);
    await s.hub.advance(MINUTE / 4);
  };
  await says('AUTH', '535 5.7.8 no', 'login');
  assert.ok(!s.m.said.some((x) => x.startsWith('MAIL')), 'nothing goes on without a sign-in');
  await says('MAIL', '553 not yours', 'sender');
  await says('RCPT', '550 nobody', 'recipient');
  await says('AUTH', '454 4.7.0 temporary', 'login-later');
  await says('AUTH', '421 busy', 'login-later');
  await says('MAIL', '452 full', 'later');
  await says('RCPT', '450 greylisted', 'later');
  await says('DATA', '451 later', 'later');
  await says('EHLO', '250-a\r\n999 b', 'refused');
  await says('EHLO', `250 ${'x'.repeat(100_000)}`, 'refused');
  assert.equal(s.m.mail.length, 0);
  await says('.', '554 looks like spam', 'refused');
  await says('.', 'gibberish', 'unanswered');
  s.m.mail.length = 0;
  await says('RCPT', '251 will forward', null);
  assert.equal(s.m.mail.length, 1);
  s.m.answer = () => undefined;
  s.m.greet = '554 no service';
  assert.equal(await s.test(d), 'refused');
  s.m.greet = '421 busy';
  assert.equal(await s.test(d), 'later');
  assert.doesNotMatch(s.hub.log, /not yours|nobody|spam/);
});

test('the other way to sign in, with a user name of its own', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t, {}, { ways: 'LOGIN' }), d = (await s.addMail({ login: 'hub-7', to: undefined })).data.destination;
  assert.equal(d.to, 'hub@example.org', 'to oneself, unless another address is given');
  assert.equal(await s.test(d), null);
  assert.deepEqual(s.m.said.slice(1, 4), ['AUTH LOGIN', Buffer.from('hub-7').toString('base64'), Buffer.from(PASSWORD).toString('base64')]);
  s.m.ways = 'PLAIN';
  s.m.said.length = 0;
  s.m.answer = (line) => (/^AUTH PLAIN /.test(line) ? '334 ' : /^[\w+/=]{30,}$/.test(line) ? '235 in' : undefined);
  assert.equal(await s.test(d), null, 'the server asks for it in a line of its own');
  s.m.answer = () => undefined;
  for (s.m.ways of ['XOAUTH2 CRAM-MD5', '']) {
    s.m.said.length = 0;
    assert.equal(await s.test(d), 'noway');
    assert.deepEqual(s.m.said, ['EHLO [127.0.0.1]'], 'it is not given the password');
  }
});

test('a stop by e-mail that fails: tried again, with the same id', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), a = await s.real('Line A'), d = (await s.addMail()).data.destination;
  await s.owner.call('POST', `/api/notify/${d.id}/on`);
  s.m.answer = (line) => (line === '.' ? '451 later' : undefined);
  await s.press(a);
  await s.pass(MINUTE);
  await s.untilMail(1);
  await s.pass(2 * MINUTE);
  await s.untilMail(2);
  s.m.answer = () => undefined;
  await s.pass(6 * MINUTE);
  await s.untilMail(3);
  const ids = s.m.mail.map((x) => x.find((y) => y.startsWith('Message-ID')));
  assert.equal(new Set(ids).size, 1, 'a mailbox can tell that it is the same');
  await s.pass(30 * MINUTE, 5 * MINUTE);
  assert.equal(s.m.mail.length, 3);
  assert.equal((await s.list())[0].last.code, null);
});

/** An alert that is no stop: a sensor that is on. */
async function leak(s, id) {
  const { link, secret } = (await s.owner.call('POST', `/api/projects/${id}/links`, { name: 'Sensors' })).data;
  const say = async (value) => assert.equal((await s.hub.request('POST', `/api/in/${secret}`, { body: JSON.stringify({ leak: value }) })).status, 200);
  await say(false);
  const { revision } = (await s.owner.call('POST', `/api/links/${link.id}/fields`, { add: [{ name: 'leak' }] })).data;
  assert.equal((await s.owner.call('PATCH', `/api/projects/${id}/channels/leak`, { revision, channel: { warnHigh: 0.5 } })).status, 200);
  await say(true);
  await s.hub.live(15);
}

test('a mail about another alert that hangs does not hold up a stop', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), a = await s.real('House'), d = (await s.addMail({ detail: 1 })).data.destination;
  await s.owner.call('POST', `/api/notify/${d.id}/on`);
  let n = 0;
  s.m.answer = (line) => (line === '.' && !n++ ? null : undefined);
  await leak(s, a);
  await s.pass(2 * MINUTE);
  await s.untilMail(1);
  assert.equal((await s.list())[0].last, null, 'it is still on its way');
  await s.press(a);
  await s.pass(MINUTE);
  await s.untilMail(2);
  assert.match(readMail(s.m.mail[1]).text, /emergency stop/);
  assert.equal((await s.list())[0].last.code, null);
});

test('a wrong password is not tried every few minutes for ever, and a stop still arrives once it is right', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), a = await s.real('Line A'), d = (await s.addMail()).data.destination;
  await s.owner.call('POST', `/api/notify/${d.id}/on`);
  s.m.answer = (line) => (line.startsWith('AUTH') ? '535 no' : undefined);
  await s.press(a);
  await s.pass(3 * HOUR);
  const tries = s.m.said.filter((x) => x.startsWith('AUTH')).length;
  assert.ok(tries >= 7 && tries <= 10, `${tries} tries in three hours`);
  assert.ok((await s.alerts()).some((x) => x.kind === 'notify'), 'the app says that messages do not arrive');
  s.m.answer = () => undefined;
  await s.pass(31 * MINUTE);
  await s.untilMail(1);
});

test('it stays that way while the server says "later" or hangs up, until a sign-in works again', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), d = (await s.addMail()).data.destination, tries = () => s.m.said.filter((x) => x.startsWith('AUTH')).length;
  await s.owner.call('POST', `/api/notify/${d.id}/on`);
  let how = () => '535 no';
  s.m.answer = (line) => (line.startsWith('AUTH') ? how() : undefined);
  const other = await s.real('Line A'), a = await s.real('Line B');
  await leak(s, other);
  await s.press(a);
  await s.pass(HOUR);
  for (how of [() => '454 4.7.0 Too many login attempts', () => '421 busy', () => s.m.hangUp()]) {
    const before = tries();
    await s.pass(3 * HOUR);
    assert.ok(tries() - before <= 10, `${tries() - before} tries in three hours`); // six for the stop, three for the leak
    assert.equal((await s.list())[0].last.code, 'login-later');
  }
  s.m.answer = () => undefined;
  await s.pass(33 * MINUTE);
  await s.untilMail(2); // the stop shows that the password is right, so the leak doesn't wait for its hour
});

test('places with the same mailbox share the wait after a wrong password, and one with another password does not', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), a = await s.real('Line A'), other = await s.real('Line B'), tries = () => s.m.said.filter((x) => x.startsWith('AUTH')).length;
  for (const to of ['me@example.net', 'you@example.net']) await s.owner.call('POST', `/api/notify/${(await s.addMail({ to })).data.destination.id}/on`);
  let how = () => '535 no';
  s.m.answer = (line) => (line.startsWith('AUTH') ? how() : undefined);
  await leak(s, other);
  await s.pass(3 * HOUR);
  const first = tries();
  assert.ok(first <= 7, `${first} tries in three hours`); // as one place alone, but for the first one
  assert.deepEqual((await s.list()).map((d) => [d.last.code, d.failing]), [['login', true], ['login', true]], 'both say so');
  await s.pass(3 * HOUR);
  assert.ok(tries() - first <= 4, `${tries() - first} more tries in three hours`);
  // The right password for the same mailbox, at a place of its own, waits for nobody.
  const right = Buffer.from('\0hub@example.org\0right').toString('base64');
  s.m.answer = (line) => (line.startsWith('AUTH') && !line.endsWith(right) ? '535 no' : undefined);
  await s.owner.stepUp();
  const third = (await s.addMail({ to: 'third@example.net', password: 'right' })).data.destination;
  await s.owner.call('POST', `/api/notify/${third.id}/on`);
  await s.press(a);
  await s.pass(2 * MINUTE);
  await s.untilMail(1);
  s.m.answer = () => undefined;
  await s.pass(33 * MINUTE);
  const got = (to) => s.m.mail.filter((m) => readMail(m).head.includes(`To: <${to}>`)).map((m) => readMail(m).text).join();
  for (const to of ['me@example.net', 'you@example.net']) assert.ok(got(to).includes('Line A') && got(to).includes('Line B'), `${to}: ${got(to)}`);
  assert.deepEqual((await s.list()).map((d) => d.last.code), [null, null, null]);
});

test('places with the same mailbox: one short refusal counts once, and holds up no emergency stop', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), a = await s.real('Line A'), other = await s.real('Line B'), tries = () => s.m.said.filter((x) => x.startsWith('AUTH')).length;
  for (const to of ['me@example.net', 'you@example.net', 'us@example.net']) await s.owner.call('POST', `/api/notify/${(await s.addMail({ to })).data.destination.id}/on`);
  const refused = async (n) => {
    for (let i = 0; i < 4 && tries() === n - 3; i++) await s.pass(MINUTE / 2, MINUTE / 2); // what is new waits a minute for more
    for (let i = 0; i < 100 && tries() < n; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(tries(), n);
  };
  const busy = (line) => (line.startsWith('AUTH') ? '421 busy' : undefined);
  s.m.answer = busy;
  await s.press(a);
  await refused(3);
  s.m.answer = () => undefined;
  await s.pass(2 * MINUTE);
  await s.untilMail(3);
  // The same for a leak.
  s.m.answer = busy;
  const before = tries();
  await leak(s, other);
  await refused(before + 3);
  s.m.answer = () => undefined;
  await s.pass(3 * MINUTE);
  await s.untilMail(6);
});

test('a place that is switched off and on begins its wait anew', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), a = await s.real('Line A'), other = await s.real('Line B'), d = (await s.addMail()).data.destination;
  await s.owner.call('POST', `/api/notify/${d.id}/on`);
  s.m.answer = (line) => (line.startsWith('AUTH') ? '535 no' : undefined);
  await leak(s, a);
  await s.pass(2 * HOUR);
  await s.owner.stepUp();
  for (const what of ['off', 'on']) assert.equal((await s.owner.call('POST', `/api/notify/${d.id}/${what}`)).status, 200);
  let n = 0;
  s.m.answer = (line) => (line.startsWith('AUTH') && !n++ ? '421 busy' : undefined);
  await leak(s, other);
  await s.pass(4 * MINUTE);
  await s.untilMail(1);
});

test('the mail server is checked like any other place', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t, { names: { 'local.example.org': ['127.0.0.1'], 'mixed.example.org': [`${WEB} ${HOME}`], 'wrong.example.org': [WEB] } });
  const no = async (more, status, error) => {
    const r = await s.addMail(more);
    assert.deepEqual([r.status, r.data.error?.code ?? r.data.error], [status, error], JSON.stringify(more));
    await s.hub.advance(MINUTE / 5);
  };
  for (const host of ['local.example.org', 'mixed.example.org', 'nowhere.example.org']) await no({ host }, 400, 'bad_address');
  await no({ host: 'push.home' }, 409, 'private_address');
  for (const host of ['127.0.0.1', 'localhost', 'push.example.org:25', '', undefined, 'a.org\r\nX']) await no({ host }, 400, 'bad_host');
  for (const more of [{ from: 'a@b.org\r\nDATA' }, { to: 'a@b.org, c@d.org' }, { to: null }, { from: undefined }]) await no(more, 400, 'bad_mailbox');
  await no({ login: 'a\r\nb' }, 400, 'bad_login');
  for (const password of [undefined, '', 'a\nb']) await no({ password }, 400, 'bad_password');
  assert.deepEqual([s.tried().filter((x) => x.startsWith('to ')), await s.list()], [[], []], 'nothing was contacted or saved');

  const web = (await s.addMail()).data.destination, wrong = (await s.addMail({ host: 'wrong.example.org' })).data.destination;
  assert.equal(await s.test(wrong), 'unreached', 'its certificate is for another name');
  assert.deepEqual(s.m.said, [], 'so it is told nothing');
  const home = await s.addMail({ host: 'push.home', lan: [HOME] });
  assert.deepEqual([home.status, home.data.destination.lan], [200, true]);
  assert.equal(await s.test(home.data.destination), null, 'a mail server at home, once it is confirmed');
  s.m.said.length = 0;
  s.mails({ 'push.example.org': [HOME], 'push.home': ['192.168.7.99'] }, [HOME, WEB, '192.168.7.99']);
  assert.deepEqual([await s.test(web), await s.test(home.data.destination)], ['private', 'changed']);
  assert.deepEqual(s.m.said, []);
});

test('a mail server that stands still, or hangs up', { skip: noOpenssl }, async (t) => {
  const s = await withMail(t), d = (await s.addMail()).data.destination;
  s.mails(s.names, [HOME, WEB], { hurry: true });
  s.m.answer = (line) => (line.startsWith('MAIL') ? null : undefined);
  assert.equal(await s.test(d), 'unreached', 'it has no message yet');
  s.m.answer = (line) => (line === '.' ? null : undefined);
  assert.equal(await s.test(d), 'unanswered', 'it may have taken it');
  s.mails();
  for (const [what, code] of [['AUTH', 'login-later'], ['.', 'unanswered']]) {
    s.m.answer = (line) => (line.startsWith(what) ? s.m.hangUp() : undefined);
    assert.equal(await s.test(d), code, `hangs up at ${what}`);
  }
});
