// SPDX-License-Identifier: AGPL-3.0-or-later
// Live and simulated data never mix, live views end with the sign-in that opened them, and
// strangers cannot push the owner's history out of the audit log.
// Runs in this process with a simulated controller.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TANK } from '../tools/lib/designs.js';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-test-'));
process.env.EG_DATA_DIR = dataDir;
process.env.EG_ORIGIN = '';
process.env.EG_SCRYPT_N = '16384';
const store = await import('../server/store.js');
const { col, db, audit, auditTail } = store;
const S = await import('../server/security.js');
const { cfg } = await import('../server/config.js');
const { registerProjects } = await import('../server/projects.js');
const { registerTelemetry, sourceName, queueCommand } = await import('../server/telemetry.js');
const HUB_STARTED = performance.now(), UPTIME = os.uptime(), DATE = Date.now(); // give or take the time it takes to load
const { registerAuth, loadSession } = await import('../server/auth.js');
const { registerMcp } = await import('../server/mcp.js');
const { registerOAuth } = await import('../server/oauth.js');
const { registerAutomation } = await import('../server/automation.js');

after(() => {
  db.close(); // Windows cannot delete an open database
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const routes = new Map();
const add = (method, pattern, { before }, handler) => routes.set(`${method} ${pattern}`, (ctx) => {
  before?.(ctx);
  return handler(ctx);
});
for (const register of [registerProjects, registerTelemetry, registerAuth, registerMcp, registerOAuth, registerAutomation]) register(add);
const response = () => ({ req: {}, getHeader: () => undefined, setHeader: () => {}, removeHeader: () => {} });
const call = (key, params = {}, body = {}, more = {}) =>
  routes.get(key)({ params, body, session: { hash: 'h_owner', sudoUntil: Infinity }, device: { id: 'd_owner', name: 'PC' }, cookies: {}, at: cfg, req: { headers: {} }, res: response(), ip: '', query: new URLSearchParams(), ...more });

function setup() {
  const { id } = call('POST /api/projects', {}, { name: 'Tank', tier: 1 }).project;
  call('PUT /api/projects/:id/design', { id }, TANK);
  const { node, key } = call('POST /api/projects/:id/nodes', { id });
  const source = (sim) => call('PATCH /api/projects/:id', { id }, { sim });
  const command = (value) => call('POST /api/projects/:id/commands', { id }, { channel: 'valve_open', value, source: sourceName(col.projects.get(id)) });
  /** One signed sync from the simulated controller. Returns the commands it was given. */
  const sync = (values = {}, whole = false, { acks, limits, from = { node, key } } = {}) => {
    const { node, key } = from;
    const raw = Buffer.from(JSON.stringify({ values, acks, limits }));
    const [ts, nonce] = [String(Date.now()), S.rid(12)];
    const sig = S.hmacHex(key, `v1:${node.id}:${ts}:${nonce}:${S.sha256(raw)}`);
    let reply;
    const res = { writeHead: () => {}, end: (text) => (reply = JSON.parse(text)) };
    call('POST /api/node/v1/sync', {}, JSON.parse(raw), { raw, res, req: { headers: { 'x-eg-node': node.id, 'x-eg-timestamp': ts, 'x-eg-nonce': nonce, 'x-eg-signature': sig } } });
    return whole ? reply : reply.commands.map((c) => c.value);
  };
  const values = () => call('GET /api/projects/:id', { id }).project.values;
  const history = async () => (await call('GET /api/projects/:id/history', { id }, {}, { query: new URLSearchParams('channel=valve_open') })).points.map((p) => p[1]);
  return { id, node: node.id, source, command, sync, values, history };
}
function agent(scopes) {
  const { id, token } = call('POST /api/ai/tokens', {}, { name: 'Agent', scopes });
  const read = ({ result: { isError, content } }) => {
    if (isError) throw new Error(content[0].text);
    return JSON.parse(content[0].text);
  };
  /** Tools answer at once, except for one that reads history. */
  const tool = (name, args) => {
    const reply = call('POST /mcp', {}, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { req: { headers: { authorization: `Bearer ${token}` } } });
    return reply instanceof Promise ? reply.then(read) : read(reply);
  };
  return { id, tool };
}

test('a command from before a switch to simulation never reaches the hardware', () => {
  const p = setup();
  p.source(false);
  p.command(70);
  p.source(true);
  p.source(false);
  assert.deepEqual(p.sync(), []);
  p.command(30);
  assert.deepEqual(p.sync(), [30], 'new commands do');
});

test("removing an agent cancels its waiting commands, and nobody else's", () => {
  const p = setup();
  p.source(false);
  call('PATCH /api/projects/:id', { id: p.id }, { aiControl: true });
  const a = agent(['read', 'control']);
  assert.equal(a.tool('send_command', { project_id: p.id, channel: 'valve_open', value: 77, source: 'live hardware' }).status, 'pending');
  call('DELETE /api/ai/tokens/:id', { id: a.id });
  assert.deepEqual(p.sync(), []);
  p.command(20);
  agent(['read']);
  assert.deepEqual(p.sync(), [20]);
});

test('simulated values are never presented as live readings, nor the reverse', async () => {
  const p = setup();
  const a = agent(['read']);
  const seen = () => a.tool('get_telemetry', { project_id: p.id, channel: 'valve_open' });
  p.command(60);
  assert.deepEqual(await p.history(), [60]);
  await sleep(5);
  p.source(false);
  assert.deepEqual([p.values(), await p.history()], [{}, []]);
  const now = await seen();
  assert.deepEqual([now.source, now.latest, now.history], ['live hardware', {}, []]);
  await sleep(5);
  p.sync({ valve_open: 11 });
  assert.equal(p.values().valve_open.v, 11);
  assert.deepEqual(await p.history(), [11]);
  await sleep(5);
  p.source(true);
  assert.equal(p.values().valve_open.v, 25, 'the simulator starts afresh, at once');
  await sleep(5);
  p.command(65);
  const simulated = await p.history();
  assert.deepEqual([simulated[0], simulated.at(-1), simulated.includes(11)], [60, 65, false], 'each source keeps its own history');
  await sleep(5);
  p.source(false);
  assert.deepEqual(await p.history(), [11]);
});

test('a project that was never switched keeps all of its history', async () => {
  const p = setup();
  p.command(60);
  p.command(61);
  assert.deepEqual(await p.history(), [60, 61]);
  call('PATCH /api/projects/:id', { id: p.id }, { sim: true, name: 'Renamed' });
  assert.deepEqual(await p.history(), [60, 61], 'an unchanged setting is not a switch');
});

test('a source that is switched while a long chart is being read does not get into it', async () => {
  const p = setup(), a = agent(['read']);
  p.command(60);
  await sleep(5);
  const charts = [
    call('GET /api/projects/:id/history', { id: p.id }, {}, { query: new URLSearchParams('channel=valve_open&minutes=43200') }).then((r) => [r.source, r.points]),
    a.tool('get_telemetry', { project_id: p.id, channel: 'valve_open', minutes: 43_200 }).then((r) => [r.source, r.history]),
  ];
  p.source(false);
  for (const t = Date.now(); Date.now() < t + 3; ); // not in the same millisecond, and without giving the charts a turn
  p.sync({ valve_open: 11 });
  for (const [source, points] of await Promise.all(charts)) assert.deepEqual([source, points.map((x) => x[1])], ['simulation', [60]]);
  assert.deepEqual(await p.history(), [11]);
});

/* ----- live views ----- */

let count = 0;
function signIn() {
  const n = ++count;
  col.devices.put(`d_${n}`, { id: `d_${n}`, name: 'Phone', status: 'trusted', tokenHash: S.sha256(`dev${n}`) });
  const session = { id: `s_${n}`, hash: S.sha256(`ses${n}`), deviceId: `d_${n}`, created: Date.now(), lastSeen: Date.now(), saved: Date.now(), sudoUntil: Infinity };
  col.sessions.put(session.hash, session);
  return { n, at: cfg, session, device: col.devices.get(`d_${n}`), cookies: { [cfg.cookie.session]: `ses${n}`, [cfg.cookie.device]: `dev${n}` } };
}
function watch(id, { session }) {
  const res = new EventEmitter();
  Object.assign(res, { got: [], ended: false, writeHead: () => {}, write: (x) => res.got.push(x), end: () => { res.ended = true; res.emit('close'); } });
  call('GET /api/projects/:id/stream', { id }, {}, { session, res });
  return res;
}

test('a live view closes at once when its sign-in ends, however it ends', async (t) => {
  const p = setup();
  const password = 'correct horse battery staple 42';
  col.meta.put('owner', { username: 'kurt', pwHash: await S.hashPassword(password), recovery: [] });
  const me = signIn();
  const mine = watch(p.id, me);
  const endings = {
    'sign-out': (s) => call('POST /api/auth/logout', {}, {}, s),
    'session ended from another device': (s) => call('DELETE /api/sessions/:id', { id: s.session.id }, {}, me),
    'device revoked': (s) => call('POST /api/devices/:id/revoke', { id: s.device.id }, {}, me),
    'password changed': () => call('POST /api/auth/password', {}, { current: password, next: 'another long passphrase 77' }, me),
    'signed in again on the same device': (s) => {
      col.devices.update(s.device.id, { preauthUntil: Date.now() + 60_000 });
      return call('POST /api/auth/continue', {}, {}, s);
    },
    'sign-in found to be expired': (s) => {
      s.session.lastSeen = 0;
      loadSession({ at: cfg, cookies: s.cookies });
    },
  };
  for (const [name, end] of Object.entries(endings)) {
    await t.test(name, async () => {
      const other = signIn();
      const view = watch(p.id, other);
      p.command(10);
      assert.match(view.got.at(-1), /valve_open/);
      await end(other);
      assert.equal(view.ended, true);
      const before = view.got.length;
      p.command(20);
      assert.equal(view.got.length, before, 'nothing more is sent');
    });
  }
  assert.equal(mine.ended, false, 'other live views stay open');
  mine.end();
});

test('a live view whose browser has stalled is cut off, and never written to again', () => {
  const p = setup();
  const stalled = () => {
    const s = signIn();
    const res = watch(p.id, s);
    // As a real response behaves: it ends only when the browser has read everything, and a
    // write after end() is an error that would stop the hub.
    let ended = false;
    res.end = () => (ended = true);
    res.destroy = () => (res.destroyed = true);
    res.write = (x) => { assert.ok(!ended && !res.destroyed, 'write after end'); res.got.push(x); };
    return [res, s];
  };
  const [revoked, s] = stalled();
  revoked.writableNeedDrain = true;
  call('POST /api/devices/:id/revoke', { id: s.device.id });
  assert.ok(revoked.destroyed, 'nothing still buffered may reach it');
  p.command(30);

  const [slow] = stalled();
  slow.writableLength = 5_000_000;
  p.command(31);
  p.command(32);
  assert.ok(slow.destroyed, 'nor may it use up memory for ever');
  assert.ok(slow.listenerCount('error') > 0, 'a broken connection is not a crash');
});

test('every live reading says which source it came from', () => {
  const p = setup();
  const view = watch(p.id, signIn());
  p.source(false);
  p.sync({ valve_open: 11 });
  p.source(true);
  p.command(10);
  const seen = view.got.filter((x) => x.startsWith('event: telemetry')).map((x) => JSON.parse(x.split('data: ')[1])).map((d) => [d.sim, d.v.valve_open]);
  assert.deepEqual(seen, [[false, 11], [true, 25], [true, 10]]);
  view.end();
});

test('a browser that reconnects is told which source the project uses', () => {
  const p = setup();
  const hello = () => { const v = watch(p.id, signIn()); v.end(); return JSON.parse(v.got[0].split('data: ')[1]).sim; };
  assert.equal(hello(), true);
  p.source(false);
  assert.equal(hello(), false);
});

test('a sign-in that could not be saved leaves the browser trusted', async () => {
  const password = 'correct horse battery staple 42';
  col.meta.put('owner', { username: 'kurt', pwHash: await S.hashPassword(password), recovery: [S.sha256(S.normalizeRecovery('AAAA-BBBB-CCCC'))] });
  const s = signIn();
  db.exec("CREATE TEMP TRIGGER broken BEFORE DELETE ON docs WHEN OLD.col = 'sessions' BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END");
  await assert.rejects(async () => call('POST /api/auth/login', {}, { username: 'kurt', password, code: 'AAAA-BBBB-CCCC' }, s), /simulated disk error/);
  db.exec('DROP TRIGGER broken');
  assert.equal(col.devices.get(s.device.id).tokenHash, S.sha256(s.cookies[cfg.cookie.device]), 'its cookie still works');
  assert.ok(col.sessions.get(s.session.hash));
});

test('a sign-in that could not be saved leaves the live views of that browser open', async () => {
  const password = 'correct horse battery staple 42', p = setup(), s = signIn();
  col.meta.put('owner', { username: 'kurt', pwHash: await S.hashPassword(password), recovery: [S.sha256(S.normalizeRecovery('AAAA-BBBB-CCCC'))] });
  const view = watch(p.id, s), again = () => call('POST /api/auth/login', {}, { username: 'kurt', password, code: 'AAAA-BBBB-CCCC' }, s);
  db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON audit WHEN NEW.action = 'login' BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END");
  await assert.rejects(async () => again(), /simulated disk error/);
  db.exec('DROP TRIGGER broken');
  assert.equal(view.ended, false);
  p.command(10);
  assert.match(view.got.at(-1), /valve_open/);
  await again();
  assert.equal(view.ended, true, 'and once it is saved they end');
});

/* ----- audit log ----- */

test('a flood of sign-in attempts does not flood the audit log', async () => {
  const attempt = (ip) => assert.rejects(async () => call('POST /api/auth/login', {}, { username: 'kurt', password: 'wrong', code: '1' }, { ip }));
  const rows = () => db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'login_throttled'").get().n;
  for (let i = 0; i < 60; i++) await attempt('10.0.0.1');
  assert.equal(rows(), 1, 'one entry says that it is happening');
  for (let i = 0; i < 600; i++) await attempt(`10.0.${i >> 8}.${i & 255}`);
  assert.ok(rows() <= 20, `many addresses: ${rows()}`);
});

test("strangers and agents cannot push out the owner's history", () => {
  audit('owner', 'marker', 'must survive');
  audit('ai:Agent', 'output_limits_refused', 'must survive too');
  db.exec('BEGIN');
  for (let i = 0; i < 45_000; i++) audit(i % 2 ? 'anonymous' : 'ai:Agent', i % 2 ? 'noise' : 'mcp:get_telemetry');
  db.exec('COMMIT');
  assert.ok(auditTail(150).some((a) => a.action === 'marker' || a.actor === 'owner'), 'recent owner activity stays visible');
  store.pruneAudit();
  const kept = (action) => db.prepare('SELECT COUNT(*) AS n FROM audit WHERE action = ?').get(action).n;
  assert.equal(kept('marker'), 1);
  assert.equal(kept('output_limits_refused'), 1, 'an agent cannot hide what it did behind a flood of reads');
  db.exec('BEGIN');
  for (let i = 0; i < 25_000; i++) audit('anonymous', 'noise');
  db.exec('COMMIT');
  store.pruneAudit();
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM audit').get().n < 30_000, 'and the log stays bounded');
  const tail = auditTail(150);
  assert.ok(tail.length <= 150 && tail.every((a, i) => !i || a.ts <= tail[i - 1].ts), 'newest first');
});

// The controller confirms every command that it has not confirmed yet.
const confirmAll = (p) => p.sync({}, false, { acks: p.sync({}, true).commands.map((c) => c.id) });

test('a command for the other source is refused, and only "off" works without naming one', async () => {
  const p = setup();
  call('PATCH /api/projects/:id', { id: p.id }, { aiControl: true });
  const a = agent(['read', 'control']);
  const send = (value, source) => call('POST /api/projects/:id/commands', { id: p.id }, { channel: 'valve_open', value, source });
  const code = (expected) => (e) => (e.status === 409 && e.code === expected) || e.message.startsWith(expected);
  p.source(false);
  for (const by of [send, (value, source) => a.tool('send_command', { project_id: p.id, channel: 'valve_open', value, source })]) {
    confirmAll(p); // nothing is waiting any more
    const refused = (args, expected) => assert.throws(() => by(...args), code(expected));
    refused([40, 'simulation'], 'source_changed');
    refused([40, ''], 'source_changed');
    refused([40], 'source_missing');
    assert.deepEqual(p.sync(), []);
    assert.equal(by(40, 'live hardware').source, 'live hardware');
    assert.deepEqual(p.sync(), [40]);
    for (const source of ['simulation', undefined, 'nonsense']) {
      by(0, source);
      assert.deepEqual(p.sync(), [0]);
    }
  }
  p.source(true);
  assert.throws(() => send(40, 'live hardware'), code('source_changed'));
  assert.equal(send(40).source, 'simulation');
  assert.equal((await call('GET /api/projects/:id/history', { id: p.id }, {}, { query: new URLSearchParams('channel=valve_open') })).source, 'simulation');
});

/* ----- a button press that arrives late ----- */

const { hubClock } = await import('../server/clock.js');
const tooLate = (e) => e.status === 409 && e.code === 'too_late';
const overtaken = (e) => e.status === 409 && e.code === 'overtaken'; // the page has the right time, so it need not ask for it again
const press = (p, value, ago, more) => call('POST /api/projects/:id/commands', { id: p.id }, { channel: 'valve_open', value, source: sourceName(col.projects.get(p.id)), pressed: hubClock() - ago, ...more });
/** A project in a hub that has been running for a while. */
function later(t, sim = false) {
  const real = performance.now.bind(performance);
  let skipped = 60_000;
  t.mock.method(performance, 'now', () => real() + skipped);
  const p = setup();
  p.source(sim);
  return { ...p, skip: (ms) => (skipped += ms) };
}

test('a press from before the hub restarted is refused: an "off" since then may be forgotten', (t) => {
  // However long the tests before this one took: then all three clocks that the hub compares have to say so.
  t.mock.method(performance, 'now', () => HUB_STARTED + 10_000);
  t.mock.method(os, 'uptime', () => UPTIME + 10);
  t.mock.method(Date, 'now', () => DATE + 10_000);
  assert.throws(() => press(setup(), 40, 25_000), tooLate);
});

test('a press delivered late is refused, in simulation and live', (t) => {
  const p = later(t);
  for (const sim of [true, false]) {
    p.source(sim);
    assert.throws(() => press(p, 40, 31_000), tooLate);
    assert.throws(() => press(p, 40, -1_000), tooLate, 'a time the hub never gave out');
    for (const pressed of ['', null, '2026-01-01', NaN, {}]) assert.throws(() => press(p, 40, 0, { pressed }), (e) => e.status === 400);
    press(p, 40, 20_000);
  }
  assert.deepEqual(p.sync(), [40], 'only the press that was in time');
});

test('the 30 seconds count from the press, not from its arrival', (t) => {
  const p = later(t);
  press(p, 40, 25_000);
  p.skip(6_000);
  assert.deepEqual(p.sync(), []);
});

test('a waiting command expires on time even if the clock of the hub is set back', (t) => {
  const p = later(t);
  p.command(40);
  p.skip(31_000);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 3_600_000 });
  assert.deepEqual(p.sync(), []);
});

