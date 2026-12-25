// SPDX-License-Identifier: AGPL-3.0-or-later
// After a restore, or an update that was undone: does the owner hear who stopped what? On made-up databases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { OFF, STOPPED, isHubsReason, leftOff, pressedAfter, stopReason, stoppedBecause } from '../server/automation-format.js';
import { carryAutomation, keepStops, pauseAutomation } from '../server/automation-restore.js';
import { keepDosed } from '../server/dosing-restore.js';
import { newDosing } from '../server/dosing.js';
import { newState } from '../server/limits.js';
import { migrate } from '../server/migrations.js';

const DOC = '{"version":1,"timeZone":"UTC","sensors":{},"limits":{},"programs":[]}', CHANGED = 'A sensor or output that it uses was changed or removed.';
const PROJECT = JSON.stringify({ channels: [{ key: 'light', label: 'light', kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1, initial: 0 }], sim: { enabled: true } });

/** One project. @param x on, off, stop, doc: its schedules. dosing, dosingOff: is dosing on, and if not, why */
function make({ on = null, off = null, stop = 0, doc = DOC, dosing = null, dosingOff = null, press = null } = {}) {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  db.prepare("INSERT INTO docs (col, id, data) VALUES ('projects', 'p', ?)").run(PROJECT);
  db.prepare("INSERT INTO automation (project, doc, state, enabled, off_reason, stop, previewed, set_print, revision) VALUES ('p', ?, ?, ?, ?, ?, NULL, '', 1)").run(doc, JSON.stringify({ ...newState(), ...(press ? { press } : {}) }), on, off, stop);
  db.prepare("INSERT INTO dosing (project, plan, state, enabled, off_reason) VALUES ('p', '{\"feeds\":[]}', ?, ?, ?)").run(JSON.stringify(newDosing()), dosing, dosingOff);
  return db;
}
const schedules = (db) => {
  const r = db.prepare('SELECT enabled, off_reason, stop FROM automation').get();
  return [r.enabled, r.off_reason, r.stop];
};
const dosing = (db) => {
  const r = db.prepare('SELECT enabled, off_reason FROM dosing').get();
  return [r.enabled, r.off_reason];
};
function undo(tried, next) {
  const end = tried.close.bind(tried);
  tried.close = () => {}; // it is opened twice
  keepStops(() => tried, next);
  const all = () => next.prepare('SELECT * FROM automation').get(), once = all();
  keepStops(() => tried, next);
  assert.deepEqual(all(), once, 'doing it again changes nothing');
  keepDosed(() => tried, next, { undone: true });
  end();
  return next;
}
const press = (db) => JSON.parse(db.prepare('SELECT state FROM automation').get().state).press;
function restore(now, backup) {
  pauseAutomation(backup);
  carryAutomation(now, backup, 'x');
  return schedules(backup);
}

test('a reason says who did it, and whether schedules went off with it', () => {
  for (const why of Object.values(STOPPED)) {
    const before = stoppedBecause(why, { enabled: null, off_reason: OFF.byOwner });
    assert.deepEqual([stopReason(why), isHubsReason(why)], [why, true]);
    assert.deepEqual([stopReason(before), isHubsReason(before)], [why, false], 'nothing waits after the release');
    assert.equal(stoppedBecause(why, { enabled: null, off_reason: CHANGED }), why, 'they waited for the owner already');
  }
  const after = pressedAfter(CHANGED);
  assert.deepEqual([pressedAfter(OFF.byOwner), stopReason(after), isHubsReason(after)], [OFF.stop, null, true]);
  assert.deepEqual([leftOff(CHANGED, false), leftOff(after, true)], [OFF.byOwner, OFF.stop]);
  assert.deepEqual([stopReason(leftOff(STOPPED.tried, true)), isHubsReason(leftOff(STOPPED.tried, true))], [STOPPED.tried, false]);
  for (const why of [...Object.values(OFF), null, undefined, '', 5]) assert.deepEqual([stopReason(why), isHubsReason(why)], [null, false], String(why));
});

