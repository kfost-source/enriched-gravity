// SPDX-License-Identifier: AGPL-3.0-or-later
// A second address for the owner's phone, or a Raspberry Pi, in the same house. The hub's own address stays as it is and
// answers on this computer only. This one is closed until the owner opens it, and always encrypted.
//
// It is there in the one network in which it was opened, and answers nobody outside it. Whoever is in that network can see
// the sign-in page, as visitors of a public hub can, and meets the same checks. AI connections, addresses for readings
// and the first set-up stay at the hub's own address (`away` in index.js).
//
// What is saved is in a file of its own, private like master.key, and its key is sealed with that. Backups leave it out on
// purpose: another computer that takes over a backup starts closed, and on this one a restore changes nothing here.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { rename } from './backup.js';
import { certificatesFor } from './certificate.js';
import { cfg } from './config.js';
import { log } from './log.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { audit, col } from './store.js';
import { uptime } from './clock.js';

const LOOK = 1000; // how often it looks whether the router has changed the address
const WEEK = 7 * 86_400_000;
// Whoever is in this network must not slow down what the hub does for its own computer, first of all the emergency stop.
// A browser that the owner trusts is known by its cookie, a controller by its signature. Their devices have more room than strangers.
const MOST = 200, EACH = 40; // connections at the same time, in all and from one device
const MOST_NEW = 3000, EACH_NEW = 300, KNOWN_NEW = 3000; // new ones in a minute, in all, from a stranger's device and from a known one
const MOST_ASKED = 6000, EACH_ASKED = 1200; // requests of strangers in a minute, in all and from one device
const MOST_SENT = 64 * 1024; // bytes in a stranger's request. Nothing that the hub takes from one is larger
const AT_ONCE = 4; // requests of one connection that wait for their answer. Browsers send one after the other
export const WAIT = 15_000; // how long a connection may be silent
export const LONG_WAIT = 200_000; // the same while the hub itself takes long. Some answers for the owner take minutes
const LABEL = 'home-network';
const file = path.join(cfg.dataDir, 'home-network.json');
// A hub with a public address needs no second one, and in a container the network is not the owner's.
const possible = cfg.loopback && !cfg.secure && !cfg.trustProxy && ['127.0.0.1', '::1', 'localhost'].includes(cfg.host);

/* ---------- networks ---------- */

const PRIVATE = new net.BlockList();
for (const [first, size] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]]) PRIVATE.addSubnet(first, size, 'ipv4');
const number = (address) => address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const address = (n) => [24, 16, 8, 0].map((by) => Math.floor(n / 2 ** by) % 256).join('.');

/** The private networks this computer is in: { device, address, network }. */
export function networksIn(interfaces) {
  return Object.entries(interfaces).flatMap(([device, list]) => list
    .filter((a) => a.family === 'IPv4' && !a.internal && PRIVATE.check(a.address, 'ipv4'))
    .map((a) => ({ device, address: a.address, size: Number(a.cidr?.split('/')[1]) }))
    .filter((a) => a.size >= 8 && a.size <= 30)
    .map(({ size, ...a }) => ({ ...a, network: `${address(number(a.address) - (number(a.address) % 2 ** (32 - size)))}/${size}` })));
}
const networks = () => {
  try {
    return networksIn(os.networkInterfaces());
  } catch {
    return []; // some systems do not say
  }
};

/** What other devices in the house can call this computer, or null. */
export function nameOf(hostname) {
  const first = hostname.split('.')[0].toLowerCase();
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(first) && first !== 'localhost' ? `${first}.local` : null;
}
let macName = null;
/** A Mac has a name of its own for this. The other one can come from the router. */
function lookAtName() {
  if (process.platform !== 'darwin') return;
  try {
    macName = childProcess.execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    macName = null;
  }
}
const ownName = () => nameOf(macName || os.hostname());

/* ---------- what is saved ---------- */

let saved = null; // { on, network, device, port, name, block, made, until, ca, certs, key }. `block`: the addresses in the certificate