test('a command does not outlive a sleep of the hub, during which its own clock stood still', (t) => {
  const p = later(t);
  p.command(40);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 });
  assert.deepEqual(p.sync(), []);
});

test('the controller is told the true age of a press, whatever the clock of the hub did since', (t) => {
  const p = later(t);
  const age = () => { const { serverTime, commands } = p.sync({}, true); return serverTime - commands[0].issued; };
  press(p, 40, 20_000);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 3_600_000 });
  p.skip(5_000);
  assert.ok(Math.abs(age() - 25_000) < 1_000);
  press(p, 50, -200); // the estimate of a browser may be a little ahead
  assert.ok(age() >= 0);
});

test('an older press that arrives after a newer one changes nothing', (t) => {
  const p = later(t);
  p.source(false);
  press(p, 10, 1_000);
  assert.throws(() => press(p, 100, 15_000), (e) => overtaken(e) && /newer press/.test(e.message));
  assert.deepEqual(p.sync(), [10]);
  const before = { pressed: hubClock() - 500 }; // however long the "off" takes to be written down
  press(p, 0, 20_000); // "off" always counts
  assert.throws(() => press(p, 100, 0, before), (e) => overtaken(e) && /"off" reached/.test(e.message));
  assert.deepEqual(p.sync(), [0]);
});