test('an update that was undone: who switched off or stopped what in the version that was tried', () => {
  let db = undo(make({ off: OFF.byOwner, dosingOff: OFF.byOwner }), make({ on: 'x', dosing: 1 }));
  assert.deepEqual([schedules(db), dosing(db)], [[null, OFF.givenUp, 0], [null, OFF.givenUp]], 'the owner');
  db = undo(make({ off: CHANGED, dosingOff: CHANGED }), make({ on: 'x', dosing: 1 }));
  assert.deepEqual([schedules(db), dosing(db)], [[null, CHANGED, 0], [null, CHANGED]], 'the hub');
  assert.deepEqual(schedules(undo(make({ doc: 'x' }), make({ on: 'x' }))), [null, STOPPED.tried, 1], 'nobody can tell');
  assert.equal(isHubsReason(schedules(undo(make({ doc: 'x' }), make({ off: OFF.byOwner })))[1]), false, 'nobody can tell, and they were off before');
  assert.deepEqual(schedules(undo(make({ doc: 'x', stop: 1, off: OFF.stop }), make({ on: 'x' }))), [null, OFF.givenUp, 1], 'the owner pressed the stop');
  assert.deepEqual(schedules(undo(make({ stop: 1, off: OFF.stop }), make({ off: STOPPED.olderCopy }))), [null, pressedAfter(STOPPED.olderCopy), 1], 'an old reason is not the one for this stop, but schedules still wait');
  assert.deepEqual(schedules(undo(make({ stop: 1, off: OFF.stop }), make({ off: OFF.byOwner }))), [null, OFF.stop, 1]);
  assert.deepEqual([press(undo(make({ stop: 1, press: 7 }), make({ stop: 1, press: 5 }))), press(undo(make({ press: 5 }), make({ stop: 1, press: 5 })))], [7, 6], 'it is known which stop it is, and one that was released meanwhile is a new one');
  assert.equal(isHubsReason(schedules(undo(make({ stop: 1, off: STOPPED.olderCopy }), make({ off: OFF.byOwner })))[1]), false, 'they were off before');
  assert.deepEqual(schedules(undo(make({ stop: 1, off: STOPPED.olderCopy }), make({ on: 'x' }))), [null, STOPPED.olderCopy, 1], 'the hub pressed the stop');
});

test('a backup that is restored: the reason goes with the stop', () => {
  assert.deepEqual(restore(make({ stop: 1, off: STOPPED.olderCopy }), make({ on: 'x' })), [null, STOPPED.olderCopy, 1]);
  assert.deepEqual(restore(make({ stop: 1, off: OFF.stop }), make({ off: OFF.byOwner })), [null, OFF.stop, 1]);
  assert.deepEqual(restore(make({ stop: 1, off: OFF.stop }), make({ on: 'x' })), [null, pressedAfter('Older data was restored.'), 1], 'the restore switched schedules off');
  const again = make({ stop: 1, press: 5 });
  restore(make({ press: 5 }), again);
  assert.equal(press(again), 6, 'released since the backup, so it is a new one');
  const deleted = make(), kept = make({ stop: 1, press: 5 });
  deleted.exec("DELETE FROM automation; DELETE FROM docs");
  restore(deleted, kept);
  assert.equal(press(kept), 6, 'its project was deleted since the backup');
  const damaged = make({ press: 5 }), other = make({ stop: 1, press: 5 });
  damaged.exec("UPDATE automation SET state = '{'");
  restore(damaged, other);
  assert.equal(press(other), 6, 'nobody can read what was on since the backup');
  const before = stoppedBecause(STOPPED.olderCopy, {});
  assert.deepEqual(restore(make({ stop: 1, off: before }), make({ on: 'x' })), [null, STOPPED.olderCopy, 1], 'those of the backup were on');
  assert.deepEqual(restore(make({ stop: 1, off: STOPPED.olderCopy }), make({ off: OFF.byOwner })), [null, before, 1], 'those of the backup were off');
  assert.deepEqual(restore(make({ doc: 'x' }), make({ on: 'x' })), [null, STOPPED.unreadable, 1]);
  assert.equal(stopReason(restore(make({ doc: 'x' }), make({ off: OFF.byOwner }))[1]), STOPPED.unreadable);
  assert.deepEqual(restore(make({ on: 'x' }), make({ on: 'x' })), [null, 'Older data was restored.', 0]);
});

test('an undone change keeps an open "off", also if another safe value was set in Simulation meanwhile', () => {
  const next = make(), tried = make({ doc: DOC.replace('"limits":{}', '"limits":{"light":{"safe":1}}') });
  next.prepare('UPDATE docs SET data = ?').run(PROJECT.replace('"enabled":true', '"enabled":false')); // it was on live hardware
  const light = { sent: null, sentAge: 0, running: false, on: 0, run: 0, off: 0, date: '', daily: 0, by: null, ending: true, once: true, owed: true, given: 1, rest: { value: 0, type: 'boolean', min: 0, max: 1 }, to: {}, sure: false };
  tried.prepare('UPDATE automation SET state = ?').run(JSON.stringify({ ...newState(), parked: { light } }));
  undo(tried, next);
  assert.equal(JSON.parse(next.prepare('SELECT state FROM automation').get().state).outs.light.owed, true);
});
