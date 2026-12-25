// SPDX-License-Identifier: AGPL-3.0-or-later
// Ports for the hubs of tests and checks. Several of them run at the same time, each in a process of its own.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const dir = path.join(os.tmpdir(), `eg-test-ports-${process.getuid?.() ?? 'user'}`), mine = [];
const lives = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch (e) {
    return e.code === 'EPERM';
  }
};
/** Keep this port for this process until it ends, also while its hub is stopped to be started again. */
function reserve(port) {
  const file = path.join(dir, String(port));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EPERM') return false; // Windows is still deleting it
    if (e.code !== 'EEXIST') throw e;
    // Left behind by a process that was ended at once: the next one who asks can have it. An empty one is just being written.
    try {
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (pid && !lives(pid)) fs.rmSync(file, { force: true });
    } catch {
      /* given back at this moment */
    }
    return false;
  }
  if (!mine.length) process.on('exit', () => { for (const f of mine) fs.rmSync(f, { force: true }); });
  mine.push(file);
  return true;
}

/** Free now, taken by no other test, and below the ports that the system hands out by itself: another program could get
 *  one of those before the hub starts. */
export async function freePort() {
  for (let i = 0; i < 100; i++) {
    const port = crypto.randomInt(11_000, 32_000); // not 10080, which fetch and browsers refuse
    if (!reserve(port)) continue;
    const free = await new Promise((resolve) => {
      const s = net.createServer().on('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error('No free port found.');
}
