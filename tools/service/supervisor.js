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
//                        { current, previous, change: { id, from, to, restore }, stop: { id, until }, run, service }
//   <data>/service.json  what happened. Written here, with the few rights of the service:
//                        { trial, done, copies, swap, news, notice, stopped, seen, by }: `by` is the version whose supervisor.js has seen it
//                        One version may have to finish or undo what another one began. So change the
//                        meaning of these fields only in a way that the versions before also understand.
//
//   node supervisor.js --app FOLDER --data FOLDER --settings FILE [--log FOLDER]
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { DAMAGED, isLasting, keepAutomationSafe, keepStops } from '../../server/automation-restore.js';
import { keepDosed } from '../../server/dosing-restore.js';
import { BUSY_EXIT } from '../../server/migrations.js';
import { forgetLastUsed } from '../../server/older-copy.js';

const DB = 'enriched-gravity.db';
const DB_FILES = [DB, `${DB}-wal`, `${DB}-shm`, `${DB}-journal`];
const COPY = /^before-upgrade-[\w-]{1,80}\.db$/; // see KEEP_BACKUPS in server/migrations.js
const VERSION = /^[\w.+-]{1,80}$/;
const DAY = 86_400_000;
const LOG_LIMIT = 5_000_000;
const BY = path.basename(path.resolve(import.meta.dirname, '..', '..')); // the version that this file belongs to

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- small files, written so that a power cut leaves the old or the new one ---------- */