function read() {
  try {
    const found = JSON.parse(fs.readFileSync(file, 'utf8'));
    tls.createSecureContext({ key: S.unseal(found.key, LABEL), cert: found.certs[0].cert }); // both are whole, and belong together
    return found;
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('home_network_unreadable', `The address for the home network stays closed, because ${file} cannot be used. Open it again in the app, with a new certificate.`);
    return null;
  }
}
function save(next) {
  const partial = `${file}.new`;
  fs.rmSync(partial, { force: true, maxRetries: 5, retryDelay: 100 }); // left by a hub that was cut off
  fs.writeFileSync(partial, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true });
  rename(partial, file);
  saved = next;
}

function newCertificates(here, name) {
  // The certificate has every address that the router may give this computer, so that it stays good when that changes.
  const count = Math.min(1024, 2 ** (32 - Number(here.network.split('/')[1]))), first = number(here.address) - (number(here.address) % count);
  const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
  const { ca, certs, until, key } = certificatesFor({
    title: `Enriched Gravity ${(name ?? here.address).slice(0, 30)} ${day}`, name: name ?? 'no-name.invalid',
    first: address(first), mask: address(2 ** 32 - count), addresses: Array.from({ length: count }, (_, i) => address(first + i)), now,
  });
  return { name, block: { first, count }, made: now, until, ca, certs, key: S.seal(key, LABEL) };
}
const covers = ({ block }, a) => number(a) >= block.first && number(a) < block.first + block.count;

/* ---------- the listener ---------- */

let answer = null, isKnown = null; // what answers a request, also at the hub's own address, and whether a trusted browser sent it
let server = null, at = null, open = new Set(), problem = null, reached = false, busy = false;
const places = new Map(); // address of a device with a known browser or controller -> when it was last heard
const isFamiliar = (from) => uptime() - (places.get(from) ?? -Infinity) < 3_600_000 || Boolean(col.devices.find((d) => d.status === 'trusted' && d.ip === from));
export const homeServer = () => server;
export const homeOrigin = () => at?.origin ?? null;
/** The certificate of the authority, which is no secret, while the address is open. */
export const homeAuthority = () => (saved?.on ? saved.ca : null);

function shut(except) {
  const [old, sockets] = [server, open];
  server = at = null;
  open = new Set();
  old?.close();
  const kept = except && raw(sockets, except);
  for (const s of sockets) if (s !== kept) s.destroy();
}

/** When the hub stops, it waits for the owner's requests. Others get half a second, or they could hold it up by saying nothing. */
export const dropStrangers = () => setTimeout(() => {
  for (const s of open) if (!s.known) s.destroy();
}, 500);

const certNow = () => saved.certs.findLast((c) => c.from <= Date.now() - WEEK) ?? saved.certs[0];

/** The connection as it arrived, beneath its encryption. */
const raw = (sockets, { remotePort, remoteAddress }) => [...sockets].find((s) => s.remotePort === remotePort && s.remoteAddress === remoteAddress);

