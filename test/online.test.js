// SPDX-License-Identifier: AGPL-3.0-or-later
// "Going online": the hub's check of its own address, against right and wrong setups on this
// computer. A small stand-in plays the program in front of the hub that handles HTTPS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { explain } from '../server/address.js';
import { Hub, removeDir, tempDir, atEnd } from './support/hub.js';

const NAME = 'hub.example.org';
const noOpenssl = spawnSync('openssl', ['version']).status === 0 ? false : 'openssl is needed to make a certificate';

function certificate(t, name = NAME, days = '30') {
  const dir = tempDir();
  atEnd(t, () => removeDir(dir));
  const [key, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(dir, f));
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', days, '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`, '-keyout', key, '-out', cert], { env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
  assert.equal(r.status, 0, String(r.stderr));
  return { file: cert, key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

/** A hub known as https://hub.example.org:<port>, and what listens there. `front` gets (req, res, pass). */
async function setup(t, { front = (req, res, pass) => pass(), trust = true, name, trusted = true, known = '127.0.0.1', days, listener } = {}) {
  const c = certificate(t, name, days);
  let hubPort;
  const server = listener || https.createServer({ key: c.key, cert: c.cert }, (req, res) => {
    const pass = (headers = { 'x-forwarded-for': '203.0.113.9' }) => {
      const on = http.request({ host: '127.0.0.1', port: hubPort, method: req.method, path: req.url, headers: { ...req.headers, ...headers } }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      on.on('error', () => res.destroy());
      req.pipe(on);
    };
    front(req, res, pass);
  });
  const open = new Set();
  server.on('connection', (s) => open.add(s.on('error', () => {})));
  const close = () => {
    for (const s of open) s.destroy();
    return new Promise((r) => server.close(r));
  };
  atEnd(t, close);
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); // first, so that the hub gets another port
  const env = {
    EG_ORIGIN: `https://${NAME}:${server.address().port}`,
    NODE_OPTIONS: `--import ${pathToFileURL(path.join(import.meta.dirname, 'support/names.js')).href}`,
    TEST_NAMES: JSON.stringify({ [NAME]: known }),
    ...(trust ? { EG_TRUST_PROXY: '1' } : {}),
    ...(trusted ? { NODE_EXTRA_CA_CERTS: c.file } : {}),
  };
  const { hub, owner } = await Hub.claimed(t, env);
  hubPort = hub.port;
  if (listener === null) await close();
  const check = async () => {
    const r = await owner.call('POST', '/api/online/check');
    assert.equal(r.status, 200, r.text);
    return r.data.steps;
  };
  return { hub, owner, check };
}
const last = (steps) => [steps.at(-1).id, steps.at(-1).state, steps.at(-1).code];

test('a working address passes, step by step', { skip: noOpenssl }, async (t) => {
  const { check } = await setup(t);
  const steps = await check();
  assert.deepEqual(steps.map((s) => [s.id, s.state, s.code]), [
    ['address', 'warn', 'port'], // the test cannot use port 443
    ['name', 'warn', 'private'], // nor an address on the internet
    ['reach', 'ok', undefined], ['certificate', 'ok', undefined], ['hub', 'ok', undefined], ['visitors', 'ok', undefined],
  ]);
  assert.deepEqual(steps[1].found, ['127.0.0.1']);
  assert.ok([29, 30].includes(steps[3].daysLeft));
});