test('of an "off" and an "on" at the very same moment, "off" wins', (t) => {
  const p = later(t);
  t.mock.method(performance, 'now', () => 500_000);
  press(p, 0, 0);
  assert.throws(() => press(p, 70, 0), overtaken);
});

test('what an agent sends never uses up, replaces or undoes what the owner sends', () => {
  const p = setup();
  p.source(false);
  call('PATCH /api/projects/:id', { id: p.id }, { aiControl: true });
  const a = agent(['read', 'control']);
  const byAgent = (value) => a.tool('send_command', { project_id: p.id, channel: 'valve_open', value, source: 'live hardware' });
  p.command(0);
  assert.throws(() => byAgent(70), /owner_command_waiting/);
  assert.deepEqual(p.sync(), [0], 'the "off" of the owner is still there');
  assert.throws(() => byAgent(70), /owner_command_waiting/, 'it was sent, but nobody has confirmed it yet');
  confirmAll(p);
  p.command(40);
  byAgent(0);
  assert.deepEqual(p.sync(), [0], 'an agent may always switch off');
  confirmAll(p);
  assert.throws(() => { for (let i = 0; i < 121; i++) byAgent(i % 2 ? 50 : 60); }, /rate_limited/);
  p.command(30);
  p.command(0);
  assert.deepEqual(p.sync(), [0]);
});

