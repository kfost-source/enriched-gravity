// SPDX-License-Identifier: AGPL-3.0-or-later
// Sends one message to an address that the owner entered. The hub stands inside the owner's network, so this must not
// become a way to reach other computers there: each address that a name leads to is checked, the connection goes to
// exactly those, no redirect is followed, and of the answer only its number is looked at.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { reachOf } from './address.js';
import { cfg } from './config.js';
import { HttpError } from './security.js';

const WAIT = 10_000; // for everything together

/**
 * Why a message did not go out. code: 'refused' (the server said no), 'unreached', 'blocked' (never allowed),
 * 'private' (in the home network, and nobody confirmed that), 'mixed' (there and on the internet), 'changed' (it leads to another computer than the owner
 * confirmed), 'plain' (not encrypted, on the internet), 'unanswered' (the server took it, and hung up or said nothing in time) or 'off'
 * (not wanted any more)
 */
export class NotSent extends Error {
  constructor(code, addresses = []) {
    super(code);
    Object.assign(this, { code, addresses });
  }
}

const refuse = (message) => {
  throw new HttpError(400, 'bad_address', message);
};
/** @param type 'ntfy' or 'webhook' @returns the address in one fixed form */
export function checkAddress(text, type) {
  let url = null;
  if (typeof text === 'string' && text.length <= 1000) {
    try {
      url = new URL(text.trim());
    } catch {
      /* said below */
    }
  }
  if (!url || !['https:', 'http:'].includes(url.protocol) || !url.hostname) refuse('Enter a full address that begins with https://');
  if (url.username || url.password) refuse('Leave the name and password out of the address. There is a field for a token.');
  if (url.hash) refuse('Leave out the part of the address that begins with #.');
  // Below 1024 are the standard ports of other services, such as mail.
  if (url.port && Number(url.port) < 1024 && !['80', '443'].includes(url.port)) refuse('This port belongs to another kind of service.');
  if (type === 'ntfy' && (url.pathname !== '/' || url.search)) refuse('Enter only the address of the ntfy server, without a topic.');
  return url.href;
}

const hostOf = (url) => url.hostname.replace(/^\[|\]$/g, '');
const portOf = (url) => Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
const lookUp = (host) => new Promise((resolve, reject) => dns.lookup(host, { all: true }, (e, list) => (e ? reject(e) : resolve(list))));

/** The addresses behind a URL, all of them allowed. @returns {{ list, isPrivate }} */
async function find(url) {
  const host = hostOf(url), family = net.isIP(host), own = new URL(cfg.origin);
  if (host.replace(/\.$/, '') === hostOf(own) && portOf(url) === portOf(own)) throw new NotSent('blocked');
  const list = family ? [{ address: host, family }] : await lookUp(host);
  if (!list.length) throw new NotSent('unreached');
  const mine = new Set(Object.values(os.networkInterfaces()).flat().map((x) => x.address));
  // Other programs on this computer may trust whoever calls from it, on every address that it has.
  const reaches = new Set(list.map(({ address }) => (mine.has(address) ? 'never' : reachOf(address))));
  if (reaches.has('never')) throw new NotSent('blocked');
  if (reaches.size > 1) throw new NotSent('mixed'); // a name on the internet that also points at a computer at home is a known trick
  return { list, isPrivate: reaches.has('private') };
}

function within(ms, promise, code = () => 'unreached') {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(new NotSent(code())), ms)))]).finally(() => clearTimeout(timer));
}
/** May a message go there? @param lan the addresses in the home network that the owner confirmed, or null */
function mayGo(url, { list, isPrivate }, lan) {
  const addresses = list.map((x) => x.address);
  if (isPrivate && !lan) throw new NotSent('private', addresses);
  if (lan && (!isPrivate || addresses.some((a) => !lan.includes(a)))) throw new NotSent('changed', addresses);
  if (!isPrivate && url.protocol !== 'https:') throw new NotSent('plain');
}
/** Before an address is saved. @param confirmed the addresses that the owner knows as their own @returns the addresses to keep as `lan`, or null */
export async function confirmAddress(href, confirmed) {
  const url = new URL(href);
  try {
    const found = await within(WAIT, find(url)), all = found.list.map((x) => x.address);
    const lan = found.isPrivate && all.every((x) => confirmed.includes(x)) ? all : null; // others are shown to the owner first
    mayGo(url, found, lan);
    return lan;
  } catch (e) {
    throw e instanceof NotSent ? e : new NotSent('unreached');
  }
}

/** @param to { href, lan, headers, still }: still() says if it may go out after all @param body an object. Resolves once the server has taken it, and throws NotSent otherwise */
export async function post({ href, lan, headers = {}, still = () => true }, body) {
  const url = new URL(href), data = Buffer.from(JSON.stringify(body)), start = performance.now();
  let req = null, sent = false;
  try {
    const found = await within(WAIT, find(url));
    mayGo(url, found, lan);
    if (!still()) throw new NotSent('off');
    // To the addresses that were just looked at, not to the result of another look-up.
    const lookup = (_host, options, done) => (options.all ? done(null, found.list) : done(null, found.list[0].address, found.list[0].family));
    const status = await within(Math.max(1000, WAIT - (performance.now() - start)), new Promise((resolve, reject) => {
      req = (url.protocol === 'https:' ? https : http).request(url, {
        method: 'POST', agent: false, lookup, rejectUnauthorized: true, maxHeaderSize: 16 * 1024,
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'User-Agent': 'Enriched-Gravity', ...headers },
      });
      req.on('error', reject);
      req.on('response', (res) => {
        res.on('error', () => {});
        resolve(res.statusCode);
      });
      req.on('close', () => reject(new NotSent(sent ? 'unanswered' : 'unreached'))); // changes nothing once there is an answer
      // Only once there is a connection: until then, the owner can still switch it off.
      req.on('socket', (socket) => socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
        if (!still()) return reject(new NotSent('off'));
        req.end(data, () => (sent = true));
      }));
    }), () => (sent ? 'unanswered' : 'unreached'));
    if (status === 504) throw new NotSent('unanswered'); // a proxy says that it got no answer in time
    if (status < 200 || status > 299) throw new NotSent('refused');
  } catch (e) {
    throw e instanceof NotSent ? e : new NotSent(sent ? 'unanswered' : 'unreached');
  } finally {
    req?.on('error', () => {});
    req?.destroy();
  }
}
