// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a test hub with --import, before the server itself. It lets a test move the
// hub's clock forward ("eight hours later") and ends the hub if the test run dies.
// Nothing in server/ knows about this file.
const real = Date.now;
let offset = Number(process.env.TEST_CLOCK_OFFSET) || 0;
Date.now = () => real() + offset;
const elapsed = performance.now.bind(performance);
performance.now = () => elapsed() + offset;
process.on('message', ({ advance, signal }) => {
  if (signal) return process.emit(signal, signal); // Windows cannot send one: it ends a program at once
  offset += advance;
  process.send({ offset });
});
process.on('disconnect', () => process.exit());
