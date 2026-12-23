// SPDX-License-Identifier: AGPL-3.0-or-later
// Two clocks that only go forward. performance.now() cannot be set by anybody, but on some systems it stands
// still while the computer sleeps, and pumps, people and controllers do not. So the time asleep is added.
import os from 'node:os';

const JUMP = 1500; // ms. Less is not a sleep: some systems tell their uptime in whole seconds only

/** How far `ahead()` has moved forward at most since the start. Going back changes nothing. */
function furthest(ahead) {
  const start = ahead();
  let most = 0;
  return () => {
    const a = ahead() - start;
    if (a - most > JUMP) most = a;
    return most;
  };
}

const asleep = furthest(() => os.uptime() * 1000 - performance.now()); // the uptime goes on during a sleep, whatever date is set
/** Milliseconds, for run times, breaks and repeats. */
export const uptime = () => performance.now() + asleep();

const STARTED = Date.now(), BOOT = uptime();
// A virtual machine that was paused may only notice by its date and time. For the age of a press that is enough.
const ahead = furthest(() => Date.now() - uptime());
/**
 * The age of presses and commands goes by this. It looks like Date.now(), but setting the date back does nothing to it, and setting
 * it forward makes presses look old, never new. Browsers get it as `clock`, to say when a button was pressed.
 */
export const hubClock = () => Math.round(STARTED + uptime() - BOOT + ahead());
export { STARTED };
