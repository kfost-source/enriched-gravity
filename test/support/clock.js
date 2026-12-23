// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a test hub with --import, before the server itself. It lets a test move the
// hub's clock forward ("eight hours later") and ends the hub if the test run dies.
// Nothing in server/ knows about this file.
const real = Date.now;
let offset = Number(process.env.TEST_CLOCK_OFFSET) || 0;
let calendar = 0; // apart from the stopwatch, as when somebody sets the computer's clock
Date.now = () => real() + offset + calendar;
const elapsed = performance.now.bind(performance);
performance.now = () => elapsed() + offset;
// What the hub does once a second, so that a test can let many seconds pass one by one, without waiting for them.
const everySecond = [], { setInterval } = globalThis;
globalThis.setInterval = (fn, ms, ...args) => {
  if (ms === 1000) everySecond.push(() => fn(...args));
  return setInterval(fn, ms, ...args);
};
process.on('message', ({ advance, seconds, signal, setClock }) => {
  if (signal) return process.emit(signal, signal); // Windows cannot send one: it ends a program at once
  if (seconds) {
    for (let i = 0; i < seconds; i++) {
      offset += 1000;
      for (const fn of everySecond) fn();
    }
  } else if (setClock) calendar += setClock;
  else offset += advance;
  process.send({ offset });
});
process.on('disconnect', () => process.exit());