test('an "off" stays until the controller confirms it', (t) => {
  const p = later(t);
  const offs = () => p.sync({}, true).commands;
  p.command(0);
  p.skip(3_600_000); // the controller was away for an hour
  const [first] = offs();
  assert.equal(first.value, 0);
  assert.equal(offs()[0].id, first.id, 'sent again: that reply may have been lost');
  assert.deepEqual(p.sync({}, false, { acks: [first.id] }), []);

  p.command(0);
  p.command(40);
  assert.deepEqual(p.sync(), [40], 'a newer command of the owner replaces it');
  assert.deepEqual(p.sync(), [], 'and is sent only once');

  p.command(0);
  const [old] = offs();
  p.skip(6 * 60_000);
  const [next] = offs();
  assert.equal(next.value, 0, 'however long that takes');
  assert.notEqual(next.id, old.id, 'the owner has heard that the first one was never confirmed');
});

test("no detour lets an agent remove or undo the owner's \"off\"", (t) => {
  const p = later(t);
  call('PATCH /api/projects/:id', { id: p.id }, { aiControl: true });
  const a = agent(['read', 'design', 'control']);
  const byAgent = (value) => a.tool('send_command', { project_id: p.id, channel: 'valve_open', value, source: 'live hardware' });
  for (const own of [0, 40]) {
    p.command(own);
    byAgent(0);
    assert.throws(() => byAgent(50), /owner_command_waiting/, 'not after switching it off first either');
    assert.deepEqual(p.sync(), [0]);
    assert.throws(() => byAgent(50), /owner_command_waiting/);
  }
  call('PATCH /api/projects/:id', { id: p.id }, { aiControl: false });
  call('DELETE /api/ai/tokens/:id', { id: a.id });
  assert.deepEqual(p.sync(), [0], 'an "off" stays, whoever sent it');

  const b = agent(['read', 'design']);
  const channels = col.projects.get(p.id).channels.map(({ sim: _, ...c }) => c);
  for (const change of [channels.filter((c) => c.key !== 'valve_open'), channels.map((c) => (c.key === 'valve_open' ? { ...c, min: 5 } : c))]) {
    assert.throws(() => b.tool('set_channels', { project_id: p.id, revision: col.projects.get(p.id).revision, channels: change }), /output_limits/);
  }
  assert.deepEqual(p.sync(), [0]);
  p.source(true);
  b.tool('set_channels', { project_id: p.id, revision: col.projects.get(p.id).revision, channels: channels.filter((c) => c.key !== 'valve_open') });
});

