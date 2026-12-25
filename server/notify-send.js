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
import { uptime } from './clock.js';
import { cfg } from './config.js';
import { HttpError } from './security.js';

const WAIT = 10_000; // for everything together
const SOON = 2000; // an address is mostly found at once. After that, there are other ways
const REMEMBER = 24 * 3_600_000; // how long an address that was found can help out

/**
 * Why a message did not go out. code: 'refused' (the server said no), 'unreached', 'blocked' (never allowed),
 * 'private' (in the home network, and nobody confirmed that), 'mixed' (there and on the internet), 'changed' (it leads to another computer than the owner
 * confirmed), 'plain' (not encrypted, on the internet), 'login', 'sender' or 'recipient' (a mail server said no to that), 'login-later' (no to the sign-in for now), 'later' (it cannot take it at the moment), 'noway' (it offers no sign-in that the hub knows), 'unanswered' (the server took it, and hung up or said nothing in time) or 'off'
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

/* Node.js looks up only a few names at once, so names that get no answer hold up all others. Each name is therefore
 * looked up once at a time, however often it is asked for, and what is found late counts for the next try. A name that
 * has to wait is also asked from the name server directly, which waits for nobody, but does not know the names that only this
 * computer knows. If that does not help, the hub goes by what was found last. Wherever an address comes from, it is checked. */
const looking = new Map(); // name -> the look-up on its way
const found = new Map(); // name -> { list, up }, an address where a server answered
const late = new Map(); // the same, for what this computer said last. Whether a server is there shows when it is tried
const isFresh = (x) => !!x && uptime() - x.up < REMEMBER;
function remember(map, host, { list, up = uptime() }) {
  for (const [k, x] of map) if (!isFresh(x)) map.delete(k);
  if (list.length && !(map.get(host)?.up > up)) map.set(host, { list, up });
}
function lookUp(host) {
  if (!looking.has(host)) {
    const answer = new Promise((resolve, reject) => dns.lookup(host, { all: true }, (e, list) => {
      looking.delete(host);
      if (e) return reject(e);
      remember(late, host, { list });
      resolve({ list });
    }));
    answer.catch(() => {}); // whoever asked may have stopped waiting
    looking.set(host, answer);
  }
  return looking.get(host);
}
/** From the name server. Both kinds of address, or it could hide one that is not allowed. */
async function askDirectly(host) {
  const resolver = new dns.Resolver({ timeout: SOON, tries: 2 });
  const lists = await Promise.all([4, 6].map((family) => new Promise((resolve, reject) => resolver[`resolve${family}`](host, (e, list) => {
    if (e && e.code !== 'ENODATA') reject(e);
    else resolve((list || []).map((address) => ({ address, family })));
  }))));
  if (!lists.flat().length) throw new NotSent('unreached');
  return { list: lists.flat(), isDirect: true };
}
/** What `promise` gives, or { error }, or { error: null } if it takes too long. */
function soon(promise) {
  let timer;
  return Promise.race([promise.catch((error) => ({ error })), new Promise((resolve) => (timer = setTimeout(resolve, SOON, { error: null })))]).finally(() => clearTimeout(timer));
}

/** What the addresses lead to, if the hub may use them at all. @returns {{ list, isPrivate }} */
function check(list) {
  if (!list.length) throw new NotSent('unreached');
  const mine = new Set(Object.values(os.networkInterfaces()).flat().map((x) => x.address));
  // Other programs on this computer may trust whoever calls from it, on every address that it has.
  const reaches = new Set(list.map(({ address }) => (mine.has(address) ? 'never' : reachOf(address))));
  if (reaches.has('never')) throw new NotSent('blocked');
  if (reaches.size > 1) throw new NotSent('mixed'); // a name on the internet that also points at a computer at home is a known trick
  return { list, isPrivate: reaches.has('private') };
}

/**
 * The addresses behind a URL, all of them allowed.
 * @param allow is given { list, isPrivate }, and throws if a message may not go there
 * @param known may it be an address that was found earlier?
 * @returns {{ list, isPrivate }}
 */
async function find(url, allow, known) {
  const host = hostOf(url), family = net.isIP(host), own = new URL(cfg.origin);
  if (host.replace(/\.$/, '') === hostOf(own) && portOf(url) === portOf(own)) throw new NotSent('blocked');
  const take = (x) => {
    const there = check(x.list);
    allow(there);
    return { ...there, from: x };
  };
  if (family) return take({ list: [{ address: host, family }] });
  const asked = lookUp(host), first = await soon(asked);
  if (first.list) return take(first);
  const any = Promise.any([asked, askDirectly(host)]), second = await soon(any);
  let refused = null;
  if (second.list) {
    try {
      return take(second);
    } catch (e) {
      if (!second.isDirect) throw e;
      refused = e; // a name server can know less than this computer does, or something else
    }
  }
  const isGone = second.error?.errors?.every((e) => e.code === 'ENOTFOUND'); // both say that there is no such name
  // Then what was found last. One wrong answer, as from the Wi-Fi of a hotel, does not replace the address that worked: see post().
  if (known && !isGone) for (const x of [late.get(host), found.get(host)].filter(isFresh).sort((a, b) => b.up - a.up)) {
    try {
      return take(x);
    } catch (e) {
      refused = e;
    }
  }
  if (refused) {
    const { list } = await soon(asked); // this computer may only be slow
    if (list) return take({ list });
    throw refused;
  }
  return take(await any);
}

