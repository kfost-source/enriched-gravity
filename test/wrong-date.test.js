// SPDX-License-Identifier: AGPL-3.0-or-later
// A hub whose clock was wrong for a while: nothing that expires lives longer, and no history is lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hub, Browser, NodeClient, MINUTE, HOUR, DAY } from './support/hub.js';
import { createV010, PASSWORD, totp } from './fixtures/v0.1.0.js';
import { openDatabase } from '../tools/lib/database.js';

const SUDO = ['POST', '/api/ai/pairing', { open: false }];
const signedIn = async (browser) => (await browser.call('GET', '/api/security')).status === 200;
/** The clock is set back while the hub runs, or while it is off. */
const setBack = {
  running: (hub, ms) => hub.setClock(-ms),
  stopped: async (hub, ms) => {
    assert.equal(await hub.stopCleanly(), 0);
    hub.offset -= ms;
    await hub.boot();
  },
};

for (const [when, back] of Object.entries(setBack)) {
  test(`with the clock set back while the hub is ${when}, nothing lives longer than intended`, async (t) => {
    const { hub, owner } = await Hub.claimed(t);
    await owner.stepUp();
    const { token } = await owner.token(['read'], { days: 1 });
    const agent = async () => (await hub.mcp(token, 'tools/list')).status;
    const day = (await owner.call('GET', '/api/state')).data.endsAt - hub.now();

    await back(hub, 5 * HOUR);
    assert.equal((await owner.call(...SUDO)).status, 200, 'a confirmation by code goes on as before');
    const state = (await owner.call('GET', '/api/state')).data;
    assert.ok(Math.abs(state.endsAt - hub.now() - day) < 2 * MINUTE, 'the end is shown by the new date');
    assert.ok(Math.abs(state.lastUse - hub.now()) < 2 * MINUTE, 'and so is the last use');
    const { expires } = (await owner.call('GET', '/api/ai/connections')).data.tokens[0];
    assert.ok(Math.abs(expires - hub.now() - DAY) < 2 * MINUTE);

    await hub.advance(11 * MINUTE);
    assert.equal((await owner.call(...SUDO)).data.error, 'step_up_required');
    assert.equal(await signedIn(owner), true);
    await hub.advance(8 * HOUR + MINUTE);
    assert.equal(await signedIn(owner), false, 'not used for eight hours');
    assert.equal(await agent(), 200);
    await hub.advance(16 * HOUR);
    assert.equal(await agent(), 401, 'the access was for one day');
  });
}

test('a date that is far ahead for a while deletes no history', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  await node.sync({ values: { tank_level: 50 } });
  const readings = () => {
    const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true });
    try {
      return db.prepare("SELECT COUNT(*) AS n FROM samples WHERE channel = 'tank_level'").get().n;
    } finally {
      db.close();
    }
  };
  /** Start again with another date: old history is cleaned up at every start. */
  const startWith = async (ms) => {
    await hub.stopCleanly();
    hub.offset += ms;
    await hub.boot();
    await new Promise((r) => setTimeout(r, 1500));
  };
  const alert = async (who = owner) => (await who.call('GET', '/api/alerts')).data.open?.find((a) => a.kind === 'date');
  const saved = readings();
  assert.ok(saved > 0);
  assert.equal(await alert(), undefined);

  await startWith(400 * DAY);
  assert.equal(readings(), saved, 'still there');
  await owner.signIn(await hub.code());
  await owner.refresh();
  const a = await alert();
  assert.ok(Math.abs(a.value - hub.now()) < 2 * MINUTE && a.value - a.bound > 399 * DAY, 'the owner is asked');
  await hub.advance(5 * DAY);
  await startWith(0);
  assert.equal(readings(), saved, 'and goes on being asked');

  await startWith(-405 * DAY); // set right
  await owner.signIn(await hub.code());
  assert.equal(await alert(), undefined);
  assert.equal(readings(), saved);
});

