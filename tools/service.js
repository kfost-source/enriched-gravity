#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Install the hub so that it starts with the computer, update it, go back, or remove it.
//
//   npm run service -- install            this copy of the app, with new data
//   npm run service -- install --data data     the same, with a copy of the data in a folder
//   npm run service -- update             to the version in this folder
//   npm run service -- back               to the version before the last update
//   npm run service -- status | start | stop | restart
//   npm run service -- remove             the program; your data stays
//   npm run service -- remove --delete-data
//
// Add --dry-run to see every change without making any. It never downloads anything: it installs the
// files that lie next to it. What it sets up is in service/linux.js and service/windows.js. The
// program that then runs all the time is service/supervisor.js.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { readJson, readSettings } from './service/supervisor.js';

export class ServiceError extends Error {}
const fail = (message) => {
  throw new ServiceError(message);
};

const PARTS = ['server', 'public', 'tools', 'node_modules', 'package.json', 'LICENSE', 'README.md', 'SECURITY.md'];
const LEFT_OUT = /^\.|\.(env|pem|key|egbackup|partial|pyc)$|^__pycache__$/; // hidden files, and what may hold a secret
const DB = 'enriched-gravity.db';
const SETTINGS = `# Settings of the installed Enriched Gravity hub, one NAME=value on each line. The README lists them all.
# After a change: npm run service -- restart
#
# As it is, only this computer can reach the hub, at http://localhost:8787
#EG_PORT=8787
#EG_ORIGIN=https://farm.example.org
`;
const plain = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 500);

/* ---------- everything that changes this computer goes through here ---------- */

export function makeActions({ dry, say }) {
  const doing = (text, fn) => {
    if (dry) say(`  would ${text}`);
    else return fn();
  };
  return {
    dry,
    mkdir: (dir, mode) => doing(`create the folder ${dir}`, () => {
      fs.mkdirSync(dir, { recursive: true, mode });
      if (mode && process.platform !== 'win32') fs.chmodSync(dir, mode); // whatever the umask is
    }),
    write: (file, text, mode, encoding = 'utf8') => doing(`write ${file}`, () => {
      const temporary = `${file}.new`;
      fs.rmSync(temporary, { force: true });
      const fd = fs.openSync(temporary, 'wx', mode ?? 0o644);
      try {
        if (mode && process.platform !== 'win32') fs.fchmodSync(fd, mode);
        fs.writeFileSync(fd, encoding === 'utf16le' ? `\ufeff${text}` : text, encoding);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file);
    }),
    copy: (from, to, what) => doing(`copy ${what || from} to ${to}`, () => copyTree(from, to)),
    rename: (from, to) => doing(`rename ${from} to ${to}`, () => fs.renameSync(from, to)),
    remove: (target) => (fs.existsSync(target) || fs.lstatSync(target, { throwIfNoEntry: false })) && doing(`delete ${target}`, () => fs.rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })),
    run: (command, args, { mayFail = false, quiet = false } = {}) => {
      const shown = [command, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
      if (dry && quiet) return undefined;
      return doing(`run ${shown}`, () => {
        try {
          return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        } catch (e) {
          if (!mayFail) fail(`This did not work: ${shown}\n${plain(e.stderr || e.message)}`);
          return undefined;
        }
      });
    },
  };
}

