// SPDX-License-Identifier: AGPL-3.0-or-later
// Really installs the hub as a service, updates it, breaks it, goes back and removes it. ONLY for a
// throwaway computer, such as the ones GitHub runs checks on: it changes the system and deletes the
// data of an installed hub. It is not part of "npm test".
//
//   Linux:   sudo "$(command -v node)" test/real/service.js --yes-change-this-computer
//   Windows: node test/real/service.js --yes-change-this-computer     (as administrator)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.argv.includes('--yes-change-this-computer') || process.env.GITHUB_ACTIONS !== 'true') {
  console.error('This installs and deletes a hub on this computer, so it only runs on GitHub\'s throwaway machines.');
  process.exit(1);
}
const ROOT = path.resolve(import.meta.dirname, '../..');
const windows = process.platform === 'win32';
const { layout } = await import(windows ? '../../tools/service/windows.js' : '../../tools/service/linux.js');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-real-'));

function service(source, ...args) {
  console.log(`\n--- ${path.basename(source)}: ${args.join(' ')}`);
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(source, 'tools/service.js'), ...args], { encoding: 'utf8' });
  console.log(r.stdout + r.stderr);
  return { code: r.status, text: r.stdout + r.stderr };
}
const ok = (r) => assert.equal(r.code, 0, r.text);
function release(name, version, change = (code) => code) {
  const to = path.join(work, name);
  fs.cpSync(ROOT, to, { recursive: true, filter: (f) => !/[\\/](\.git|data|node_modules)$/.test(f) });
  const file = path.join(to, 'package.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"version": ".*?"/, `"version": "${version}"`));
  const index = path.join(to, 'server/index.js');
  fs.writeFileSync(index, change(fs.readFileSync(index, 'utf8')));
  return to;
}
async function healthy(wanted = true) {
  for (let i = 0; i < 60; i++) {
    const is = await fetch('http://localhost:8787/api/health').then(async (r) => r.status === 200 && (await r.json()).status === 'ok', () => false);
    if (is === wanted) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.fail(`the hub is ${wanted ? 'not' : 'still'} running`);
}
const version = () => JSON.parse(fs.readFileSync(path.join(layout.app, 'state.json'), 'utf8')).current;

try {
  const one = release('one', '1.0.1'), two = release('two', '1.0.2');
  const broken = release('broken', '1.0.3', (code) => `${code}\nsetTimeout(() => { throw new Error('broken on purpose'); }, 500);\n`);

  ok(service(one, 'install', '--dry-run'));
  assert.ok(!fs.existsSync(layout.app), 'a dry run changes nothing');
  ok(service(one, 'install'));
  await healthy();
  const key = fs.readFileSync(path.join(layout.data, 'master.key'), 'utf8');
  const token = fs.readFileSync(path.join(layout.data, 'setup-token.txt'), 'utf8');

  // Who runs it, and what may it write?
  if (windows) {
    const owner = execFileSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object CommandLine -like '*Enriched Gravity*' | ForEach-Object { (Invoke-CimMethod $_ GetOwnerSid).Sid }"], { encoding: 'utf8' });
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

  ok(service(two, 'update'));
  await healthy();
  assert.match(version(), /^1\.0\.2-/);

  const r = service(broken, 'update');
  assert.equal(r.code, 1);
  assert.match(r.text, /broken on purpose/);
  assert.match(version(), /^1\.0\.2-/);
  await healthy();

  ok(service(two, 'back'));
  await healthy();
  assert.match(version(), /^1\.0\.1-/);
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
  assert.equal(fs.readFileSync(path.join(layout.data, 'setup-token.txt'), 'utf8'), token);

  ok(service(two, 'remove', '--delete-data', '--yes'));
  await healthy(false);
  for (const p of [layout.app, layout.data, layout.settings, layout.unit, windows ? null : '/var/lib/private/enriched-gravity']) assert.ok(!p || !fs.lstatSync(p, { throwIfNoEntry: false }), `${p} is gone`);
  console.log('\nAll of it works.');
} catch (e) {
  if (!windows) console.log(spawnSync('journalctl', ['-u', 'enriched-gravity', '-n', '60', '--no-pager'], { encoding: 'utf8' }).stdout);
  else if (fs.existsSync(path.join(layout.log, 'hub.log'))) console.log(fs.readFileSync(path.join(layout.log, 'hub.log'), 'utf8').slice(-6000));
  throw e;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
