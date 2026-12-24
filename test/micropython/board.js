// SPDX-License-Identifier: AGPL-3.0-or-later
// The board client (hardware/micropython) on the real MicroPython, with pretend pins and sensors.
// MicroPython's version for Linux stands in for a board: the language, sockets and encryption are
// real, while pins, Wi-Fi and the watchdog are not. `npm test` does not run this, because MicroPython
// has to be built first; .github/workflows/checks.yml does both.
//   MICROPYTHON=/path/to/micropython MPY_CROSS=/path/to/mpy-cross node --test test/micropython/board.js
// The tests over HTTPS need hub.test and other.test to mean 127.0.0.1 (/etc/hosts).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { Hub, cleanEnv, hmac, removeDir, sha256, tempDir } from '../support/hub.js';
import '../board-setup.test.js'; // once more, here with the real MicroPython inside the pretend board

const micropython = process.env.MICROPYTHON;
let dir, tests, number, env;

before(() => {
  assert.ok(micropython, 'set MICROPYTHON to the program');
  dir = tempDir();
  const temp = path.join(dir, 'temp');
  fs.mkdirSync(temp);
  const made = spawnSync('python3', [path.join(import.meta.dirname, 'prepare.py'), dir], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  console.log(made.stderr.trim());
  [number, ...tests] = made.stdout.trim().split(' ');
  env = cleanEnv({ MICROPYPATH: '.frozen:test:hardware:hardware/micropython', EG_TEST_TEMP: temp, PYTHON: 'python3', PYTHONDONTWRITEBYTECODE: '1' });
});
after(() => dir && removeDir(dir));

const run = (args, more, cwd = dir) => {
  const child = spawn(micropython, args, { timeout: 120_000, killSignal: 'SIGKILL', cwd, env: { ...env, ...more } });
  const it = { log: '', child, gone: once(child, 'close') };
  for (const s of [child.stdout, child.stderr]) s.on('data', (c) => (it.log += c));
  return it;
};

test('the tests of the board client pass', { timeout: 180_000 }, async (t) => {
  const it = run(['test/run_tests.py', ...tests]);
  t.after(() => it.child.kill('SIGKILL'));
  const [code] = await it.gone;
  console.log(it.log.trim());
  assert.equal(code, 0, it.log);
  const [, ran, skipped] = it.log.match(/: (\d+) tests, 0 failed, (\d+) skipped$/m) ?? assert.fail(it.log);
  assert.deepEqual([Number(ran), Number(skipped)], [Number(number), 0], 'every test has run, and none was skipped');
});

const claimed = async (t, settings) => {
  const { hub, owner } = await Hub.claimed(t, settings);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { node, key } = (await owner.call('POST', `/api/projects/${id}/nodes`, { name: 'Pretend board' })).data;
  return { hub, owner, id, link: { EG_NODE_ID: node.id, EG_NODE_KEY: key } };
};

test('it reports to a real hub and obeys it', { timeout: 60_000 }, async (t) => {
  const { hub, owner, id, link } = await claimed(t);
  const it = run(['test/board_run.py'], { ...link, EG_URL: hub.origin, LIMITS_FILE: path.join(dir, 'temp', 'kept') });
  t.after(() => (it.child.kill('SIGKILL'), it.gone));
  const until = async (check) => {
    let values;
    for (let i = 0; i < 300; i++) {
      values = (await owner.call('GET', `/api/projects/${id}`)).data.project.values;
      if (check(values)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`not seen: ${JSON.stringify(values)}\n${it.log}`);
  };
  await until((v) => v.water_temp?.v === 19.5 && v.refill?.v === 0);
  const sent = await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: true, source: 'live hardware' });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  await until((v) => v.refill?.v === 1);
  assert.match(it.log, /the hub's limits are in force/, 'which it checks, keeps and saves');
});

const openssl = (...args) => {
  const done = spawnSync('openssl', args, { encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
};

/** A hub at https://hub.test. As on many websites, its certificate comes with an intermediate one, and all have RSA keys. */
async function overHttps(t) {
  const folder = fs.mkdtempSync(path.join(dir, 'temp', 'tls-'));
  const file = (name) => path.join(folder, name);
  const make = (name, bits, extensions, by) => openssl('req', '-x509', '-newkey', `rsa:${bits}`, '-nodes', '-days', '2', '-subj', `/CN=${name}.test`,
    ...extensions.flatMap((e) => ['-addext', e]), ...(by ? ['-CA', file(`${by}.pem`), '-CAkey', file(`${by}.key`)] : []), '-keyout', file(`${name}.key`), '-out', file(`${name}.pem`));
  for (const ca of ['right', 'wrong']) {
    make(ca, 4096, []);
    openssl('x509', '-in', file(`${ca}.pem`), '-outform', 'DER', '-out', file(`${ca}.der`));
  }
  make('between', 2048, ['basicConstraints=critical,CA:TRUE'], 'right');
  make('hub', 2048, ['basicConstraints=critical,CA:FALSE', 'subjectAltName=DNS:hub.test'], 'between');
  const it = { file, requests: 0, answerKb: 0 };
  const server = tls.createServer({ cert: ['hub.pem', 'between.pem'].map((f) => fs.readFileSync(file(f), 'utf8')).join(''), key: fs.readFileSync(file('hub.key')) }, (client) => {
    client.on('error', () => client.destroy());
    client.once('data', () => it.requests++);
    if (it.answerKb) return answerLong(client, it.answerKb, it.link);
    const inner = net.connect(it.hub.port, '127.0.0.1');
    client.pipe(inner).pipe(client);
    inner.on('error', () => client.destroy());
    client.on('close', () => inner.destroy());
  });
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  it.origin = `https://hub.test:${server.address().port}`;
  return Object.assign(it, await claimed(t, { EG_ORIGIN: it.origin }));
}

let answers = 0;
/** In place of the hub: a signed answer of about `kb` KB that switches the fan on. A client that can keep the
    hub's limits gets a new set of them each time, with as many outputs as fit. For another it is just long. */
function longAnswer(kb, link, nonce, takesLimits) {
  const answer = { serverTime: Date.now(), mode: 'live', commands: [{ id: `c${++answers}`, channel: 'fan_on', value: 1, issued: Date.now() }] };
  const room = kb * 1024 - 300; // the rest is for the head
  if (takesLimits) {
    const channels = [{ key: 'ph', kind: 'sensor', type: 'number', min: 0, max: 14 }];
    const set = { version: 1, project: 'p_pretend', revision: answers, stop: false, timeZone: 'Europe/Berlin', channels, sensors: {}, limits: {} };
    const add = (key) => {
      channels.push({ key, kind: 'actuator', type: 'boolean', min: 0, max: 1 });
      set.limits[key] = { maxOnSec: 600, restSec: 60, maxDailySec: 7200, interlocks: [{ sensor: 'ph', block: 'below', at: 5, clear: 5.5 }] };
      const text = JSON.stringify(set);
      answer.limits = { set: text, signature: hmac(link.EG_NODE_KEY, `v1:limits:${link.EG_NODE_ID}:${sha256(text)}`) };
      return JSON.stringify(answer).length;
    };
    add('fan_on');
    for (let n = 1, size = add('refill'); size + 400 < room; n++) size = add(`output_${n}`);
  }
  answer.more = '';
  answer.more = 'x'.repeat(Math.max(0, room - JSON.stringify(answer).length));
  const body = JSON.stringify(answer);
  return `HTTP/1.0 200 OK\r\nX-EG-Signature: ${hmac(link.EG_NODE_KEY, `v1:reply:${nonce}:${sha256(body)}`)}\r\n\r\n${body}`;
}

function answerLong(client, kb, link) {
  let asked = '';
  client.on('data', (c) => {
    asked += c;
    const [head, body] = asked.split('\r\n\r\n');
    if (body === undefined || body.length < Number(head.match(/Content-Length: (\d+)/)[1])) return;
    client.end(longAnswer(kb, link, head.match(/X-EG-Nonce: (\w+)/)[1], 'limits' in JSON.parse(body)));
  });
}

test('over HTTPS it talks only to a hub with the right certificate', { timeout: 60_000 }, async (t) => {
  const secure = await overHttps(t);
  const ask = async (name, ca) => {
    const it = run(['test/tls_run.py', secure.origin.replace('hub.test', name), secure.file(`${ca}.der`)], secure.link);
    await it.gone;
    return it.log.trim();
  };
  assert.match(await ask('hub.test', 'right'), /^the hub answered: .*commands/);
  assert.equal(secure.requests > 0, true);
  secure.requests = 0;
  for (const [name, ca] of [['hub.test', 'wrong'], ['other.test', 'right']]) {
    const log = await ask(name, ca);
    console.log(`${name}, ${ca} authority: ${log}`);
    assert.match(log, /^refused: cannot reach the hub: .*(cert|CERT|X509)/, 'refused because of the certificate, and nothing else');
  }
  assert.equal(secure.requests, 0, 'and nothing was sent');
});

// How small a heap the client can work with, over HTTPS and with five devices. The build in checks.yml
// has 32-bit pointers and keeps the memory of the encryption in the same heap, as a Pico W does. It is
// still an estimate: only a board can show what its own firmware and Wi-Fi leave free.
// MicroPython 1.29.0, built for the Pico W, has a heap of 193 KB (from __GcHeapStart, 0x2000fd18, to
// __GcHeapEnd, 0x20040000). A few KB are left out here for the Wi-Fi and the drivers of the buses.
const PICO_W_KB = 185;
test('how much memory it needs', { timeout: 600_000 }, async (t) => {
  const secure = await overHttps(t);
  const devices = [
    { id: 'water', driver: 'ds18b20', settings: { serial: '28-0123456789ab' }, channels: { temperature: 'water_temp' } },
    { id: 'refill', driver: 'relay', settings: { pin: 17 }, channels: { on: 'refill' }, limits: { on: { maxOnSec: 60 } } },
    { id: 'fan', driver: 'relay', settings: { pin: 18 }, channels: { on: 'fan_on' }, limits: { on: { maxOnSec: null } } },
    { id: 'ph', driver: 'ezo_ph', channels: { ph: 'ph' } },
    { id: 'ec', driver: 'ezo_ec', channels: { ec: 'ec' } },
  ];
  const hardware = path.join(dir, 'hardware');
  const clients = ['micropython/eg_board.py', 'micropython/eg_limits.py', 'eg_devices.py'].map((f) => path.join(hardware, f)).filter(fs.existsSync);
  const lines = [];
  for (const kind of ['source', 'precompiled']) {
    const board = path.join(dir, kind);
    const { node, key } = (await secure.owner.call('POST', `/api/projects/${secure.id}/nodes`, { name: kind })).data; // the hub limits how often one may call
    secure.link = { EG_NODE_ID: node.id, EG_NODE_KEY: key };
    fs.cpSync(path.join(hardware, 'drivers'), path.join(board, 'drivers'), { recursive: true });
    fs.writeFileSync(path.join(board, 'devices.json'), JSON.stringify({ interface: 1, devices, io: { scl: 5, sda: 4, onewire_pin: 22 } }));
    fs.writeFileSync(path.join(board, 'node.env'), `EG_URL=${secure.origin}\nEG_NODE_ID=${secure.link.EG_NODE_ID}\nEG_NODE_KEY=${secure.link.EG_NODE_KEY}\nWIFI_SSID=x\nWIFI_PASSWORD=x\n`);
    fs.copyFileSync(secure.file('right.der'), path.join(board, 'ca.der'));
    const approve = spawnSync('python3', [path.join(hardware, 'devices.py'), '--drivers', path.join(board, 'drivers'), 'approve', path.join(board, 'devices.json')], { input: 'yes\n', encoding: 'utf8', env });
    assert.equal(approve.status, 0, approve.stdout + approve.stderr);
    for (const file of clients) {
      const name = path.basename(file, '.py');
      if (kind === 'source') fs.copyFileSync(file, path.join(board, `${name}.py`));
      else assert.equal(spawnSync(process.env.MPY_CROSS, ['-o', path.join(board, `${name}.mpy`), file]).status, 0);
    }
    const limits = ['limits.a', 'limits.b'].map((f) => path.join(board, f));
    // Runs one stage: nothing but the pretend hardware, importing the client, or ten rounds with the hub or with long answers.
    const attempt = async (stage, heap, answerKb = 0) => {
      secure.answerKb = answerKb;
      for (const f of limits) fs.rmSync(f, { force: true });
      const it = run(['-X', `heapsize=${heap}K`, path.join(dir, 'test/memory_run.py'), stage], { MICROPYPATH: '.frozen:' }, board);
      const [code] = await it.gone;
      const count = (what) => Number(it.log.match(new RegExp(`^${what}: (\\d+)$`, 'm'))?.[1] ?? 0);
      const ended = code === 0 && /^finished$/m.test(it.log);
      const [good, on] = [count('good syncs'), count('switched on')];
      assert.ok(on <= good, `only a good answer switches anything on: ${kind}, ${stage}, ${heap} KB:\n${it.log}`);
      if (stage === 'run' && !ended && /^in use after the import/m.test(it.log)) lines.push(`  it stopped with ${heap} KB: ${it.log.trim().split('\n').at(-1)}`);
      return { log: it.log, ended, good, on, ok: ended && !/memory|fault|too large|ignored limits|not understood/i.test(it.log) && (stage !== 'run' || good === 10) };
    };
    const asOnAPicoW = async (answerKb) => {
      let [good, log] = [0, ''];
      for (let i = 0; i < 5; i++) {
        const pico = await attempt('run', PICO_W_KB, answerKb);
        assert.ok(pico.ended, `without enough memory it must go on: ${pico.log}`);
        good += pico.good;
        log += pico.log;
      }
      return { good, log };
    };
    /** The smallest number above `low` that will do. `high` is known to. */
    const smallest = async (low, high, willDo) => {
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (await willDo(middle)) high = middle;
        else low = middle;
      }
      return high;
    };
    for (const [stage, answerKb, words] of [['nothing', 0, 'the pretend hardware alone'], ['import', 0, 'importing'], ['run', 0, 'ordinary exchanges'], ['run', 10, 'answers of 10 KB'], ['run', 35, 'answers of 35 KB']]) {
      const roomy = await attempt(stage, 4096, answerKb);
      assert.ok(roomy.ok, `${kind}, ${words}, with plenty of memory:\n${roomy.log}`);
      if (answerKb && !fs.existsSync(limits[0])) assert.ok(roomy.on > 0, roomy.log); // with limits, outputs begin with a break
      const heap = await smallest(4, 1024, async (kb) => (await attempt(stage, kb, answerKb)).ok);
      const inUse = roomy.log.match(/in use after the \w+: \d+/g)?.at(-1);
      lines.push(`${kind}, ${words}: from a heap of about ${heap} KB${inUse ? `, ${inUse} bytes` : ''}`);
      if (stage !== 'run') continue;
      const { good, log } = await asOnAPicoW(answerKb);
      lines.push(`  with ${PICO_W_KB} KB, as on a Pico W: ${good} of 50 worked`);
      // A single one may fail, depending on how the memory happens to be divided.
      if (!answerKb) assert.ok(good >= 49, `ordinary exchanges no longer fit in the memory of a Pico W (${good} of 50):\n${log}`);
    }
    const tooLong = await smallest(0, 36, async (kb) => (await asOnAPicoW(kb)).good < 50);
    lines.push(`${kind}: with ${PICO_W_KB} KB, answers of up to about ${tooLong - 1} KB work every time`);
  }
  console.log(`MEMORY of MicroPython here, with ${clients.length} files of the client\n${lines.join('\n')}\nEND OF MEMORY`);
});