/** Files and folders below `from`. Links are left out: they could point anywhere. */
function* walk(from, below = '') {
  for (const entry of fs.readdirSync(path.join(from, below), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const name = path.join(below, entry.name);
    if (entry.isDirectory()) {
      yield { name, folder: true };
      yield* walk(from, name);
    } else if (entry.isFile()) yield { name, folder: false };
  }
}
function copyTree(from, to) {
  if (!fs.statSync(from).isDirectory()) return fs.copyFileSync(from, to);
  fs.mkdirSync(to, { recursive: true });
  for (const { name, folder } of walk(from)) {
    if (folder) fs.mkdirSync(path.join(to, name), { recursive: true });
    else fs.copyFileSync(path.join(from, name), path.join(to, name));
  }
  return undefined;
}

/** The files of the app in this folder, and a name for exactly this content. */
export function readSource(source) {
  const files = [];
  for (const part of PARTS) {
    const at = path.join(source, part);
    if (!fs.existsSync(at)) continue;
    if (fs.statSync(at).isDirectory()) for (const f of walk(at)) files.push({ ...f, name: path.join(part, f.name) });
    else files.push({ name: part, folder: false });
  }
  const wanted = files.filter((f) => !f.folder && !f.name.split(path.sep).some((p) => LEFT_OUT.test(p)));
  if (!wanted.some((f) => f.name === path.join('server', 'index.js'))) fail(`${source} is not a copy of the app.`);
  const hash = crypto.createHash('sha256');
  for (const { name } of wanted) {
    const content = fs.readFileSync(path.join(source, name));
    hash.update(`${name.split(path.sep).join('/')}\0${content.length}\0`).update(content);
  }
  const { version, engines } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  if (!/^\d[\w.-]{0,40}$/.test(version)) fail('package.json names no proper version.');
  return { files: wanted.map((f) => f.name), version: `${version}-${hash.digest('hex').slice(0, 10)}`, node: engines?.node };
}

/* ---------- the steps ---------- */

/**
 * @param sys    linux.js or windows.js (or a pretend one, in the tests)
 * @param source folder with the version to install
 */
export function makeInstaller({ sys, act, say, source, node = fs.realpathSync(process.execPath), patience = 11 * 60_000 }) {
  const { layout } = sys;
  const at = (...p) => path.join(layout.app, ...p);
  const stateFile = at('state.json');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const wait = async (fn, ms) => {
    if (act.dry) return true;
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (fn()) return true;
    return false;
  };
  const saveState = (state) => act.write(stateFile, `${JSON.stringify(state, null, 2)}\n`, 0o644);
  /** What the service wrote. It has fewer rights than this program, so nothing in it is trusted. */
  const report = () => {
    try {
      const r = readJson(path.join(layout.data, 'service.json'), {});
      return r && typeof r === 'object' ? r : {};
    } catch {
      return {};
    }
  };
  const settings = () => readSettings(fs.existsSync(layout.settings) ? fs.readFileSync(layout.settings, 'utf8') : '');
  const options = (program) => ({ node: program, port: Number(settings().EG_PORT) || 8787 });
  const address = () => settings().EG_ORIGIN || `http://localhost:${Number(settings().EG_PORT) || 8787}`;

  /** The state as it really is: a change that has been decided since is taken over. */
  function readState({ mustExist = true } = {}) {
    const state = readJson(stateFile, null);
    if (!state || state.removed) return mustExist ? fail('The hub is not installed as a service on this computer.') : state;
    const { change } = state, { done } = report();
    if (!change || done?.id !== change.id) return state;
    const { change: _, ...rest } = state;
    if (done.result !== 'ok') return { ...rest, current: change.from };
    // Going back leaves nothing to go back to: the newer data is in a folder that was set aside.
    return { ...rest, current: change.to, previous: change.from && !change.back ? { version: change.from, change: change.id } : null };
  }

  async function halt(state) {
    const id = crypto.randomUUID();
    saveState({ ...state, stop: id });
    say('Stopping the hub …');
    await sys.stop(act, { hasStopped: () => report().stopped === id, wait });
  }

  /** A version that lies here for the first time is copied under another name first, so it is there completely or not at all. */
  function addVersion({ files, version }) {
    const target = at('versions', version), partial = `${target}.partial`;
    if (fs.existsSync(target)) return;
    act.remove(partial);
    if (act.dry) say(`  would copy ${files.length} files of version ${version} to ${target}`);
    else {
      for (const name of files) {
        fs.mkdirSync(path.dirname(path.join(partial, name)), { recursive: true });
        fs.copyFileSync(path.join(source, name), path.join(partial, name));
      }
    }
    act.rename(partial, target);
  }

  /** The node program for the service: this one, or a copy if anybody else could change or remove it. */
  function addNode() {
    if (sys.isProtected(node)) return node;
    const target = at('node', process.version, path.basename(node));
    if (!fs.existsSync(target)) {
      act.mkdir(path.dirname(target), 0o755);
      act.copy(node, `${target}.partial`, 'the node program');
      if (!act.dry && process.platform !== 'win32') fs.chmodSync(`${target}.partial`, 0o755);
      act.rename(`${target}.partial`, target);
    }
    return target;
  }

  function addSupervisor() {
    act.mkdir(at('service'), 0o755);
    for (const name of ['supervisor.js', 'preload.js']) act.write(at('service', name), fs.readFileSync(path.join(source, 'tools', 'service', name), 'utf8'), 0o644);
    act.write(at('service', 'package.json'), '{ "type": "module" }\n', 0o644);
  }

  /** Let the service try a version, and wait for its answer. */
  async function change(state, wanted) {
    const id = crypto.randomUUID();
    const { stop: _, ...rest } = state;
    saveState({ ...rest, change: { id, from: state.current, ...wanted } });
    say(`Starting version ${wanted.to} …`);
    sys.start(act);
    if (act.dry) {
      say('  would wait until it works, and put the version before back if it does not');
      return;
    }
    if (!(await wait(() => report().done?.id === id, patience))) fail(`The service gave no answer. It goes on trying. Look at its log: ${sys.logHint}`);
    const { done } = report();
    const now = readState();
    saveState(now);
    if (done.result !== 'ok') {
      const reason = [done.reason].flat().map(plain).join('\n  ');
      if (!now.current) {
        await sys.stop(act, { hasStopped: () => true, wait });
        sys.unregister(act);
      }
      fail(`Version ${wanted.to} does not work here:\n  ${reason}\n${now.current ? `Version ${now.current} runs again, with your data as it was before.` : `Nothing runs now. Correct the problem and install it again. Settings: ${layout.settings}`}`);
    }
    // Keep only what is needed to go back.
    const keep = new Set([now.current, now.previous?.version]);
    for (const name of fs.readdirSync(at('versions'))) if (!keep.has(name)) act.remove(at('versions', name));
    say(`Version ${now.current} is running at ${address()}`);
  }

  function checkSource() {
    const found = readSource(source);
    const [major, minor] = (/(\d+)\.(\d+)/.exec(found.node || '') || [0, 0, 0]).slice(1).map(Number);
    const [a, b] = process.versions.node.split('.').map(Number);
    if (a < major || (a === major && b < minor)) fail(`This version needs Node.js ${found.node}. Found: ${process.versions.node}.`);
    return found;
  }

  return {
    async install({ data, isNew, settingsFile }) {
      const old = readState({ mustExist: false });
      if (old && !old.removed && old.current) fail('The hub is already installed. Use "update" instead.');
      const found = checkSource();
      const hasData = fs.existsSync(path.join(layout.data, DB));
      const here = path.join(source, 'data');
      if (!old && (hasData || (process.platform === 'win32' && fs.existsSync(path.dirname(layout.data))))) fail(`There already is a folder ${path.dirname(layout.data)} that this installer did not make. Look at it, and move it away.`);
      if (hasData && data) fail(`There already is data from an earlier installation in ${layout.data}. Install without --data to go on with it.`);
      if (!hasData && !data && !isNew && fs.existsSync(path.join(here, DB))) fail(`This folder has data of a hub. Add "--data data" to take a copy of it along, or "--new" to begin with nothing.`);
      if (data) {
        if (!fs.existsSync(path.join(data, DB))) fail(`There is no hub data in ${data}.`);
        const { mustBeStopped } = await import(pathToFileURL(path.join(source, 'server', 'backup.js')).href);
        if (!act.dry && !mustBeStopped(data)) fail(`The database in ${data} is damaged.`);
      }
      const text = settingsFile ? fs.readFileSync(settingsFile, 'utf8') : SETTINGS;
      readSettings(text); // throws if there is a mistake in it

      say(`Installing version ${found.version}`);
      sys.prepare(act);
      act.mkdir(at('versions'), 0o755);
      if (settingsFile || !fs.existsSync(layout.settings)) act.write(layout.settings, text, sys.settingsMode);
      if (data) act.copy(data, layout.data);
      addVersion(found);
      addSupervisor();
      saveState({ current: null, previous: null });
      sys.register(act, options(addNode()));
      await change({ current: null, previous: null }, { to: found.version });
      if (act.dry) return;
      if (data) say(`Your data was copied. The old folder ${data} is not used any more: do not start the hub from there again.`);
      say(`Settings: ${layout.settings}\nLog: ${sys.logHint}`);
      const token = path.join(layout.data, 'setup-token.txt');
      if (fs.existsSync(token)) say(`Setup token for the first sign-in: ${plain(fs.readFileSync(token, 'utf8')).trim()}`);
    },

    async update() {
      const state = readState();
      const found = checkSource();
      if (found.version === state.current) return say(`Version ${state.current} is already installed.`);
      say(`Updating from ${state.current} to ${found.version}`);
      addVersion(found); // while the old one still runs
      const program = addNode();
      await halt(state);
      addSupervisor();
      sys.register(act, options(program));
      await change(state, { to: found.version });
      return undefined;
    },

    async back() {
      const state = readState();
      const { previous } = state;
      if (!previous || !fs.existsSync(at('versions', previous.version))) fail('There is no earlier version to go back to.');
      const copy = report().copies?.[previous.change];
      if (copy && !fs.existsSync(path.join(layout.data, 'backups', path.basename(String(copy.file))))) fail('The database copy from before the update is gone, so the earlier version could not read your data. Restore a backup instead.');
      say(`Going back to ${previous.version}`);
      if (copy) say('That version cannot read the newer database, so the copy from before the update is put in place. What was recorded since then is kept in a folder "database-set-aside-…" but is no longer shown.');
      await halt(state);
      await change(state, { to: previous.version, back: true, ...(copy ? { restore: previous.change } : {}) });
    },

    async restart() {
      const state = readState();
      settings(); // throws if there is a mistake in it
      await halt(state);
      sys.register(act, options(addNode())); // the port may have changed
      const { stop: _, ...rest } = state;
      saveState(rest);
      sys.start(act);
      say(`Started. ${address()}`);
    },
    async stop() {
      await halt(readState());
      say('It stays off, also after a restart of the computer, until you use "start".');
    },
    async start() {
      const { stop: _, ...rest } = readState();
      saveState(rest);
      sys.start(act);
      say(`Started. ${address()}`);
    },

    status() {
      const state = readState();
      say(`Version:  ${state.current ?? 'none'}${state.change ? ` (trying ${state.change.to})` : ''}${state.stop ? ', switched off' : ''}`);
      say(`Before:   ${state.previous?.version ?? 'none'}`);
      say(`Address:  ${address()}\nProgram:  ${layout.app}\nData:     ${layout.data}\nSettings: ${layout.settings}\nLog:      ${sys.logHint}`);
    },

    async remove({ deleteData }) {
      const state = readState({ mustExist: !deleteData });
      if (state && !state.removed) {
        await halt(state);
        sys.unregister(act);
      }
      if (deleteData) {
        sys.removeData(act);
        act.remove(layout.app);
        return say('The hub and all of its data are gone.');
      }
      for (const name of fs.readdirSync(layout.app)) if (name !== 'state.json') act.remove(at(name));
      saveState({ removed: true }); // so that a later installation knows whose data this is
      return say(`The hub is removed. Your data is still in ${layout.data}, and your settings in ${layout.settings}`);
    },
  };
}

/* ---------- the command line ---------- */

const COMMANDS = { install: ['--data', '--new', '--settings'], update: [], back: [], start: [], stop: [], restart: [], status: [], remove: ['--delete-data', '--yes'] };

async function main(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, command ?? '')) fail(`Use one of: ${Object.keys(COMMANDS).join(', ')}. Add --dry-run to change nothing.`);
  const given = {};
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i];
    if (name !== '--dry-run' && !COMMANDS[command].includes(name)) fail(`"${command}" does not know ${name}.`);
    given[name] = ['--data', '--settings'].includes(name) ? path.resolve(process.env.INIT_CWD || '.', rest[++i] ?? fail(`${name} needs a path.`)) : true;
  }
  const dry = Boolean(given['--dry-run']);
  const say = (text) => console.log(text);
  if (!['linux', 'win32'].includes(process.platform)) fail('This works on Linux and Windows. Elsewhere, start the hub with "npm start".');
  const sys = await import(process.platform === 'win32' ? './service/windows.js' : './service/linux.js');
  if (process.platform === 'linux') process.env.PATH = '/usr/sbin:/usr/bin:/sbin:/bin'; // not whatever the caller had
  if (!dry && !sys.isAdmin()) fail(`This changes the system, so it needs administrator rights. ${sys.adminHint}`);
  sys.check((c, a) => execFileSync(c, a, { encoding: 'utf8' }));
  if (dry) say('Dry run: nothing is changed.');

  if (command === 'remove' && given['--delete-data'] && !dry && !given['--yes']) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`This deletes all projects, readings, photos and your sign-in in ${sys.layout.data}, also the backups in it. Type "delete" to go on: `);
    rl.close();
    if (answer.trim() !== 'delete') fail('Stopped. Nothing was changed.');
  }
  const installer = makeInstaller({ sys, act: makeActions({ dry, say }), say, source: path.resolve(import.meta.dirname, '..') });
  await installer[command]({ data: given['--data'], isNew: given['--new'], settingsFile: given['--settings'], deleteData: given['--delete-data'] });
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof ServiceError || e.name === 'BackupError' ? e.message : e);
    process.exit(1);
  });
}
