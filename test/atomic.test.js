// SPDX-License-Identifier: AGPL-3.0-or-later
// A change to a stored object happens completely or not at all: neither a rejected
// request nor a failed save may leave part of it behind in memory.
// Runs in this process, with its own temporary database.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TANK } from '../tools/lib/designs.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-test-'));
process.env.EG_DATA_DIR = dataDir;
process.env.EG_ORIGIN = '';
const { col, db, auditTail, onceSaved, transaction } = await import('../server/store.js');
const { registerProjects, validateSettings } = await import('../server/projects.js');
const { registerAuth, initSetup } = await import('../server/auth.js');
const { registerOAuth } = await import('../server/oauth.js');
const { registerTelemetry } = await import('../server/telemetry.js');
const S = await import('../server/security.js');
const { cfg } = await import('../server/config.js');

after(() => {
  db.close(); // Windows cannot delete an open database
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const routes = new Map();
const add = (method, pattern, _opts, handler) => routes.set(`${method} ${pattern}`, handler);
registerProjects(add);
registerAuth(add);
registerOAuth(add);
registerTelemetry(add);
const call = (key, params, body, session = { sudoUntil: Infinity }) => routes.get(key)({ params, body, session, ip: '' });

const { id } = call('POST /api/projects', {}, { name: 'Tank', tier: 1, brief: 'first' }).project;
call('PUT /api/projects/:id/design', { id }, TANK);
const stored = (c, key) => JSON.parse(db.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').get(c, key).data);
const snapshot = (c, key) => structuredClone(col[c].get(key));

/** The call must throw, and leave both memory and disk exactly as they were. */
function changesNothing(run, error, c = 'projects', key = id) {
  const before = snapshot(c, key);
  const events = auditTail().length;
  assert.throws(run, error);
  assert.deepEqual(col[c].get(key), before, 'memory is unchanged');
  assert.deepEqual(stored(c, key), JSON.parse(JSON.stringify(before)), 'disk is unchanged');
  assert.equal(auditTail().length, events, 'nothing is logged as done');
}

function whileSavingFails(run) {
  db.exec('PRAGMA query_only = ON');
  try {
    return run();
  } finally {
    db.exec('PRAGMA query_only = OFF');
  }
}

/** Break one kind of write only, so that a half-finished change would show. */
function whileFailing(event, table, run, when = '1') {
  db.exec(`CREATE TEMP TRIGGER broken BEFORE ${event} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END`);
  try {
    return run();
  } finally {
    db.exec('DROP TRIGGER broken');
  }
}
const disk = /simulated disk error/;

const channels = [{ key: 'new_channel', kind: 'sensor' }];
const scene = { objects: [{ id: 'a', type: 'box', position: [0, 0, 0], size: [1, 1, 1] }] };
const guide = { steps: [{ id: 'one', title: 'One' }] };
const design = (body) => call('PUT /api/projects/:id/design', { id }, body);
const patch = (body, session) => call('PATCH /api/projects/:id', { id }, body, session);

test('a design with one invalid part changes nothing', () => {
  changesNothing(() => design({ channels, scene: { objects: 'nope' } }), { code: 'invalid_design' });
  changesNothing(() => design({ channels, scene, guide: { steps: 'nope' } }), { code: 'invalid_design' });
});

test('project settings: one invalid field changes nothing', () => {
  // The serious case: a request answered with an error must not have switched on AI control.
  changesNothing(() => patch({ aiControl: true, name: 'Renamed', settings: { viz: 'nope' } }), { code: 'bad_settings' });
  changesNothing(() => patch({ name: 'Renamed', aiControl: true }, { sudoUntil: 0 }), { code: 'step_up_required' });
});

test('a failed save changes nothing', () => {
  whileSavingFails(() => {
    changesNothing(() => design({ channels, scene, guide }), /readonly/);
    changesNothing(() => patch({ name: 'Renamed', aiControl: true, sim: false }), /readonly/);
    const step = col.projects.get(id).guide.steps[0].id;
    changesNothing(() => call('POST /api/projects/:id/steps/:step', { id, step }, { done: true }), /readonly/);
    const count = col.projects.all().length;
    assert.throws(() => call('POST /api/projects', {}, { name: 'Second', tier: 1 }), /readonly/);
    assert.equal(col.projects.all().length, count);
  });
});

test('a failed save of the owner account leaves the old recovery codes in force', () => {
  col.meta.put('owner', { username: 'kurt', recovery: ['old'] });
  whileSavingFails(() => changesNothing(() => call('POST /api/auth/recovery-codes', {}, {}), /readonly/, 'meta', 'owner'));
});

test('a change that cannot be audited is not made', () => {
  whileFailing('INSERT', 'audit', () => {
    changesNothing(() => patch({ aiControl: true }), disk);
    changesNothing(() => design({ channels, scene, guide }), disk);
  });
});

test('a revocation that cannot be saved is reported and not half done', () => {
  col.tokens.put('t_1', { id: 't_1', name: 'Agent' });
  whileFailing('DELETE', 'docs', () => changesNothing(() => call('DELETE /api/ai/tokens/:id', { id: 't_1' }, {}), disk, 'tokens', 't_1'));

  col.devices.put('d_1', { id: 'd_1', name: 'Phone', status: 'trusted' });
  col.sessions.put('h_1', { id: 's_1', hash: 'h_1', deviceId: 'd_1' });
  const revoke = () => routes.get('POST /api/devices/:id/revoke')({ params: { id: 'd_1' }, device: { id: 'd_2' }, ip: '' });
  for (const [event, table] of [['INSERT', 'docs'], ['DELETE', 'docs'], ['INSERT', 'audit']]) {
    whileFailing(event, table, () => changesNothing(revoke, disk, 'devices', 'd_1'));
    assert.ok(col.sessions.get('h_1') && stored('sessions', 'h_1'), `${event} ${table}`);
  }
  revoke();
  assert.equal(stored('devices', 'd_1').status, 'revoked');
  assert.equal(col.sessions.get('h_1'), undefined);
});

test('deleting a project is all or none', () => {
  const other = call('POST /api/projects', {}, { name: 'Other', tier: 1 }).project.id;
  call('PUT /api/projects/:id/design', { id: other }, TANK);
  col.nodes.put('n_1', { id: 'n_1', projectId: other });
  const remove = () => call('DELETE /api/projects/:id', { id: other }, {});
  whileFailing('DELETE', 'docs', () => changesNothing(remove, disk, 'projects', other), "OLD.col = 'projects'");
  assert.ok(col.nodes.get('n_1') && stored('nodes', 'n_1'), 'its node survives too');
  remove();
  assert.equal(col.projects.get(other) ?? col.nodes.get('n_1'), undefined);
});

/* ----- sign-in state ----- */

const everything = () => ({
  disk: db.prepare('SELECT col, id, data FROM docs ORDER BY col, id').all(),
  memory: Object.fromEntries(Object.entries(col).map(([k, c]) => [k, structuredClone(c.map)])),
  audit: auditTail().length,
});
/** Break each kind of write in turn: every attempt must fail and leave no trace at all. */
async function surviving(run, breaks) {
  for (const [event, table, when] of breaks) {
    const before = everything();
    await whileFailingAsync(event, table, () => assert.rejects(async () => run(), disk, `${event} ${table} ${when ?? ''}`), when);
    assert.deepEqual(everything(), before, `${event} ${table} ${when ?? ''}`);
  }
}
async function whileFailingAsync(event, table, run, when = '1') {
  db.exec(`CREATE TEMP TRIGGER broken BEFORE ${event} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END`);
  try {
    await run();
  } finally {
    db.exec('DROP TRIGGER broken');
  }
}
const AUDIT = ['INSERT', 'audit'];
const DELETES = ['DELETE', 'docs'];
const saving = (name) => ['INSERT', 'docs', `NEW.col = '${name}'`];
/** A request context that records cookies the way a real response does. */
function context(body, cookies = {}, more = {}) {
  const headers = {};
  const res = { req: {}, getHeader: (k) => headers[k], setHeader: (k, v) => (headers[k] = v), removeHeader: (k) => delete headers[k] };
  return { params: {}, body, cookies, at: cfg, req: { headers: {} }, res, headers, ip: '', ...more };
}

test('first-run setup is all or none, and can be retried', async (t) => {
  for (const name of ['meta', 'devices', 'sessions']) for (const key of [...col[name].map.keys()]) col[name].del(key);
  t.mock.method(console, 'log', () => {}); // the setup banner
  initSetup();
  const tokenFile = path.join(dataDir, 'setup-token.txt');
  const setupToken = fs.readFileSync(tokenFile, 'utf8');
  const password = 'correct horse battery staple 42';
  const begun = await routes.get('POST /api/setup/begin')(context({ setupToken, username: 'kurt', password }));
  const code = S.totpAt(S.b32decode(begun.totpSecret), Math.floor(Date.now() / 30_000));
  let ctx;
  const complete = () => routes.get('POST /api/setup/complete')((ctx = context({ setupToken, code })));
  for (const broken of [saving('meta'), saving('devices'), saving('sessions'), AUDIT]) {
    await surviving(complete, [broken]);
    assert.equal(ctx.headers['Set-Cookie'], undefined, 'no cookie for something that was not saved');
    assert.ok(fs.existsSync(tokenFile));
  }
  // Once it is saved it has succeeded, even if the used-up token file cannot be removed.
  t.mock.method(fs, 'rmSync', () => {
    throw new Error('simulated locked file');
  });
  assert.equal(complete().recoveryCodes.length, 10);
  assert.equal(ctx.headers['Set-Cookie'].length, 2);
});

test('finishing sign-in on an approved device is all or none', async () => {
  const cookies = { [cfg.cookie.device]: 'raw' };
  col.devices.put('d_9', { id: 'd_9', name: 'Phone', status: 'trusted', tokenHash: S.sha256('raw'), preauthUntil: Date.now() + 60_000 });
  let ctx;
  const go = () => routes.get('POST /api/auth/continue')((ctx = context({}, cookies)));
  for (const broken of [saving('devices'), saving('sessions'), AUDIT]) {
    await surviving(go, [broken]);
    assert.equal(ctx.headers['Set-Cookie'], undefined);
  }
  assert.equal(go().status, 'ok');
});

test('signing in is all or none, whatever the code and the browser', async () => {
  const owner = col.meta.get('owner'), secret = S.b32decode(S.unseal(owner.totp, 'totp')), password = 'correct horse battery staple 42';
  const spare = ['aaaa-bbbb-cccc', 'dddd-eeee-ffff'];
  col.meta.update('owner', { totpLast: 0, recovery: spare.map((c) => S.sha256(S.normalizeRecovery(c))) });
  const now = () => S.totpAt(secret, Math.floor(Date.now() / 30_000));
  col.devices.put('d_known', { id: 'd_known', name: 'Laptop', status: 'trusted', tokenHash: S.sha256('known') });
  col.devices.put('d_wait', { id: 'd_wait', name: 'Tablet', status: 'pending', tokenHash: S.sha256('wait'), approvalCode: 'ABC-DEF', expires: Date.now() + 600_000 });
  const ways = [
    [spare[0], {}, [saving('meta'), saving('devices'), saving('sessions'), AUDIT], 'ok'],
    [spare[1], { [cfg.cookie.device]: 'wait' }, [saving('meta'), saving('devices'), saving('sessions'), AUDIT], 'ok'],
    [now, { [cfg.cookie.device]: 'known' }, [saving('meta'), saving('devices'), saving('sessions'), AUDIT], 'ok'],
    [now, {}, [saving('meta'), saving('devices'), AUDIT], 'device_pending'],
  ];
  for (const [i, [code, cookies, breaks, status]] of ways.entries()) {
    if (code === now) col.meta.update('owner', { totpLast: 0 });
    let ctx;
    const go = () => routes.get('POST /api/auth/login')((ctx = context({ username: 'kurt', password, code: code === now ? now() : code, deviceName: 'New' }, cookies, { ip: `192.0.2.${i}` })));
    for (const broken of breaks) {
      await surviving(go, [broken]);
      assert.equal(ctx.headers['Set-Cookie'], undefined, 'no cookie for something that was not saved');
    }
    assert.equal((await go()).status, status, 'the same code still works once the hub can save again');
  }
  assert.deepEqual(col.meta.get('owner').recovery, []);
});

test('account, device, connection and node changes are all or none', async () => {
  const owner = col.meta.get('owner');
  col.meta.update('owner', { totpLast: 0 });
  const secret = S.b32decode(S.unseal(owner.totp, 'totp'));
  const session = { hash: 'h_me', sudoUntil: Infinity };
  col.sessions.put('h_me', session);
  col.sessions.put('h_other', { id: 's_o', hash: 'h_other' });
  const request = (key, params, body, breaks) => surviving(() => routes.get(key)(context(body, {}, { params, session, device: { name: 'x' } })), breaks);

  await request('POST /api/auth/stepup', {}, { code: S.totpAt(secret, Math.floor(Date.now() / 30_000)) }, [saving('meta')]);
  await request('POST /api/auth/password', {}, { current: 'correct horse battery staple 42', next: 'another long passphrase 77' }, [saving('meta'), DELETES, AUDIT]);
  await request('POST /api/auth/recovery-codes', {}, {}, [saving('meta'), AUDIT]);
  col.devices.put('d_p', { id: 'd_p', name: 'New', status: 'pending', approvalCode: 'ABC-DEF', expires: Date.now() + 60_000 });
  await request('POST /api/devices/:id/approve', { id: 'd_p' }, { code: 'ABCDEF' }, [saving('devices'), AUDIT]);
  await request('POST /api/ai/tokens', {}, { scopes: ['read'] }, [saving('tokens'), AUDIT]);
  await request('DELETE /api/ai/tokens/:id', { id: 't_1' }, {}, [DELETES, AUDIT]);
  await request('POST /api/projects/:id/nodes', { id }, {}, [saving('nodes'), AUDIT]);
  col.nodes.put('n_2', { id: 'n_2', projectId: id, name: 'Node' });
  await request('DELETE /api/nodes/:id', { id: 'n_2' }, {}, [DELETES, AUDIT]);
});

test('a transaction undoes mixed changes in the right order', () => {
  const doc = col.tokens.put('t_x', { id: 't_x', n: 1 });
  const before = everything();
  assert.throws(() => transaction(() => {
    col.tokens.update('t_x', { n: 2, added: true });
    col.tokens.put('t_x', { id: 't_x', n: 3 });
    transaction(() => col.tokens.del('t_x'));
    col.tokens.put('t_x', { id: 't_x', n: 4 });
    throw new Error('stop');
  }), /stop/);
  assert.deepEqual(everything(), before);
  assert.equal(col.tokens.get('t_x'), doc, 'the same object is back in place');
});

test('what waits for a change to be saved runs once, after it, and never turns it into a failure', (t) => {
  const said = [], see = () => said.push(col.tokens.get('t_once')?.n), log = t.mock.method(process.stderr, 'write', () => true), out = t.mock.method(process.stdout, 'write', () => true);
  onceSaved(see);
  assert.deepEqual(said, [undefined], 'without a transaction: now');
  assert.throws(() => transaction(() => { onceSaved(see); throw new Error('stop'); }), /stop/);
  assert.equal(transaction(() => {
    onceSaved(() => { throw new Error('simulated'); });
    transaction(() => onceSaved(see));
    onceSaved(see);
    col.tokens.put('t_once', { id: 't_once', n: 1 });
    return 'done';
  }), 'done');
  assert.deepEqual(said, [undefined, 1]);
  const lines = [...log.mock.calls, ...out.mock.calls].map((c) => c.arguments[0]).join('');
  t.mock.restoreAll();
  assert.match(lines, /simulated/);
});

test('a step-up for a session that has just ended is refused', () => {
  const step = () => routes.get('POST /api/auth/stepup')({ body: { code: '1' }, session: { hash: 'gone' }, ip: 'x' });
  assert.throws(step, { code: 'unauthenticated' });
});

test('a valid design and valid settings are applied in full, and saved', () => {
  const out = design({ channels, scene, guide });
  assert.deepEqual([out.project.channelDefs[0].key, out.project.scene.objects[0].id, out.project.guide.steps[0].id], ['new_channel', 'a', 'one']);
  assert.equal(out.revision, out.project.revision);
  assert.equal(patch({ name: 'Renamed', aiControl: true, sim: false }).project.name, 'Renamed');
  assert.equal(call('POST /api/projects/:id/steps/:step', { id, step: 'one' }, { done: true }).done, true);
  const p = stored('projects', id);
  assert.deepEqual([p.name, p.aiControl, p.sim.enabled, p.guide.steps[0].done], ['Renamed', true, false, true]);
  assert.deepEqual(col.projects.get(id), p);
});

test('growing something is optional: new projects start without it, and saved choices stay', () => {
  assert.equal(validateSettings({}).growMethod, 'none');
  const saved = validateSettings({ growMethod: 'nft', crops: 'Basil' });
  assert.deepEqual([saved.growMethod, saved.crops], ['nft', 'Basil']);
  const later = validateSettings({ budget: 50 }, saved);
  assert.deepEqual([later.growMethod, later.crops], ['nft', 'Basil'], 'another change leaves them alone');
  assert.equal(validateSettings({ growMethod: 'soil' }).growMethod, 'soil');
});
