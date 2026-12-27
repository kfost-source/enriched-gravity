// SPDX-License-Identifier: AGPL-3.0-or-later
// A leak that was reported stays an alert, whatever happens to the project meanwhile: a look at Simulation, readings that go to
// another sensor, a clock that is set, a hub that starts again. And no alert stays once the sensor has said that it is dry.
// Cases that went wrong once, and random runs.
//
// The hub's own routes and watcher run in a worker with a clock that the test moves. A worker is one life of the hub: at a restart
// the next one goes on with the same data. The equipment: "drop" calls a web address, and only when it changes. "wet" was found by
// a program at home, which repeats it for an hour and then leaves it out. Two boxes are controllers with sensors of their own.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOUR, MINUTE, SECOND, removeDir, tempDir } from './support/hub.js';

const SENSORS = ['cellar', 'kitchen', 'attic'];

if (!isMainThread) await life(workerData);
else {
  const dirs = [];
  after(() => dirs.forEach(removeDir));
  const start = (data) => new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('EG_')));
    const worker = new Worker(new URL(import.meta.url), { workerData: data, env: { ...env, EG_DATA_DIR: data.dir }, execArgv: ['--disable-warning=ExperimentalWarning'] });
    let answer;
    worker.on('message', (m) => { answer = m; });
    worker.on('error', reject);
    worker.on('exit', () => (answer ? resolve(answer) : reject(new Error('the worker said nothing'))));
  });
  /** Runs `steps`, or `count` random ones. Returns what went wrong, with all steps up to there, or null. */
  const run = async (plan) => {
    const dir = tempDir();
    dirs.push(dir);
    let world = { done: [], ...plan };
    do world = await start({ dir, world }); while (!world.wrong && !world.over);
    return world.wrong ? `${world.wrong}\nafter ${JSON.stringify(world.done)}` : null;
  };
  const CASES = {
    'a wet reading of a controller that goes to another sensor while its program leaves it out': [['say', 'wet', 1], ['run', 70], ['pick', 'wet', 'attic'], ['run', 5], ['wet', 'attic'], ['dry', 'kitchen']],
    'a leak that was reported before a look at Simulation': [['say', 'drop', 1], ['run', 5], ['sim', true], ['run', 1], ['sim', false], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0], ['run', 5]],
    'a wet reading that goes to another sensor during Simulation': [['take', 'kitchen'], ['run', 5], ['say', 'drop', 1], ['run', 1], ['sim', true], ['run', 1], ['pick', 'drop', 'kitchen'], ['run', 1], ['sim', false], ['run', 5], ['wet', 'kitchen']],
    'a leak that begins during Simulation, after the clock was set back': [['say', 'drop', 0], ['run', 5], ['sim', true], ['clock', -HOUR], ['run', 1], ['say', 'drop', 1], ['run', 1], ['sim', false], ['run', 5], ['wet', 'cellar']],
    'a link that said "wet", until its reading is taken off, though a controller says "dry"': [['say', 'drop', 1], ['run', 5], ['take', 'cellar'], ['run', 5], ['wet', 'cellar'], ['sim', true], ['sim', false], ['restart'], ['there', 'box', false], ['run', 5], ['wet', 'cellar'], ['pick', 'drop', null], ['run', 5], ['dry', 'cellar']],
    'a wet sensor of a controller that is deleted and made again warns until it says that it is dry': [['say', 'wet', 1], ['run', 70], ['delete', 'kitchen'], ['run', 5], ['make', 'kitchen'], ['sim', true], ['sim', false], ['run', 5], ['wet', 'kitchen'], ['say', 'wet', 0], ['run', 5]],
    'a wet sensor that comes back when a change of the design is undone': [['say', 'wet', 1], ['say', 'drop', 1], ['run', 70], ['delete', 'kitchen'], ['run', 1], ['undo'], ['run', 5], ['wet', 'kitchen'], ['delete', 'cellar'], ['undo'], ['run', 5], ['wet', 'cellar'], ['shown', 'cellar'], ['shown', 'kitchen']],
    'an old leak, a controller that is away, and one second of Simulation': [['say', 'wet', 1], ['run', 70], ['there', 'home', false], ['run', 3], ['sim', true], ['seconds', 1], ['sim', false], ['there', 'home', true], ['run', 5], ['wet', 'kitchen']],
    'a sensor that is dry just before a restart, after the clock was set back': [['say', 'drop', 1], ['run', 5], ['wet', 'cellar'], ['clock', -HOUR], ['say', 'drop', 0], ['restart'], ['run', 5], ['dry', 'cellar']],
    'the same for the sensor of a controller': [['say', 'wet', 1], ['run', 5], ['clock', -HOUR], ['say', 'wet', 0], ['seconds', 41], ['restart'], ['there', 'home', false], ['run', 5], ['dry', 'kitchen']],
    'a wet reading that nobody picks any more leaves no alert': [['say', 'drop', 1], ['say', 'wet', 1], ['run', 5], ['pick', 'drop', null], ['pick', 'wet', null], ['restart'], ['run', 5], ['dry', 'cellar'], ['dry', 'kitchen']],
    'nor does equipment that is removed': [['say', 'drop', 1], ['say', 'wet', 1], ['run', 5], ['wet', 'cellar'], ['wet', 'kitchen'], ['remove', 'drop'], ['remove', 'home'], ['run', 5], ['dry', 'cellar'], ['dry', 'kitchen']],
    'an old "dry" on the disk does not end the alert of a leak': [['say', 'drop', 0], ['run', 1], ['disk', false], ['say', 'drop', 1], ['run', 5], ['restart'], ['run', 5], ['wet', 'cellar'], ['sim', true], ['sim', false], ['restart'], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0], ['run', 5], ['dry', 'cellar']],
    'a word that could not be saved is saved later': [['say', 'drop', 0], ['run', 1], ['disk', false], ['say', 'drop', 1], ['disk', true], ['run', 1], ['kept', 'drop'], ['restart'], ['sim', true], ['sim', false], ['run', 5]],
    'a number that feeds an on/off sensor is saved at once, too': [['number'], ['say', 'drop', 0], ['say', 'drop', 1], ['restart'], ['run', 5], ['wet', 'cellar']],
    'a leak that was reported just before the clock was set right': [['say', 'drop', 1], ['clock', 27 * HOUR], ['run', 5]],
    'a leak that is older than the last "dry", going by a clock that was set back': [['say', 'wet', 0], ['run', 1], ['clock', -HOUR], ['say', 'wet', 1], ['there', 'home', false], ['run', 58], ['there', 'home', true], ['run', 5], ['wet', 'kitchen']],
    'a leak of unknown age, and a "dry" of unknown age': [['say', 'wet', 1, true], ['run', 5], ['wet', 'kitchen'], ['say', 'wet', 0, true], ['run', 5], ['wet', 'kitchen'], ['sim', true], ['sim', false], ['restart'], ['run', 5], ['wet', 'kitchen'], ['say', 'wet', 0], ['run', 5], ['dry', 'kitchen']],
    'a leak that was known before its controller was away for a moment': [['say', 'wet', 1], ['run', 70], ['there', 'home', false], ['run', 3], ['there', 'home', true], ['sim', true], ['run', 1], ['sim', false], ['run', 5], ['wet', 'kitchen']],
    'a sensor on a link that is deleted and made again': [['say', 'drop', 1], ['run', 5], ['delete', 'cellar'], ['run', 1], ['make', 'cellar'], ['run', 5], ['wet', 'cellar']],
  };
  Object.assign(CASES, {
    'a leak on a link, while a controller repeats an old "dry"': [['aged'], ['take', 'cellar'], ['run', 50], ['say', 'drop', 1], ['run', 5], ['wet', 'cellar'], ['run', 70], ['wet', 'cellar']],
    'a leak at a controller, while a program repeats an old "dry"': [['say', 'wet', 0], ['run', 40], ['box', 'box', 'kitchen', 1], ['run', 10], ['wet', 'kitchen'], ['box', 'box', 'kitchen', 0], ['run', 5], ['dry', 'kitchen']],
    'a "dry" of unknown age after a leak that a controller reported': [['say', 'wet', 0], ['run', 70], ['box', 'box', 'kitchen', 1], ['run', 5], ['there', 'box', false], ['say', 'wet', 0, true], ['run', 5], ['wet', 'kitchen'], ['say', 'wet', 0], ['run', 5], ['wet', 'kitchen'], ['remove', 'box'], ['run', 5], ['dry', 'kitchen']],
    'a sensor that was dry just before an update from a version without numbers': [['say', 'drop', 1], ['run', 5], ['say', 'drop', 0], ['older'], ['restart'], ['run', 5], ['dry', 'cellar']],
    'a leak that was not saved before an update from a version without numbers': [['say', 'drop', 0], ['run', 1], ['older'], ['disk', false], ['say', 'drop', 1], ['run', 5], ['restart'], ['run', 5], ['wet', 'cellar']],
    'a number that becomes an on/off sensor, on': [['number'], ['retype', 'cellar', 'number'], ['say', 'drop', 0], ['seconds', 20], ['say', 'drop', 1], ['retype', 'cellar', 'boolean'], ['restart'], ['run', 5], ['wet', 'cellar']],
    'a number that becomes an on/off sensor, off': [['number'], ['retype', 'cellar', 'number'], ['say', 'drop', 1], ['seconds', 20], ['say', 'drop', 0], ['retype', 'cellar', 'boolean'], ['run', 5], ['restart'], ['run', 5], ['dry', 'cellar']],
    'equipment hears that its word could not be saved, until it is': [['disk', false], ['say', 'drop', 1], ['refused', 1], ['say', 'drop', 1], ['refused', 2], ['disk', true], ['say', 'drop', 1], ['refused', 2], ['restart'], ['run', 5], ['wet', 'cellar']],
    'a controller that is removed takes no alert along that a link brings': [['take', 'cellar'], ['run', 5], ['say', 'drop', 1], ['there', 'box', false], ['run', 5], ['wet', 'cellar'], ['remove', 'box'], ['run', 5], ['wet', 'cellar'], ['once', 'cellar']],
    // What a second reading found.
    'a wet controller that is offline, a restart, and an old "dry" of another source': [['say', 'wet', 0], ['run', 2], ['box', 'box', 'kitchen', 1], ['run', 5], ['wet', 'kitchen'], ['there', 'box', false], ['restart'], ['run', 5], ['wet', 'kitchen']],
    'the same with a clock that jumps ahead': [['say', 'wet', 0], ['run', 2], ['box', 'box', 'kitchen', 1], ['run', 5], ['there', 'box', false], ['clock', HOUR], ['run', 5], ['wet', 'kitchen']],
    'a "dry" of unknown age, repeated between two "wet"': [['every', 2], ['say', 'wet', 0, true], ['run', 2], ['box', 'box', 'kitchen', 1], ['run', 30], ['wet', 'kitchen']],
    'a wet controller that is offline, and a look at Simulation': [['say', 'wet', 0], ['run', 2], ['box', 'box', 'kitchen', 1], ['run', 5], ['there', 'box', false], ['sim', true], ['run', 1], ['sim', false], ['run', 5], ['wet', 'kitchen']],
    'a "wet" of unknown age, and a restart': [['say', 'wet', 0], ['run', 2], ['box', 'box', 'kitchen', 1, true], ['run', 5], ['wet', 'kitchen'], ['there', 'box', false], ['run', 5], ['wet', 'kitchen'], ['restart'], ['run', 5], ['wet', 'kitchen']],
    'a "wet" just before a restart, while a controller that said "dry" is offline': [['say', 'wet', 1], ['run', 1], ['box', 'box', 'kitchen', 0], ['run', 2], ['there', 'box', false], ['say', 'wet', 1], ['restart'], ['run', 5], ['wet', 'kitchen']],
    'a "wet" of unknown age, while a controller that said "dry" is offline': [['say', 'wet', 1], ['run', 1], ['box', 'box', 'kitchen', 0], ['run', 2], ['there', 'box', false], ['say', 'wet', 1, true], ['run', 5], ['wet', 'kitchen']],
    'two controllers, one with an old "dry"': [['aged'], ['box', 'box2', 'attic', 0], ['run', 50], ['box', 'box', 'attic', 1], ['run', 5], ['wet', 'attic'], ['there', 'box', false], ['run', 5], ['restart'], ['run', 5], ['wet', 'attic']],
    'two controllers, one with a "dry" of unknown age': [['every', 4], ['box', 'box2', 'attic', 0, true], ['run', 2], ['box', 'box', 'attic', 1], ['run', 30], ['wet', 'attic']],
    'a "wet" of unknown age that a source repeats ends when that source says "dry"': [['every', 2], ['say', 'wet', 1, true], ['run', 2], ['box', 'box', 'kitchen', 0], ['run', 30], ['wet', 'kitchen'], ['say', 'wet', 0], ['run', 5], ['dry', 'kitchen']],
    'a backup from before the leak': [['say', 'drop', 0], ['say', 'wet', 0], ['box', 'box', 'attic', 0], ['run', 5], ['backup'], ['say', 'drop', 1], ['say', 'wet', 1], ['box', 'box', 'attic', 1], ['run', 70], ['there', 'home', false], ['there', 'box', false], ['restore'], ['run', 5], ['wet', 'cellar'], ['wet', 'kitchen'], ['wet', 'attic'], ['there', 'home', true], ['there', 'box', true], ['say', 'drop', 0], ['say', 'wet', 0], ['box', 'box', 'attic', 0], ['run', 5], ['dry', 'cellar'], ['dry', 'kitchen'], ['dry', 'attic']],
    'a backup from the time of a leak that is over': [['say', 'drop', 1], ['run', 5], ['backup'], ['say', 'drop', 0], ['run', 5], ['restore'], ['run', 5], ['dry', 'cellar']],
    'a backup on a new computer': [['say', 'drop', 0], ['run', 5], ['dry', 'cellar'], ['backup'], ['say', 'drop', 1], ['restore', true], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0], ['run', 5], ['dry', 'cellar']],
    'a "wet" of a controller that could not be saved': [['box', 'box', 'attic', 0], ['run', 2], ['disk', false], ['box', 'box', 'attic', 1], ['run', 5], ['wet', 'attic'], ['there', 'box', false], ['restart'], ['run', 5], ['wet', 'attic'], ['there', 'box', true], ['box', 'box', 'attic', 0], ['run', 5], ['dry', 'attic']],
    'a power cut right after a word': [['say', 'drop', 0], ['say', 'drop', 1], ['kept', 'drop'], ['box', 'box', 'attic', 1], ['seconds', 41], ['kept', 'box']],
    'a power cut after a sensor was made that a link had spoken about': [['say', 'drop', 0], ['delete', 'cellar'], ['say', 'drop', 1], ['make', 'cellar'], ['kept', 'drop'], ['shown', 'cellar'], ['run', 5]],
    'a power cut after the owner asked for a warning': [['warns', 'attic', false], ['seconds', 41], ['box', 'box', 'attic', 1], ['seconds', 41], ['warns', 'attic', true], ['kept', 'box'], ['run', 5], ['wet', 'attic']],
    'a power cut after a sensor was brought back': [['say', 'drop', 0], ['delete', 'cellar'], ['say', 'drop', 1], ['undo'], ['kept', 'drop'], ['shown', 'cellar'], ['run', 5]],
    'the same for a number that a link sends': [['number'], ['say', 'drop', 0], ['delete', 'cellar'], ['say', 'drop', 1], ['undo'], ['kept', 'drop'], ['run', 5], ['wet', 'cellar']],
    'a controller that is removed after it lost the wet sensor': [['box', 'box', 'attic', 1], ['box', 'box', 'cellar', 0], ['run', 5], ['unplug', 'box', 'attic'], ['run', 5], ['wet', 'attic'], ['remove', 'box'], ['run', 5], ['dry', 'attic']],
    'a value is shown again after a restart only if no other source says something else': [['say', 'drop', 1], ['restart'], ['shown', 'cellar'], ['box', 'box', 'cellar', 0], ['run', 1], ['there', 'box', false], ['restart'], ['hidden', 'cellar'], ['run', 5], ['wet', 'cellar']],
    'a controller that is removed long after it said "wet"': [['box', 'box', 'attic', 1], ['run', 5], ['there', 'box', false], ['restart'], ['run', 5], ['wet', 'attic'], ['remove', 'box'], ['run', 5], ['dry', 'attic']],
    'a backup in place of a damaged database': [['say', 'drop', 0], ['run', 1], ['backup'], ['say', 'drop', 1], ['restore', 'damaged'], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0], ['run', 5], ['dry', 'cellar']],
    // What a third reading found.
    'a sensor that is not in the design while its controller says "wet"': [['box', 'box', 'attic', 0], ['run', 1], ['delete', 'attic'], ['raw', 'box', { attic: true }], ['there', 'box', false], ['undo'], ['run', 5], ['wet', 'attic']],
    'the same with "dry"': [['box', 'box', 'attic', 1], ['run', 1], ['wet', 'attic'], ['delete', 'attic'], ['raw', 'box', { attic: false }], ['there', 'box', false], ['undo'], ['run', 5], ['dry', 'attic']],
    'a sensor that is a number while its controller says "wet"': [['box', 'box', 'attic', 0], ['run', 1], ['there', 'box', false], ['retype', 'attic', 'number'], ['raw', 'box', { attic: 1 }], ['retype', 'attic', 'boolean'], ['run', 5], ['wet', 'attic']],
    'a number becomes an on/off sensor while its controller is away, after 1': [['retype', 'attic', 'number'], ['raw', 'box', { attic: 1 }], ['there', 'box', false], ['retype', 'attic', 'boolean'], ['run', 5], ['wet', 'attic'], ['restart'], ['run', 5], ['wet', 'attic'], ['there', 'box', true], ['box', 'box', 'attic', 0], ['run', 5], ['dry', 'attic']],
    'the same, though a link said "dry" before': [['number'], ['retype', 'cellar', 'number'], ['say', 'drop', 0], ['raw', 'box', { cellar: 1 }], ['there', 'box', false], ['retype', 'cellar', 'boolean'], ['run', 5], ['wet', 'cellar']],
    'what a link said is not taken for the word of a controller': [['number'], ['retype', 'cellar', 'number'], ['raw', 'box', { cellar: 0 }], ['there', 'box', false], ['say', 'drop', 1], ['remove', 'drop'], ['retype', 'cellar', 'boolean'], ['run', 5], ['dry', 'cellar']],
    'a number that becomes an on/off sensor during Simulation': [['retype', 'attic', 'number'], ['raw', 'box', { attic: 1 }], ['there', 'box', false], ['sim', true], ['run', 1], ['retype', 'attic', 'boolean'], ['run', 1], ['sim', false], ['run', 5], ['wet', 'attic']],
    'the same after 0': [['retype', 'attic', 'number'], ['raw', 'box', { attic: 0 }], ['there', 'box', false], ['retype', 'attic', 'boolean'], ['run', 5], ['dry', 'attic']],
    'an update from a version that kept no words of controllers': [['box', 'box', 'cellar', 1], ['say', 'drop', 0], ['run', 1], ['there', 'box', false], ['older'], ['restart'], ['run', 1], ['say', 'drop', 1], ['say', 'drop', 0], ['run', 1], ['wet', 'cellar']],
    // What a fourth reading found.
    'two devices that share an address: the "dry" of one does not end the leak of the other': [['lora', 'a', false], ['pickweb'], ['lora', 'a', true], ['lora', 'b', false], ['seconds', 30], ['wet', 'cellar'], ['by', 'cellar', ['Drop (uplink_message.decoded_payload.leak, a)']], ['restart'], ['lora', 'b', true], ['lora', 'a', false], ['seconds', 30], ['wet', 'cellar'], ['lora', 'b', false], ['seconds', 30], ['dry', 'cellar']],
    'an address whose messages begin to name their device': [['say', 'drop', 1], ['run', 5], ['say', 'drop', 0, false, 'a'], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0], ['run', 5], ['dry', 'cellar']],
    'a leak from before an update, when nobody asked which device it was': [['say', 'drop', 1], ['older'], ['restart'], ['raw_say', { device_id: 'b', drop: false }], ['seconds', 30], ['wet', 'cellar'], ['forget', 'cellar', 'drop'], ['seconds', 30], ['dry', 'cellar']],
    'a "dry" from before an update': [['say', 'drop', 0], ['older'], ['restart'], ['raw_say', { device_id: 'a', drop: true }], ['seconds', 30], ['wet', 'cellar'], ['raw_say', { device_id: 'a', drop: false }], ['seconds', 30], ['dry', 'cellar']],
    'an older version that ran for a while': [['say', 'drop', 0, false, 'a'], ['between', 1], ['restart'], ['seconds', 30], ['wet', 'cellar']],
    'several devices in one message': [['raw_say', [{ deviceId: 'a', name: 'drop', value: true }]], ['raw_say', [{ deviceId: 'b', name: 'drop', value: false }]], ['seconds', 30], ['wet', 'cellar'], ['raw_say', [{ deviceId: 'a', name: 'drop', value: false }, { deviceId: 'b', name: 'drop', value: true }]], ['seconds', 30], ['wet', 'cellar'], ['raw_say', [{ deviceId: 'b', name: 'drop', value: false }, { deviceId: 'a', name: 'drop', value: false }]], ['seconds', 30], ['dry', 'cellar']],
    'a device with an odd name': [['raw_say', { device_id: '__proto__', drop: true }], ['raw_say', { device_id: 'constructor', drop: false }], ['seconds', 30], ['wet', 'cellar'], ['restart'], ['seconds', 30], ['wet', 'cellar']],
    'the first word of a device, not saved before a restart': [['raw_say', { device_id: 'b', drop: false }], ['disk', false], ['say', 'drop', 1, false, 'a'], ['seconds', 30], ['wet', 'cellar'], ['restart'], ['seconds', 30], ['wet', 'cellar']],
    'a device that is wet again during a snooze is told after it': [['raw_say', { device_id: 'a', drop: true }], ['raw_say', { device_id: 'b', drop: true }], ['seconds', 60], ['snooze', 'cellar', 60], ['ack', 'cellar'], ['raw_say', { device_id: 'b', drop: false }], ['seconds', 1800], ['raw_say', { device_id: 'b', drop: true }], ['seconds', 60], ['mark', 'cellar', { snoozed: true, acked: true, joined: false }], ['seconds', 1900], ['mark', 'cellar', { acked: false, joined: true }]],
    'a snooze just after another device was dry': [['raw_say', { device_id: 'a', drop: true }], ['raw_say', { device_id: 'c', drop: true }], ['seconds', 60], ['raw_say', { device_id: 'a', drop: false }], ['seconds', 3], ['snooze', 'cellar'], ['raw_say', { device_id: 'a', drop: true }], ['seconds', 30], ['mark', 'cellar', { snoozed: false }]],
    'a snooze from before sources were kept': [['pick', 'drop', 'attic'], ['box', 'box', 'attic', 1], ['seconds', 60], ['snooze', 'attic'], ['box', 'box', 'attic', 0], ['seconds', 60], ['dry', 'attic'], ['older'], ['restart'], ['say', 'drop', 1], ['run', 5], ['mark', 'attic', { snoozed: false }]],
    'a page that did not show the second source yet': [['raw_say', { device_id: 'a', drop: true }], ['seconds', 60], ['page', 'cellar'], ['raw_say', { device_id: 'b', drop: true }], ['seconds', 30], ['ack', 'cellar', true], ['mark', 'cellar', { acked: true }], ['seconds', 30], ['mark', 'cellar', { acked: false }]],
    'a source that was let go during a snooze, and speaks again': [['box', 'box', 'attic', 1], ['seconds', 60], ['snooze', 'attic'], ['there', 'box', false], ['forget', 'attic', 'box'], ['seconds', 30], ['dry', 'attic'], ['there', 'box', true], ['seconds', 60], ['mark', 'attic', { snoozed: false }]],
    'a source that was let go stays so in a restored backup': [['box', 'box', 'attic', 1], ['seconds', 60], ['there', 'box', false], ['backup'], ['forget', 'attic', 'box'], ['restore'], ['seconds', 60], ['dry', 'attic']],
    'a number of a device that becomes an on/off sensor': [['number'], ['retype', 'cellar', 'number'], ['raw_say', { device_id: 'a', drop: 1 }], ['retype', 'cellar', 'boolean'], ['seconds', 30], ['wet', 'cellar'], ['raw_say', { device_id: 'a', drop: 0 }], ['seconds', 30], ['dry', 'cellar']],
    'more devices than the hub keeps apart': [['crowd', 49, false], ['say', 'drop', 1, false, 'a'], ['crowd', 200, false], ['seconds', 30], ['wet', 'cellar'], ['by', 'cellar', ['Drop (drop, a)']], ['crowd', 60, true], ['crowd', 50, false], ['raw_say', { drop: false }], ['seconds', 30], ['wet', 'cellar']],
    'a snooze is for the source that warned': [['pick', 'drop', 'attic'], ['box', 'box', 'attic', 1], ['seconds', 60], ['snooze', 'attic'], ['box', 'box', 'attic', 0], ['seconds', 60], ['dry', 'attic'], ['say', 'drop', 1], ['seconds', 30], ['mark', 'attic', { snoozed: false }], ['say', 'drop', 0], ['seconds', 30], ['dry', 'attic'], ['box', 'box', 'attic', 1], ['seconds', 60], ['mark', 'attic', { snoozed: false }]],
    'a snooze goes on when the same source warns again, also after a restart': [['box', 'box', 'attic', 1], ['seconds', 60], ['snooze', 'attic'], ['box', 'box', 'attic', 0], ['seconds', 60], ['dry', 'attic'], ['restart'], ['box', 'box', 'attic', 1], ['run', 5], ['mark', 'attic', { snoozed: true }], ['box', 'box', 'attic', 0], ['seconds', 60], ['box', 'box', 'attic', 1], ['seconds', 60], ['mark', 'attic', { snoozed: true }]],
    'a snooze while another source begins': [['pick', 'drop', 'attic'], ['box', 'box', 'attic', 1], ['seconds', 60], ['snooze', 'attic'], ['say', 'drop', 1], ['seconds', 5], ['mark', 'attic', { snoozed: true }], ['seconds', 15], ['mark', 'attic', { snoozed: false }]],
    'what the owner has seen does not count for a source in doubt': [['every', 4], ['box', 'box2', 'kitchen', 0], ['say', 'wet', 0], ['seconds', 20], ['box', 'box2', 'kitchen', 1], ['seconds', 60], ['ack', 'kitchen'], ['mark', 'kitchen', { acked: true }], ['say', 'wet', 1, true], ['seconds', 20], ['mark', 'kitchen', { acked: false }], ['ack', 'kitchen'], ['box', 'box2', 'kitchen', 0], ['seconds', 60], ['mark', 'kitchen', { acked: true }]],
    'one that changes for a moment is no news': [['pick', 'drop', 'attic'], ['box', 'box', 'attic', 1], ['seconds', 60], ['ack', 'attic'], ...Array(4).fill([['say', 'drop', 1], ['seconds', 2], ['say', 'drop', 0], ['seconds', 5]]).flat(), ['mark', 'attic', { acked: true }], ['say', 'drop', 1], ['seconds', 20], ['mark', 'attic', { acked: false }], ['ack', 'attic'], ['say', 'drop', 0], ['seconds', 5], ['say', 'drop', 1], ['seconds', 20], ['mark', 'attic', { acked: true }], ['say', 'drop', 0], ['seconds', 60], ['say', 'drop', 1], ['seconds', 20], ['mark', 'attic', { acked: false }]],
    'a sensor that moved from one controller to another': [['box', 'box', 'attic', 1], ['seconds', 90], ['unplug', 'box', 'attic'], ['box', 'box2', 'attic', 0], ['run', 70], ['wet', 'attic'], ['forget', 'attic', 'box'], ['run', 5], ['dry', 'attic'], ['restart'], ['run', 5], ['dry', 'attic'], ['box', 'box', 'attic', 1], ['run', 5], ['wet', 'attic']],
    'one of two devices that is gone': [['say', 'drop', 1, false, 'a'], ['say', 'drop', 1, false, 'b'], ['run', 5], ['forget', 'cellar', 'drop@a'], ['run', 5], ['wet', 'cellar'], ['forget', 'cellar', 'drop@b'], ['run', 5], ['dry', 'cellar'], ['hidden', 'cellar']],
    'a power cut after a source was let go, before its alert was closed': [['box', 'box', 'attic', 1], ['seconds', 60], ['there', 'box', false], ['say', 'drop', 0], ['pick', 'drop', 'attic'], ['reopen', 'attic'], ['restart'], ['run', 5], ['dry', 'attic']],
    'the very first word of a program, not saved before a restart': [['disk', false], ['say', 'wet', 1], ['seconds', 60], ['wet', 'kitchen'], ['there', 'home', false], ['restart'], ['seconds', 60], ['wet', 'kitchen']],
    'a backup from before the messages named their device': [['say', 'drop', 0], ['run', 1], ['backup'], ['say', 'drop', 1, false, 'a'], ['restore'], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0, false, 'a'], ['run', 5], ['dry', 'cellar']],
    'a backup from when they did': [['say', 'drop', 0, false, 'a'], ['say', 'drop', 0, false, 'b'], ['run', 1], ['backup'], ['say', 'drop', 1, false, 'b'], ['restore'], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0, false, 'b'], ['run', 5], ['dry', 'cellar'], ['backup'], ['restore', true], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0, false, 'b'], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0, false, 'a'], ['run', 5], ['dry', 'cellar']],
    'another reading for the sensor of a controller that is gone': [['box', 'box', 'attic', 1], ['run', 5], ['there', 'box', false], ['say', 'drop', 0], ['pick', 'drop', 'attic'], ['run', 5], ['dry', 'attic']],
    // What a reading of the joined work found.
    'a gateway that names itself and its sensors': [['raw_say', { deviceId: 'hub', sensorId: 'a', drop: true }], ['raw_say', { deviceId: 'hub', sensorId: 'b', drop: false }], ['seconds', 30], ['wet', 'cellar'], ['raw_say', { deviceId: 'hub', sensorId: 'a', drop: false }], ['seconds', 30], ['dry', 'cellar']],
    'several devices in one message': [['raw_say', [false, true, false].map((value, i) => ({ deviceId: i === 1 ? 'b' : 'a', name: 'drop', value }))], ['seconds', 30], ['wet', 'cellar'], ['by', 'cellar', ['Drop (drop, b)']]],
    'a word of an unnamed device that was lost, while others have a name': [['raw_say', { device_id: 'b', drop: false }], ['disk', false], ['say', 'drop', 1], ['seconds', 30], ['wet', 'cellar'], ['restart'], ['seconds', 30], ['wet', 'cellar']],
    'a second leak that comes and goes is news, too': [['raw_say', { device_id: 'a', drop: true }], ['seconds', 60], ['ack', 'cellar'],
      ...Array.from({ length: 6 }, () => [['raw_say', { device_id: 'b', drop: true }], ['seconds', 9], ['raw_say', { device_id: 'b', drop: false }], ['seconds', 2]]).flat(), ['mark', 'cellar', { acked: false }]],
    'one that is there for a moment now and then is not': [['raw_say', { device_id: 'a', drop: true }], ['seconds', 60], ['ack', 'cellar'],
      ...Array.from({ length: 20 }, () => [['raw_say', { device_id: 'b', drop: true }], ['seconds', 3], ['raw_say', { device_id: 'b', drop: false }], ['seconds', 9]]).flat(), ['mark', 'cellar', { acked: true }]],
    'with a time that the owner chose, a second leak has to last as long as the first': [['after', 600], ['raw_say', { device_id: 'a', drop: true }], ['seconds', 700], ['wet', 'cellar'], ['ack', 'cellar'],
      ...Array.from({ length: 6 }, () => [['raw_say', { device_id: 'b', drop: true }], ['seconds', 300], ['raw_say', { device_id: 'b', drop: false }], ['seconds', 100]]).flat(), ['mark', 'cellar', { acked: true }],
      ['raw_say', { device_id: 'b', drop: true }], ['seconds', 590], ['mark', 'cellar', { acked: true }], ['ack', 'cellar'], ['raw_say', { device_id: 'b', drop: false }], ['seconds', 60], ['raw_say', { device_id: 'b', drop: true }], ['seconds', 300], ['mark', 'cellar', { acked: true }], ['seconds', 310], ['mark', 'cellar', { acked: false }]],
    'a leak that is away for a moment while a snooze is ended is no news': [['raw_say', { device_id: 'a', drop: true }], ['raw_say', { device_id: 'b', drop: true }], ['seconds', 60], ['ack', 'cellar'], ['snooze', 'cellar', 600], ['raw_say', { device_id: 'b', drop: false }], ['seconds', 3], ['snooze', 'cellar', 0], ['raw_say', { device_id: 'b', drop: true }], ['seconds', 30], ['mark', 'cellar', { acked: true }]],
    'the end of a snooze says nothing about a leak that came back meanwhile': [['raw_say', { device_id: 'a', drop: true }], ['raw_say', { device_id: 'b', drop: true }], ['seconds', 60], ['snooze', 'cellar', 600], ['ack', 'cellar'], ['raw_say', { device_id: 'b', drop: false }], ['seconds', 1800], ['raw_say', { device_id: 'b', drop: true }], ['seconds', 60], ['snooze', 'cellar', 0], ['seconds', 60], ['mark', 'cellar', { acked: false }]],
  });
  for (const [name, steps] of Object.entries(CASES)) test(name, async () => assert.equal(await run({ steps }), null));

  test('in random runs, no leak stays without an alert and no dry sensor keeps one', async (t) => {
    const first = Number(process.env.LAST_WORDS_SEED) || 1, seeds = Array.from({ length: Number(process.env.LAST_WORDS_RUNS) || 24 }, (_, i) => first + i);
    const next = async () => { for (let seed; (seed = seeds.shift()) !== undefined;) assert.equal(await run({ seed, count: 45 }), null, `LAST_WORDS_SEED=${seed}`); };
    await Promise.all([next(), next(), next()]);
  });
}

