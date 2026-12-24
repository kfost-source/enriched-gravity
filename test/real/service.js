// SPDX-License-Identifier: AGPL-3.0-or-later
// Really installs the hub as a service, updates it, breaks it, goes back and removes it. ONLY for a
// throwaway computer, such as the ones GitHub runs checks on: it changes the system and deletes the
// data of an installed hub. It is not part of "npm test".
//
//   Linux:   sudo "$(command -v node)" test/real/service.js --yes-change-this-computer
//   Windows: node test/real/service.js --yes-change-this-computer     (as administrator)
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../support/hub.js';
import { openDatabase } from '../../tools/lib/database.js';

if (!process.argv.includes('--yes-change-this-computer') || process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
  console.error('This installs and deletes a hub on this computer, so it only runs on GitHub\'s throwaway machines.');
  process.exit(1);
}
const ROOT = path.resolve(import.meta.dirname, '../..');
const windows = process.platform === 'win32';
const { layout } = await import(windows ? '../../tools/service/windows.js' : '../../tools/service/linux.js');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-real-'));
const FIRST = '27002a4169f5512c45d4327bd3ebf70bb07e0d10'; // the real version 0.1.0, from before there was an installer

// What was printed is also shown on the results page if it fails, because only people who are signed in can see a log.
let printed = '';
const { log } = console;
console.log = (...a) => {
  printed += `${a.join(' ')}\n`;
  log(...a);
};

