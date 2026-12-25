// SPDX-License-Identifier: AGPL-3.0-or-later
// The service waits while the installer that stopped it is at work. If that one was cut off, the wait can last minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { supervise } from '../tools/service/supervisor.js';

test('waiting for an installer that was cut off does not keep the computer busy, and can be ended', async (t) => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-hold-')), data = path.join(app, 'data');
  t.after(() => fs.rmSync(app, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(data);
  const until = Date.now() + 5000;
  fs.writeFileSync(path.join(app, 'state.json'), JSON.stringify({ current: '1.0.0', stop: { id: 'cut-off', until } }));
  let end, turns = 0;
  const stopped = new Promise((resolve) => (end = resolve));
  const ticks = setInterval(() => turns++, 10);
  setTimeout(end, 1000);
  const result = await supervise({ app, data, settings: path.join(app, 'hub.env'), write() {}, timing: { patience: 1000, steady: 10, second: 40 }, stopped });
  clearInterval(ticks);
  assert.equal(result, undefined, 'it was asked to end');
  assert.ok(Date.now() < until, 'and did so at once, not when the wait was over');
  assert.ok(turns > 5, 'other work went on meanwhile');
});