/** Resolves once it is open, or fails as listening does. */
async function listen(here) {
  const { cert, from } = certNow(), { port, name } = saved, sockets = open, own = ownName();
  const plain = covers(saved, here.address) ? here.address : null;
  // Under the old name of a computer that was renamed, nobody finds it any more.
  const hosts = (name === own ? [name, plain] : [plain, name]).filter(Boolean).map((h) => `${h}:${port}`);
  if (!hosts.length) throw new Error('its certificate has neither a name nor this address');
  const mine = at = {
    address: here.address, from, own, origin: `https://${hosts[0]}`, plain: plain && `https://${plain}:${port}`,
    secure: true, cookie: { session: '__Host-eg_s', device: '__Host-eg_d' }, allowedHosts: new Set(hosts), allowedOrigins: new Set(hosts.map((h) => `https://${h}`)),
  };
  const s = server = https.createServer({ cert: cert + saved.ca, key: S.unseal(saved.key, LABEL), minVersion: 'TLSv1.2', requireHostHeader: false, handshakeTimeout: 10_000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    const from = req.socket.remoteAddress, socket = raw(sockets, req.socket);
    if (!from || !socket) return req.socket.destroy(); // it has ended already
    req.home = mine;
    req.known = isKnown(req);
    req.signed = () => places.set(from, uptime()); // called once its signature was found right
    if (req.known) {
      socket.known = true;
      places.set(from, uptime());
      req.socket.setTimeout(LONG_WAIT);
    } else if (req.headers['transfer-encoding'] || req.headers['content-length'] > MOST_SENT) return req.socket.destroy(); // no browser and no controller sends a body without an end
    else if (!S.rateLimit(`home-asks:${from}`, EACH_ASKED, 60_000) || (!isFamiliar(from) && !S.rateLimit('home-asks:*', MOST_ASKED, 60_000))) return req.socket.destroy();
    socket.waiting = (socket.waiting ?? 0) + 1;
    if (socket.waiting > AT_ONCE) return req.socket.destroy();
    res.once('close', () => {
      socket.waiting -= 1;
      if (req.known || req.complete) return;
      setTimeout(() => req.complete || req.socket.destroy(), 1000).unref(); // it has its answer. Cut at once, it could miss that
    });
    if (from !== here.address) reached = true;
    answer(req, res);
  });
  s.headersTimeout = 15_000;
  s.requestTimeout = 30_000;
  s.keepAliveTimeout = 5_000;
  s.maxHeadersCount = 64;
  s.timeout = WAIT;
  s.maxConnections = 2 * MOST; // nobody comes near it, see below
  s.on('clientError', (_e, socket) => socket.destroy());
  s.on('checkExpectation', (req) => req.socket.destroy()); // or it would be answered without being counted
  // Somebody from elsewhere, or with too many connections, is refused before the hub does any work for them.
  const inside = new net.BlockList(), [first, size] = here.network.split('/'), take = s.listeners('connection');
  inside.addSubnet(first, Number(size), 'ipv4');
  s.removeAllListeners('connection');
  s.on('connection', (socket) => {
    const from = socket.remoteAddress;
    if (!from || !inside.check(from, 'ipv4')) return socket.destroy();
    const known = isFamiliar(from);
    if (!S.rateLimit(`home:${from}`, known ? KNOWN_NEW : EACH_NEW, 60_000) || (!known && !S.rateLimit('home:*', MOST_NEW, 60_000))) return socket.destroy();
    // When it is full, the oldest one of a stranger makes room, so that nobody can keep the owner out by holding all of them.
    const theirs = [...sockets].filter((x) => x.remoteAddress === from);
    const full = theirs.length >= EACH ? theirs : sockets.size >= MOST ? [...sockets] : null;
    if (full) {
      const oldest = full.find((x) => !x.known);
      if (!oldest) return socket.destroy();
      sockets.delete(oldest);
      oldest.destroy();
    }
    sockets.add(socket.once('close', () => sockets.delete(socket)));
    for (const fn of take) fn.call(s, socket);
  });
  await new Promise((resolve, reject) => {
    s.on('error', (e) => {
      if (server === s) shut();
      reject(e);
    });
    s.listen(port, here.address, resolve);
  });
}

/** Open it, close it or move it, as the network is now. */
function follow() {
  if (busy) return;
  const all = saved?.on ? networks().filter((n) => n.network === saved.network && n.device === saved.device) : [];
  const here = all.find((n) => n.address === at?.address) ?? all[0];
  if (server && here && at.address === here.address && at.from === certNow().from && at.own === ownName()) return;
  shut();
  if (!here) return;
  listen(here).then(() => {
    problem = null;
    log.info('home_network', `Also listening on ${here.address}:${saved.port} for the home network, serving ${at?.origin}`);
  }, (e) => {
    if (problem !== (e.code ?? 'other')) log.warn('home_network_failed', `The address for the home network could not be opened (${e.message}). The hub goes on trying.`);
    problem = e.code ?? 'other';
  });
}

/** @param known says of a request whether a browser sent it that the owner trusts */
export function startHome(listener, known) {
  [answer, isKnown] = [listener, known];
  if (!possible) return;
  lookAtName();
  saved = read();
  if (saved?.on && !col.meta.get('owner')) { // whoever sets the hub up has not opened it
    saved = { ...saved, on: false };
    try {
      save(saved);
    } catch (error) {
      log.warn('home_network_not_saved', 'The address for the home network is closed, but that could not be written down.', { error });
    }
  }
  follow();
  setInterval(follow, LOOK).unref();
}

