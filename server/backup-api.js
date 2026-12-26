// SPDX-License-Identifier: AGPL-3.0-or-later
// Backup and restore from the app. Every action needs a fresh authenticator code: a backup holds
// everything, and a restore replaces everything. The work itself is in backup.js.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { confirmPassword } from './auth.js';
import { cfg, masterKey, masterKeyIsFixed } from './config.js';
import { log } from './log.js';
import { audit, col } from './store.js';
import * as S from './security.js';
import { lived } from './lived.js';
import { HttpError } from './security.js';
import { passphraseProblem } from './backup-file.js';
import { backupName, cancelRestore, idTime, mayBeReady, newId, readyRestore, removeLeftovers } from './backup.js';

const DIR = path.join(cfg.dataDir, 'backups');
const PIECE = 2 * 1024 * 1024; // of an upload
const KEEP_FREE = 500 * 1024 * 1024; // the same as photos.js
const RESTORE_WAITS = 60 * 60_000; // forgotten for longer, a later start would throw new data aside
const fileOf = (id) => path.join(DIR, backupName(id));
const ID = /^\d{8}T\d{6}Z$/;

/** Call this once the hub has its port, so that it is the only one on this data. */
export function startBackups() {
  const tidy = (how) => removeLeftovers(cfg.dataDir, how).catch(() => {});
  tidy({ hubStarted: true });
  setInterval(tidy, 86_400_000).unref();
}
const newTag = () => `hub-${crypto.randomBytes(6).toString('hex')}`;

let job = null; // the one that is running, or the last one: { kind, running, id?, error? }
let upload = null; // { file, size, timer }
let expires = mayBeReady(cfg.dataDir) ? lived() + RESTORE_WAITS : Infinity; // when a prepared restore is forgotten
setInterval(() => {
  if (lived() < expires || job?.running) return;
  forget().catch(() => {}); // in use: try again
}, 5000).unref();
let forgetting = 0;
async function forget() {
  const until = expires;
  forgetting++;
  expires = Infinity; // first, because the next restore may be ready before this one is gone
  try {
    await cancelRestore(cfg.dataDir);
  } catch (e) {
    if (expires === Infinity) expires = until;
    throw e;
  } finally {
    forgetting--;
  }
}

let stopWork = async () => {};
/** The hub is stopping: end what is running and leave no unencrypted copy behind. */
export async function stopBackups() {
  if (upload) await fs.promises.rm(upload.file, { force: true, maxRetries: 5 }).catch(() => {});
  await stopWork();
}

function start(kind, args, ctx, done) {
  if (job?.running) throw new HttpError(409, 'busy', job.kind === 'backup' ? 'A backup is being made. Wait until it is done.' : 'A backup is being checked. Wait until it is done.');
  const mine = (job = { kind, running: true, id: args.id });
  const { ip } = ctx;
  const end = (error) => {
    if (!mine.running) return;
    stopWork = async () => {};
    mine.running = false;
    if (error) {
      mine.error = error;
      audit('owner', `${kind}_failed`, error, ip);
    }
  };
  const tag = newTag();
  const worker = new Worker(new URL('./backup-worker.js', import.meta.url), { workerData: { task: kind, args: { ...args, tag, dataDir: cfg.dataDir, app: cfg.version } }, execArgv: ['--disable-warning=ExperimentalWarning'] });
  stopWork = async () => {
    // The thread first finishes what SQLite is doing. If a very large copy takes longer than this,
    // the next start of the hub removes it.
    await Promise.race([worker.terminate(), new Promise((resolve) => setTimeout(resolve, 8000))]);
    for (const p of [path.join(cfg.dataDir, `${kind}-${tag}.partial`), ...(args.out ? [`${args.out}.partial`] : [])]) {
      await fs.promises.rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error) => log.warn('left_behind', `${p} is still in use. The next start removes it.`, { error }));
    }
  };
  worker.once('message', ({ result, error, forOwner }) => {
    if (error && !forOwner) log.error(`${kind}_failed`, `${kind} failed.`, { error });
    if (error) return end(forOwner ? error : `It did not work: ${error}`);
    try {
      done(result);
      end();
    } catch (e) {
      log.error(`${kind}_failed`, `${kind} failed.`, { error: e });
      end('It did not work. The log of the hub says why.');
    }
  });
  worker.once('error', (e) => end(`It did not work: ${e.message}`));
  worker.once('exit', () => end('It stopped before it was done.'));
}