test('an "off" finds its controller even if the reading of that output is missing', () => {
  const p = setup();
  p.source(false);
  const other = { from: call('POST /api/projects/:id/nodes', { id: p.id }) };
  p.command(0);
  assert.deepEqual([p.sync(), p.sync({}, false, other)], [[0], [0]], 'nobody has reported it yet, so all of them get it');
  p.command(40);
  assert.deepEqual([p.sync(), p.sync({}, false, other)], [[], []], 'an "on" waits until that is known');

  p.sync({ valve_open: 1, tank_level: 5 });
  p.sync({ water_temp: 20 }, false, other);
  p.source(true);
  p.source(false);
  p.sync({ tank_level: 5 }); // this time without the valve
  p.command(0);
  assert.deepEqual([p.sync({}, false, other), p.sync()], [[], [0]]);
  p.sync({ valve_open: 0 }, false, other); // the owner moved it to the other controller
  const [again] = p.sync({}, true).commands;
  assert.equal(again.value, 0, 'the first one had it on, and has not confirmed yet that it is off');
  assert.deepEqual([p.sync({}, false, other), p.sync({}, false, { acks: [again.id] })], [[0], []]);
});

test('an "off" for all controllers is done once each has confirmed it, and a newer "on" ends it', () => {
  const p = setup();
  p.source(false);
  const other = { from: call('POST /api/projects/:id/nodes', { id: p.id }) };
  p.command(0);
  const [{ id }] = p.sync({}, true, other).commands;
  assert.deepEqual(p.sync({}, false, { ...other, acks: [id] }), [], 'this one has confirmed it');
  assert.deepEqual(p.sync(), [0], 'the other one still gets it');
  assert.deepEqual(p.sync({}, false, { acks: [id] }), []);

  p.command(0);
  const late = p.sync({}, true).commands[0].id;
  p.sync({}, false, other);
  p.sync({ valve_open: 0 });
  p.command(40);
  assert.deepEqual(p.sync({}, false, { acks: [late] }), [40]);
  for (let i = 0; i < 3; i++) assert.deepEqual([p.sync({}, false, other), p.sync()], [[], []], 'the old "off" never comes back');
});

