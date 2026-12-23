#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Backup and restore from the command line.
//
//   npm run backup                          into data/backups
//   npm run backup -- /media/usb            into another folder, or to a file name of your choice
//   npm run restore -- FILE                 stop the hub first
//
// The passphrase is asked for, never taken from the command, where other users could see it. For a
// scheduled backup, set EG_BACKUP_PASSPHRASE. EG_DATA_DIR and EG_MASTER_KEY work as for the hub.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { BackupError, passphraseProblem, readHeader } from '../server/backup-file.js';
import { backupName, cancelRestore, createBackup, finishRestore, mustBeStopped, newId, prepareRestore, removeLeftovers } from '../server/backup.js';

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

async function backup() {
  let out = target ? here(target) : path.join(dataDir, 'backups');
  if (!target && fs.existsSync(dataDir)) fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  if (fs.statSync(out, { throwIfNoEntry: false })?.isDirectory()) out = path.join(out, backupName(newId()));
  else if (!fs.existsSync(path.dirname(out))) throw new BackupError(`There is no folder ${path.dirname(out)}.`);
  if (!out.endsWith('.egbackup')) out += '.egbackup';
  const pass = await passphrase({ isNew: true });
  const problem = passphraseProblem(pass);
  if (problem) throw new BackupError(problem);
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { bytes, photos, missing } = await createBackup({ dataDir, out, passphrase: pass, masterKey: masterKey(), app: version, N: Number(env.EG_SCRYPT_N) || undefined });
  console.log(`Saved and checked: ${out} (${size(bytes)}, ${photos} photo${photos === 1 ? '' : 's'}).`);
  if (missing) console.log(`${missing} photo(s) are not in it, because their files are missing from data/photos.`);
  console.log('Keep a copy on another device, and keep the passphrase somewhere else. Without it nobody can open the backup.');
}

async function restore() {
  if (!target) throw new BackupError('Say which file: npm run restore -- FILE');
  const file = here(target);
  if (!fs.existsSync(file)) throw new BackupError(`There is no file ${file}.`);
  const { created } = await readHeader(file);
  const key = masterKey();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const before = finishRestore(dataDir, key, { onlyInterrupted: true });
  if (before) console.log(`An earlier restore was finished first. The data from before it is in ${before}`);
  mustBeStopped(dataDir);
  const pass = await passphrase({ isNew: false });
  const info = await prepareRestore({ dataDir, file, passphrase: pass, masterKey: key });
  try {
    if (process.stdin.isTTY && !/^y(es)?$/i.test((await ask(`Go back to ${new Date(created).toLocaleString()} (owner "${info.username}", ${info.photos} photos)? The current data is kept in a folder of its own. [y/N] `)).trim())) throw new BackupError('Stopped. Nothing was changed.');
    const kept = finishRestore(dataDir, key);
    console.log(`Restored into ${dataDir}.`);
    console.log(`The data from before is in ${kept}`);
    console.log('Start the hub and sign in with the password and authenticator from the time of the backup. AI agents have to be connected again.');
  } catch (e) {
    cancelRestore(dataDir); // never left waiting: a start much later would put old data in place
    throw e;
  }
}

try {
  if (fs.existsSync(dataDir)) removeLeftovers(dataDir);
  if (command === 'backup') await backup();
  else if (command === 'restore') await restore();
  else throw new BackupError('Use: npm run backup, or npm run restore -- FILE');
} catch (e) {
  console.error(e instanceof BackupError || e.syscall ? e.message : e);
  process.exitCode = 1;
}