test('once the owner has confirmed the date, old history is cleaned up again', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  await hub.stopCleanly();
  hub.offset += 60 * DAY; // the hub was off for two months
  await hub.boot();
  await owner.signIn(await hub.code());
  await owner.refresh();
  const [a] = (await owner.call('GET', '/api/alerts')).data.open;
  assert.equal(a.kind, 'date');
  await hub.advance(11 * MINUTE);
  assert.equal((await owner.call('POST', '/api/clock/confirm', { now: hub.now() })).data.error, 'step_up_required');
  await owner.stepUp();
  assert.equal((await owner.call('POST', '/api/clock/confirm', { now: a.value - DAY })).data.error, 'date_changed');
  assert.equal((await owner.call('POST', '/api/clock/confirm', { now: hub.now() })).status, 200);
  assert.deepEqual((await owner.call('GET', '/api/alerts')).data.open, []);
  assert.ok((await owner.call('GET', '/api/security')).data.audit.some((x) => x.action === 'date_confirmed'));
  await hub.restart();
  assert.deepEqual((await owner.call('GET', '/api/alerts')).data.open, [], 'also after a restart');
});

test('a date that was behind and is set right again ends nothing early', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { token } = await owner.token(['read'], { days: 1 });
  const works = async (what) => assert.deepEqual([await signedIn(owner), (await hub.mcp(token, 'tools/list')).status], [true, 200], what);
  await hub.setClock(-2 * DAY);
  await works('two days behind');
  await hub.setClock(2 * DAY);
  await works('set right');
  // A small computer without a battery for its clock starts with an old date, and asks a time server a little later.
  for (let i = 1; i <= 3; i++) {
    await hub.stopCleanly();
    hub.offset -= 300 * DAY;
    await hub.boot();
    await works(`start ${i}, 300 days behind`);
    await hub.setClock(300 * DAY);
    await works(`start ${i}, set right`);
  }
  // Set right while the hub is off, after an ordinary stop and after a power cut.
  for (const stop of [() => hub.stopCleanly(), () => hub.stop('SIGKILL')]) {
    await hub.setClock(-10 * HOUR);
    await works('ten hours behind');
    await stop();
    hub.offset += 10 * HOUR;
    await hub.boot();
    await works('set right while it was off');
  }
  assert.equal((await owner.call('GET', '/api/alerts')).data.open.length, 0, 'and asks nothing');
  await hub.advance(8 * HOUR + MINUTE);
  assert.equal(await signedIn(owner), false);
});

/** The first start with the data of version 0.1.0, which saved no date. `ages`: of more readings, in days before now. */
async function updated(t, { ahead = 0, ages = Array.from({ length: 20 }, (_, i) => i) } = {}) {
  const hub = await Hub.start(t);
  await hub.stop();
  for (const name of fs.readdirSync(hub.dataDir)) fs.rmSync(path.join(hub.dataDir, name), { recursive: true });
  const old = createV010(hub.dataDir), file = path.join(hub.dataDir, 'enriched-gravity.db');
  const open = (use) => {
    const db = new DatabaseSync(file);
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  open((db) => {
    const add = db.prepare('INSERT INTO samples VALUES (?, ?, ?, ?)');
    for (const age of ages) add.run(old.project.id, 'tank_level', Math.round(Date.now() - age * DAY - HOUR), 50);
    db.prepare("UPDATE docs SET data = json_set(data, '$.settings.retentionDays', 30) WHERE col = 'projects'").run();
  });
  const count = () => open((db) => db.prepare('SELECT COUNT(*) AS n FROM samples').get().n);
  const before = count(), owner = Object.assign(new Browser(hub), { jar: { ...old.cookies } });
  hub.offset = ahead;
  await hub.boot();
  await new Promise((r) => setTimeout(r, 1500)); // old history is cleaned up at every start
  const code = async () => {
    await hub.advance(30_000);
    return totp(old.totpSecret, Math.floor(hub.now() / 30_000));
  };
  const signedIn = (await owner.refresh()).authenticated;
  if (!signedIn) assert.equal((await owner.call('POST', '/api/auth/login', { username: old.username, password: PASSWORD, code: await code() })).status, 200);
  await owner.refresh();
  const asked = async () => (await owner.call('GET', '/api/alerts')).data.open.find((a) => a.kind === 'date');
  return { hub, owner, signedIn, asked, gone: () => before - count(), code };
}

test('an update from 0.1.0 while the date is far ahead deletes nothing, and the owner is asked', async (t) => {
  const { hub, owner, asked, gone, code } = await updated(t, { ahead: 100 * DAY });
  const a = await asked();
  assert.ok(Math.abs(a.bound - (hub.now() - 100 * DAY)) < 5 * MINUTE, 'and sees when the last reading was');
  assert.equal(gone(), 0);
  await hub.restart();
  assert.ok(await asked(), 'also after a restart');
  assert.equal(gone(), 0);
  await owner.call('POST', '/api/auth/stepup', { code: await code() });
  assert.equal((await owner.call('POST', '/api/clock/confirm', { now: hub.now() })).status, 200);
  await hub.restart();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await asked(), undefined, 'once');
  assert.ok(gone() > 200, 'then old history is cleaned up');
});

