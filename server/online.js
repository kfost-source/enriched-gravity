// SPDX-License-Identifier: AGPL-3.0-or-later
// "Going online": does the hub's own public address work? The hub asks for its own address the way
// a visitor would and says what is wrong. It only ever contacts the address it was started with,
// never one from a request, and it changes nothing: not the router, not the firewall, no account.
//
// This looks from inside the owner's network. Some routers do not lead back to a device behind
// them, and some answer inside what they block outside, so the page also asks the owner to look
// from a phone that is not on the home network.
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { addressProblem, explain } from './address.js';
import { cfg } from './config.js';
import { connectionLabel } from './agents.js';
import { col } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';

const WAIT = 8000; // for the look-up, and again for the answer
const pending = new Map(); // the secret of a running check -> what the hub saw when it arrived
let running = false;

/** Settles with `promise`, or fails as a connection does that nobody answers. */
function within(ms, promise) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const lookUp = (host) => new Promise((resolve, reject) => dns.lookup(host, { all: true }, (e, list) => (e ? reject(e) : resolve(list))));

/** One request to `url` at one address, certificate checked, no redirect followed. Resolves to { status, text, daysLeft }. */
async function ask(url, at) {
  // Connect to the address that was just looked at, not to the result of another look-up.
  const lookup = (_host, options, done) => (options.all ? done(null, [at]) : done(null, at.address, at.family));
  const req = https.get(url, { agent: false, lookup, rejectUnauthorized: true, headers: { Accept: 'application/json' } });
  try {
    return await within(WAIT, new Promise((resolve, reject) => {
      req.on('error', reject);
      req.on('close', () => reject(new Error('closed without an answer'))); // changes nothing once there is one
      req.on('response', (res) => {
        const until = Date.parse(res.socket.getPeerCertificate()?.valid_to);
        const daysLeft = Number.isFinite(until) ? Math.floor((until - Date.now()) / 86_400_000) : null;
        let text = '';
        const done = () => resolve({ status: res.statusCode, text, daysLeft });
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
          if (text.length > 1000) done(); // the hub's own answer is far shorter
        });
        res.on('end', done);
        res.on('error', reject);
      });
    }));
  } finally {
    req.destroy();
  }
}

/** What stands at one of the addresses: { here, status, daysLeft } or { error: { id, code } } */
async function visit(at, secret) {
  try {
    const { status, text, daysLeft } = await ask(`${cfg.origin}/api/online/here/${secret}`, at);
    let here = false;
    try {
      here = status === 200 && !!pending.get(secret) && JSON.parse(text).here === secret;
    } catch {
      /* not the hub's answer */
    }
    return { at, here, status, daysLeft };
  } catch (e) {
    return { at, error: explain(e) };
  }
}

/** Every step up to the first that fails: [{ id, state: 'ok' | 'warn' | 'bad', code? }] */
async function check() {
  const steps = [];
  const add = (id, state, code, extra) => steps.push({ id, state, ...(code ? { code } : {}), ...extra });
  const problem = addressProblem(cfg.origin);
  if (problem === 'this-computer' || problem === 'private') {
    add('address', 'bad', problem);
    return steps;
  }
  add('address', problem ? 'warn' : 'ok', problem);

  const host = new URL(cfg.origin).hostname.replace(/^\[|\]$/g, '');
  let addresses;
  try {
    addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : (await within(WAIT, lookUp(host))).slice(0, 6);
  } catch (e) {
    add('name', 'bad', e.code === 'ENOTFOUND' ? 'not_found' : 'failed');
    return steps;
  }
  const local = addresses.some((a) => addressProblem(`https://${a.family === 6 ? `[${a.address.split('%')[0]}]` : a.address}`));
  add('name', local ? 'warn' : 'ok', local ? 'private' : null, { found: addresses.map((a) => a.address) });

  const secret = S.rid(24);
  pending.set(secret, null);
  try {
    // A name can lead to several addresses, and visitors may use any of them.
    const visits = await Promise.all(addresses.map((a) => visit(a, secret)));
    const best = visits.find((v) => v.here) || visits.find((v) => !v.error);
    if (!best) {
      // The error that says most: nothing coming back at all says least.
      const rank = ({ code }) => (code === 'unreachable' ? 2 : code === 'timeout' ? 1 : 0);
      const { id, code } = visits.map((v) => v.error).sort((a, b) => rank(a) - rank(b))[0];
      if (id === 'certificate') add('reach', 'ok');
      add(id, 'bad', code);
      return steps;
    }
    // A hub without IPv6 cannot judge an IPv6 address, so "no way there" is left out.
    const dead = visits.filter((v) => best.here && !v.here && v.error?.code !== 'unreachable').map((v) => v.at.address);
    add('reach', dead.length ? 'warn' : 'ok', dead.length ? 'some' : null, dead.length ? { dead } : {});
    const soon = best.daysLeft !== null && best.daysLeft < 14;
    add('certificate', soon ? 'warn' : 'ok', soon ? 'soon' : null, { daysLeft: best.daysLeft });
    if (!best.here) {
      const { status } = best;
      add('hub', 'bad', status === 421 ? 'host' : [502, 503, 504].includes(status) ? 'gateway' : status >= 300 && status < 400 ? 'redirect' : 'other', { status });
      return steps;
    }
    add('hub', 'ok');
    // Without this every visitor looks like the same one, or can claim to be somebody else.
    // The hub serves HTTPS itself only with a certificate of its own. Otherwise something is in front.
    const { forwarded } = pending.get(secret);
    const code = forwarded && !cfg.trustProxy ? 'hidden' : !forwarded && cfg.trustProxy ? 'claimed' : !forwarded && !cfg.tlsCert ? 'silent' : null;
    add('visitors', code ? 'bad' : 'ok', code);
  } finally {
    pending.delete(secret);
  }
  return steps;
}

export function registerOnline(route) {
  // Where a check arrives. It answers only the secret of a check that is running right now.
  route('GET', '/api/online/here/:secret', { auth: 'open' }, (ctx) => {
    if (!pending.has(ctx.params.secret)) throw new HttpError(404, 'not_found');
    pending.set(ctx.params.secret, { forwarded: ctx.req.headers['x-forwarded-for'] !== undefined });
    return { here: ctx.params.secret };
  });

  route('GET', '/api/online', { auth: 'session' }, () => ({
    origin: cfg.origin,
    address: addressProblem(cfg.origin),
    port: cfg.port,
    control: col.tokens.all().filter((t) => t.scopes.includes('control')).map(connectionLabel),
  }));

  route('POST', '/api/online/check', { auth: 'session', emptyOk: true }, async () => {
    if (running) throw new HttpError(409, 'busy', 'A check is already running.');
    if (!S.rateLimit('online-check', 10, 10 * 60_000)) throw new HttpError(429, 'rate_limited', 'At most 10 checks in 10 minutes. Wait a little.');
    running = true;
    try {
      return { steps: await check() };
    } finally {
      running = false;
    }
  });
}
