// SPDX-License-Identifier: AGPL-3.0-or-later
// Stopping without cutting anything off: no new requests, running ones may finish, live views end,
// and the database is closed, which writes everything into its one file.
import { log } from './log.js';

const PATIENCE = 5000; // for requests that are still running; then they are cut off

/**
 * @param servers gives the servers that are listening
 * @param live   Set of responses that never end by themselves (live views)
 * @param first  done at once, for what nobody should wait for
 * @param finish last things to do, in order. Each is tried, whatever happens to the others.
 */
export function stopOnSignal({ servers, live, first = () => {}, finish }) {
  let stopping = false;
  let ending = false;
  let exitCode = 0;
  const end = async () => {
    if (ending) return;
    ending = true;
    for (const fn of finish) {
      try {
        await fn();
      } catch (error) {
        exitCode = 1;
        log.error('stop_failed', 'Something could not be closed properly.', { error });
      }
    }
    log.info('stopped', 'Stopped.');
    process.exit(exitCode); // at once: a timer that still fires would find the database closed
  };
  const stop = (signal) => {
    if (stopping) return void end(); // asked twice: do not wait for requests any longer
    stopping = true;
    log.info('stopping', `Stopping (${signal}).`);
    const all = servers();
    let left = all.length;
    for (const server of all) server.close(() => --left || end());
    for (const res of live) res.end();
    first();
    // Browsers keep connections open for the next request. They are closed as they fall idle.
    setInterval(() => all.forEach((server) => server.closeIdleConnections()), 50);
    setTimeout(() => {
      if (ending) return;
      log.warn('stop_waited', 'Some connections did not finish in time and were cut off.');
      for (const server of all) server.closeAllConnections();
      end(); // not left to the server, which also waits for connections that never said anything
    }, PATIENCE);
  };
  // SIGHUP and SIGBREAK: the window was closed, on Linux and on Windows.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => stop(signal));

  // An error nobody handled: the state is unknown, so do not go on. A service manager starts it again.
  process.on('uncaughtException', (error) => {
    exitCode = 1;
    log.error('crashed', 'The hub has to stop because of an unexpected error.', { error });
    for (const server of servers()) {
      server.close();
      server.closeAllConnections();
    }
    end();
  });
}
