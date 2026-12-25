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
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { HARDWARE_FILES } from '../server/hardware-list.js';
import { move, readJson, readSettings, works } from './service/supervisor.js';

export class ServiceError extends Error {}
const fail = (message) => {
  throw new ServiceError(message);
};

const PARTS = ['server', 'public', 'tools', 'node_modules', 'package.json', 'LICENSE', 'README.md', 'SECURITY.md'];
const LEFT_OUT = /^\.|\.(env|pem|key|egbackup|partial|pyc)$|^__pycache__$/; // hidden files, and what may hold a secret
const DB = 'enriched-gravity.db';
const MADE_BY = 'Enriched Gravity installer'; // in state.json, so that no other folder is taken for one of ours
const MARKER = 'installer-id.txt'; // in the folder with the settings: the id that is also in state.json
const OWN_FILES = ['versions', 'node', 'task.xml', 'task.xml.new', 'installer.lock.old', 'state.json.new', 'state.json']; // what the program folder may hold, the last one last
const BEGUN = ['state.json.new', 'installer.lock', 'installer.lock.old']; // what it holds if the installer was cut off right at the beginning or the end
const SETTINGS = `# Settings of the installed Enriched Gravity hub, one NAME=value on each line. The README lists them all.
# After a change: npm run service -- restart
#
# As it is, only this computer can reach the hub, at http://localhost:8787
#EG_PORT=8787
#EG_ORIGIN=https://hub.example.org
`;
const isThere = (p) => {
  try {
    return Boolean(fs.lstatSync(p, { throwIfNoEntry: false })); // also a link that leads nowhere
  } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') return false; // only a dry run without administrator rights gets here
    throw e;
  }
};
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
    /** Fails if there is anything already, so that nobody can put a folder of theirs in its place. */
    mkdirNew: (dir, mode) => doing(`create the folder ${dir}`, () => {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      try {
        fs.mkdirSync(dir, { mode });
      } catch (e) {
        fail(e.code === 'EEXIST' ? `Somebody else has just made ${dir}. Look at it, and move it away.` : e.message);
      }
      if (mode && process.platform !== 'win32') fs.chmodSync(dir, mode);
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
      move(temporary, file);
    }),
    copyProgram: (from, to, what) => doing(`copy ${what} to ${to}`, () => copyProgram(from, to, 0o755)),
    copy: (from, to, what) => doing(`copy ${what || from} to ${to}`, () => copyTree(from, to)),
    rename: (from, to) => doing(`rename ${from} to ${to}`, () => move(from, to)),
    remove: (target) => isThere(target) && doing(`delete ${target}`, () => fs.rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })),
    /** A folder of ours in which somebody else may have put something. */
    removeEmpty: (dir) => isThere(dir) && doing(`delete ${dir} if nothing else is in it`, () => {
      const left = fs.readdirSync(dir);
      if (left.length) say(`${dir} stays, because there is something in it that is not part of the hub: ${left.slice(0, 10).map(plain).join(', ')}`);
      else fs.rmdirSync(dir);
    }),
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

