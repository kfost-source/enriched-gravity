// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a test hub with --import, before the server itself. It lets a test move the
// hub's clock forward ("eight hours later") and ends the hub if the test run dies.
// Nothing in server/ knows about this file.
import os from 'node:os';

const real = Date.now;
let offset = Number(process.env.TEST_CLOCK_OFFSET) || 0;
let asleep = 0; // the stopwatch of a sleeping computer can stand still
let set = Number(process.env.TEST_DATE_OFFSET) || 0; // somebody changed the date and time
Date.now = () => real() + offset + asleep + set;
const up = os.uptime;
os.uptime = () => up() + (offset + asleep) / 1000;
const elapsed = performance.now.bind(performance);
performance.now = () => elapsed() + offset;
// What the hub does once a second, so that a test can let many seconds pass one by one, without waiting for them.
const everySecond = [], { setInterval } = globalThis;
globalThis.setInterval = (fn, ms, ...args) => {
  if (ms === 1000) everySecond.push(() => fn(...args));
  return setInterval(fn, ms, ...args);
};
process.on('message', ({ advance, seconds, signal, sleep, setClock }) => {
  if (signal) return process.emit(signal, signal); // Windows cannot send one: it ends a program at once
  if (seconds) {
    for (let i = 0; i < seconds; i++) {
      offset += 1000;
      for (const fn of everySecond) fn();
    }
  } else if (sleep) asleep += sleep;
  else if (setClock) set += setClock;
  else offset += advance;
  process.send({ offset: offset + asleep + set });
});
process.on('disconnect', () => process.exit());
