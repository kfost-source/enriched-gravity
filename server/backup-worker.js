// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs one backup or restore in a thread of its own, so that a large one never holds up the
// readings and commands of the hub.
import { parentPort, workerData } from 'node:worker_threads';
import { BackupError, createBackup, prepareRestore } from './backup.js';

const { task, args } = workerData;
if (args.masterKey) args.masterKey = Buffer.from(args.masterKey); // it arrives as plain bytes
try {
  parentPort.postMessage({ result: await (task === 'backup' ? createBackup : prepareRestore)(args) });
} catch (e) {
  parentPort.postMessage({ error: e.message, forOwner: e instanceof BackupError });
}
