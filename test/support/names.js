// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a hub under test: look-ups of names give what the test says, so that no test asks a
// real name server or reaches a real computer.
import dns from 'node:dns';
import net from 'node:net';

const names = JSON.parse(process.env.TEST_NAMES);
const real = dns.lookup;
dns.lookup = (host, options, done) => {
  if (net.isIP(host)) return real(host, options, done);
  const found = names[host];
  delete names[host]; // the hub must go by the first answer, so there is no second one
  if (found) setTimeout(done, 100, null, found.split(' ').map((address) => ({ address, family: net.isIP(address) })));
  else process.nextTick(done, Object.assign(new Error(`no such name: ${host}`), { code: found === null ? 'EAI_AGAIN' : 'ENOTFOUND' }));
};
