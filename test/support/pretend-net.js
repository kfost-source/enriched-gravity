// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a hub under test. The hub thinks it reaches computers on the internet and in a home network, and always
// ends up at this computer, so no test sends anything to a real server. Each address that the hub tried is written down.
// TEST_NET is a file: { names: { name: [answers, one after another] }, there: [addresses with a server],
// mail: the port of a pretend mail server that stands for port 465, mine: [more addresses of the hub's own computer], slow: ms until a name is found, hurry: true if the hub should not wait its full time for an answer,
// dead: [names that never get an answer], other: { name: what a name server says itself, or null if it says nothing } }. A test can change it.
// As in Node.js, two names at most are looked up at once, and the others wait for their turn. A name server that is asked directly is not part of that.
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

const FILE = process.env.TEST_NET;
/** The test may be writing the file at this moment: then it is empty or cut off, and is read again. */
function read() {
  for (const start = performance.now(); ;) {
    try {
      return JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch (e) {
      if (!(e instanceof SyntaxError) || performance.now() - start > 2000) throw e;
    }
  }
}
const note = (text) => fs.appendFileSync(`${FILE}.log`, `${text}\n`);
const asked = {}, { setTimeout: later } = globalThis;
const pack = (text) => text.split(' ').map((address) => ({ address, family: net.isIP(address) }));
const real = dns.lookup, queue = [];
let running = 0;
function next() {
  if (running >= 2 || !queue.length) return;
  const { host, options, done } = queue.shift();
  running++;
  const finish = () => {
    const { names, dead, slow } = read();
    if (dead?.includes(host)) return later(finish, 100).unref();
    const answers = names[host], n = (asked[host] = (asked[host] ?? -1) + 1), list = answers && pack(answers[n % answers.length]);
    (slow ? later : process.nextTick)(() => {
      running--;
      next();
      if (!list) done(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' }));
      else if (options.all) done(null, list);
      else done(null, list[0].address, list[0].family);
    }, slow);
  };
  finish();
  next();
}
dns.lookup = (host, options, done) => {
  if (net.isIP(host)) return real(host, options, done); // the hub's own address
  note(`name ${host}`);
  queue.push({ host, options, done });
  next();
};
for (const family of [4, 6]) dns.Resolver.prototype[`resolve${family}`] = (host, done) => {
  const { names, dead, other = {} } = read(), says = Object.hasOwn(other, host) ? other[host] : dead?.includes(host) ? null : names[host]?.[0];
  if (says === null) return later(() => done(Object.assign(new Error('no answer'), { code: 'ETIMEOUT' })), 300).unref();
  const list = says && pack(says).filter((x) => x.family === family).map((x) => x.address);
  process.nextTick(() => (list?.length ? done(null, list) : done(Object.assign(new Error('none'), { code: says ? 'ENODATA' : 'ENOTFOUND' }))));
};
globalThis.setTimeout = (fn, ms, ...args) => later(fn, (ms === 2000 || (ms > 5000 && ms <= 30_000)) && read().hurry ? ms / 20 : ms, ...args);
const cards = os.networkInterfaces;
os.networkInterfaces = () => ({ ...cards(), pretend: (read().mine || []).map((address) => ({ address, family: `IPv${net.isIP(address)}`, internal: false })) });
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!o || typeof o !== 'object' || !o.port) return connect.apply(this, args);
  if (o.port === 465) o.port = read().mail ?? 1;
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