test('an update from 0.1.0 with the right date asks nothing', async (t) => {
  const { asked, gone, signedIn } = await updated(t, { ages: [0, 1, 10, 20, 29, 35, 36] });
  assert.equal(signedIn, true);
  assert.equal(await asked(), undefined);
  assert.equal(gone(), 2, 'only what is older than 30 days');
});

test('an update from 0.1.0 is not misled by a reading from an earlier wrong date', async (t) => {
  for (const [stray, ahead] of [[100, 100], [99, 100], [400, 100], [60, 100]]) {
    const { asked, gone } = await updated(t, { ages: [0, 1, 2, -stray], ahead: ahead * DAY });
    assert.ok(await asked(), `${stray} days ahead, and the date ${ahead}`);
    assert.equal(gone(), 0);
  }
  for (const stray of [3, 100, 4000]) {
    const { asked, gone } = await updated(t, { ages: [0, 1, 2, 35, -stray] });
    assert.equal(await asked(), undefined, `${stray} days ahead, and the date right`);
    assert.equal(gone(), 1);
  }
});

/** The module by itself, with both clocks in the hands of the test. `steps` calls say() and returns nothing. */
async function clocks(steps, readings = []) {
  const { spawnSync } = await import('node:child_process');
  const { ROOT, cleanEnv, tempDir, removeDir } = await import('./support/hub.js');
  const dir = tempDir();
  // Each step starts the module again on the same data, as a restart does.
  const code = `
    let at = 0, date = Date.UTC(2030, 0, 1), m;
    performance.now = () => at;
    Date.now = () => date;
    globalThis.setInterval = () => ({ unref() {} });
    const { col, db } = await import('./server/store.js');
    col.meta.put('owner', {});
    for (const days of ${JSON.stringify(readings)}) db.prepare('INSERT INTO samples VALUES (?, ?, ?, 1)').run('p' + (days % 2), 'c' + (days % 3), date - Math.round(days * 86_400_000));
    let n = 0;
    const start = async () => (m = await import('./server/lived.js?' + n++));
    const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, out = [];
    /** Time passes, and the hub looks every ten minutes. */
    const pass = (ms) => { for (let i = 0; i < ms; i += 10 * MINUTE) { at += 10 * MINUTE; date += 10 * MINUTE; m.saveClock(); } };
    const say = () => out.push([m.mayClean(), !!m.doubtfulDate()]);
    await start();
    say();
    ${steps}
    console.log(JSON.stringify(out));
    process.exit();`;
  const { stdout, stderr } = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { cwd: ROOT, env: cleanEnv({ EG_DATA_DIR: dir }), encoding: 'utf8' });
  removeDir(dir);
  try {
    return JSON.parse(stdout.trim().split('\n').at(-1));
  } catch {
    assert.fail(stderr);
  }
}
const FINE = [true, false], WAIT = [false, false], ASK = [false, true];

