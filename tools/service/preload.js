// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into the hub before its own code when it runs as a service. Windows has no signal that asks a
// program to end. So the hub also ends when its connection to supervisor.js does, or supervisor.js itself.
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.send) {
  if (!process.connected) process.exit(0); // it ended before this began, and older versions of Node.js do not say so again
  process.once('disconnect', () => {
    if (!process.emit('SIGTERM', 'SIGTERM')) process.exit(0); // the hub's own way to stop, if it is ready for it
    setTimeout(() => process.exit(0), 11_000).unref(); // the hub itself waits up to 5 s for requests and 3 s for deletions
  });
  process.channel.unref();
}