function service(source, ...args) {
  console.log(`\n--- ${path.basename(source)}: ${args.join(' ')}`);
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(source, 'tools/service.js'), ...args], { encoding: 'utf8' });
  console.log(r.stdout + r.stderr);
  return { code: r.status, text: r.stdout + r.stderr };
}
const ok = (r) => assert.equal(r.code, 0, r.text);
function release(name, version, upgrades = 0, change = (code) => code) {
  const to = path.join(work, name);
  fs.cpSync(ROOT, to, { recursive: true, filter: (f) => !/[\\/](\.git|data|node_modules)$/.test(f) });
  const file = path.join(to, 'package.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"version": ".*?"/, `"version": "${version}"`));
  for (let i = 0; i < upgrades; i++) {
    fs.appendFileSync(path.join(to, 'server/migrations.js'), `\nMIGRATIONS.push({ version: MIGRATIONS.length + 1, name: 'only a test', up: (db) => db.exec('CREATE TABLE only_a_test_${i} (x)') });\n`);
  }
  const index = path.join(to, 'server/index.js');
  fs.writeFileSync(index, change(fs.readFileSync(index, 'utf8')));
  return to;
}
async function healthy(wanted = true, seconds = 30) {
  for (let i = 0; i < 2 * seconds; i++) {
    const is = await fetch('http://localhost:8787/api/health').then(async (r) => r.status === 200 && (await r.json()).status === 'ok', () => false);
    if (is === wanted) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.fail(`the hub is ${wanted ? 'not' : 'still'} running`);
}
const inDatabase = (fn) => {
  const db = openDatabase(path.join(layout.data, 'enriched-gravity.db'), { wait: 10_000 }); // the hub may be writing
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const note = (text) => inDatabase((db) => db.prepare("INSERT INTO audit (ts, actor, action, detail, ip) VALUES (0, 'test', 'note', ?, '')").run(text));
const notes = () => inDatabase((db) => db.prepare("SELECT detail FROM audit WHERE action = 'note' ORDER BY id").all().map((r) => r.detail));
const version = () => JSON.parse(fs.readFileSync(path.join(layout.app, 'state.json'), 'utf8')).current;

let byHand;
try {
  const one = release('one', '0.1.0'), two = release('two', '1.0.0', 1);
  const broken = release('broken', '1.0.1', 2, (code) => `${code}
setTimeout(async () => {
  // As if the owner had pressed the emergency stop of this project while this version was tried.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(process.env.EG_DATA_DIR + '/enriched-gravity.db');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec("INSERT OR REPLACE INTO automation SELECT d.id, a.doc, a.state, NULL, 'pressed', 1, NULL, '', a.revision + 1 FROM docs d, automation a WHERE d.col = 'projects' AND json_extract(d.data, '$.name') = 'Second'");
  db.close();
  throw new Error('broken on purpose');
}, 500);
`);


  // Folders of somebody else are left alone, whatever is asked.
  const refused = (reason, ...args) => {
    const r = service(one, ...args);
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, reason);
  };
  const base = path.dirname(layout.settings);
  if (!windows && (fs.statSync('/opt').mode & 0o022 || fs.statSync('/opt').uid)) {
    refused(/\/opt does not belong to root, or others may write to it/, 'install', '--new'); // GitHub leaves it open to all
    assert.ok(!fs.existsSync(layout.app));
    fs.chownSync('/opt', 0, 0);
    fs.chmodSync('/opt', 0o755);
  }
  ok(service(one, 'install', '--dry-run'));
  assert.ok(!fs.existsSync(layout.app), 'a dry run changes nothing');
  refused(/deletes nothing/, 'remove', '--delete-data', '--yes');
  for (const folder of [layout.app, base]) {
    fs.cpSync(one, folder, { recursive: true });
    fs.mkdirSync(path.join(folder, 'data'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'data', 'mine.txt'), 'mine');
    const before = fs.readdirSync(folder, { recursive: true }).sort();
    refused(/not made by|did not make/, 'install', '--new');
    refused(/not installed|did not make/, 'remove');
    refused(/deletes nothing|did not make/, 'remove', '--delete-data', '--yes');
    assert.deepEqual(fs.readdirSync(folder, { recursive: true }).sort(), before);
    assert.equal(fs.readFileSync(path.join(folder, 'data', 'mine.txt'), 'utf8'), 'mine');
    fs.rmSync(folder, { recursive: true });
  }
  assert.ok(!layout.unit || !fs.existsSync(layout.unit));
  // A service with the same name that somebody else has set up.
  const entry = windows ? {
    add: () => execFileSync('schtasks', ['/Create', '/TN', 'Enriched Gravity', '/TR', 'cmd.exe /c exit', '/SC', 'ONCE', '/ST', '00:00', '/F']),
    isThere: () => spawnSync('schtasks', ['/Query', '/TN', 'Enriched Gravity']).status === 0,
    remove: () => execFileSync('schtasks', ['/Delete', '/TN', 'Enriched Gravity', '/F']),
  } : {
    add: () => fs.writeFileSync(layout.unit, '[Service]\nExecStart=/bin/true\n'), isThere: () => fs.existsSync(layout.unit), remove: () => fs.rmSync(layout.unit),
  };
  entry.add();
  refused(/that this installer did not make/, 'install', '--new');
  assert.ok(entry.isThere() && !fs.existsSync(layout.app));
  entry.remove();

  // A first installation that does not work, and what can be done then.
  const first = service(broken, 'install');
  assert.equal(first.code, 1);
  assert.match(first.text, /broken on purpose[^]*Nothing runs now/);
  refused(/nothing to run/, 'restart');
  ok(service(one, 'remove', '--delete-data', '--yes')); // the broken version has made a database that is too new for the next one
  assert.ok(!fs.existsSync(layout.app) && !fs.existsSync(base));
  ok(service(one, 'install'));
  await healthy();
  const again = service(one, 'start');
  ok(again);
  assert.match(again.text, /already runs/);
  refused(/needs --yes/, 'remove', '--delete-data');
  await healthy();
  // Rights that would let others change the program.
  const open = windows ? () => execFileSync('icacls', [layout.app, '/grant', '*S-1-5-32-545:(OI)(CI)M']) : () => fs.chownSync(layout.app, 1000, 1000);
  const close = windows ? () => execFileSync('icacls', [layout.app, '/remove:g', '*S-1-5-32-545']) : () => fs.chownSync(layout.app, 0, 0);
  open();
  for (const command of ['update', 'restart', 'remove']) refused(/cannot be used/, command);
  close();
  await healthy();
  const key = fs.readFileSync(path.join(layout.data, 'master.key'), 'utf8');
  // Set it up as its owner would. The hub of the tests, but this one was not started by the test.
  const hub = Object.create(Hub.prototype, Object.getOwnPropertyDescriptors({ dataDir: layout.data, port: 8787, origin: 'http://localhost:8787', offset: 0 }));
  const owner = await hub.claim();
  const signedIn = async () => (await owner.call('GET', '/api/projects')).status === 200;
  assert.ok(await signedIn());
  // Its code works once, so the next one has to be waited for. This hub has the clock of the computer.
  hub.advance = (ms) => new Promise((r) => setTimeout(r, ms));
  const signIn = async (who) => {
    const r = await who.signIn(await hub.code());
    assert.equal(r.data?.status, 'ok', r.text);
    await who.refresh();
  };
  const { id: project } = await owner.project(), { id: second } = await owner.project({ name: 'Second' });
  const stops = () => inDatabase((db) => db.prepare('SELECT project FROM automation WHERE stop = 1').all().map((r) => r.project).sort());

  // Who runs it, and what may it write?
  if (windows) {
    const owner = execFileSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object CommandLine -like '*Enriched Gravity*' | ForEach-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid).Sid }"], { encoding: 'utf8' });
    assert.deepEqual([...new Set(owner.trim().split(/\s+/))], ['S-1-5-19'], 'LOCAL SERVICE');
    const rights = execFileSync('icacls', [layout.data], { encoding: 'utf8' });
    console.log(rights, execFileSync('icacls', [layout.settings], { encoding: 'utf8' }));
    assert.doesNotMatch(rights, /BUILTIN\\Users|Everyone/);
  } else {
    const pid = execFileSync('systemctl', ['show', '-p', 'MainPID', '--value', 'enriched-gravity'], { encoding: 'utf8' }).trim();
    assert.notEqual(fs.statSync(`/proc/${pid}`).uid, 0);
    assert.equal(fs.statSync(layout.settings).mode & 0o777, 0o600);
    assert.equal(fs.statSync(layout.data).mode & 0o077, 0);
    console.log(execFileSync('systemd-analyze', ['security', '--no-pager', 'enriched-gravity'], { encoding: 'utf8' }).split('\n').slice(-3).join('\n'));
    console.log(execFileSync('ss', ['-ltnp'], { encoding: 'utf8' }));
    assert.doesNotMatch(execFileSync('ss', ['-ltn'], { encoding: 'utf8' }), /(0\.0\.0\.0|\*|\[::\]):8787/);
  }

  // Back up while it runs and restore while it is stopped, with administrator rights. Then it starts without the installer.
  const backup = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(one, 'tools/backup.js'), ...args], {
      encoding: 'utf8', env: { ...process.env, EG_DATA_DIR: layout.data, EG_BACKUP_PASSPHRASE: 'only for this throwaway machine' },
    });
    console.log(r.stdout + r.stderr);
    assert.equal(r.status, 0);
  };
  backup('backup');
  const [file] = fs.readdirSync(path.join(layout.data, 'backups')).filter((f) => f.endsWith('.egbackup'));
  if (windows) ok(service(one, 'stop'));
  else execFileSync('systemctl', ['stop', 'enriched-gravity']);
  await healthy(false);
  backup('restore', path.join(layout.data, 'backups', file));
  if (windows) ok(service(one, 'start'));
  else execFileSync('systemctl', ['start', 'enriched-gravity']);
  await healthy();
  if (!windows) {
    const own = fs.statSync(fs.realpathSync(layout.data)).uid;
    assert.notEqual(own, 0);
    for (const f of fs.readdirSync(layout.data, { recursive: true })) assert.equal(fs.lstatSync(path.join(layout.data, f)).uid, own, `${f} belongs to the hub`);
  }
  assert.ok(!(await signedIn()), 'a restore ends all sign-ins');

  // It comes back by itself after a crash of everything.
  if (windows) execFileSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object CommandLine -like '*supervisor.js*' | ForEach-Object { Stop-Process -Force $_.ProcessId }"]);
  else execFileSync('systemctl', ['kill', '-s', 'KILL', 'enriched-gravity']);
  await healthy(false);
  await healthy(true, windows ? 330 : 30);

  // The installer is cut off after it has stopped the hub.
  if (!windows) {
    const cut = spawn(process.execPath, [path.join(one, 'tools/service.js'), 'restart'], { stdio: 'ignore' });
    await healthy(false);
    cut.kill('SIGKILL');
    await healthy(true, 200);
  }

  note('before the update');
  assert.deepEqual(stops(), []);
  ok(service(two, 'update'));
  await healthy();
  assert.match(version(), /^1\.0\.0-/);
  assert.match(service(two, 'status').text, /Version: +1\.0\.0-\w+\s+Before: +0\.1\.0-/);
  note('after the update');
  // Pressed now, so the copy from before the update knows nothing of it.
  await signIn(owner);
  assert.equal((await owner.call('POST', `/api/projects/${project}/stop`, {})).status, 200);
  assert.deepEqual(stops(), [project]);

  const r = service(broken, 'update');
  assert.equal(r.code, 1);
  assert.match(r.text, /broken on purpose/);
  assert.match(version(), /^1\.0\.0-/);
  await healthy();
  assert.deepEqual(stops(), [project, second].sort(), 'a failed update keeps both, also the one that was pressed meanwhile');
  assert.deepEqual(notes(), ['before the update', 'after the update'], 'the data as it was');

  ok(service(two, 'back'));
  await healthy();
  assert.match(version(), /^0\.1\.0-/);
  assert.deepEqual(stops(), [project, second].sort(), 'and so does going back');
  assert.deepEqual(notes(), ['before the update'], 'the database from before the update');
  assert.ok(fs.readdirSync(layout.data).some((f) => f.startsWith('database-set-aside-')));
  ok(service(one, 'stop'));
  await healthy(false);
  ok(service(one, 'start'));
  await healthy();
  ok(service(one, 'restart'));
  await healthy();
  ok(service(one, 'status'));

  ok(service(one, 'remove'));
  await healthy(false);
  ok(service(two, 'install'));
  await healthy();
  assert.equal(fs.readFileSync(path.join(layout.data, 'master.key'), 'utf8'), key, 'the same data');

  ok(service(two, 'remove', '--delete-data', '--yes'));
  await healthy(false);
  assert.equal(entry.isThere(), false);
  for (const p of [layout.app, layout.data, layout.settings, layout.unit, windows ? null : '/var/lib/private/enriched-gravity']) assert.ok(!p || !fs.lstatSync(p, { throwIfNoEntry: false }), `${p} is gone`);

  // Somebody who has used the very first version by hand, and takes the data along to 1.0.0.
  const old = path.join(work, 'first'), git = (...args) => execFileSync('git', ['-C', old, ...args], { stdio: 'inherit' });
  fs.mkdirSync(old);
  git('init', '-q');
  git('fetch', '-q', '--depth=1', 'https://github.com/kfost-source/enriched-gravity', FIRST);
  git('checkout', '-q', 'FETCH_HEAD');
  assert.match(fs.readFileSync(path.join(old, 'package.json'), 'utf8'), /"version": "0\.1\.0"/);
  byHand = spawn(process.execPath, ['server/index.js'], { cwd: old, stdio: 'ignore' });
  const mine = path.join(old, 'data');
  for (let i = 0; i < 60 && !(await fetch('http://localhost:8787/').then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 500));
  hub.dataDir = mine;
  const user = await hub.claim();
  const { id: tank } = await user.project();
  byHand.kill();
  await once(byHand, 'exit');
  hub.dataDir = layout.data;
  fs.cpSync(two, old, { recursive: true }); // the files of 1.0.0 over the old ones
  assert.match(service(old, 'install').text, /has data of a hub/);
  ok(service(old, 'install', '--data', mine));
  await healthy();
  assert.match(version(), /^1\.0\.0-/);
  assert.equal(fs.readFileSync(path.join(layout.data, 'master.key'), 'utf8'), fs.readFileSync(path.join(mine, 'master.key'), 'utf8'));
  await signIn(user);
  assert.deepEqual((await user.call('GET', '/api/projects')).data.projects.map((p) => p.id), [tank], 'the project of the first version');
  ok(service(two, 'remove', '--delete-data', '--yes'));
  assert.ok(fs.existsSync(path.join(mine, 'enriched-gravity.db')), 'the data it came from is left alone');
  console.log('\nAll of it works.');
} catch (e) {
  if (!windows) console.log(spawnSync('journalctl', ['-u', 'enriched-gravity', '-n', '60', '--no-pager'], { encoding: 'utf8' }).stdout);
  else if (fs.existsSync(path.join(layout.log, 'hub.log'))) console.log(fs.readFileSync(path.join(layout.log, 'hub.log'), 'utf8').slice(-6000));
  log(`::error title=Real installation::${`${printed.slice(-6000)}\n${e.stack}`.replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A')}`);
  throw e;
} finally {
  if (byHand?.exitCode === null && byHand.signalCode === null) byHand.kill();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