async function openIn(network, device, anew) {
  lookAtName();
  const here = networks().find((n) => n.network === network && n.device === device), name = ownName(), before = saved;
  if (!here) throw new HttpError(409, 'other_network', 'This computer is not in that network any more. Look at the page again.');
  const good = saved && !anew && saved.name === name && (name || covers(saved, here.address));
  busy = true;
  try {
    shut();
    saved = { ...(good ? saved : { ...newCertificates(here, name), port: saved?.port }), on: true, network, device };
    for (const port of new Set([saved.port, ...Array.from({ length: 9 }, (_, i) => cfg.port + 1 + i)].filter(Boolean))) {
      saved.port = port;
      try {
        await listen(here);
        break;
      } catch (e) {
        if (!['EADDRINUSE', 'EACCES'].includes(e.code)) throw e; // Windows keeps some ports for itself
      }
    }
    if (!server) throw new Error('every port that the hub tried is in use');
    save(saved);
    [problem, reached] = [null, false];
  } catch (e) {
    shut();
    saved = before;
    throw new HttpError(500, 'not_opened', `The address could not be opened: ${e.message}.`);
  } finally {
    busy = false;
    follow();
  }
}

/* ---------- the page ---------- */

function view() {
  return {
    possible, on: Boolean(saved?.on), works: Boolean(at), problem, reached, system: process.platform,
    networks: possible ? networks() : [], network: saved?.network ?? null, device: saved?.device ?? null,
    origin: at?.origin ?? null, plain: at?.plain ?? null,
    certificate: saved && { made: saved.made, until: saved.until, renamed: saved.name !== ownName() },
  };
}

/** It has happened, also if a full disk does not let it into the list of events. */
function note(write) {
  try {
    write();
  } catch (error) {
    log.warn('home_network_not_listed', 'The address for the home network was opened or closed. The list of events could not take that in.', { error });
  }
}

export function registerHome(route) {
  route('GET', '/api/home', { auth: 'session' }, view);
  route('POST', '/api/home/open', { auth: 'sudo', away: false }, async (ctx) => {
    if (!possible) throw new HttpError(409, 'not_possible', 'Only a hub that was started for this computer alone can do this.');
    if (busy) throw new HttpError(409, 'busy', 'It is being opened already.');
    await openIn(S.plain(ctx.body.network), S.plain(ctx.body.device), ctx.body.anew === true);
    note(() => audit('owner', 'home_opened', `${saved.network}, at ${at?.origin}`, ctx.ip));
    return view();
  });
  route('POST', '/api/home/close', { auth: 'session', emptyOk: true }, (ctx) => {
    if (busy) throw new HttpError(409, 'busy', 'It is being opened. Try again in a moment.');
    if (saved?.on) {
      ctx.res.setHeader('Connection', 'close');
      shut(ctx.req.socket); // the phone that asked still gets its answer
      saved = { ...saved, on: false };
      let gone = true;
      try {
        save(saved);
      } catch (error) {
        log.warn('home_network_not_saved', 'The address for the home network is closed, but that could not be written down.', { error });
        try {
          fs.rmSync(file, { force: true }); // a full disk still lets a file go. After a restart, opening makes a new certificate then
        } catch {
          gone = false;
        }
      }
      note(() => audit('owner', 'home_closed', '', ctx.ip));
      if (!gone) throw new HttpError(500, 'not_saved', 'It is closed now. But the hub could not write that down, so it opens again when the hub restarts. Look at the disk of its computer, then open it and close it once more.');
    }
    return view();
  });
  route('GET', '/api/home/certificate', { auth: 'session' }, (ctx) => {
    if (!saved) throw new HttpError(404, 'not_found');
    ctx.res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Length': saved.ca.length, 'Content-Disposition': `attachment; filename="enriched-gravity-${(saved.name ?? 'hub').replace('.local', '')}.crt"`, 'Cache-Control': 'no-store' });
    ctx.res.end(saved.ca);
  });
}
