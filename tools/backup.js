#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Backup and restore from the command line.
//
//   npm run backup                          into data/backups
//   npm run backup -- /media/usb            into another folder, or to a file name of your choice
//   npm run restore -- FILE                 stop the hub first
//   npm run restore -- --undo               go back to the data from before the last restore
//
// The passphrase is asked for, never taken from the command, where other users could see it. For a
// scheduled backup, set EG_BACKUP_PASSPHRASE. EG_DATA_DIR and EG_MASTER_KEY work as for the hub.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { BackupError, passphraseProblem, readHeader } from '../server/backup-file.js';
import { backupName, cancelRestore, confirmRestore, createBackup, dropPrepared, finishRestore, keptData, mustBeStopped, newId, prepareRestore, removeLeftovers, undoRestore } from '../server/backup.js';

const { env } = process;
const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.resolve(env.EG_DATA_DIR || path.join(root, 'data'));
const [command, target] = process.argv.slice(2);
const here = (p) => path.resolve(env.INIT_CWD || '.', p); // npm changes the folder; this is where it was typed
const size = (n) => (n < 1e6 ? `${Math.ceil(n / 1e3)} KB` : `${(n / 1e6).toFixed(1)} MB`);

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    const output = hidden ? new Writable({ write: (_c, _e, done) => done() }) : process.stdout;
    const rl = readline.createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });
    let answer = null;
    rl.on('SIGINT', () => rl.close());
    rl.on('line', (line) => {
      answer = line;
      rl.close();
    });
    rl.on('close', () => {
      if (hidden) process.stdout.write('\n');
      if (answer === null) reject(new BackupError('Stopped. Nothing was changed.'));
      else resolve(answer);
    });
  });
}
async function passphrase({ isNew }) {
  if (env.EG_BACKUP_PASSPHRASE) return env.EG_BACKUP_PASSPHRASE;
  if (!process.stdin.isTTY) throw new BackupError('Run this in a terminal, or set EG_BACKUP_PASSPHRASE.');
  const first = await ask(isNew ? 'Choose a passphrase for this backup (nothing is shown while you type): ' : 'Passphrase of this backup (nothing is shown while you type): ', { hidden: true });
  if (isNew && !passphraseProblem(first) && (await ask('Type it again: ', { hidden: true })) !== first) throw new BackupError('The two are not the same. Nothing was saved.');
  return first;
}
function masterKey() {
  if (!env.EG_MASTER_KEY) return undefined;
  const key = Buffer.from(env.EG_MASTER_KEY, 'hex');
  if (key.length !== 32) throw new BackupError('EG_MASTER_KEY must be 64 hex characters (32 bytes).');
  return key;
}

/**
 * On Linux, "sudo" makes root the owner of new files, and the hub runs as somebody else. What this
 * program made in the data folder has to belong to the owner of that folder.
 */
function handOver(file) {
  const owner = process.getuid?.() === 0 && fs.statSync(dataDir, { throwIfNoEntry: false });
  if (owner && owner.uid !== 0) fs.lchownSync(file, owner.uid, owner.gid);
}
/**
 * After a restore, all of the data is new. If systemd keeps this folder for the installed hub, it gives
 * everything in it to the hub at the next start, but only if the folder itself belongs to somebody else.
 */
function handOverAll() {
  if (process.getuid?.() !== 0 || !fs.existsSync(dataDir) || path.dirname(fs.realpathSync(dataDir)) !== '/var/lib/private') return;
  try {
    mustBeStopped(dataDir);
  } catch {
    return; // the hub is running, so nothing was restored
  }
  fs.chownSync(dataDir, 0, 0);
}