export function readJson(file, otherwise) {
  let fd;
  try {
    // What the service wrote is read with administrator rights, too: no links, no pipes, nothing huge.
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (e) {
    if (e.code === 'ENOENT') return otherwise;
    throw e;
  }
  try {
    const { size } = fs.fstatSync(fd);
    if (!fs.fstatSync(fd).isFile() || size > 1_000_000) throw new Error(`${file} is not what it should be.`);
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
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
export function move(from, to) {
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
 * A database copy from before an update also has the sign-ins and connections from then. They end, so
 * that nothing the owner has ended since comes back to life. Which browsers are trusted stays as it is now.
 * So does an emergency stop, and schedules and rules wait until the owner switches them on again.
 * Returns what the owner has to know, or null.
 */
function endOldAccess(current, copy) {
  const to = new DatabaseSync(copy);
  try {
    if (!to.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'docs'").get()) return null;
    const from = new DatabaseSync(current, { readOnly: true });
    try {
      // First, while nothing depends on the rest being readable.
      const news = keepAutomationSafe(() => new DatabaseSync(current, { readOnly: true }), to, copy);
      keepDosed(() => new DatabaseSync(current, { readOnly: true }), to, { undone: false });
      const devices = from.prepare("SELECT id, data FROM docs WHERE col = 'devices'").all();
      const put = to.prepare("INSERT INTO docs (col, id, data) VALUES ('devices', ?, ?)");
      to.exec("BEGIN; DELETE FROM docs WHERE col IN ('sessions', 'tokens', 'devices')");
      for (const d of devices) put.run(d.id, d.data);
      to.exec('COMMIT');
      return news;
    } finally {
      from.close();
    }
  } finally {
    to.close();
  }
}

/** An update did not work. What the owner stopped while it was tried stays stopped. Returns what the owner has to know, or null. */
function keepOwnersStops(tried, back) {
  const patient = (file, options = {}) => {
    const db = new DatabaseSync(file, options);
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
  };
  const to = patient(back);
  try {
    to.exec('PRAGMA synchronous = FULL');
    const news = keepStops(() => patient(tried, { readOnly: true }), to);
    keepDosed(() => patient(tried, { readOnly: true }), to, { undone: true });
    return news;
  } catch (e) {
    if (!isLasting(e)) throw e;
    return DAMAGED; // trying again would not help
  } finally {
    to.close();
  }
}

/** The database is between two states. No version may run on it, and no verdict may be given. */
class Unfinished extends Error {}

/**
 * Put other database files in the place of the current ones, which are set aside and kept. A power
 * cut may come at any point: service.json says how far it was, and calling this again finishes it.
 *
 * mark 'aside':  going back, to a copy of the database file `from`. If it cannot be done, everything stays as it was.
 * mark 'undone': undoing a trial. `from`, a file or a folder with the files of a database, is moved, not
 *                copied. So it needs next to no space. Until it is done, no version runs.
 */
function swapDatabase(data, mine, save, from, mark) {
  const incoming = path.join(data, 'database-incoming');
  const at = (dir) => (name) => path.join(dir, name);
  const setNews = (news) => {
    if (news) mine.news = news;
    else delete mine.news;
  };
  if (mine.swap && !['collect', 'clear', 'place', 'giveUp'].includes(mine.swap.step)) throw new Unfinished('Another version began to exchange the database, in a way that this one does not know.');
  const isNew = !mine.swap;
  if (isNew) {
    // The database that was left comes back, so what was said about leaving it does not hold any more.
    if (mark === 'undone' && mine.trial?.aside) setNews(mine.trial.earlier);
    mine.swap = { from, mark, aside: `database-set-aside-${new Date().toISOString().replace(/[-:.]/g, '')}`, step: 'collect', earlier: mine.news };
  }
  const { swap } = mine, aside = path.join(data, swap.aside), copying = swap.mark === 'aside';
  const step = (name) => {
    swap.step = name;
    save();
  };
  /** What the owner has to know. See tellNews(). */
  const remember = (news) => {
    if (news && !mine.news?.includes(news)) mine.news = [mine.news, news].filter(Boolean).join(' ');
  };
  /** Everything back to how it was before the swap. The copy that `incoming` came from is still there. */
  const giveUp = () => {
    if (swap.step !== 'giveUp') step('giveUp');
    for (const name of [...DB_FILES].reverse()) {
      if (!fs.existsSync(at(aside)(name))) continue;
      fs.rmSync(at(data)(name), { force: true });
      move(at(aside)(name), at(data)(name));
    }
    fs.rmSync(aside, { recursive: true, force: true });
    fs.rmSync(incoming, { recursive: true, force: true });
    delete mine.swap;
    setNews(swap.earlier);
    save();
  };

  try {
    if (isNew) save();
    if (swap.step === 'giveUp') throw new Error('it was interrupted');
    if (swap.step === 'collect') {
      const source = path.join(data, swap.from);
      if (copying) {
        fs.rmSync(incoming, { recursive: true, force: true });
        fs.mkdirSync(incoming, { mode: 0o700 });
        fs.copyFileSync(source, at(incoming)(DB));
        remember(endOldAccess(path.join(data, DB), at(incoming)(DB)));
        const fd = fs.openSync(at(incoming)(DB), 'r+');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
      } else {
        fs.mkdirSync(incoming, { recursive: true, mode: 0o700 });
        const files = fs.existsSync(source) ? (fs.statSync(source).isDirectory() ? DB_FILES.map((n) => [at(source)(n), n]) : [[source, DB]]) : [];
        for (const [file, name] of files) if (fs.existsSync(file)) move(file, at(incoming)(name));
        if (!fs.existsSync(at(incoming)(DB))) throw new Error(`There is no database in ${swap.from}.`);
        // Still part of this step: after a power cut it is done once more, and that changes nothing.
        remember(keepOwnersStops(at(data)(DB), at(incoming)(DB)));
      }
      step('clear');
    }
    if (swap.step === 'clear') {
      fs.mkdirSync(aside, { recursive: true, mode: 0o700 });
      for (const name of DB_FILES) if (fs.existsSync(at(data)(name))) move(at(data)(name), at(aside)(name));
      step('place');
    }
    forgetLastUsed(data); // what has to stay stopped is known here, so the hub need not stop everything
    // The database itself comes last: until then the hub would find none, and this is not finished.
    for (const name of [...DB_FILES].reverse()) if (fs.existsSync(at(incoming)(name))) move(at(incoming)(name), at(data)(name));
  } catch (e) {
    if (!copying) throw new Unfinished(`The database from before could not be put back yet: ${e.message}`);
    try {
      giveUp();
    } catch (again) {
      throw new Unfinished(`The database files could not be moved: ${again.message}`);
    }
    throw new Error(`The database copy could not be put in place: ${e.message}`);
  }
  for (const folder of copying ? [incoming] : [incoming, path.join(data, swap.from)]) {
    try {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* it is empty by now, and does no harm */
    }
  }
  delete mine.swap;
  if (mine.trial) Object.assign(mine.trial, { [swap.mark]: swap.aside, earlier: swap.earlier }); // saved together, so that neither is ever known without the other
  try {
    save();
  } catch (e) {
    mine.swap = swap;
    throw new Unfinished(`It could not be written down that the database was exchanged: ${e.message}`);
  }
}

/* ---------- one run of the hub ---------- */

const originOf = (own) => own.EG_ORIGIN || `http://localhost:${Number(own.EG_PORT) || 8787}`;

/** The code that this hub answers with, or null. It is asked on this computer, at its own address. */
function ask(own, origin, where) {
  const host = { undefined: '127.0.0.1', '0.0.0.0': '127.0.0.1', '::': '::1' }[own.EG_HOST] ?? own.EG_HOST;
  return new Promise((resolve) => {
    // The certificate is for the public name, so it cannot match here. Nothing secret is sent.
    const req = (own.EG_TLS_CERT && own.EG_TLS_KEY ? https : http).get(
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
export const works = async (own, origin = originOf(own)) => (await ask(own, origin, '/')) === 200 && [200, 404].includes(await ask(own, origin, '/api/health'));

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
    const end = Date.now() + patience;
    // Windows can take two seconds to refuse a connection. Once the hub is gone, no answer is worth waiting for.
    const answers = () => Promise.race([works(this.own), this.gone.then(() => false)]);
    while (!this.ended && Date.now() < end) {
      if (await answers()) {
        await Promise.race([this.gone, sleep(steady)]);
        if (!this.ended && (await answers())) return null;
      }
      await Promise.race([this.gone, sleep(250)]);
    }
    return this.ended ? 'it stopped' : `it did not work within ${Math.round(patience / 1000)} seconds`;
  }

  async stop() {
    if (!this.ended && this.proc.connected) this.proc.disconnect(); // preload.js then ends it cleanly, on Windows too
    await Promise.race([this.gone, sleep(12_000)]); // longer than preload.js allows, and shorter than TimeoutStopSec in linux.js
    if (!this.ended) this.proc.kill('SIGKILL');
    await this.gone;
  }
}

/* ---------- the service ---------- */

/**
 * Resolves with 'again' when state.json is to be read anew, otherwise when it was asked to stop, or when
 * there is nothing to run. Rejects if it cannot go on.
 */
export async function supervise({ app, data, settings, write, timing, stopped }) {
  const say = (text) => write(`[service] ${text}\n`);
  const file = path.join(data, 'service.json');
  const readState = () => {
    const state = readJson(path.join(app, 'state.json'));
    if (!state) throw new Error(`There is no state.json in ${app}. Install the hub again.`);
    return state;
  };
  const readOwn = () => readSettings(fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : '');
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
  let enough; // resolves together with `ending`
  const over = new Promise((resolve) => (enough = resolve));
  const end = () => {
    ending = true;
    enough();
    return hub?.stop();
  };
  let leave = false;
  stopped.then(() => {
    leave = true;
    end();
  });
  // Windows cannot ask a task to end, only cut it off. So tools/service.js asks through state.json. A
  // request with a time in it is part of a change: if tools/service.js is cut off, the hub goes on then.
  const holds = (stop) => Boolean(stop) && (!stop.until || (Date.now() < stop.until && stop.until - Date.now() < 15 * 60_000));
  const request = () => {
    try {
      const { stop } = readState();
      return holds(stop) ? stop : null;
    } catch {
      return undefined; // it is being written
    }
  };
  let settled = false; // the version is decided and running
  const timer = setInterval(() => {
    if (ending) return;
    if (request()) return void end();
    // Somebody used "start" although this runs already. Then this is the sign of life.
    if (!settled) return;
    try {
      const { run } = readState();
      if (!run || run === mine.seen) return;
      Object.assign(mine, { seen: run, by: BY });
    } catch {
      return; // it is being written
    }
    tell();
  }, timing.second);

  const start = (version) => {
    hub = new Hub({ app, version, own: readOwn(), data, write });
    if (ending) hub.stop();
  };
  const stopHub = async () => {
    await hub?.stop();
    hub = null;
  };

  /** Copies made by a trial, also if a power cut interrupted its first attempt. The first one is the oldest. */
  const madeBy = (trial) => databaseCopies(data).filter((n) => !trial.before.includes(n)).sort()[0] || null;
  /** The data as it was before the trial. Throws if that is not possible now: then it is tried again. */
  function undo(trial) {
    const made = madeBy(trial);
    const back = trial.aside || (made && path.join('backups', made));
    if (back && !trial.undone) {
      swapDatabase(data, mine, save, back, 'undone');
      say(`the database from before is back. The other one is kept in ${trial.undone}`);
    }
  }
  /** What the owner has to know about the exchange goes to the log, and with the verdict to tools/service.js. */
  function tellNews(to) {
    if (!mine.news) return;
    say(mine.news);
    to?.push(mine.news);
    mine.notice = mine.news; // for `status`, until the next change
    delete mine.news; // saved together with the verdict
  }

  /** Try the version that the owner asked for, and undo it if it does not work. */
  async function tryOut(change) {
    if (!mine.trial) {
      mine.trial = { id: change.id, before: databaseCopies(data) };
      delete mine.notice;
      delete mine.waits;
      save();
    }
    const { trial } = mine;
    if (!trial.problem) {
      let problem;
      try {
        if (change.restore && !trial.aside) {
          const copy = mine.copies?.[change.restore];
          if (!copy || !COPY.test(copy.file)) throw new Error('the database copy for that version is not known');
          if (copy.key !== keyOf(data, readOwn())) throw new Error('a backup was restored since then, and the database copy for that version belongs to other data');
          swapDatabase(data, mine, save, path.join('backups', copy.file), 'aside');
        }
        await free(readOwn());
        for (let tries = 1; !ending; ) {
          say(`trying version ${change.to}`);
          start(change.to);
          // A hub that finds the database held ends within a minute. After that, it is the version itself that takes long.
          const isFree = setTimeout(() => mine.waits && (delete mine.waits, tell()), 60 * timing.second);
          problem = await hub.trial(timing).finally(() => clearTimeout(isFree));
          // Right after the computer started, an address or a disk may not be ready yet.
          if (!problem || !hub.ended) break;
          // The version is not at fault, so it is not undone for this, however long it takes.
          if ((await hub.gone) === BUSY_EXIT) {
            if (!mine.waits) {
              mine.waits = 'Another program is using the database, most likely one that copies the data, or a hub that somebody started by hand. Stop it, or wait for it if it restores a backup. Then the new version starts by itself.';
              tell();
            }
            say(mine.waits);
          } else if (tries++ === 3) break;
          await Promise.race([over, sleep(3 * timing.second)]);
        }
      } catch (e) {
        if (e instanceof Unfinished) throw e;
        problem = e.message;
      }
      delete mine.waits; // saved with what comes next
      if (ending) return; // not a verdict: it is tried again at the next start
      if (problem) {
        say(`version ${change.to} does not work: ${problem}`);
        trial.problem = [problem, ...(hub?.last || [])];
        save(); // from here on it is only undone, whatever happens in between
        await stopHub();
      }
    }
    if (trial.problem) {
      undo(trial);
      tellNews(trial.problem);
      mine.done = { id: change.id, result: 'failed', reason: trial.problem };
    } else {
      say(`version ${change.to} works`);
      const made = madeBy(trial);
      // The key is looked up now: a restore of a backup may have been finished in this start.
      if (made) mine.copies = { ...mine.copies, [change.id]: { file: made, key: keyOf(data, readOwn()) } };
      const news = [];
      tellNews(news);
      mine.done = { id: change.id, result: 'ok', copy: made, ...(news.length && { reason: news }) };
    }
    if (mine.swap) throw new Unfinished('The database is still being exchanged.');
    delete mine.trial;
    save();
  }
  /** Tell tools/service.js something. The hub runs even if that cannot be written, for example on a full disk. */
  const tell = () => {
    try {
      save();
    } catch (e) {
      say(`service.json cannot be written: ${e.message}`);
    }
  };

  try {
    if (state.run && (mine.seen !== state.run || mine.by !== BY)) {
      Object.assign(mine, { seen: state.run, by: BY }); // tools/service.js waits for this sign of life
      tell();
    }
    const stop = request();
    if (stop) {
      mine.stopped = stop.id;
      tell();
      if (!stop.until) return undefined;
      while (!leave) {
        const now = request();
        if (now === null || (now && now.id !== stop.id)) break; // it may go on, or there is a new request to answer
        await Promise.race([stopped, sleep(timing.second / 4)]); // not `over`: the timer above resolves that for this same request, and nothing would wait any more
      }
      return leave ? undefined : 'again';
    }
    if (mine.swap) {
      try {
        swapDatabase(data, mine, save); // a power cut came in between
      } catch (e) {
        if (e instanceof Unfinished) throw e;
        say(e.message); // everything is as it was before
      }
    }
    const { change } = state;
    if (mine.trial && mine.trial.id !== change?.id) {
      say('an earlier change was given up before it was decided');
      undo(mine.trial);
      delete mine.trial;
      delete mine.waits;
      save();
    }
    if (change && mine.done?.id !== change.id) await tryOut(change);
    if (mine.news && !mine.trial) {
      tellNews(); // of a change that was given up, with no other one after it
      tell();
    }

    const version = wanted(state, mine);
    if (!version && !ending) say('the installation did not succeed, so there is nothing to run');
    settled = true;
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
    return ending && !leave ? 'again' : undefined; // it then answers the request to stop
  } finally {
    clearInterval(timer);
    await stopHub(); // never leave it behind without anyone watching it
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
    if (process.connected === false) resolve(); // before this line. Older versions of Node.js do not say so again
  });
  const ms = (name, otherwise) => Number(process.env[name]) || otherwise; // only the tests set these
  const options = {
    app: option('app'), data: option('data'), settings: option('settings'), write, stopped,
    // Patience is long, because a large database can take a while to upgrade.
    timing: { patience: ms('EG_SERVICE_PATIENCE_MS', DAY / 144), steady: ms('EG_SERVICE_STEADY_MS', 5000), second: ms('EG_SERVICE_SECOND_MS', 1000) },
  };
  (async () => {
    while ((await supervise(options)) === 'again');
  })().then(
    () => process.exit(0),
    (e) => {
      write(`[service] ${e.message}\n`);
      process.exit(1);
    },
  );
}
