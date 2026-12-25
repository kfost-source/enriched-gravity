// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a hub under test. The hub thinks it reaches computers on the internet and in a home network, and always
// ends up at this computer, so no test sends anything to a real server. Each address that the hub tried is written down.
// TEST_NET is a file: { names: { name: [answers, one after another] }, there: [addresses with a server],
// mine: [more addresses of the hub's own computer], slow: ms until a name is found, hurry: true if the hub should not wait 10 s for an answer }. A test can change it.
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

const FILE = process.env.TEST_NET;
const read = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const note = (text) => fs.appendFileSync(`${FILE}.log`, `${text}\n`);
const asked = {};
const real = dns.lookup;
dns.lookup = (host, options, done) => {
  if (net.isIP(host)) return real(host, options, done); // the hub's own address
  const answers = read().names[host], n = (asked[host] = (asked[host] ?? -1) + 1);
  note(`name ${host}`);
  if (!answers) return process.nextTick(done, Object.assign(new Error('no such name'), { code: 'ENOTFOUND' }));
  const { slow } = read(), list = answers[n % answers.length].split(' ').map((address) => ({ address, family: net.isIP(address) }));
  (slow ? setTimeout : process.nextTick)(() => (options.all ? done(null, list) : done(null, list[0].address, list[0].family)), slow);
};
const { setTimeout: later } = globalThis;
globalThis.setTimeout = (fn, ms, ...args) => later(fn, ms > 9000 && ms <= 10_000 && read().hurry ? 500 : ms, ...args);
const cards = os.networkInterfaces;
os.networkInterfaces = () => ({ ...cards(), pretend: (read().mine || []).map((address) => ({ address, family: `IPv${net.isIP(address)}`, internal: false })) });
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!o || typeof o !== 'object' || !o.port) return connect.apply(this, args);
  const lead = (address) => {
    note(`to ${address}`);
    return read().there.includes(address) ? '127.0.0.1' : null;
  };
  const gone = () => Object.assign(new Error('nothing there'), { code: 'EHOSTUNREACH' });
  if (net.isIP(o.host)) {
    const to = lead(o.host);
    if (!to) {
      process.nextTick(() => this.destroy(gone()));
      return this;
    }
    o.host = to;
  } else {
    const { lookup = dns.lookup } = o;
    o.lookup = (host, options, done) => lookup(host, { ...options, all: true }, (e, list) => {
      const to = e ? null : lead(list[0].address);
      if (!to) done(e || gone());
      else if (options.all) done(null, [{ address: to, family: 4 }]);
      else done(null, to, 4);
    });
  }
  return connect.apply(this, args);
};