async function backup() {
  let out = target ? here(target) : path.join(dataDir, 'backups');
  if (!target && fs.existsSync(dataDir) && fs.mkdirSync(out, { recursive: true, mode: 0o700 })) handOver(out);
  if (fs.statSync(out, { throwIfNoEntry: false })?.isDirectory()) out = path.join(out, backupName(newId()));
  // Not taken for a file name: it may be a disk that is not connected right now.
  else if (!out.endsWith('.egbackup')) throw new BackupError(`There is no folder ${out}. (A file name has to end in .egbackup.)`);
  else if (!fs.existsSync(path.dirname(out))) throw new BackupError(`There is no folder ${path.dirname(out)}.`);
  const pass = await passphrase({ isNew: true });
  const problem = passphraseProblem(pass);
  if (problem) throw new BackupError(problem);
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { bytes, photos, missing } = await createBackup({ dataDir, out, passphrase: pass, masterKey: masterKey(), app: version });
  if (!target) handOver(out);
  console.log(`Saved and checked: ${out} (${size(bytes)}, ${photos} photo${photos === 1 ? '' : 's'}).`);
  if (missing) console.log(`${missing} photo(s) are not in it, because their files are missing from data/photos.`);
  console.log('Keep a copy on another device, and keep the passphrase somewhere else. Without it nobody can open the backup.');
}

function checkStopped() {
  if (!mustBeStopped(dataDir)) console.log('The current database is damaged, so there is no way to see here whether the hub is still running. Make sure it is stopped before you go on.');
}

async function restore() {
  if (target === '--undo') return undo();
  if (!target) throw new BackupError('Say which file: npm run restore -- FILE');
  const file = here(target);
  if (!fs.existsSync(file)) throw new BackupError(`There is no file ${file}.`);
  const { created } = await readHeader(file);
  const key = masterKey();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const before = finishRestore(dataDir, key, { onlyInterrupted: true });
  if (before) console.log(`An earlier restore was finished first. The data from before it is in ${before}`);
  checkStopped();
  const pass = await passphrase({ isNew: false });
  const prepared = await prepareRestore({ dataDir, file, passphrase: pass, masterKey: key });
  let kept;
  try {
    await confirm(`Go back to ${new Date(created).toLocaleString()} (owner "${prepared.username}", ${prepared.photos} photos)? The current data is kept in a folder of its own.`);
    mustBeStopped(dataDir); // it may have been started since
    await confirmRestore(dataDir, prepared);
    try {
      kept = finishRestore(dataDir, key);
    } catch (e) {
      await cancelRestore(dataDir); // never left waiting: a start much later would put old data in place
      throw e;
    }
  } finally {
    await dropPrepared(prepared);
  }
  console.log(`Restored into ${dataDir}.`);
  if (kept) report(kept, key);
  console.log('Start the hub and sign in with the password and authenticator from the time of the backup.');
  console.log('If this browser has to be approved first, enter a recovery code from the time of the backup instead of the authenticator code. AI agents have to be connected again.');
}

async function confirm(question) {
  if (process.stdin.isTTY && !/^y(es)?$/i.test((await ask(`${question} [y/N] `)).trim())) throw new BackupError('Stopped. Nothing was changed.');
}
function report(kept, key) {
  if (!fs.readdirSync(kept).length) return fs.rmdirSync(kept); // a new computer: there was nothing
  console.log(`The data from before is in ${kept}`);
  console.log('To go back to it: npm run restore -- --undo');
  if (!key && !fs.existsSync(path.join(kept, 'master.key'))) console.log('It has no key of its own. If the hub got its key from EG_MASTER_KEY, keep that key: this data cannot be opened without it.');
}

async function undo() {
  const last = fs.existsSync(dataDir) && keptData(dataDir).at(-1);
  if (!last) throw new BackupError(`There is no data from before a restore in ${dataDir}.`);
  checkStopped();
  await confirm(`Go back to the data that was set aside in ${last}? The current data is kept in a folder of its own.`);
  const kept = undoRestore(dataDir, last, masterKey());
  console.log(`The data from ${last} is in use again. All sign-ins have ended, and AI agents have to be connected again.`);
  report(kept, masterKey());
}

try {
  if (fs.existsSync(dataDir)) await removeLeftovers(dataDir);
  if (command === 'backup') await backup();
  else if (command === 'restore') await restore().finally(handOverAll);
  else throw new BackupError('Use: npm run backup, or npm run restore -- FILE');
} catch (e) {
  console.error(e instanceof BackupError || e.syscall ? e.message : e);
  process.exitCode = 1;
}