function list() {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR)
    .map((name) => /^enriched-gravity-(\d{8}T\d{6}Z)\.egbackup$/.exec(name)?.[1])
    .filter(Boolean)
    .sort()
    .reverse()
    .map(info)
    .filter(Boolean);
}
function info(id) {
  const stat = ID.test(id) && fs.statSync(fileOf(id), { throwIfNoEntry: false });
  if (!stat) return null;
  return { id, name: backupName(id), bytes: stat.size, created: idTime(id) };
}
/** One that was deleted here since, or moved elsewhere, was made all the same. One that `npm run backup` saved in another folder is not known. */
const REMIND = 30 * 86_400_000;
function age(backups) {
  const t = S.now(), seen = { ...col.meta.get('backups') };
  // From a clock that was ahead: it counts from now on, or the hub would say nothing until then.
  for (const what of ['last', 'later']) if (seen[what] > t) note({ [what]: seen[what] = t });
  const last = Math.max(seen.last ?? 0, backups.find((b) => b.created <= t)?.created ?? 0) || null;
  const since = Math.max(last ?? 0, seen.later ?? 0, col.meta.get('owner').created);
  return { last, due: t - since > REMIND && col.projects.all().length > 0 };
}
const note = (what) => (col.meta.get('backups') ? col.meta.update('backups', what) : col.meta.put('backups', what));
function known(ctx) {
  const b = info(ctx.params.id);
  if (!b) throw new HttpError(404, 'not_found', 'That backup is not there any more.');
  return b;
}

function dropUpload() {
  if (!upload) return;
  clearTimeout(upload.timer);
  const { file } = upload;
  upload = null;
  fs.rm(file, { force: true, maxRetries: 5 }, () => {});
}
const passphrase = (ctx) => {
  if (typeof ctx.body.passphrase !== 'string' || !ctx.body.passphrase || ctx.body.passphrase.length > 256) throw new HttpError(400, 'bad_passphrase', 'Enter the passphrase of the backup.');
  if (!S.rateLimit('backup', 10, 60_000)) throw new HttpError(429, 'rate_limited', 'Too many tries. Wait a minute.');
  return ctx.body.passphrase;
};