test('a hub that was off for a few days asks nothing, and cleans up after three more', async () => {
  assert.deepEqual(await clocks(`
    date += 5 * DAY; await start(); say();
    pass(2 * DAY); say();
    pass(1.1 * DAY); say();
    date += 20 * DAY; say();
    pass(30 * DAY); say();
    date -= 20 * DAY; say();`), [FINE, WAIT, WAIT, FINE, ASK, ASK, FINE]);
});

test('a hub that is on only at weekends cleans up now and then, and never asks', async () => {
  for (const wake of ['', 'const real = date; date -= 5000 * DAY; await start(); say(); pass(10 * MINUTE); date = real; m.saveClock();',
    'const real = date; date = last; await start(); pass(10 * MINUTE); date = real + 10 * MINUTE; m.saveClock();']) { // the clock has a battery, or not, or begins with the date it last had
    const seen = (await clocks(`
      let last;
      const wake = async () => { ${wake || 'await start();'} };
      for (let week = 0; week < 26; week++) {
        pass(8 * HOUR); last = date; date += 16 * HOUR; await wake();
        pass(8 * HOUR); say(); last = date; date += 5.7 * DAY; await wake(); say();
      }`)).slice(1);
    assert.ok(seen.every(([, ask]) => !ask), wake);
    assert.ok(seen.filter(([ok]) => ok).length >= 4, wake);
    assert.ok(seen.slice(-20).some(([ok]) => ok), 'also late in the year');
  }
});

test('time with one wrong date says nothing about another, and a wrong date from before is forgotten', async () => {
  assert.deepEqual(await clocks(`
    date += 400 * DAY; pass(5 * DAY); say();
    date -= 390 * DAY; say();
    pass(2 * DAY); say();
    pass(1.1 * DAY); say();`), [FINE, ASK, WAIT, WAIT, FINE], '400 days ahead, then 10');
  assert.deepEqual(await clocks(`
    date += 2 * DAY; pass(2.9 * DAY); say();
    date += 13 * DAY; pass(0.5 * DAY); say();`), [FINE, WAIT, ASK], 'moved again while the hub runs');
  assert.deepEqual(await clocks(`
    date -= 3650 * DAY; pass(3.1 * DAY); say();
    date += 1000 * DAY; say();`), [FINE, FINE, ASK], 'the first start was in the wrong year');
});

test('the first start compares the date with the readings', async () => {
  const first = async (readings) => (await clocks('', readings))[0];
  assert.deepEqual(await first([]), FINE, 'nothing saved yet');
  const summary = (days) => clocks(`
    col.meta.del('clock');
    db.prepare("INSERT INTO hourly (project, channel, simulated, hour, n, ms, avg, min, max) VALUES ('p', 'c', 0, ?, 1, 1, 1, 1, 1)").run(date - ${days} * DAY);
    await start(); say();`).then((r) => r[1]);
  assert.deepEqual([await summary(0.1), await summary(400)], [FINE, ASK], 'only summaries are left');
  assert.deepEqual(await first([0.1]), FINE, 'in use since today');
  assert.deepEqual(await first([0.5, 1, 2, 3]), FINE);
  assert.deepEqual(await first([5, 6, 7]), WAIT, 'off for five days');
  assert.deepEqual(await first([20, 21, 22]), ASK, 'off for weeks, or the wrong date');
  assert.deepEqual(await first([0.1, 1, 2, 30, 31, 60, 61]), FINE, 'a break some time ago says nothing');
  assert.deepEqual(await first([0.1, 7, 14, 21, 28]), FINE, 'on at weekends');
  assert.deepEqual(await first([0, 20, 21, 60, 61]), ASK, 'one hour with a wrong date');
  assert.deepEqual(await first([-300, -30, 0.1, 1, 2]), FINE, 'more than one wrong date before');
  assert.deepEqual(await clocks('pass(3.1 * DAY); say();', [5, 6, 7]), [WAIT, FINE]);
  assert.deepEqual(await clocks('pass(3.1 * DAY); say(); date += 100 * DAY; say();', [-10, 0.1, 1, 2]), [FINE, FINE, ASK]);
});