/** "drop@a" is device a, which sends to the address of "drop". */
function of(source) { return source.split('@')[0]; }

/** Puts the backup in place. The world is again as it was then, except for what the equipment has said since. */
function restore(w, dir, { carryWords, forgetLastUsed }, onNewComputer) {
  const now = path.join(dir, 'enriched-gravity.db'), { file, words, last, picked, sim } = w.backup, both = { on: true, off: true };
  const copy = `${file}-copy`;
  fs.copyFileSync(file, copy);
  if (onNewComputer === 'damaged') fs.writeFileSync(path.join(dir, 'damaged'), 'x'.repeat(5000));
  carryWords(onNewComputer ? path.join(dir, onNewComputer === 'damaged' ? 'damaged' : 'none') : now, copy);
  for (const end of ['-wal', '-shm', '']) fs.rmSync(now + end, { force: true });
  fs.renameSync(copy, now);
  forgetLastUsed(dir);
  const today = onNewComputer ? {} : w.words, said = onNewComputer ? {} : w.last;
  w.last = Object.fromEntries(Object.keys({ ...last, ...said }).map((k) => [k, said[k] ?? both]));
  w.words = Object.fromEntries(SENSORS.map((s) => {
    const boxes = Object.keys({ ...words[s], ...today[s] }).filter((k) => k.startsWith('box')).map((k) => [k, today[s]?.[k] ?? both]);
    const links = Object.keys(w.last).filter((k) => picked[of(k)] === s);
    return [s, { ...Object.fromEntries(boxes), ...Object.fromEntries(links.map((k) => [k, w.last[k]])) }];
  }));
  Object.assign(w, structuredClone({ picked, sim }));
}