export function registerBackups(route) {
  route('GET', '/api/backups', { auth: 'session' }, () => {
    const ready = readyRestore(cfg.dataDir);
    const backups = list();
    return { backups, ...age(backups), job, ready: ready && { created: ready.created, username: ready.username, photos: ready.photos } };
  });

  route('POST', '/api/backups', { auth: 'sudo' }, async (ctx) => {
    const problem = passphraseProblem(ctx.body.passphrase);
    if (problem) throw new HttpError(400, 'weak_passphrase', problem);
    await confirmPassword(ctx, ctx.body.password);
    const pass = passphrase(ctx);
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const id = newId();
    start('backup', { id, out: fileOf(id), passphrase: pass, masterKey }, ctx, ({ missing }) => {
      if (missing) job.note = `${missing} photo${missing === 1 ? ' is' : 's are'} not in it, because the file${missing === 1 ? ' was' : 's were'} missing from data/photos.`;
      audit('owner', 'backup_created', backupName(id), ctx.ip);
      note({ last: idTime(id) });
    });
    return { __status: 202, job };
  });

  // A download is an ordinary link, which cannot carry a password. So the password comes first, and
  // allows this sign-in to fetch this one backup for a few minutes. The link itself asks for no fresh
  // code: that was checked with the password, and could run out just before the click.
  const mayFetch = new Map(); // `${session} ${backup}` -> until
  // Not now: the hub asks again in a month.
  route('POST', '/api/backups/later', { auth: 'session', emptyOk: true }, () => {
    note({ later: S.now() });
    return { ok: true };
  });

  route('POST', '/api/backups/:id/download', { auth: 'sudo' }, async (ctx) => {
    const b = known(ctx);
    await confirmPassword(ctx, ctx.body.password);
    for (const [k, until] of mayFetch) if (until < lived()) mayFetch.delete(k);
    mayFetch.set(`${ctx.session.id} ${b.id}`, lived() + 5 * 60_000);
    return { backup: b };
  });
  route('GET', '/api/backups/:id/file', { auth: 'session' }, async (ctx) => {
    const b = known(ctx);
    if (!(mayFetch.get(`${ctx.session.id} ${b.id}`) > lived())) throw new HttpError(403, 'password_required', 'Press Download on the Security page and enter your password first.');
    audit('owner', 'backup_downloaded', b.name, ctx.ip);
    ctx.res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': b.bytes, 'Content-Disposition': `attachment; filename="${b.name}"`, 'Cache-Control': 'no-store' });
    await pipeline(fs.createReadStream(fileOf(b.id)), ctx.res);
  });
  route('DELETE', '/api/backups/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const b = known(ctx);
    if (job?.running && job.kind === 'restore') throw new HttpError(409, 'busy', 'A backup is being checked. Wait until it is done.');
    fs.rmSync(fileOf(b.id), { force: true });
    audit('owner', 'backup_deleted', b.name, ctx.ip);
    return { ok: true };
  });

  // A backup file is sent in pieces, so its size is not limited by how long one request may take.
  route('POST', '/api/restore/upload', { auth: 'sudo', limit: 3 * 1024 * 1024 }, async (ctx) => {
    const { at, data } = ctx.body;
    if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new HttpError(400, 'bad_upload', 'The file could not be sent. Try again.');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > PIECE) throw new HttpError(413, 'payload_too_large');
    if (job?.running && job.kind === 'restore') throw new HttpError(409, 'busy', 'A backup is being checked. Wait until it is done.');
    const disk = fs.statfsSync(cfg.dataDir);
    if (disk.bavail * disk.bsize < KEEP_FREE) {
      dropUpload();
      throw new HttpError(507, 'disk_full', 'The hub is almost out of disk space, so the backup was not taken in.');
    }
    if (at === 0) {
      dropUpload();
      upload = { file: path.join(cfg.dataDir, `upload-${newTag()}.partial`), size: 0 };
    }
    if (!upload || at !== upload.size) throw new HttpError(409, 'bad_upload', 'The upload was interrupted. Start it again.');
    clearTimeout(upload.timer);
    upload.timer = setTimeout(dropUpload, 60 * 60_000);
    upload.timer.unref();
    try {
      fs.appendFileSync(upload.file, bytes, { mode: 0o600 });
    } catch (e) {
      dropUpload(); // part of the piece may have been written
      throw e;
    }
    upload.size += bytes.length;
    return { size: upload.size };
  });

  /** Check a backup and get it ready: one on this hub (`backup`), or else the uploaded one. */
  route('POST', '/api/restore', { auth: 'sudo' }, async (ctx) => {
    await confirmPassword(ctx, ctx.body.password); // a backup brings its own sign-in, so it could replace the owner
    const pass = passphrase(ctx);
    let file;
    if (ctx.body.backup !== undefined) {
      const b = info(S.plain(ctx.body.backup));
      if (!b) throw new HttpError(404, 'not_found', 'That backup is not there any more.');
      file = fileOf(b.id);
    } else {
      if (!upload) throw new HttpError(400, 'no_upload', 'Choose the backup file first.');
      file = upload.file;
      upload.timer.refresh();
    }
    if (forgetting) throw new HttpError(409, 'busy', 'The restore before this one is still being removed. Try again in a moment.'); // or it could take the new one with it
    start('restore', { file, passphrase: pass, device: ctx.device.id, masterKey: masterKeyIsFixed ? masterKey : undefined }, ctx, ({ created }) => {
      dropUpload();
      expires = lived() + RESTORE_WAITS;
      audit('owner', 'restore_prepared', `backup of ${new Date(created).toISOString()}`, ctx.ip);
    });
    return { __status: 202, job };
  });
  route('DELETE', '/api/restore', { auth: 'sudo', emptyOk: true }, async (ctx) => {
    if (job?.running && job.kind === 'restore') throw new HttpError(409, 'busy', 'A backup is being checked. Wait until it is done.');
    await forget();
    audit('owner', 'restore_cancelled', '', ctx.ip);
    return { ok: true };
  });
}