const endless = (req, res) => {
  const more = setInterval(() => res.write('<html>'.repeat(100)), 10);
  res.on('close', () => clearInterval(more));
};
const alert = net.createServer((s) => s.on('error', () => {}).once('data', () => s.end(Buffer.from([21, 3, 3, 0, 2, 2, 80])))); // "internal error"
const WRONG = {
  'the hub was not told about the program in front': [{ trust: false }, ['visitors', 'bad', 'hidden']],
  'nothing in front says who is visiting': [{ front: (req, res, pass) => pass({}) }, ['visitors', 'bad', 'claimed']],
  'the program in front does not say who is visiting': [{ trust: false, front: (req, res, pass) => pass({}) }, ['visitors', 'bad', 'silent']],
  'the program in front changes the name': [{ front: (req, res, pass) => pass({ host: 'localhost' }) }, ['hub', 'bad', 'host']],
  'the program in front does not reach the hub': [{ front: (req, res) => res.writeHead(502).end() }, ['hub', 'bad', 'gateway']],
  'the address sends visitors on': [{ front: (req, res) => res.writeHead(302, { Location: 'https://other.example.org/' }).end() }, ['hub', 'bad', 'redirect']],
  'another page answers': [{ front: endless }, ['hub', 'bad', 'other']],
  'another page repeats the question': [{ front: (req, res) => res.end(JSON.stringify({ here: req.url.split('/').pop() })) }, ['hub', 'bad', 'other']],
  'nothing listens': [{ listener: null }, ['reach', 'bad', 'refused']],
  'it is not HTTPS': [{ listener: http.createServer((req, res) => res.end()) }, ['reach', 'bad', 'not_https']],
  'it has no certificate yet': [{ listener: alert }, ['certificate', 'bad', 'none']],
  'it changes to something other than HTTP': [{ front: (req) => req.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n') }, ['reach', 'bad', 'failed']],
  'it never answers': [{ listener: net.createServer(() => {}) }, ['reach', 'bad', 'timeout']],
  'the certificate is for another name': [{ name: 'router.example.org' }, ['certificate', 'bad', 'wrong_name']],
  'the certificate is self-made': [{ trusted: false }, ['certificate', 'bad', 'self_signed']],
  'nobody knows the name': [{ known: '', listener: null }, ['name', 'bad', 'not_found']],
  'names cannot be looked up': [{ known: null, listener: null }, ['name', 'bad', 'failed']],
};
for (const [what, [options, expected]] of Object.entries(WRONG)) {
  test(`it says so when ${what}`, { skip: noOpenssl }, async (t) => {
    const { check } = await setup(t, options);
    assert.deepEqual(last(await check()), expected);
  });
}

test('a certificate that runs out soon, and an address that leads nowhere, are pointed out', { skip: noOpenssl }, async (t) => {
  const { check } = await setup(t, { days: '5', known: '127.0.0.2 127.0.0.1' });
  const steps = await check();
  assert.deepEqual(steps.slice(2, 4).map((s) => [s.id, s.state, s.code]), [['reach', 'warn', 'some'], ['certificate', 'warn', 'soon']]);
  assert.deepEqual(steps[2].dead, ['127.0.0.2']);
  assert.deepEqual(last(steps), ['visitors', 'ok', undefined]);
});

test('one check at a time, and its secret is worth nothing afterwards', { skip: noOpenssl }, async (t) => {
  let asked;
  const { hub, owner } = await setup(t, { front: (req, res, pass) => pass((asked = req.url) && undefined) });
  const answers = await Promise.all([1, 2, 3].map(() => owner.call('POST', '/api/online/check')));
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409, 409]);
  assert.match(asked, /^\/api\/online\/here\/.{20,}/);
  assert.equal((await hub.request('GET', asked)).status, 404);
  assert.equal((await owner.call('POST', '/api/online/check')).status, 200, 'and the next one can start');
});

test('an address that cannot be public is not even tried', async (t) => {
  for (const [EG_ORIGIN, code] of [[undefined, 'this-computer'], ['https://hub.lan', 'private']]) {
    const { owner } = await Hub.claimed(t, EG_ORIGIN ? { EG_ORIGIN } : {});
    assert.deepEqual((await owner.call('POST', '/api/online/check')).data.steps, [{ id: 'address', state: 'bad', code }]);
  }
});

test('the check cannot be aimed, repeated without end, or used by strangers', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  assert.equal((await hub.request('GET', `/api/online/here/${'a'.repeat(32)}`)).status, 404, 'no answer unless a check is running');
  assert.equal((await hub.request('GET', '/api/online')).status, 401);
  const aimed = await owner.call('POST', '/api/online/check', { origin: 'https://other.example.org' });
  assert.equal(aimed.data.steps[0].code, 'this-computer', 'only its own address');
  for (let i = 0; i < 9; i++) await owner.call('POST', '/api/online/check');
  assert.equal((await owner.call('POST', '/api/online/check')).status, 429);
});

test('the page learns which connections hold Control', async (t) => {
  const { owner } = await Hub.claimed(t);
  assert.deepEqual((await owner.call('GET', '/api/online')).data.control, []);
  await owner.token(['read', 'control'], { name: 'Workshop' });
  await owner.token(['read'], { name: 'Reader' });
  assert.deepEqual((await owner.call('GET', '/api/online')).data.control, ['Workshop']);
});

test('certificate and connection errors are told apart', () => {
  const is = (code, expected) => assert.deepEqual(explain(Object.assign(new Error('x'), { code })), expected);
  is('CERT_HAS_EXPIRED', { id: 'certificate', code: 'expired' });
  is('UNABLE_TO_VERIFY_LEAF_SIGNATURE', { id: 'certificate', code: 'incomplete' });
  is('EHOSTUNREACH', { id: 'reach', code: 'unreachable' });
  is('ERR_SSL_WRONG_VERSION_NUMBER', { id: 'reach', code: 'not_https' });
  is(undefined, { id: 'reach', code: 'failed' });
  is('ERR_SSL_TLSV1_UNRECOGNIZED_NAME', { id: 'certificate', code: 'none' });
});