test('a controller that was replaced does not get the commands of the new one', () => {
  const p = setup();
  p.source(false);
  const other = { from: call('POST /api/projects/:id/nodes', { id: p.id }) };
  p.sync({ valve_open: 1 }, false, other);
  col.nodes.get(p.node).channels = ['valve_open']; // as saved before a restart
  p.sync({ valve_open: 1 }, false, other);
  p.command(0);
  assert.deepEqual([p.sync({}, false, other), p.sync()], [[0], []]);
});

test('an "off" survives a visit to the simulation, and does not follow a new range', () => {
  const p = setup();
  p.source(false);
  p.command(0);
  p.source(true);
  p.command(60);
  p.command(0);
  assert.deepEqual(p.sync(), [0], 'the one from before, and nothing of what the simulation did');
  p.source(false);
  assert.deepEqual(p.sync(), [0]);
  const { channels } = col.projects.get(p.id);
  const min = (n) => call('PUT /api/projects/:id/design', { id: p.id }, { channels: channels.map((c) => (c.key === 'valve_open' ? { ...c, min: n } : c)) });
  assert.throws(() => min(5), { code: 'off_would_move' });
  const { doc, base } = call('GET /api/projects/:id/automation', { id: p.id });
  const safe = () => call('PUT /api/projects/:id/automation', { id: p.id }, { base, doc: { ...doc, limits: { valve_open: { safe: 5 } } } });
  assert.throws(safe, { code: 'output_not_off' }, 'on live hardware not while it waits');
  p.source(true);
  safe();
  min(5);
  p.source(false);
  p.command(5);
  assert.deepEqual(p.sync(), [5]);
  min(0);
  assert.deepEqual(p.sync(), [5], 'where the owner set it');
});