/** Files and folders below `from`. Links are left out, because they could point anywhere, or refused. */
function* walk(from, { strict = false } = {}, below = '') {
  for (const entry of fs.readdirSync(path.join(from, below), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const name = path.join(below, entry.name);
    if (entry.isDirectory()) {
      yield { name, folder: true };
      yield* walk(from, { strict }, name);
    } else if (entry.isFile()) yield { name, folder: false };
    else if (strict) fail(`${path.join(from, name)} is a link, not a file or folder. Put the real one there, and try again. Nothing was changed.`);
  }
}
/** Really on the disk when this returns: a name that exists after a power cut has its content. */
function copyFile(from, to) {
  fs.copyFileSync(from, to);
  const fd = fs.openSync(to, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
/**
 * A file of the program. Its rights are ours, not those of the file it comes from, which everybody may be able to change.
 * It gets them at the end: until then nobody else can open it, and keep it open.
 */
function copyProgram(from, to, mode) {
  const fd = fs.openSync(to, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, fs.readFileSync(from));
    if (process.platform !== 'win32') fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function copyTree(from, to) {
  if (!fs.statSync(from).isDirectory()) return copyFile(from, to);
  fs.mkdirSync(to, { recursive: true });
  for (const { name, folder } of walk(from)) {
    if (folder) fs.mkdirSync(path.join(to, name), { recursive: true });
    else copyFile(path.join(from, name), path.join(to, name));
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
  // By name, because the owner's own settings and drivers may be in that folder. The hub offers these files as a download.
  for (const f of HARDWARE_FILES) if (fs.existsSync(path.join(source, 'hardware', f))) files.push({ name: path.join('hardware', f), folder: false });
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
  const saveState = (state) => act.write(stateFile, `${JSON.stringify({ ...state, id: state.id ?? readOwn()?.id, madeBy: MADE_BY }, null, 2)}\n`, 0o644);
  /** What the service wrote. It has fewer rights than this program, so nothing in it is trusted. */
  const report = () => {
    try {
      const r = readJson(path.join(layout.data, 'service.json'), {});
      return r && typeof r === 'object' ? r : {};
    } catch {
      return {};
    }
  };
  /** Why the service cannot try a new version yet, or null. */
  const waits = () => {
    const { waits: why } = report();
    return typeof why === 'string' && why ? plain(why) : null;
  };
  let hasSaid = false;
  const settings = () => {
    let text = '';
    try {
      if (isThere(layout.settings)) text = fs.readFileSync(layout.settings, 'utf8');
    } catch (e) {
      if (!act.dry || !['EACCES', 'EPERM'].includes(e.code)) fail(`${layout.settings} cannot be read: ${e.message}`);
      if (!hasSaid) say('  (without administrator rights the settings cannot be read, so this shows the usual ones)');
      hasSaid = true;
    }
    return readSettings(text);
  };
  const address = () => settings().EG_ORIGIN || `http://localhost:${Number(settings().EG_PORT) || 8787}`;

  /** What this installer wrote down about its folders, or null if there is nothing of that kind, or it is damaged. */
  function readOwn() {
    try {
      const state = readJson(stateFile, null), text = (v) => typeof v === 'string' && v !== '';
      if (state?.madeBy !== MADE_BY || !text(state.id)) return null;
      if (state.removed) return state;
      const { current = null, previous = null, change, service } = state, runs = (s) => text(s?.version) && text(s.node);
      const isWhole = (current === null || text(current)) && (previous === null || (text(previous.version) && text(previous.change))) &&
        (!change || (text(change.id) && text(change.to) && (!change.before || runs(change.before)))) && ((!current && !change) || runs(service));
      return isWhole ? state : null;
    } catch {
      return null;
    }
  }
  const base = path.dirname(layout.settings);
  const contentsOf = (dir) => fs.readdirSync(dir);
  /** Stops if anybody but the administrator could change what is in this folder. */
  function checkRights(dir) {
    const problem = sys.problemWith(dir);
    if (problem) fail(`${dir} cannot be used: ${problem}. Whoever can change it could change what the hub does. Look at it, and move it away${howTo(dir)}`);
  }
  const howTo = (dir) => {
    const commands = sys.correction?.(dir) || [];
    return commands.length ? `, or correct the rights with:\n  ${commands.join('\n  ')}` : '.';
  };
  /** The folder with the settings, on Windows also with the data: did this installation make it? */
  function hasOurId(dir, state) {
    try {
      return fs.lstatSync(dir).isDirectory() && fs.readFileSync(path.join(dir, MARKER), 'utf8').trim() === state.id;
    } catch {
      return false;
    }
  }
  function isOurs(dir, state) {
    if (act.dry && sys.isAdmin?.() === false) return true; // it cannot be looked at, and nothing is changed
    return hasOurId(dir, state) && !sys.problemWith(dir);
  }
  /** Was the installer cut off before it could put its id there, or after it was deleted? */
  function isUnfinished(dir) {
    if (act.dry && sys.isAdmin?.() === false) return false; // it cannot be looked at
    if (!fs.lstatSync(dir).isDirectory()) return false;
    const names = contentsOf(dir);
    return !names.length || (names.every((n) => n === `${MARKER}.new`) && !sys.problemWith(dir));
  }
  /** Was the installer cut off before it could write state.json, or after it was deleted? */
  const isBegun = () => fs.lstatSync(layout.app).isDirectory() && contentsOf(layout.app).every((n) => BEGUN.includes(n));

  /** Nothing is written to a folder or to the system's list of services, or deleted there, unless this installer made it. */
  function checkOwn(command) {
    const registered = sys.isRegistered();
    if (command !== 'remove' && registered === 'foreign') fail(`There already is ${sys.entry} that this installer did not make. Nothing was changed. Look at it, and remove it if you want to install the hub.`);
    if (!isThere(layout.app)) return;
    if (!fs.lstatSync(layout.app).isDirectory() || !isBegun()) checkRights(layout.app);
    const state = readOwn();
    if (!state) {
      if (isBegun()) return;
      if (registered) fail(`${stateFile} is damaged, so the installer cannot tell what belongs to the hub. Nothing was changed. Restore this file from a backup of the computer, or remove the hub by hand and install it again with --data and a copy of its data:\n  ${sys.byHand.join('\n  ')}\n  Then move these folders away: ${sys.folders.join(', ')}`);
      fail(`There already is a folder ${layout.app} that this installer did not make. Nothing was changed. Look at it, and move it away if you want to install the hub.`);
    }
    if (!isThere(base) || isOurs(base, state)) return;
    // Its rights were changed, for example by opening it in the Explorer. Stopping needs nothing from it.
    if (hasOurId(base, state)) return command === 'stop' ? undefined : checkRights(base);
    if (command === 'remove' || (!state.current && !state.change && isUnfinished(base))) return;
    checkRights(base);
    fail(`${base} is not the folder that this installer made. Nothing was changed. Look at it, and move it away or put the right one back.`);
  }
  /**
   * Make a folder of our own, and close it to others. One that is there already is never used, only replaced if it is
   * empty: it may be a link, or whoever made it may still have it open.
   */
  function makeOwn(dir) {
    if (!act.dry && isThere(dir)) {
      if (!fs.lstatSync(dir).isDirectory()) fail(`${dir} is a link or a file, not a folder. Look at it, and move it away.`);
      const left = [...BEGUN, `${MARKER}.new`]; // from an installer that was cut off
      if (contentsOf(dir).some((n) => !left.includes(n))) fail(`${dir} was there before, and there is something in it. Look at it, and move it away. If another installer is running, wait for it.`);
      if (lockIn(path.join(dir, 'installer.lock')).running) busy();
      if (!sys.problemWith(dir)) for (const name of left) act.remove(path.join(dir, name));
      try {
        fs.rmdirSync(dir);
      } catch (e) {
        fail(`${dir} was there before and cannot be replaced (${e.code}). Look at it, and move it away.`);
      }
    }
    act.mkdirNew(dir, 0o755);
    sys.close(act, dir);
    if (act.dry) return;
    checkRights(dir);
    const others = contentsOf(dir).filter((n) => !BEGUN.includes(n));
    if (others.length) fail(`Somebody else has put something into ${dir}: ${others.slice(0, 10).map(plain).join(', ')}. Look at it, and move the folder away.`);
  }

  /** The state as it really is: a change that has been decided since is taken over. */
  function readState({ mustExist = true } = {}) {
    const state = readOwn();
    if (!state || state.removed) return mustExist ? fail('The hub is not installed as a service on this computer.') : state;
    const { change } = state, { done } = report();
    if (!change || done?.id !== change.id) return state;
    const { change: _, ...rest } = state;
    if (done.result !== 'ok') return { ...rest, current: change.from };
    // Going back leaves nothing to go back to: the newer data is in a folder that was set aside.
    return { ...rest, current: change.to, previous: change.from && !change.back ? { version: change.from, change: change.id } : null };
  }

  /** Also refuses what a first installation leaves behind that did not work. */
  function readInstalled() {
    const state = readState();
    return state.current || state.change ? state : fail('The last installation did not work or was cut off, so there is nothing to run. Use "install" again, or "remove".');
  }

  /** Is it switched off? A request with a time in it runs out, and the hub goes on by itself. */
  const isHeld = ({ stop }) => Boolean(stop) && !(stop.until < Date.now());

  const isRestoring = () => {
    try {
      return fs.existsSync(layout.data) && contentsOf(layout.data).some((n) => /^restore-(ready$|(in|out)-)/.test(n));
    } catch (e) {
      if (act.dry) return false; // without administrator rights
      throw e;
    }
  };
  /** Neither an update nor going back may begin while something else is unfinished. */
  function readSettled() {
    const state = readInstalled();
    if (state.change && !state.current) fail('The installation was cut off. Use "restart" to go on with it, or "remove".');
    if (state.change && waits()) fail(`Version ${state.change.to} is not running yet. ${waits()} Or use "back" to give it up.`);
    if (state.change) fail(`Version ${state.change.to} is still being tried. That can take 10 minutes. Look at "status" and at the log: ${sys.logHint}`);
    if (isRestoring()) fail('A backup is waiting to be put in place. Finish that first with "restart".');
    return state;
  }
  /** An update may need one copy of the database, and must leave room to work. */
  function checkSpace() {
    if (!fs.existsSync(path.join(layout.data, DB))) return;
    const { bavail, bsize } = fs.statfsSync(layout.data);
    const needed = 2 * fs.statSync(path.join(layout.data, DB)).size + 100e6;
    if (bavail * bsize < needed) fail(`There is too little space on the disk: ${Math.ceil(needed / 1e6)} MB must be free. Nothing was changed.`);
  }
  const hookUp = (service) => ({ node: service.node, supervisor: at('versions', service.version, 'tools', 'service', 'supervisor.js'), port: Number(settings().EG_PORT) || 8787 });

  /** @param stay whether it stays off, also after a restart of the computer. Otherwise, the hub goes on by itself after a while if this program is cut off. */
  async function halt(state, { stay = false } = {}) {
    const id = crypto.randomUUID();
    saveState({ ...state, stop: stay ? { id } : { id, until: Date.now() + 3 * 60_000 } });
    say('Stopping the hub …');
    await sys.stop(act, { hasStopped: () => report().stopped === id, wait, stay });
  }
  /** Start with this state. False if there is no sign of life. */
  async function launch({ stop: _, ...state }) {
    const run = crypto.randomUUID();
    saveState({ ...state, run });
    // Not from the one before, which may still be there and ends in a moment.
    return sys.start(act, { hasStarted: () => report().seen === run && report().by === state.service.version, wait });
  }
  /** Is the hub itself there? */
  async function isUp(ms = 60_000) {
    for (const end = Date.now() + ms; ; await sleep(500)) {
      if (act.dry || (await works(settings()))) return true;
      if (Date.now() > end) return false;
    }
  }

  /** A version that lies here for the first time is copied under another name first, so it is there completely or not at all. */
  function addVersion({ files, version }) {
    const target = at('versions', version), partial = `${target}.partial`;
    if (fs.existsSync(target)) return;
    act.remove(partial);
    if (act.dry) say(`  would copy ${files.length} files of version ${version} to ${target}`);
    else {
      const folders = new Set([partial]);
      for (const name of files) {
        const to = path.join(partial, name);
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o755 });
        copyProgram(path.join(source, name), to, 0o644);
        for (let dir = path.dirname(to); !folders.has(dir); dir = path.dirname(dir)) folders.add(dir);
      }
      if (process.platform !== 'win32') for (const dir of folders) fs.chmodSync(dir, 0o755); // whatever the umask is
    }
    act.rename(partial, target);
  }

  /** The node program for the service: this one, or a copy if anybody else could change or remove it. */
  function addNode() {
    if (sys.isProtected(node)) return node;
    const target = at('node', process.version, process.platform === 'win32' ? 'node.exe' : 'node');
    if (!fs.existsSync(target)) {
      act.mkdir(at('node'), 0o755);
      act.mkdir(path.dirname(target), 0o755);
      act.remove(`${target}.partial`); // from an installer that was cut off
      act.copyProgram(node, `${target}.partial`, 'the node program');
      act.rename(`${target}.partial`, target);
    }
    return target;
  }

  /**
   * Let the service try a version, and wait for its verdict. Whatever happens to this program meanwhile:
   * the next start of the service goes on with it and undoes it if it has to.
   * @param service what runs the hub from now on: { version, node }
   */
  async function change(state, wanted, service = state.service) {
    const id = crypto.randomUUID();
    const next = { ...state, change: { id, from: state.current, ...(state.current && { before: state.service }), ...wanted }, service };
    if (state.current) await halt(next);
    else saveState(next);
    let alive;
    if (state.current && isRestoring()) await takeBack(state, 'A backup was chosen meanwhile. It is put in place now.');
    try {
      sys.register(act, hookUp(service));
      say(`Starting version ${wanted.to} …`);
      alive = await launch(next);
    } catch (e) {
      await takeBack(state, e.message);
    }
    if (!alive) await takeBack(state, `The service did not start. Its log may say why: ${sys.logHint}`);
    if (act.dry) return say('  would wait until it works, and put the version before back if it does not');
    let told = false;
    const isDecided = () => {
      if (!told && waits()) say(`${waits()}${state.current ? ' Or press Ctrl+C here and use "back" to give the new version up.' : ''}`);
      told ||= !!waits();
      return report().done?.id === id;
    };
    if (!(await wait(isDecided, patience))) fail(`There is no verdict yet. The service goes on trying.${waits() ? ` ${waits()}${state.current ? ' Or use "back" to give the new version up.' : ''}` : ''} Look at its log: ${sys.logHint}`);
    const { done } = report();
    if (done.result !== 'ok') await takeBack(state, [done.reason].flat().map(plain).join('\n  '));
    const now = readState();
    saveState(now);
    // Keep only what is needed to run, and to go back.
    const keep = new Set([now.current, now.previous?.version, now.service.version]);
    for (const name of fs.readdirSync(at('versions'))) if (!keep.has(name)) act.remove(at('versions', name));
    for (const text of [done.reason ?? []].flat()) say(`Note: ${plain(text)}`);
    return say(`Version ${now.current} is running at ${address()}`);
  }

  /** The new version did not work. Its database is undone by then, or will be at the start. Always throws. */
  async function takeBack(state, reason) {
    let after = `Nothing runs now, and nothing is installed. Correct the problem and install it again. Settings: ${layout.settings}`;
    await halt(state);
    if (state.current) {
      // Also what runs the hub, and its Node.js, as they were before.
      sys.register(act, hookUp(state.service));
      after = (await launch(state)) && (await isUp()) ? `Version ${state.current} runs again, with your data as it was before.` : `Version ${state.current} was started again, but does not answer yet. Look at its log: ${sys.logHint}`;
    } else {
      sys.unregister(act);
      saveState({ current: null, previous: null });
    }
    fail(`This did not work:\n  ${reason}\n${after}`);
  }

  /** The owner does not want to wait until the new version can be tried. The service undoes what it began. */
  async function giveUp(state) {
    settings(); // throws if there is a mistake in it
    await halt(state);
    // From here on there is no verdict any more. One from just before holds: its database may be a newer one.
    const now = readState();
    if (!now.change) {
      if (now.current !== state.change.to) now.service = state.change.before; // also what runs the hub, as it was
      sys.register(act, hookUp(now.service));
      await started(now);
      fail(now.current === state.change.to ? `Version ${now.current} was tried meanwhile, and works. Use "back" again to leave it.` : `Version ${state.change.to} was tried meanwhile, and did not work. Version ${now.current} runs again.`);
    }
    const { change: { before, to }, ...rest } = now;
    say(`Giving up version ${to}`);
    const kept = { ...rest, service: before };
    sys.register(act, hookUp(before));
    return started(kept);
  }

  function checkSource() {
    const found = readSource(source);
    const [major, minor] = (/(\d+)\.(\d+)/.exec(found.node || '') || [0, 0, 0]).slice(1).map(Number);
    const [a, b] = process.versions.node.split('.').map(Number);
    if (a < major || (a === major && b < minor)) fail(`This version needs Node.js ${found.node}. Found: ${process.versions.node}.`);
    return found;
  }

  const busy = () => fail('The installer is already running.');
  /** What is in this lock, and does the program that made it still run? */
  function lockIn(file) {
    let text = null, running = false;
    try {
      text = fs.readFileSync(file, 'utf8');
      const age = Date.now() - fs.statSync(file).mtimeMs;
      process.kill(Number(text.split(' ')[0]), 0); // throws if there is no such program
      running = age < Math.min(os.uptime() * 1000, 60 * 60_000); // the number may belong to another one by now
    } catch {
      /* there is no lock, or whoever made it was cut off */
    }
    return { text, running };
  }
  /** Only one at a time. Throws if there is another one, otherwise returns how to end it. */
  function lock() {
    const file = at('installer.lock'), old = `${file}.old`, mine = `${process.pid} ${crypto.randomUUID()}`;
    const { text: stale, running } = lockIn(file);
    if (running) busy();
    try {
      if (stale !== null) {
        fs.renameSync(file, old);
        if (fs.readFileSync(old, 'utf8') !== stale) { // another one was quicker, and this is its lock
          fs.renameSync(old, file);
          busy();
        }
        fs.rmSync(old, { force: true });
      }
      fs.writeFileSync(file, mine, { flag: 'wx' });
    } catch (e) {
      if (e instanceof ServiceError) throw e;
      if (['EEXIST', 'ENOENT'].includes(e.code)) busy();
      fail(`The installer cannot write to ${layout.app}: ${e.message}`);
    }
    return () => {
      if (isThere(file) && fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file, { force: true });
    };
  }
  let unlock = null;
  const alone = (name, fn) => async (...args) => {
    checkOwn(name);
    if (!act.dry && isThere(layout.app) && readOwn()) unlock = lock();
    try {
      return await fn(...args);
    } finally {
      unlock?.();
      unlock = null;
    }
  };

  async function started(state) {
    if (!(await launch(state))) fail(`The service did not start. Its log may say why: ${sys.logHint}`);
    if (!(await isUp())) fail(`The hub does not answer yet. Look at its log: ${sys.logHint}`);
    say(`The hub is running at ${address()}`);
  }

  const steps = {
    async install({ data, isNew, settingsFile }) {
      const old = readState({ mustExist: false });
      if (old && !old.removed && (old.current || old.change)) fail(old.current ? 'The hub is already installed. Use "update" instead.' : 'An installation was cut off. Use "restart" to go on with it, or "remove".');
      const found = checkSource();
      const marker = path.join(layout.data, 'copy-unfinished');
      const cutOff = fs.existsSync(marker); // an installation that was copying data along
      const hasData = !cutOff && fs.existsSync(path.join(layout.data, DB));
      const foreign = old ? [] : sys.folders.filter((dir) => isThere(dir) && !(dir === layout.app && isBegun()));
      if (foreign.length) fail(`This was there before, and not made by this installer: ${foreign.join(', ')}. Nothing was changed. Look at it, and move it away. If it holds data of a hub, you can then take it along with --data.`);
      if (!old && sys.isRegistered()) fail(`There already is ${sys.entry}, but its folder is gone. Nothing was changed. Remove it first:\n  ${sys.byHand.join('\n  ')}`);
      const above = sys.problemAbove();
      if (above) fail(`The hub cannot be installed safely: ${above}. Whoever can change that could change what the hub does. Nothing was changed.`);
      if (cutOff && !data) fail('The last installation was cut off while it copied your data. Install again with --data and the same folder.');
      if (hasData && data) fail(`There already is data from an earlier installation in ${layout.data}. Install without --data to go on with it. If it is worth nothing, first use "remove --delete-data".`);
      if (!hasData && !data && !isNew && fs.existsSync(path.join(source, 'data', DB))) fail('This folder has data of a hub. Add "--data data" to take a copy of it along, or "--new" to begin with nothing.');
      if (data) {
        if (!fs.existsSync(path.join(data, DB))) fail(`There is no hub data in ${data}.`);
        for (const _ of walk(data, { strict: true })); // refuses links
        const { mustBeStopped } = await import(pathToFileURL(path.join(source, 'server', 'backup.js')).href);
        if (!act.dry && !mustBeStopped(data)) fail(`The database in ${data} is damaged.`);
      }
      const text = settingsFile ? fs.readFileSync(settingsFile, 'utf8') : SETTINGS;
      readSettings(text); // throws if there is a mistake in it

      say(`Installing version ${found.version}`);
      if (!old) makeOwn(layout.app);
      if (!act.dry) unlock ||= lock();
      const state = { current: null, previous: null, id: old?.id ?? crypto.randomUUID() };
      saveState(state); // first, so that a second try knows whose folders these are
      if (!isThere(base) || !isOurs(base, state)) {
        makeOwn(base);
        act.write(path.join(base, MARKER), `${state.id}\n`, 0o644);
      }
      sys.prepare(act);
      act.mkdir(at('versions'), 0o755);
      if (settingsFile || !fs.existsSync(layout.settings)) act.write(layout.settings, text, sys.settingsMode);
      if (data) {
        if (cutOff) for (const name of fs.readdirSync(layout.data)) if (name !== 'copy-unfinished') act.remove(path.join(layout.data, name));
        act.write(marker, 'The installer was copying data into this folder.\n', 0o600);
        act.copy(data, layout.data);
        act.remove(path.join(layout.data, 'service.json'));
        act.remove(marker);
      }
      addVersion(found);
      await change(state, { to: found.version }, { version: found.version, node: addNode() });
      if (act.dry) return;
      if (data) say(`Your data was copied. The old folder ${data} is not used any more: do not start the hub from there again.`);
      say(`Settings: ${layout.settings}\nLog: ${sys.logHint}`);
      const token = path.join(layout.data, 'setup-token.txt');
      if (fs.existsSync(token)) say(`Setup token for the first sign-in: ${plain(fs.readFileSync(token, 'utf8')).trim()}`);
    },

    async update() {
      const state = readSettled();
      const found = checkSource();
      if (found.version === state.current) return say(`Version ${state.current} is already installed.`);
      settings(); // throws if there is a mistake in it
      checkSpace();
      say(`Updating from ${state.current} to ${found.version}`);
      addVersion(found); // while the old one still runs
      return change(state, { to: found.version }, { version: found.version, node: addNode() });
    },

    async back() {
      const undecided = readInstalled();
      if (undecided.current && undecided.change?.before && waits()) return giveUp(undecided);
      const state = readSettled();
      const { previous } = state;
      if (!previous || !fs.existsSync(at('versions', previous.version))) fail('There is no earlier version to go back to.');
      const copy = report().copies?.[previous.change];
      if (copy && !fs.existsSync(path.join(layout.data, 'backups', path.basename(String(copy.file))))) fail('The database copy from before the update is gone, so the earlier version could not read your data. Restore a backup instead.');
      settings();
      checkSpace();
      say(`Going back to ${previous.version}`);
      if (copy) say('That version cannot read the newer database, so the copy from before the update is put in place. What was recorded since then is kept in a folder "database-set-aside-…" but is no longer shown. Your password and authenticator are the ones from before the update, and AI agents have to be connected again. Schedules and rules are off until you switch them on again.');
      const schema = Number(/-v(\d+)\.db$/.exec(String(copy?.file))?.[1]);
      if (schema < 5) say('That version has no schedules, rules, limits or emergency stop. If an emergency stop is on, it does not hold there. Look at your hardware first.');
      return change(state, { to: previous.version, back: true, ...(copy ? { restore: previous.change } : {}) });
    },

    async restart() {
      const state = readInstalled();
      settings(); // throws if there is a mistake in it
      await halt(state);
      const { change: { before, ...undecided } = {}, ...rest } = state;
      if (!before) {
        sys.register(act, hookUp(state.service)); // the port may have changed
        return started(state);
      }
      // An update that was cut off goes on. If what runs the new version does not even start, it is given up.
      let alive = false;
      try {
        sys.register(act, hookUp(state.service));
        alive = await launch(state);
      } catch (e) {
        say(e.message);
      }
      if (!alive) await takeBack({ ...rest, service: before }, `Version ${undecided.to} did not start. Its log may say why: ${sys.logHint}`);
      if (!(await isUp())) fail(`The hub does not answer yet. Look at its log: ${sys.logHint}`);
      return say(`The hub is running at ${address()}`);
    },
    async stop() {
      await halt(readInstalled(), { stay: true });
      say('It stays off, also after a restart of the computer, until you use "start".');
    },
    async start() {
      const state = readInstalled();
      if (!act.dry && !isHeld(state) && state.run && report().seen === state.run && (await works(settings()))) return say(`The hub already runs at ${address()}`);
      return started(state);
    },

    status() {
      const state = readState();
      say(`Version:  ${state.current ?? 'none'}${state.change ? ` (trying ${state.change.to})` : ''}${isHeld(state) ? ', switched off' : ''}`);
      say(`Before:   ${state.previous?.version ?? 'none'}`);
      say(`Address:  ${address()}\nProgram:  ${layout.app}\nData:     ${layout.data}\nSettings: ${layout.settings}\nLog:      ${sys.logHint}`);
      const { notice } = report();
      if (state.change && !isHeld(state) && waits()) say(`Waiting:  ${waits()}`);
      if (notice) say(`Note:     ${plain(notice)}`);
    },

    /** @param confirm asked with the folders before anything of the data is deleted */
    async remove({ deleteData, confirm }) {
      const state = readState({ mustExist: !deleteData });
      if (!state) fail(`This installer has not installed anything here, so it deletes nothing. These are its folders. If there is something in them, look at it yourself: ${sys.folders.join(', ')}`);
      const registered = sys.isRegistered(), baseIs = () => (!isThere(base) ? 'gone' : isOurs(base, state) ? 'ours' : isUnfinished(base) ? 'unfinished' : 'foreign');
      const keepsBase = baseIs() === 'foreign';
      if (deleteData && !act.dry) await confirm?.([...sys.folders.filter((dir) => isThere(dir) && (dir === layout.app || !keepsBase)), ...(registered === 'ours' ? [sys.entry] : [])]);
      if (registered === 'foreign') say(`There is ${sys.entry} that this installer did not make. It stays as it is.`);
      else if (!state.removed || registered) {
        if ((state.current || state.change) && !keepsBase) await halt(state, { stay: true });
        else await sys.stop(act, { hasStopped: () => true, wait, stay: true }); // there is nobody to ask
        sys.unregister(act);
      }
      if (deleteData) {
        // Looked at again, because somebody may have taken a long time to answer.
        const now = keepsBase ? 'foreign' : baseIs();
        if (now !== 'foreign') sys.removeData(act, { settings: now !== 'unfinished' });
        if (now === 'ours') {
          act.remove(path.join(base, `${MARKER}.new`));
          act.remove(path.join(base, MARKER)); // last: until then, this can be repeated
          act.removeEmpty(base);
        } else if (now === 'unfinished') {
          // Nothing below it is touched but that one file, and only a folder that is empty goes.
          if (!sys.problemWith(base)) act.remove(path.join(base, `${MARKER}.new`));
          act.removeEmpty(base);
        }
        for (const name of OWN_FILES) act.remove(at(name));
        unlock?.();
        unlock = null;
        act.removeEmpty(layout.app);
        const left = act.dry ? [] : sys.folders.filter(isThere);
        return say(left.length ? `The hub is removed, but these folders are still there, because something in them was not made by this installer: ${left.join(', ')}. Look at them yourself: a copy of the settings or data may hold keys.` : 'The hub and all of its data are gone.');
      }
      for (const name of OWN_FILES) if (name !== 'state.json') act.remove(at(name));
      saveState({ removed: true }); // so that a later installation knows whose data this is
      return say(keepsBase ? `The hub is removed. The folder ${base} was not made by this installer, so it stays as it is.` : `The hub is removed. Your data is still in ${layout.data}, and your settings in ${layout.settings}`);
    },
  };
  return Object.fromEntries(Object.entries(steps).map(([name, fn]) => [name, name === 'status' ? fn : alone(name, fn)]));
}

/* ---------- the command line ---------- */

/** Asks before data is deleted. Throws unless the answer is "delete". */
export const askToDelete = ({ yes, input = process.stdin, output = process.stdout }) => async (what) => {
  if (yes) return;
  if (!input.isTTY) fail('This deletes your data and nobody can be asked here, so it needs --yes. Nothing was changed.');
  const rl = readline.createInterface({ input, output });
  const closed = new Promise((resolve) => rl.once('close', () => resolve('')));
  const answer = await Promise.race([closed, rl.question(`This deletes the program, its settings, all projects, readings, photos and your sign-in, also the backups among them:\n  ${what.join('\n  ')}\nEverything in the data folder goes, also what you put there yourself. Type "delete" to go on: `)]);
  rl.close();
  if (answer.trim() !== 'delete') fail('Stopped. Nothing was changed.');
};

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

  const installer = makeInstaller({ sys, act: makeActions({ dry, say }), say, source: path.resolve(import.meta.dirname, '..') });
  await installer[command]({ data: given['--data'], isNew: given['--new'], settingsFile: given['--settings'], deleteData: given['--delete-data'], confirm: askToDelete({ yes: given['--yes'] }) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof ServiceError || e.name === 'BackupError' ? e.message : e);
    process.exit(1);
  });
}