/** @param limit is given set(ms), which begins the wait anew */
function within(ms, promise, code = () => 'unreached', limit = {}) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    limit.set = (n) => {
      clearTimeout(timer);
      timer = setTimeout(() => reject(new NotSent(code())), n);
    };
    limit.set(ms);
  })]).finally(() => clearTimeout(timer));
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
    let lan = null;
    await within(WAIT, find(url, (there) => {
      const all = there.list.map((x) => x.address);
      lan = there.isPrivate && all.every((x) => confirmed.includes(x)) ? all : null; // others are shown to the owner first
      mayGo(url, there, lan);
    }, false));
    return lan;
  } catch (e) {
    throw e instanceof NotSent ? e : new NotSent('unreached');
  }
}

/**
 * Goes to a place on the internet or in the home network, once everything about it is checked, and stays there for `wait` ms at most, or `after` ms more once the message is sent.
 * @param o { url, lan, still, begins, wait, after }: still() says if it may go out after all, and begins() is called once there is a connection
 * @param talk is given { lookup, opened(x), ready(socket, event), answered(), sent() }. `lookup` leads to the addresses that were just looked at, not to
 *   the result of another look-up. It hands over what it opened, waits for ready() before it writes, and calls answered() once
 *   the server has said something, and sent() as soon as the message can have arrived
 */
export async function reach({ url, lan, still = () => true, begins = () => {}, wait = WAIT, after = 0 }, talk) {
  const start = performance.now(), host = hostOf(url);
  const limit = {};
  let line = null, isSent = false, hasAnswered = false, there = null;
  const how = () => (isSent ? 'unanswered' : 'unreached');
  try {
    there = await within(WAIT, find(url, (x) => mayGo(url, x, lan), true));
    if (!still()) throw new NotSent('off');
    await within(Math.max(1000, wait - (performance.now() - start)), talk({
      lookup: (_host, options, done) => (options.all ? done(null, there.list) : done(null, there.list[0].address, there.list[0].family)),
      opened: (x) => (line = x),
      ready: (socket, event) => new Promise((resolve, reject) => {
        socket.once('close', () => reject(new NotSent('unreached')));
        socket.once('error', reject);
        // Only once there is a connection: until then, the owner can still switch it off.
        socket.once(event, () => {
          if (!still()) return reject(new NotSent('off'));
          begins();
          return resolve();
        });
      }),
      answered: () => {
        hasAnswered = true;
        if (!net.isIP(host)) remember(found, host, there.from); // one that was found earlier keeps its time
      },
      sent: () => {
        isSent = true;
        if (after) limit.set(after);
      },
    }), how, limit);
  } catch (e) {
    const code = e instanceof NotSent ? e.code : how();
    // No server is there, so the next try may go to the address that worked.
    if (there && !hasAnswered && code !== 'off' && late.get(host)?.list === there.from.list) late.delete(host);
    throw e instanceof NotSent ? e : new NotSent(code);
  } finally {
    line?.on('error', () => {});
    line?.destroy();
  }
}

/** @param to { href, lan, headers, still, begins }, see reach() @param body an object. Resolves once the server has taken it, and throws NotSent otherwise */
export function post({ href, lan, headers = {}, still, begins }, body) {
  const url = new URL(href), data = Buffer.from(JSON.stringify(body));
  return reach({ url, lan, still, begins }, async ({ lookup, opened, ready, answered, sent }) => {
    const isSafe = url.protocol === 'https:';
    let isSent = false;
    const status = await new Promise((resolve, reject) => {
      const req = opened((isSafe ? https : http).request(url, {
        method: 'POST', agent: false, lookup, rejectUnauthorized: true, maxHeaderSize: 16 * 1024,
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'User-Agent': 'Enriched-Gravity', ...headers },
      }));
      req.on('error', reject);
      req.on('response', (res) => {
        res.on('error', () => {});
        resolve(res.statusCode);
      });
      req.on('close', () => reject(new NotSent(isSent ? 'unanswered' : 'unreached'))); // changes nothing once there is an answer
      req.on('socket', (socket) => ready(socket, isSafe ? 'secureConnect' : 'connect').then(() => req.end(data, () => {
        isSent = true;
        sent();
      })).catch(reject));
    });
    answered();
    if (status === 504) throw new NotSent('unanswered'); // a proxy says that it got no answer in time
    if (status < 200 || status > 299) throw new NotSent('refused');
  });
}