async function life({ dir, world: w }) {
  w.clock ??= Date.now();
  let up = 1000; // the time that nobody can set
  Date.now = () => w.clock;
  performance.now = () => up;
  const timers = [];
  globalThis.setInterval = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; };
  const { col, db } = await import('../server/store.js');
  const S = await import('../server/security.js');
  const telemetry = await import('../server/telemetry.js');
  const { registerAlerts, watch, startAlerts } = await import('../server/alerts.js');
  const { registerLinks } = await import('../server/links.js');
  const { carryWords } = await import('../server/backup.js');
  const { forgetLastUsed } = await import('../server/older-copy.js');
  const { applyDesign } = await import('../server/projects.js');
  const { registerChannels } = await import('../server/channels.js');
  const { registerDesignBack } = await import('../server/design-back.js');
  // What a power cut would leave: only what was saved with a wait for the disk.
  const store = Object.getPrototypeOf(col.links), { put } = store, onDisk = new Map();
  const wordsIn = (doc) => JSON.stringify(doc.words ?? doc.fields?.map(({ name, value, n, unsure, words }) => ({ name, value, n, unsure, words })));
  store.put = function (id, doc) {
    const out = put.call(this, id, doc);
    if (db.prepare('PRAGMA synchronous').get().synchronous === 2) onDisk.set(id, wordsIn(doc));
    return out;
  };
  const routes = {};
  const route = (method, path, options, fn) => { routes[`${method} ${path}`] = fn; };
  registerLinks(route);
  telemetry.registerTelemetry(route);
  registerDesignBack(route);
  registerChannels(route);
  registerAlerts(route);

  const channel = (key) => ({ key, label: key, kind: 'sensor', type: 'boolean', warnHigh: 0.5 });
  if (!w.words) {
    // `words` has, for each sensor, what each source can mean, going by what reached the hub: { on, off }. `last` has the same for each
    // reading and sensor of a box. `picked` is the sensor that a reading goes to.
    Object.assign(w, { words: { cellar: {}, kitchen: {}, attic: {} }, last: {}, picked: { drop: 'cellar', wet: 'kitchen' }, boxes: { box: { attic: { v: 0, age: 0 } }, box2: {} }, program: null, there: { home: true, box: true, box2: true }, sim: false, secret: 'x'.repeat(40), key: 'k'.repeat(43), offset: 0 });
    col.projects.put('p', { id: 'p', name: 'House', channels: [], scene: { objects: [], links: [] }, guide: { steps: [] }, settings: {}, revision: 1, sim: { enabled: false }, sourceLog: [] });
    applyDesign(col.projects.get('p'), { channels: SENSORS.map(channel) }, 'owner');
    for (const id of ['home', 'box', 'box2']) col.nodes.put(id, { id, projectId: 'p', name: id, key: S.seal(w.key, `node:${id}`), created: w.clock, lastSeen: null, channels: [] });
    col.links.put('drop', { id: 'drop', projectId: 'p', name: 'Drop', hash: S.sha256(w.secret), created: w.clock, lastSeen: null, fields: [{ name: 'drop', type: 'boolean', channel: 'cellar' }] });
    sync('home', { found: [{ name: 'wet', type: 'boolean' }] });
    pick('wet', 'kitchen');
  }
  telemetry.startTelemetry();
  startAlerts();

  const p = col.projects.get('p');
  function sync(id, body) {
    const raw = Buffer.from(JSON.stringify({ values: {}, ...body })), nonce = crypto.randomBytes(9).toString('hex');
    const headers = { 'x-eg-node': id, 'x-eg-timestamp': String(w.clock), 'x-eg-nonce': nonce, 'x-eg-signature': S.hmacHex(w.key, `v1:${id}:${w.clock}:${nonce}:${S.sha256(raw)}`) };
    let status;
    routes['POST /api/node/v1/sync']({ raw, req: { headers }, res: { writeHead: (x) => { status = x; }, setHeader() {}, end() {} } });
    assert.equal(status, 200);
  }
  function pick(name, to) {
    const id = name === 'drop' ? 'drop' : col.links.find((l) => l.node === 'home').id;
    routes['POST /api/links/:id/fields']({ params: { id }, body: to ? { add: [{ name, to }] } : { remove: [name] }, ip: 'test' });
  }
  const isBox = (source) => source.startsWith('box');
  function heard(source, sensor, v, doubtful) {
    const was = isBox(source) ? w.words[sensor][source] : w.last[source];
    const word = doubtful && was ? { on: was.on || !!v, off: was.off || !v } : { on: !!v, off: !v };
    if (!isBox(source)) w.last[source] = word;
    if (sensor) w.words[sensor][source] = word;
  }
  const exists = (key) => p.channels.some((c) => c.key === key);
  const alerts = () => new Set(db.prepare("SELECT subject FROM alerts WHERE project = 'p' AND kind = 'high' AND simulated = 0 AND cleared IS NULL").all().map((a) => a.subject));

  const openOne = (s) => db.prepare("SELECT * FROM alerts WHERE subject = ? AND kind = 'high' AND simulated = 0 AND cleared IS NULL").get(s);
  const said = (x) => (x.doubtful ? [!!x.v, null] : x.age ? [!!x.v, x.age] : !!x.v);
  function second(i) {
    w.clock += SECOND;
    up += SECOND;
    const every = w.every ?? 40, turn = i % every;
    if (turn === (w.late ? every / 2 : 0) && w.there.home) {
      const { program: x } = w, told = exists(w.picked.wet) && x && x.age < 3600;
      sync('home', { readings: told ? { wet: said(x) } : {} });
      if (told) heard('wet', w.picked.wet, x.v, x.doubtful);
    }
    for (const [box, at] of [['box', w.late ? 0 : every / 2], ['box2', Math.floor(every / 4)]]) if (turn === at && w.there[box]) {
      const sensors = Object.entries(w.boxes[box]).filter(([k]) => exists(k));
      sync(box, { values: Object.fromEntries(sensors.map(([k, x]) => [k, said(x)])) });
      for (const [k, x] of sensors) heard(box, k, x.v, x.doubtful);
    }
    for (const x of Object.values(w.boxes).flatMap(Object.values)) if (w.aged) x.age++; // otherwise it measures anew each time
    if (w.program) w.program.age++;
    watch();
    if (i % 10 === 0) for (const { fn, ms } of timers) if (ms === 10_000) fn();
  }
  /** After five minutes, every alert that is due has come, and what is over has ended. */
  function check() {
    if (w.sim) return;
    const on = alerts();
    for (const s of SENSORS.filter(exists)) {
      const wet = Object.values(w.words[s]).some((x) => x.on);
      assert.equal(on.has(s), wet, `${s} ${wet ? 'may be wet and has no alert' : 'is dry and has an alert'}, going by ${JSON.stringify(w.words[s])}`);
    }
  }
  const STEPS = {
    run(minutes) { for (let i = 0; i < minutes * 60; i++) second(i); if (minutes >= 5) check(); },
    seconds(n) { for (let i = 0; i < n; i++) second(i); },
    say(name, v, doubtful, device) {
      if (name === 'wet') return void (w.program = { v, age: 0, doubtful });
      try {
        routes['POST /api/in/:secret']({ params: { secret: w.secret }, raw: Buffer.from(JSON.stringify({ drop: w.number ? v : !!v, ...(device && { device_id: device }) })), query: new URLSearchParams() });
      } catch (e) {
        if (e.code !== 'not_saved') throw e; // on a full disk
        w.refused = (w.refused ?? 0) + 1;
      }
      heard(device ? `drop@${device}` : 'drop', w.picked.drop, v);
    },
    box(box, s, v, doubtful) { w.boxes[box][s] = { v, age: 0, doubtful }; },
    /** Any message to the address of "drop". */
    raw_say(body) { routes['POST /api/in/:secret']({ params: { secret: w.secret }, raw: Buffer.from(JSON.stringify(body)), query: new URLSearchParams() }); },
    /** The owner chooses how long a leak has to last. */
    after(s) { applyDesign(p, { channels: p.channels.map((c) => (c.key === 'cellar' ? { ...c, warnAfterSec: s } : c)) }, 'owner'); },
    /** As The Things Stack sends it, for all devices of an application. */
    lora(device, leak) { STEPS.raw_say({ end_device_ids: { device_id: device, application_ids: { application_id: 'house' } }, uplink_message: { f_port: 1, decoded_payload: { leak }, rx_metadata: [{ gateway_ids: { gateway_id: 'roof' }, rssi: -60 }] } }); },
    pickweb() { pick('drop', null); routes['POST /api/links/:id/fields']({ params: { id: 'drop' }, body: { add: [{ name: 'uplink_message.decoded_payload.leak', to: 'cellar' }] }, ip: 'test' }); },
    crowd(n, v, from = 0) { for (let i = from; i < from + n; i++) STEPS.raw_say({ device_id: `d${i}`, drop: v }); },
    by(s, names) { assert.deepEqual(routes['GET /api/alerts']({}).open.find((a) => a.subject === s).by, names); },
    snooze(s, minutes = 1440) { routes['POST /api/alerts/:id/snooze']({ params: { id: String(openOne(s).id) }, body: { minutes } }); },
    /** What the owner's page shows now, for a press that comes later. */
    page(s) { w.page = routes['GET /api/alerts']({}).open.find((a) => a.subject === s).sources; },
    ack(s, old) { routes['POST /api/alerts/:id/acknowledge']({ params: { id: String(openOne(s).id) }, body: old ? { sources: w.page } : {} }); },
    /** The only thing that an older version writes. */
    between(v) { const l = col.links.get('drop'); l.fields[0].value = v; col.links.put('drop', l); },
    mark(s, want) { const a = openOne(s), state = { ...a, snoozed: a.snoozed > w.clock, joined: a.detail.includes('"joined"') }; for (const [k, is] of Object.entries(want)) assert.equal(!!state[k], is, `${k} of ${s}: ${a.detail}`); },
    /** The owner says that a source is gone. @param source without one, the first that the alert names, if there is an alert */
    forget(s, source) {
      if (!source) {
        if (w.sim || !exists(s) || !alerts().has(s)) return;
        const { name } = routes['GET /api/alerts']({}).open.find((a) => a.subject === s && a.kind === 'high' && !a.simulated).sources[0], device = /\(drop, (.*)\)$/.exec(name);
        source = name.endsWith('(drop, unnamed device)') ? 'drop' : device ? `drop@${device[1]}` : name.endsWith('(drop)') ? 'drop' : name.endsWith('(wet)') ? 'wet' : name;
      }
      const name = source.includes('@') ? `(drop, ${source.split('@')[1]})` : source === 'drop' ? (col.links.get('drop').fields[0].words ? '(drop, unnamed device)' : 'Drop (drop)') : source === 'wet' ? '(wet)' : source;
      const { id, sources } = routes['GET /api/alerts']({}).open.find((a) => a.subject === s && a.kind === 'high' && !a.simulated);
      routes['POST /api/alerts/:id/forget']({ params: { id: String(id) }, body: { source: sources.find((x) => x.name.endsWith(name)).id }, ip: 'test' });
      delete w.words[s][source];
      delete w.last[source];
    },
    reopen(s) { db.prepare('UPDATE alerts SET cleared = NULL, reason = NULL WHERE subject = ?').run(s); },
    unplug(box, s) { delete w.boxes[box][s]; },
    /** A new sensor at the box, for one that may have a source already. */
    take(s) { w.boxes.box[s] ??= { v: 0, age: 0 }; second(0); },
    pick(name, s) {
      pick(name, s);
      if (w.picked[name] === s) return;
      for (const k of SENSORS) for (const x of Object.keys(w.words[k])) if (of(x) === name) delete w.words[k][x];
      for (const k of Object.keys(w.picked)) if (s && w.picked[k] === s) w.picked[k] = null;
      w.picked[name] = s;
      if (s) w.words[s] = Object.fromEntries(Object.entries(w.last).filter(([k]) => of(k) === name)); // a box that is there says it again
    },
    sim(on) {
      w.sim = on;
      w.clock += 10;
      col.projects.update('p', { sim: { enabled: on }, sourceLog: [...p.sourceLog, [w.clock, on]] });
      telemetry.switchSource(p);
    },
    clock(ms) { w.clock += ms; w.offset += ms; },
    there(id, is) { w.there[id] = is; },
    delete(s) { applyDesign(p, { channels: p.channels.filter((c) => c.key !== s) }, 'owner'); },
    make(s) { applyDesign(p, { channels: [...p.channels, channel(s)] }, 'owner'); },
    /** The owner changes whether the sensor warns. */
    warns(s, on) { routes['PATCH /api/projects/:id/channels/:key']({ params: { id: 'p', key: s }, body: { revision: p.revision, channel: { warnHigh: on ? 0.5 : null } }, ip: 'test' }); },
    refused(n) { assert.equal(w.refused, n); },
    once(s) { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE subject = ? AND kind = 'high'").get(s).n, 1); },
    /** What a link said is saved as a version did that kept only the value and its time. */
    older() {
      col.links.update('drop', { fields: col.links.get('drop').fields.map(({ n, unsure, words, from, ...f }) => f) });
      for (const { words, ...n } of col.nodes.all()) col.nodes.put(n.id, n);
      db.prepare("UPDATE alerts SET detail = 'On'").run();
    },
    every(n) { w.every = n; },
    raw(id, values) {
      sync(id, { values });
      for (const [k, v] of Object.entries(values)) heard(id, k, v);
    },
    backup() {
      const file = path.join(dir, `backup-${w.done.length}`);
      db.prepare('VACUUM INTO ?').run(file);
      w.backup = { file, ...structuredClone({ words: w.words, last: w.last, picked: w.picked, sim: w.sim }) };
    },
    retype(s, type) { applyDesign(p, { channels: p.channels.map((c) => (c.key === s ? (type === 'number' ? { key: s, label: s, kind: 'sensor', type, unit: '', min: 0, max: 5 } : channel(s)) : c)) }, 'owner'); },
    undo() {
      const [last] = db.prepare('SELECT id FROM design_changes ORDER BY id DESC LIMIT 1').all();
      routes['POST /api/projects/:id/changes/:change/back']({ params: { id: 'p', change: String(last.id) }, body: { revision: p.revision }, ip: 'test' });
    },
    remove(id) {
      if (id === 'box') {
        for (const k of SENSORS) delete w.words[k][id];
        w.there[id] = false;
        return void routes['DELETE /api/nodes/:id']({ params: { id }, body: {}, ip: 'test' });
      }
      if (id === 'home') { routes['DELETE /api/nodes/:id']({ params: { id }, body: {}, ip: 'test' }); w.there.home = false; } else routes['DELETE /api/links/:id']({ params: { id }, ip: 'test' });
      const name = id === 'home' ? 'wet' : id;
      for (const k of Object.keys(w.words[w.picked[name]] ?? {})) if (of(k) === name) delete w.words[w.picked[name]][k];
      w.picked[name] = null;
    },
    /** A power cut would not take back what this source said. */
    kept(id) { assert.equal(onDisk.get(id), wordsIn((col.links.get(id) ?? col.nodes.get(id)))); },
    hidden(s) { assert.equal(telemetry.latest('p')[s], undefined); },
    shown(s) { assert.equal(telemetry.latest('p')[s]?.v, 1); },
    wet(s) { assert.ok(alerts().has(s), `the alert of ${s} is gone`); },
    /** The box repeats what it measured once, with its age. */
    aged() { w.aged = true; },
    /** The box speaks first. */
    late() { w.late = true; },
    /** Whether links and controllers can be saved. */
    disk(works) { for (const c of [col.links, col.nodes]) if (works) delete c.put; else c.put = () => { throw new Error('disk is full'); }; },
    number() { w.number = true; col.links.update('drop', { fields: [{ name: 'drop', type: 'number', channel: 'cellar' }] }); },
    dry(s) { assert.ok(!alerts().has(s), `${s} has an alert`); },
  };

  /** Numbers that are the same for the same seed. */
  const random = () => { w.seed = (w.seed * 48271 + 11) % 2147483647; return w.seed / 2147483647; };
  const one = (list) => list[Math.floor(random() * list.length)];
  function any() {
    if (!w.done.length && random() < 0.5) return [one(['aged', 'late'])];
    if (w.done.length === 1 && random() < 0.5) return ['late'];
    if (w.done.at(-1)?.[0] !== 'run' && random() < 0.5) return ['run', one([1, 5, 5, 6, 12, 70])];
    const gone = SENSORS.find((s) => !exists(s));
    const steps = [
      ...Array(3).fill(() => ['say', 'drop', one([0, 1, 1])]), ...Array(3).fill(() => ['say', 'drop', one([0, 1]), false, one(['a', 'b'])]), () => ['forget', one(SENSORS)], ...Array(3).fill(() => ['say', 'wet', one([0, 1, 1])]), () => ['say', 'wet', one([0, 1]), true], () => ['seconds', one([1, 3, 11, 45])],
      ...Array(4).fill(() => ['sim', !w.sim]), ...Array(2).fill(() => ['restart']),
      () => ['pick', one(['drop', 'wet']), one([...SENSORS, ...SENSORS, null].filter((s) => s === null || exists(s)))],
      () => ['pick', one(['drop', 'wet']), one(SENSORS.filter(exists))],
      () => ['clock', one([-1500, -4000, 1500, 9000, ...(w.offset > -HOUR ? [-HOUR] : []), ...(w.offset < HOUR ? [HOUR, 20 * MINUTE] : [])])],
      () => (w.sim ? null : ['take', one(SENSORS.filter(exists))]),
      ...Array(3).fill(() => ['box', one(['box', 'box2']), one(SENSORS), one([0, 0, 1]), random() < 0.2]),
      ...Array(2).fill(() => ['there', one(['home', 'box', 'box2']), random() < 0.6]),
      () => ['backup'], () => (w.backup ? ['restore', random() < 0.2] : null),
      () => (gone ? ['make', gone] : ['delete', one(SENSORS)]),
    ];
    const step = one(steps)();
    // What the program at home cannot hear while it is off is not part of this.
    return step && !(step[1] === 'wet' && step[0] === 'say' && !w.there.home) ? step : any();
  }

  let step;
  try {
    while (!w.over) {
      step = w.steps ? w.steps[w.done.length] : w.done.length < w.count ? any() : w.done.length === w.count ? ['sim', false] : w.done.length === w.count + 1 ? ['run', 5] : undefined;
      if (!step) { w.over = true; break; }
      w.done.push(step);
      if (step[0] === 'restart' || step[0] === 'restore') break;
      STEPS[step[0]](...step.slice(1));
    }
  } catch (e) {
    w.wrong = `${e.message}${e.code === 'ERR_ASSERTION' ? '' : `\n${e.stack}`}`;
  }
  db.close();
  if (!w.wrong && !w.over && step[0] === 'restore') restore(w, dir, { carryWords, forgetLastUsed }, step[1]);
  parentPort.postMessage(w);
  setImmediate(() => process.exit());
}