test('an "off" from before the first controller connects does not become a higher value with a new range', () => {
  const p = setup();
  p.source(false);
  p.command(0);
  const { doc, base } = call('GET /api/projects/:id/automation', { id: p.id });
  call('PUT /api/projects/:id/automation', { id: p.id }, { base, doc: { ...doc, limits: { valve_open: { safe: 5 } } } });
  call('PUT /api/projects/:id/design', { id: p.id }, { channels: col.projects.get(p.id).channels.map((c) => (c.key === 'valve_open' ? { ...c, min: 5 } : c)) });
  assert.deepEqual(p.sync(), [0], 'not 5, which could mean "run" to a controller that keeps no limits');
});

test('a new range never turns a waiting "off" into a value that runs something backwards', () => {
  const range = (min, max) => ({ type: 'number', min, max });
  const onOff = { type: 'boolean', min: 0, max: 1 };
  for (const [name, before, after, off] of [
    ['a minimum that becomes negative', range(0, 100), range(-100, 100), 0],
    ['a negative minimum that becomes 0', range(-100, 100), range(0, 100), 0],
    ['a range below 0 that becomes one above it', range(-100, -20), range(0, 100), -20],
    ['a number that becomes on/off', range(-10, 100), onOff, 0],
    ['an on/off that becomes a number', onOff, range(-50, 50), 0],
  ]) {
    const p = setup();
    p.source(false);
    const design = (to) => call('PUT /api/projects/:id/design', { id: p.id }, { channels: col.projects.get(p.id).channels.map((c) => (c.key === 'valve_open' ? { ...c, initial: undefined, ...to } : c)) });
    design(before);
    p.command(off);
    design(after);
    assert.deepEqual(p.sync(), [0], name);
  }
});

test('the owner hears of a press that the controller did not carry out, and the next one counts', (t) => {
  const p = later(t);
  const seen = [];
  const res = Object.assign(new EventEmitter(), { writeHead: () => {}, write: (x) => seen.push(x), end: () => {} });
  call('GET /api/projects/:id/stream', { id: p.id }, {}, { res });
  const states = () => seen.join('').split('\n\n').filter((x) => /event: command\n/.test(x)).map((x) => JSON.parse(x.match(/data: (.*)/)[1]).status);
  p.command(40);
  assert.deepEqual(p.sync(), [40]);
  p.skip(29_000);
  p.sync(); // it never confirms it
  assert.equal(states().includes('expired'), false);
  p.skip(2_000);
  p.sync();
  assert.equal(states().at(-1), 'expired');
  p.command(40);
  assert.deepEqual(p.sync(), [40]);
  res.emit('close');
});

test('messages without a valid signature do not use up the limit of a controller', () => {
  const p = setup();
  p.source(false);
  for (let i = 0; i < 400; i++) assert.throws(() => call('POST /api/node/v1/sync', {}, {}, { raw: Buffer.from('{}'), req: { headers: { 'x-eg-node': p.node, 'x-eg-timestamp': String(Date.now()), 'x-eg-nonce': S.rid(12), 'x-eg-signature': '0'.repeat(64) } } }), (e) => e.status === 401 || e.status === 429);
  p.command(40);
  assert.deepEqual(p.sync(), [40]);
});

