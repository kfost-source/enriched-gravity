// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs the installed hub. The operating system starts this file; it starts the version that
// state.json names, and starts it again if it stops.
//
// It also tries out a new version. If that does not start, or stops at once, this puts back the
// database copy that the new version made before it changed anything, and runs the version before.
// It does so without any help, so an update that a power cut interrupts ends well too.
//
// Two files, so that nobody has to trust the other side with more than it needs:
//   <app>/state.json     what the owner wants. Written by tools/service.js with administrator rights:
//                        { current, previous, change: { id, from, to, restore }, stop }
//   <data>/service.json  what happened. Written here, with the few rights of the service:
//                        { trial, done, copies, swap, stopped }
//
//   node supervisor.js --data FOLDER --settings FILE [--log FOLDER]
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DB = 'enriched-gravity.db';
const DB_FILES = [DB, `${DB}-wal`, `${DB}-shm`, `${DB}-journal`];
const COPY = /^before-upgrade-[\w-]{1,80}\.db$/; // see KEEP_BACKUPS in server/migrations.js
const VERSION = /^[\w.+-]{1,80}$/;
const DAY = 86_400_000;
const LOG_LIMIT = 5_000_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- small files, written so that a power cut leaves the old or the new one ---------- */

export function readJson(file, otherwise) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return otherwise;
    throw e;
  }
  return JSON.parse(text);
}
export function writeJson(file, value, mode = 0o644) {
  const fd = fs.openSync(`${file}.new`, 'w', mode);
  try {
    fs.writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  move(`${file}.new`, file);
}
/** On Windows a virus scanner or the search index may hold a file for a moment. */
function move(from, to) {
  for (let tries = 0; ; tries++) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || tries >= 50) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** The owner's settings: NAME=value lines. Only names the hub knows are let through. */
export function readSettings(text) {
  const out = {};
  text.split(/\r?\n/).forEach((line, i) => {
    line = line.trim();
    if (!line || line.startsWith('#')) return;
    const [, name, value] = /^([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line) || [];
    if (!name) throw new Error(`Settings, line ${i + 1}: write NAME=value.`);
    if (!/^(EG|ANTHROPIC)_/.test(name)) throw new Error(`Settings, line ${i + 1}: ${name} is not a setting of the hub.`);
    if (name === 'EG_DATA_DIR') throw new Error(`Settings, line ${i + 1}: the installed hub has a fixed data folder, so remove EG_DATA_DIR.`);
    out[name] = value.replace(/^(["'])(.*)\1$/, '$2');
  });
  return out;
}

/** The version that should run: a change that failed does not count. */
export function wanted(state, mine) {
  const { change } = state;
  if (!change) return state.current;
  return mine.done?.id === change.id && mine.done.result === 'failed' ? change.from : change.to;
}

/* ---------- the database ---------- */

const databaseCopies = (data) => {
  try {
    return fs.readdirSync(path.join(data, 'backups')).filter((n) => COPY.test(n));
  } catch {
    return [];
  }
};
/** Which master key the data belongs to. A database copy is worthless with another one. */
function keyOf(data, own) {
  let key = own.EG_MASTER_KEY || '';
  try {
    key ||= fs.readFileSync(path.join(data, 'master.key'), 'utf8').trim();
  } catch {
    /* no key yet */
  }
  return crypto.createHash('sha256').update(`installed hub:${key.toLowerCase()}`).digest('hex').slice(0, 16);
}

/**
 * Put other database files in the place of the current ones, which are set aside and kept. A power
 * cut may come at any point: service.json says how far it was, and calling this again finishes it.
 * @param from a database file, or a folder with the files of one that was set aside
 * @param mark the entry of `mine.trial` that then names the folder with the files set aside
 */
function swapDatabase(data, mine, save, from, mark) {
  const incoming = path.join(data, 'database-incoming');
  const at = (dir) => (name) => path.join(dir, name);
  if (!mine.swap) {
    mine.swap = { from, mark, aside: `database-set-aside-${new Date().toISOString().replace(/[-:.]/g, '')}`, step: 'copy' };
    save();
  }
  const { swap } = mine;
  if (swap.step === 'copy') {
    try {
      fs.rmSync(incoming, { recursive: true, force: true });
      fs.mkdirSync(incoming, { mode: 0o700 });
      const source = path.join(data, swap.from);
      const files = fs.statSync(source).isDirectory() ? DB_FILES.map((n) => [at(source)(n), n]) : [[source, DB]];
      for (const [file, name] of files) {
        if (!fs.existsSync(file)) continue;
        fs.copyFileSync(file, at(incoming)(name));
        const fd = fs.openSync(at(incoming)(name), 'r+');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
      }
      if (!fs.existsSync(at(incoming)(DB))) throw new Error(`There is no database in ${swap.from}.`);
    } catch (e) { // a full disk, say. Nothing has been touched yet
      fs.rmSync(incoming, { recursive: true, force: true });
      delete mine.swap;
      save();
      throw new Error(`The database copy could not be put in place. ${e.message}`);
    }
    swap.step = 'clear';
    save();
  }
  if (swap.step === 'clear') {
    const aside = path.join(data, swap.aside);
    fs.mkdirSync(aside, { recursive: true, mode: 0o700 });
    for (const name of DB_FILES) if (fs.existsSync(at(data)(name))) move(at(data)(name), at(aside)(name));
    swap.step = 'place';
    save();
  }
  // The database itself comes last: until then the hub would find none, and this is not finished.
  for (const name of [...DB_FILES].reverse()) if (fs.existsSync(at(incoming)(name))) move(at(incoming)(name), at(data)(name));
  fs.rmSync(incoming, { recursive: true, force: true });
  delete mine.swap;
  if (mine.trial) mine.trial[swap.mark] = swap.aside; // saved together, so that neither is ever known without the other
  save();
}

/* ---------- one run of the hub ---------- */

/** The code that this hub answers with, or null. It is asked on this computer, at its own address. */
function ask(own, origin, where) {
  const host = { undefined: '127.0.0.1', '0.0.0.0': '127.0.0.1', '::': '::1' }[own.EG_HOST] ?? own.EG_HOST;
  return new Promise((resolve) => {
    // The certificate is for the public name, so it cannot match here. Nothing secret is sent.
    const req = (own.EG_TLS_CERT ? https : http).get(
      { host, port: Number(own.EG_PORT) || 8787, path: where, agent: false, rejectUnauthorized: false, timeout: 5000, headers: { Host: new URL(origin).host } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}
/** Does it serve pages, and can it use its database? Versions before the health check answer 404 to it. */
const works = async (own, origin) => (await ask(own, origin, '/')) === 200 && [200, 404].includes(await ask(own, origin, '/api/health'));

/** A hub that lost its supervisor may need a few seconds to end. Anything else in the way is named. */
async function free(own) {
  for (let i = 0; i < 60; i++) {
    if ((await ask(own, 'http://localhost', '/')) === null) return;
    await sleep(250);
  }
  throw new Error(`another program already answers on port ${Number(own.EG_PORT) || 8787}. Is a hub still running that somebody started by hand?`);
}

class Hub {
  constructor({ app, version, own, data, write }) {
    if (!VERSION.test(version)) throw new Error('state.json names no proper version.');
    this.own = own;
    this.last = []; // its last lines, to be able to say why it did not start
    const folder = path.join(app, 'versions', version);
    // Nothing else is passed on.
    const env = Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TZ', 'LANG'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
    const args = ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(path.join(import.meta.dirname, 'preload.js')).href, path.join(folder, 'server', 'index.js')];
    this.proc = spawn(process.execPath, args, { cwd: folder, env: { ...env, ...own, EG_DATA_DIR: data }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    for (const stream of [this.proc.stdout, this.proc.stderr]) {
      stream.setEncoding('utf8').on('data', (text) => {
        write(text);
        this.last = [...this.last, ...text.split(/\r?\n/).filter((l) => l.trim())].slice(-8);
      });
    }
    this.gone = new Promise((resolve) => {
      this.proc.on('error', (e) => {
        this.last.push(e.message);
        resolve(1);
      });
      // Not 'close': on Windows that does not come once the connection to the hub was ended from here.
      this.proc.on('exit', (code, signal) => setTimeout(resolve, 100, code ?? signal)); // its last lines still arrive
    });
    this.gone.then(() => (this.ended = true));
  }

  /** Null when it works, otherwise why not. */
  async trial({ patience, steady }) {
    const origin = this.own.EG_ORIGIN || `http://localhost:${Number(this.own.EG_PORT) || 8787}`;
    const end = Date.now() + patience;
    while (!this.ended && Date.now() < end) {
      if (await works(this.own, origin)) {
        await Promise.race([this.gone, sleep(steady)]);
        if (!this.ended && (await works(this.own, origin))) return null;
      }
      await Promise.race([this.gone, sleep(250)]);
    }
    return this.ended ? 'it stopped' : `it did not work within ${Math.round(patience / 1000)} seconds`;
  }

  async stop() {
    if (!this.ended && this.proc.connected) this.proc.disconnect(); // preload.js then ends it cleanly, on Windows too
    await Promise.race([this.gone, sleep(8000)]);
    if (!this.ended) this.proc.kill('SIGKILL');
    await this.gone;
  }
}

/* ---------- the service ---------- */

/** Resolves when it was asked to stop, or when there is nothing to run. Rejects if it cannot go on. */
export async function supervise({ app, data, settings, write, timing, stopped }) {
  const say = (text) => write(`[service] ${text}\n`);
  const file = path.join(data, 'service.json');
  const readState = () => {
    const state = readJson(path.join(app, 'state.json'));
    if (!state) throw new Error(`There is no state.json in ${app}. Install the hub again.`);
    return state;
  };
  const state = readState();
  let mine;
  try {
    mine = readJson(file, {});
  } catch {
    mine = {}; // damaged: only what was tried before is forgotten
  }
  const save = () => writeJson(file, mine, 0o600);

  let hub = null;
  let ending = false;
  const end = () => {
    ending = true;
    return hub?.stop();
  };
  let enough; // resolves together with `ending`
  const over = new Promise((resolve) => (enough = resolve));
  stopped.then(() => (enough(), end()));
  // Windows cannot ask a task to end, only cut it off. So tools/service.js asks through state.json.
  let asked = null;
  const listen = () => {
    try {
      const { stop } = readState();
      if (!stop || ending) return;
      asked = stop;
      enough();
      end();
    } catch {
      /* it is being written */
    }
  };
  listen();
  const timer = setInterval(listen, timing.second);

  const start = (version) => {
    const own = readSettings(fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : '');
    hub = new Hub({ app, version, own, data, write });
    if (ending) hub.stop();
    return own;
  };

  /** Try the version that the owner asked for, and undo it if it does not work. */
  async function tryOut(change) {
    if (mine.trial?.id !== change.id) {
      mine.trial = { id: change.id, before: databaseCopies(data) };
      save();
    }
    const { trial } = mine;
    let key = null;
    if (!trial.problem) {
      let problem;
      try {
        const own = readSettings(fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : '');
        key = keyOf(data, own);
        if (change.restore && !trial.aside) {
          const copy = mine.copies?.[change.restore];
          if (!copy || !COPY.test(copy.file)) throw new Error('the database copy for that version is not known');
          if (copy.key !== key) throw new Error('a backup was restored since then, and the database copy for that version belongs to other data');
          swapDatabase(data, mine, save, path.join('backups', copy.file), 'aside');
        }
        await free(own);
        say(`trying version ${change.to}`);
        start(change.to);
        problem = await hub.trial(timing);
      } catch (e) {
        problem = e.message;
      }
      if (ending) return; // not a verdict: it is tried again at the next start
      if (problem) {
        say(`version ${change.to} does not work: ${problem}`);
        trial.problem = [problem, ...(hub?.last || [])];
        save(); // from here on it is only undone, whatever happens in between
        await hub?.stop();
        hub = null;
      }
    }
    // Copies made by this trial, also if a power cut interrupted the first attempt. The first one is the oldest.
    const made = databaseCopies(data).filter((n) => !trial.before.includes(n)).sort()[0] || null;
    if (trial.problem) {
      const back = trial.aside || (made && path.join('backups', made));
      if (back && !trial.undone) {
        swapDatabase(data, mine, save, back, 'undone');
        say(`the database from before is back. The other one is kept in ${trial.undone}`);
      }
      mine.done = { id: change.id, result: 'failed', reason: trial.problem };
    } else {
      say(`version ${change.to} works`);
      if (made) mine.copies = { ...mine.copies, [change.id]: { file: made, key } };
      mine.done = { id: change.id, result: 'ok', copy: made };
    }
    delete mine.trial;
    save();
  }

  try {
    if (mine.swap && !ending) swapDatabase(data, mine, save); // a power cut came in between
    const { change } = state;
    if (change && mine.done?.id !== change.id && !ending) await tryOut(change);

    const version = wanted(state, mine);
    if (!version && !ending) say('the installation did not succeed, so there is nothing to run');
    // From here on: keep it running. After a crash, wait a little longer each time.
    for (let wait = 1; version && !ending; ) {
      const since = Date.now();
      if (!hub) {
        try {
          start(version);
        } catch (e) {
          say(e.message);
        }
      }
      const code = hub ? await hub.gone : 1;
      hub = null;
      if (ending) break;
      wait = Date.now() - since > 10 * 60_000 ? 1 : Math.min(60, wait * 2);
      say(`the hub stopped (${code}). Starting it again in ${wait} s`);
      await Promise.race([over, sleep(wait * timing.second)]);
    }
    if (ending) await hub?.stop();
    if (asked) {
      mine.stopped = asked;
      save();
    }
  } finally {
    clearInterval(timer);
    await hub?.stop(); // never leave it behind without anyone watching it
  }
}

/** Windows has no journal for this, so keep two files of a limited size. */
function logger(folder) {
  if (!folder) return (text) => process.stdout.write(text);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, 'hub.log');
  return (text) => {
    try {
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > LOG_LIMIT) fs.renameSync(file, path.join(folder, 'hub.old.log'));
      fs.appendFileSync(file, text.replace(/^(?=.)/gm, `${new Date().toISOString()} `));
    } catch {
      /* a full disk or a virus scanner must not stop the hub */
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const option = (name) => {
    const i = process.argv.indexOf(`--${name}`);
    return i < 0 ? null : process.argv[i + 1];
  };
  const write = logger(option('log'));
  const stopped = new Promise((resolve) => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, resolve);
    process.on('disconnect', resolve); // in the tests
  });
  const ms = (name, otherwise) => Number(process.env[name]) || otherwise; // only the tests set these
  supervise({
    app: path.resolve(import.meta.dirname, '..'), data: option('data'), settings: option('settings'), write, stopped,
    // Patience is long, because a large database can take a while to upgrade.
    timing: { patience: ms('EG_SERVICE_PATIENCE_MS', DAY / 144), steady: ms('EG_SERVICE_STEADY_MS', 5000), second: ms('EG_SERVICE_SECOND_MS', 1000) },
  }).then(
    () => process.exit(0),
    (e) => {
      write(`[service] ${e.message}\n`);
      process.exit(1);
    },
  );
}