test('a late "off" is always accepted, and an "on" pressed before it cannot undo it', (t) => {
  const p = later(t);
  press(p, 70, 5_000);
  const before = { pressed: hubClock() - 1_000 }; // however long the "off" takes to be written down
  press(p, 0, 40_000); // the owner wants it off, however long that took to arrive
  assert.throws(() => press(p, 70, 0, before), overtaken, 'pressed before the "off" arrived');
  assert.deepEqual(p.sync(), [0]);
  assert.throws(() => press(p, 70, 0, before), overtaken, 'also once the "off" was delivered');
  press(p, 0, 0, { pressed: null }); // no hub time known
  assert.deepEqual(p.sync(), [0]);
  p.skip(10);
  press(p, 60, 0);
  assert.deepEqual(p.sync(), [60]);
});

test('setting the clock of the hub changes nothing about which press came first', (t) => {
  const p = later(t);
  p.command(0);
  for (const jump of [-1_000, -3_600_000, 3_600_000]) {
    const pressed = hubClock() - 5_000; // by the time that the page knew then
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + jump });
    assert.throws(() => press(p, 70, 0, { pressed }), (e) => ['overtaken', 'too_late'].includes(e.code));
    p.skip(200);
    press(p, 70, 100);
    assert.deepEqual(p.sync(), [70]);
    p.command(0);
    t.mock.timers.reset();
  }
});

test('to the controller a waiting command never looks newer than it is, even if the hub slept or its clock was set', (t) => {
  for (const jump of [-3_600_000, 0, 3_600_000]) { // forward is also what a sleep looks like
    const p = later(t), from = performance.now();
    p.command(0);
    p.skip(10_000);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + jump });
    const { serverTime, commands: [off] } = p.sync({}, true, { limits: 0 }); // one that keeps limits is told the real age
    t.mock.timers.reset();
    // It is as old as was skipped, and as this computer took meanwhile, which can stand still for a moment.
    const age = serverTime - off.issued, least = Math.max(10_000, jump), took = performance.now() - from - 10_000;
    assert.ok(age > least - 500 && age < least + took + 500, `${age} ms, of which this took ${Math.round(took)}`);
    t.mock.restoreAll();
  }
});

test('a flood of commands cannot hold up an "off"', (t) => {
  const p = later(t);
  assert.throws(() => { for (let i = 0; i < 200; i++) p.command(50); }, (e) => e.status === 429);
  p.command(0);
  assert.deepEqual(p.sync(), [0]);
});

test('live views tell the hub time that a press is measured in', (t) => {
  const p = setup();
  p.source(false);
  const seen = [];
  const res = Object.assign(new EventEmitter(), { writeHead: () => {}, write: (x) => seen.push(x), end: () => {} });
  call('GET /api/projects/:id/stream', { id: p.id }, {}, { res });
  p.sync({ valve_open: 5 });
  const clocks = seen.join('').split('\n\n').filter((x) => /event: (hello|telemetry)/.test(x)).map((x) => JSON.parse(x.match(/data: (.*)/)[1]).clock);
  assert.equal(clocks.length, 2);
  for (const c of clocks) assert.ok(Math.abs(c - hubClock()) < 5_000);
  res.emit('close');
});

test('an "off" that automation only repeats does not refuse an "on" pressed before that', (t) => {
  const p = later(t);
  press(p, 0, 0);
  p.skip(13_000);
  queueCommand(col.projects.get(p.id), 'valve_open', 0, 'automation');
  press(p, 60, 4_000);
  assert.deepEqual(p.sync(), [60]);
});

test('"off" is the safe value, not the lowest one: only that is accepted late, and it does not hold up the next press', (t) => {
  const p = later(t);
  const { channels } = col.projects.get(p.id);
  call('PUT /api/projects/:id/design', { id: p.id }, { channels: channels.map((c) => (c.key === 'valve_open' ? { ...c, min: -100, initial: 0 } : c)) });
  assert.equal(call('GET /api/projects/:id', { id: p.id }).project.safe.valve_open, 0);
  assert.throws(() => press(p, -100, 31_000), tooLate, 'full speed backwards is a command like any other');
  press(p, 0, 60_000);
  assert.deepEqual(p.sync(), [0]);
  p.skip(5_000);
  queueCommand(col.projects.get(p.id), 'valve_open', 0, 'automation');
  p.skip(100);
  press(p, -100, 50);
  assert.deepEqual(p.sync(), [-100]);
});
