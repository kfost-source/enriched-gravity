// SPDX-License-Identifier: AGPL-3.0-or-later
// Single-owner authentication: one account, mandatory TOTP, an explicit list of
// trusted devices, server-side sessions bound to the device they started on.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';
import { log } from './log.js';
import { col, audit, auditPage, auditTail, dispensable, isWho, onceSaved, transaction } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { closeEndedStreams } from './telemetry.js';
import { LONG_WAIT, WAIT, homeOrigin } from './home-network.js';
import { dateOf, lived } from './lived.js';

const now = S.now; // for dates to show. Whatever expires goes by lived()
const PENDING_MS = 15 * 60_000;
const tokenFile = path.join(cfg.dataDir, 'setup-token.txt');
let setupToken = null;
let pendingSetup = null;
let pendingApp = null; // a new authenticator that has not shown a code yet: { id, session, secret, exp }. `done`: the code it showed. Asked once more, because the answer got lost, it is answered again

const owner = () => col.meta.get('owner');
const ua = (ctx) => S.cleanText(String(ctx.req.headers['user-agent'] || ''), 200, 'unknown');
const totpSecret = (o) => S.b32decode(S.unseal(o.totp, 'totp'));

// Setup tokens are typed or pasted by a person: no look-alike characters (0/O, 1/I/L),
// case and dashes ignored. 20 characters from 31 symbols is about 99 bits.
const SETUP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newSetupToken = () => Array.from({ length: 20 }, () => SETUP_ALPHABET[crypto.randomInt(SETUP_ALPHABET.length)]).join('');
const showSetupToken = (t) => t.match(/.{5}/g).join('-');
const normSetupToken = (v) => S.plain(v).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 64);

/** First run: the instance can only be claimed by whoever can read the server's console or data directory. */
export function initSetup() {
  if (owner()) {
    fs.rmSync(tokenFile, { force: true });
    return;
  }
  // Keep an unclaimed token across restarts, so the one the owner has in hand stays valid.
  let saved = '';
  try {
    saved = normSetupToken(fs.readFileSync(tokenFile, 'utf8'));
  } catch {
    /* no token yet */
  }
  setupToken = saved.length === 20 && [...saved].every((c) => SETUP_ALPHABET.includes(c)) ? saved : newSetupToken();
  fs.writeFileSync(tokenFile, showSetupToken(setupToken) + '\n', { mode: 0o600 });
  // The token is a secret until somebody uses it. Collected logs are kept, so there it is left out.
  if (log.json) return log.info('setup', `Open ${cfg.origin} and create the owner account. The setup token is in ${tokenFile}`);
  console.log(
    `\n  ┌─ First-run setup ──────────────────────────────────────────────\n` +
      `  │ Open ${cfg.origin} and create the owner account.\n` +
      `  │ Setup token: ${showSetupToken(setupToken)}\n` +
      `  │ (also saved to ${tokenFile})\n` +
      `  └────────────────────────────────────────────────────────────────\n`,
  );
}

function guessDeviceName(ctx) {
  const u = ua(ctx);
  const browser = /Firefox/.test(u) ? 'Firefox' : /Edg\//.test(u) ? 'Edge' : /Chrome/.test(u) ? 'Chrome' : /Safari/.test(u) ? 'Safari' : 'Browser';
  const os = /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iOS' : /Windows/.test(u) ? 'Windows' : /Mac OS/.test(u) ? 'macOS' : /Linux/.test(u) ? 'Linux' : 'device';
  return `${browser} on ${os}`;
}

function approvalCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const b = crypto.randomBytes(6);
  let s = '';
  for (let i = 0; i < 6; i++) s += A[b[i] % A.length] + (i === 2 ? '-' : '');
  return s;
}

function deviceFromCookie(ctx) {
  const raw = ctx.cookies[ctx.at.cookie.device];
  if (!raw) return null;
  const h = S.sha256(raw);
  return col.devices.find((d) => d.tokenHash === h || d.lastHash === h) || null;
}

/**
 * Issue (or rotate) the long-lived device token, or go on with the one it has. Only its hash is stored. Nobody knows yet
 * whether the answer with a new one arrives. So until the browser has used it, the one it just sent still says which
 * browser this is (lastHash). It opens nothing: a session needs the new one.
 */
function bindDevice(ctx, device, raw = S.rid(32)) {
  const sent = device.tokenHash && ctx.cookies[ctx.at.cookie.device], tokenHash = S.sha256(raw);
  const lastHash = sent && sent !== raw ? S.sha256(sent) : null;
  const bound = { ...device, tokenHash, lastHash, lastSeen: now(), ip: ctx.ip, ua: ua(ctx) };
  transaction(() => {
    col.devices.put(bound.id, bound);
    killSessions((s) => s.deviceId === bound.id); // one device has one sign-in
  });
  S.setCookie(ctx.res, ctx.at.cookie.device, raw, 400 * 86_400);
  return bound;
}

function newDevice(ctx, name, status) {
  return bindDevice(ctx, {
    id: S.rid(9),
    name: S.cleanText(name, 60, guessDeviceName(ctx)),
    status,
    created: now(),
    approvalCode: status === 'pending' ? approvalCode() : null,
    expires: status === 'pending' ? lived() + PENDING_MS : null,
  });
}

/** All or none, including cookies: a browser must not be handed a token that was never saved. */
function allOrNone(ctx, fn) {
  try {
    return transaction(fn);
  } catch (e) {
    ctx.res.removeHeader('Set-Cookie');
    throw e;
  }
}

function createSession(ctx, device) {
  const raw = S.rid(32);
  const s = {
    id: S.rid(6),
    hash: S.sha256(raw),
    deviceId: device.id,
    csrf: S.rid(24),
    created: lived(),
    lastSeen: lived(),
    saved: lived(),
    sudoUntil: lived() + cfg.sudoMs,
    ip: ctx.ip,
  };
  col.sessions.put(s.hash, s);
  S.setCookie(ctx.res, ctx.at.cookie.session, raw, cfg.sessionMaxMs / 1000);
  ctx.session = s;
  ctx.device = device;
  return s;
}

/** Whether a browser that the owner trusts asks. The cookie alone opens nothing. */
export const isKnown = (ctx) => deviceFromCookie(ctx)?.status === 'trusted';

/**
 * Whose allowance a request counts against. Many can share one address: agents and controllers at
 * home, or everybody behind a proxy. None of them may use up what the owner needs to switch
 * something off, or what a controller needs to receive it. Only a secret cookie earns the owner's
 * own; anything else counts for its address. Null: not counted here.
 */
export function allowanceOf(ctx) {
  // Pages elsewhere on this host or domain can make the browser send the cookies, too. Those are refused, and not at the owner's expense.
  const site = ctx.req.headers['sec-fetch-site'];
  const own = !site || site === 'same-origin' || site === 'none';
  const s = own && ctx.cookies[ctx.at.cookie.session] && col.sessions.get(S.sha256(ctx.cookies[ctx.at.cookie.session]));
  if (s) return `session:${s.id}`;
  const d = own && deviceFromCookie(ctx);
  if (d && d.status === 'trusted') return `device:${d.id}`;
  const path = ctx.url.pathname;
  // A controller is limited once its signature is checked. Refusing a wrong one, or saying that the
  // hub is well, costs about as much as sending a file of the app, which is not limited either.
  if (path === '/api/node/v1/sync' || path === '/api/health') return null;
  if (path.startsWith('/api/in/')) return `ip:links:${ctx.ip}`; // a device gone wild must not use up what its owner needs to sign in
  return `ip:${/^\/(mcp|oauth|\.well-known)(\/|$)/.test(path) ? 'agents' : ''}:${ctx.ip}`;
}

/** Used in the future? Then the hub has lost track of the time, and nobody knows how old it is. A minute can be missing after a crash. */
const ahead = (s, t) => s.lastSeen > t + 2 * 60_000;

/** Attach ctx.session / ctx.device when the request carries a live session from its own trusted device. */
/** `passive`: the page refreshing itself. It must be signed in, but it does not keep the sign-in alive. */
export function loadSession(ctx, passive = false) {
  const raw = ctx.cookies[ctx.at.cookie.session];
  if (!raw) return;
  const s = col.sessions.get(S.sha256(raw));
  if (!s) return;
  const t = lived();
  const device = col.devices.get(s.deviceId);
  const devRaw = ctx.cookies[ctx.at.cookie.device];
  const alive =
    !ahead(s, t) &&
    t - s.lastSeen < cfg.sessionIdleMs &&
    t - s.created < cfg.sessionMaxMs &&
    device?.status === 'trusted' &&
    devRaw &&
    S.sha256(devRaw) === device.tokenHash;
  if (!alive) {
    killSessions((x) => x === s);
    return;
  }
  if (!passive) s.lastSeen = t;
  const arrived = !!device.lastHash; // the new token did, so the one before is worth nothing any more
  if (arrived) device.lastHash = null;
  if (arrived || (!passive && t - s.saved > 60_000)) {
    if (!passive) {
      s.saved = t;
      s.ip = ctx.ip;
      device.lastSeen = now();
      device.ip = ctx.ip;
    }
    try {
      // Not waiting for the disk: this comes before the request itself, which may be the emergency stop.
      dispensable(() => {
        col.sessions.put(s.hash, s);
        col.devices.put(device.id, device);
      });
    } catch (e) {
      // On a full disk the owner must still be able to press the emergency stop.
      log.warn('save_failed', `Could not save when a sign-in was last used: ${e.message}`);
    }
  }
  ctx.session = s;
  ctx.device = device;
}

/** The only way sessions end, so that their live views always end with them. */
function killSessions(pred) {
  for (const s of col.sessions.all()) if (pred(s)) col.sessions.del(s.hash);
  onceSaved(closeEndedStreams);
}

setInterval(() => {
  const t = lived();
  for (const d of col.devices.all()) if (d.status === 'pending' && d.expires < t) col.devices.del(d.id);
  killSessions((s) => ahead(s, t) || t - s.lastSeen > cfg.sessionIdleMs || t - s.created > cfg.sessionMaxMs);
  if (pendingSetup && pendingSetup.exp < t) pendingSetup = null;
  if (pendingApp && pendingApp.exp < t) pendingApp = null;
}, 60_000).unref();

function verifyTotp(o, code, at) {
  code = S.plain(code);
  if (!/^\d{6}$/.test(code)) return false;
  const k = S.totpVerify(totpSecret(o), code, o.totpLast || 0, at);
  if (k === null) return false;
  col.meta.update('owner', { totpLast: k });
  return true;
}

/** What an authenticator app needs to know. It leaves the hub only here, before the secret counts. */
function enrolment(username, secret) {
  const b32 = S.b32encode(secret), label = encodeURIComponent(`Enriched Gravity:${username}`);
  return { totpSecret: b32, otpauth: `otpauth://totp/${label}?secret=${b32}&issuer=Enriched%20Gravity&algorithm=SHA1&digits=6&period=30` };
}

function str(v, max = 300) {
  if (typeof v !== 'string' || v.length > max) throw new HttpError(400, 'bad_request');
  return v;
}

/** For actions where a fresh code is not enough. The code proves the phone, this proves the person. */
export async function confirmPassword(ctx, given) {
  if (typeof given !== 'string' || !given || given.length > 256) throw new HttpError(400, 'bad_password', 'Enter your current password.');
  if (!S.rateLimit(`password:${ctx.session.id}`, 10, 15 * 60_000)) throw new HttpError(429, 'rate_limited', 'Too many attempts. Wait 15 minutes.');
  const checked = owner().pwHash;
  if (!(await S.verifyPassword(given, checked)) || owner().pwHash !== checked) { // it may have been changed meanwhile
    audit('owner', 'password_check_failed', '', ctx.ip);
    throw new HttpError(400, 'bad_password', 'Current password is not correct.');
  }
  // That took a moment. The sign-in may have ended meanwhile.
  if (!col.sessions.get(ctx.session.hash)) throw new HttpError(401, 'unauthenticated');
}

const recoveryIndex = (o, code) => o.recovery.indexOf(S.sha256(S.normalizeRecovery(code)));

/**
 * Why this attempt to sign in has to wait, or null. Strangers must not be able to use up what the owner needs: a trusted
 * browser has its own allowance, and only attempts with nothing to show for themselves share the one for everybody.
 */
function signInRefusal(ctx, o, code) {
  const known = deviceFromCookie(ctx), place = S.placeOf(ctx.ip);
  const wait = 'Too many sign-in attempts. Wait 15 minutes.';
  if (known?.status === 'trusted') return S.rateLimit(`login-device:${known.id}`, 10, 15 * 60_000) ? null : wait;
  // Nobody guesses a recovery code. A limit for each keeps whoever found one from guessing the password with it.
  const found = o.recovery[recoveryIndex(o, code)];
  if (found) return S.rateLimit(`login-recovery:${found}`, 10, 3_600_000) ? null : 'Too many sign-in attempts with this recovery code. Wait an hour, or use another one.';
  if (!S.rateLimit(`login:${place}`, 10, 15 * 60_000)) return wait;
  // Where the owner is signed in right now, the limit for that place is enough.
  if (col.sessions.find((s) => S.placeOf(s.ip) === place)) return null;
  // Strangers in the home network cannot use up what the hub's own address has.
  return S.rateLimit(ctx.req.home ? 'login:home' : 'login:*', 120, 3_600_000) ? null
    : 'Too many sign-in attempts from many places. Wait an hour, sign in on a browser that is already approved, use a recovery code, or try again on the network where you are signed in on another device.';
}

/** Each check of a password needs 128 MB for a moment. Strangers in the home network stand in one line, or they could fill a small computer. */
let line = Promise.resolve();
function inLine(ctx, check) {
  ctx.req.socket.setTimeout(LONG_WAIT); // with many in front, it takes longer than a stranger may be silent
  const turn = () => !ctx.res.destroyed && check(); // whoever has hung up is passed over
  line = line.then(turn, turn);
  return line.finally(() => ctx.req.socket.setTimeout(WAIT));
}

export function registerAuth(route) {
  route('GET', '/api/state', { auth: 'public', shows: true }, (ctx) => {
    if (!owner()) return { setupRequired: true, authenticated: false, shell: ctx.shell };
    if (!ctx.session) {
      const d = deviceFromCookie(ctx);
      return {
        setupRequired: false,
        authenticated: false,
        shell: ctx.shell,
        pendingDevice: d?.status === 'pending' && d.expires > lived() ? { approvalCode: d.approvalCode, name: d.name } : null,
      };
    }
    return {
      setupRequired: false,
      authenticated: true,
      csrf: ctx.session.csrf,
      username: owner().username,
      device: { id: ctx.device.id, name: ctx.device.name },
      sudo: ctx.session.sudoUntil > lived(),
      stepUpMinutes: cfg.sudoMs / 60_000,
      origin: cfg.origin,
      home: homeOrigin(),
      secure: ctx.at.secure,
      version: cfg.version,
      // For the copy of the last readings on the device: which sign-in it belongs to, and when that ends.
      signIn: ctx.session.id,
      lastUse: dateOf(ctx.session.lastSeen),
      idleMs: cfg.sessionIdleMs,
      endsAt: dateOf(ctx.session.created + cfg.sessionMaxMs),
      shell: ctx.shell,
    };
  });

  /* ----- first-run setup (closed for good once an owner exists) ----- */

  const checkSetup = (ctx) => {
    if (owner()) throw new HttpError(403, 'setup_closed', 'This instance already has an owner.');
    if (!S.rateLimit(`setup:${S.placeOf(ctx.ip)}`, 12, 15 * 60_000)) throw new HttpError(429, 'rate_limited', 'Too many attempts. Wait 15 minutes.');
    if (!setupToken || !S.safeEqual(normSetupToken(ctx.body.setupToken), setupToken)) {
      throw new HttpError(403, 'bad_setup_token', 'That setup token is not correct. Copy all of it from the window where you started the hub, or from setup-token.txt in its data folder (capitals and dashes do not matter).');
    }
  };

  route('POST', '/api/setup/begin', { auth: 'public', away: false }, async (ctx) => {
    checkSetup(ctx);
    const username = str(ctx.body.username, 40).trim();
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) throw new HttpError(400, 'bad_username', 'Username: 3–40 letters, digits, dot, dash or underscore.');
    const problem = S.passwordProblem(ctx.body.password, username);
    if (problem) throw new HttpError(400, 'weak_password', problem);
    const secret = crypto.randomBytes(20);
    pendingSetup = { username, pwHash: await S.hashPassword(ctx.body.password), secret, exp: lived() + PENDING_MS };
    return enrolment(username, secret);
  });

  route('POST', '/api/setup/complete', { auth: 'public', away: false }, (ctx) => {
    checkSetup(ctx);
    if (!pendingSetup || pendingSetup.exp < lived()) throw new HttpError(409, 'setup_expired', 'Setup timed out. Start again.');
    const code = S.plain(ctx.body.code);
    const k = /^\d{6}$/.test(code) ? S.totpVerify(pendingSetup.secret, code, 0) : null;
    if (k === null) throw new HttpError(400, 'bad_code', 'That code did not match. Check the clock on your phone and try the next code.');
    const codes = Array.from({ length: 10 }, S.recoveryCode);
    allOrNone(ctx, () => {
      col.meta.put('owner', {
        username: pendingSetup.username,
        pwHash: pendingSetup.pwHash,
        totp: S.seal(S.b32encode(pendingSetup.secret), 'totp'),
        totpLast: k,
        recovery: codes.map((c) => S.sha256(S.normalizeRecovery(c))),
        created: now(),
      });
      const device = newDevice(ctx, ctx.body.deviceName, 'trusted');
      createSession(ctx, device);
      audit('owner', 'setup_complete', `owner account created; first trusted device "${device.name}"`, ctx.ip);
    });
    pendingSetup = null;
    setupToken = null;
    try {
      fs.rmSync(tokenFile, { force: true });
    } catch {
      /* the token is already useless, and the file is removed at the next start */
    }
    return { recoveryCodes: codes };
  });

  /* ----- sign in ----- */

  route('POST', '/api/auth/login', { auth: 'public' }, async (ctx) => {
    const o = owner();
    if (!o) throw new HttpError(409, 'setup_required');
    const username = str(ctx.body.username, 80);
    const password = str(ctx.body.password, 256);
    const code = str(ctx.body.code, 40).trim(), came = now(); // the code may be over when its turn comes
    const refusal = signInRefusal(ctx, o, code);
    if (refusal) {
      // One entry per address, and a few per hour in all, say what is going on. A flood adds no more.
      if (S.rateLimit(`login-note:${S.placeOf(ctx.ip)}`, 1, 15 * 60_000) && S.rateLimit(ctx.req.home ? 'login-note:home' : 'login-note:*', 20, 3_600_000)) {
        audit('anonymous', 'login_throttled', 'further attempts are not listed one by one', ctx.ip);
      }
      throw new HttpError(429, 'rate_limited', refusal);
    }

    // Always spend the scrypt work, whatever the username, so timing reveals nothing.
    const checked = o.pwHash, check = () => S.verifyPassword(password, checked);
    const pwOk = (await (ctx.req.home && !isKnown(ctx) ? inLine(ctx, check) : check())) && o.pwHash === checked; // it may have been changed meanwhile
    // Nobody is there to get the answer any more. So no recovery code is used up, and no device is let in.
    if (ctx.res.destroyed) throw new HttpError(401, 'gone');
    const userOk = S.safeEqual(username.trim().toLowerCase(), o.username.toLowerCase());
    // A code is used up only together with what it was used for.
    const out = pwOk && userOk && allOrNone(ctx, () => finishLogin(ctx, o, code, came));
    if (!out) {
      audit('anonymous', 'login_failed', '', ctx.ip);
      throw new HttpError(401, 'invalid_credentials', 'Username, password or code is not correct.');
    }
    if (out.status === 'too_many') throw new HttpError(429, 'too_many_pending', 'Too many devices are waiting for approval.');
    return out;
  });

  /** The password was right. Null: the code is not. Inside a transaction. */
  function finishLogin(ctx, o, code, came) {
    let method = null;
    if (/^\d{6}$/.test(code)) {
      if (verifyTotp(o, code, came)) method = 'totp';
    } else {
      const i = recoveryIndex(o, code);
      if (i >= 0) {
        col.meta.update('owner', { recovery: o.recovery.toSpliced(i, 1) });
        method = 'recovery';
      }
    }
    if (!method) return null;

    let device = deviceFromCookie(ctx);
    if (device?.status === 'revoked') device = null;
    if (device?.status === 'pending' && device.expires < lived()) {
      col.devices.del(device.id);
      device = null;
    }

    if (device?.status === 'trusted') {
      device = bindDevice(ctx, { ...device, preauthUntil: null });
    } else if (method === 'recovery') {
      // A single-use recovery code is the owner's break-glass: it also enrols this device.
      if (device) {
        device = bindDevice(ctx, { ...device, status: 'trusted', approvalCode: null, expires: null, preauthUntil: null });
      } else device = newDevice(ctx, ctx.body.deviceName, 'trusted');
      audit('owner', 'device_trusted', `"${device.name}" enrolled with a recovery code`, ctx.ip);
    } else {
      if (!device) {
        // Not thrown here: the authenticator code was right, so it stays used up.
        if (col.devices.all().filter((d) => d.status === 'pending').length >= 5) return { status: 'too_many' };
        device = newDevice(ctx, ctx.body.deviceName, 'pending');
        audit('owner', 'device_pending', `"${device.name}" is waiting for approval`, ctx.ip);
      }
      // This device has now proved password + authenticator. Once the owner approves
      // it, it may finish signing in without typing them again (see /api/auth/continue).
      col.devices.update(device.id, { preauthUntil: device.expires });
      return { status: 'device_pending', approvalCode: device.approvalCode, name: device.name };
    }

    createSession(ctx, device);
    audit('owner', 'login', `signed in on "${device.name}" (${method})`, ctx.ip);
    return { status: 'ok', method, recoveryLeft: o.recovery.length };
  }

  route('POST', '/api/auth/continue', { auth: 'public', emptyOk: true }, (ctx) => {
    let d = deviceFromCookie(ctx);
    if (!d || d.status !== 'trusted' || !(d.preauthUntil > lived())) throw new HttpError(401, 'unauthenticated');
    allOrNone(ctx, () => {
      // The same token: if this answer gets lost, the browser is still the one that was approved.
      d = bindDevice(ctx, { ...d, preauthUntil: null }, ctx.cookies[ctx.at.cookie.device]);
      createSession(ctx, d);
      audit('owner', 'login', `signed in on newly approved "${d.name}"`, ctx.ip);
    });
    return { status: 'ok' };
  });

  route('POST', '/api/auth/logout', { auth: 'session', emptyOk: true }, (ctx) => {
    killSessions((s) => s.hash === ctx.session.hash);
    S.clearCookie(ctx.res, ctx.at.cookie.session);
    audit('owner', 'logout', `"${ctx.device.name}"`, ctx.ip);
    return { ok: true };
  });

  route('POST', '/api/auth/stepup', { auth: 'session' }, (ctx) => {
    if (!col.sessions.get(ctx.session.hash)) throw new HttpError(401, 'unauthenticated');
    if (!S.rateLimit(`stepup:${ctx.session.id}`, 10, 15 * 60_000)) throw new HttpError(429, 'rate_limited', 'Too many attempts. Wait 15 minutes.');
    if (!verifyTotp(owner(), ctx.body.code)) {
      audit('owner', 'stepup_failed', '', ctx.ip);
      throw new HttpError(400, 'bad_code', 'That code did not match. Each code works once, so wait for the next one.');
    }
    col.sessions.update(ctx.session.hash, { sudoUntil: lived() + cfg.sudoMs });
    return { ok: true };
  });

  route('POST', '/api/auth/password', { auth: 'sudo' }, async (ctx) => {
    const o = owner();
    await confirmPassword(ctx, ctx.body.current);
    const problem = S.passwordProblem(ctx.body.next, o.username);
    if (problem) throw new HttpError(400, 'weak_password', problem);
    const checked = owner().pwHash;
    const pwHash = await S.hashPassword(ctx.body.next);
    if (owner().pwHash !== checked) throw new HttpError(409, 'password_changed', 'The password was just changed. Try again.');
    if (!col.sessions.get(ctx.session.hash)) throw new HttpError(401, 'unauthenticated'); // it may have been ended meanwhile
    transaction(() => {
      col.meta.update('owner', { pwHash });
      killSessions((s) => s.hash !== ctx.session.hash);
      audit('owner', 'password_changed', 'all other sessions signed out', ctx.ip);
    });
    return { ok: true };
  });

  route('POST', '/api/auth/recovery-codes', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const codes = Array.from({ length: 10 }, S.recoveryCode);
    transaction(() => {
      col.meta.update('owner', { recovery: codes.map((c) => S.sha256(S.normalizeRecovery(c))) });
      audit('owner', 'recovery_codes_regenerated', '', ctx.ip);
    });
    return { recoveryCodes: codes };
  });

  /**
   * The new one counts, but the answer may have been lost, and with it the recovery codes. The same code brings other ones, as long
   * as nobody has used or renewed them since. Nothing else is done a second time.
   */
  function askedAgain(p, code, ctx) {
    if (p.exp < lived() || S.sha256(code) !== p.done || owner().recovery.join() !== p.recovery) {
      throw new HttpError(409, 'counts_already', 'The new authenticator counts already. Keep it in the app. If you have not saved its recovery codes, close this and make new ones here.');
    }
    const codes = Array.from({ length: 10 }, S.recoveryCode), recovery = codes.map((c) => S.sha256(S.normalizeRecovery(c)));
    transaction(() => {
      col.meta.update('owner', { recovery });
      audit('owner', 'recovery_codes_regenerated', 'the answer with the ones before was lost', ctx.ip);
    });
    p.recovery = recovery.join();
    return codes;
  }

  // A new authenticator: whoever asks proves the password, and the old one or a recovery code. Being signed in is not enough,
  // or a browser left open would be. Until the new one has shown a code, nothing changes.
  route('POST', '/api/auth/authenticator/begin', { auth: 'session' }, async (ctx) => {
    const code = str(ctx.body.code, 40).trim(), came = now();
    await confirmPassword(ctx, ctx.body.password);
    if (!S.rateLimit(`stepup:${ctx.session.id}`, 10, 15 * 60_000)) throw new HttpError(429, 'rate_limited', 'Too many attempts. Wait 15 minutes.');
    if (!col.sessions.get(ctx.session.hash)) throw new HttpError(401, 'unauthenticated'); // it may have been ended meanwhile
    const proof = transaction(() => {
      const o = owner(), i = recoveryIndex(o, code);
      if (i >= 0) col.meta.update('owner', { recovery: o.recovery.toSpliced(i, 1) });
      else if (!verifyTotp(o, code, came)) return audit('owner', 'stepup_failed', '', ctx.ip);
      audit('owner', 'authenticator_begun', i >= 0 ? 'with a recovery code' : 'with a code from the present one', ctx.ip);
      // As after signing in with a recovery code: whoever just used up the last one can still make new ones if this stops halfway.
      col.sessions.update(ctx.session.hash, { sudoUntil: lived() + cfg.sudoMs });
      return true;
    });
    if (!proof) throw new HttpError(400, 'bad_code', 'That code did not match. Each code works once, so wait for the next one, or use a recovery code.');
    pendingApp = { id: S.rid(9), session: ctx.session.hash, secret: crypto.randomBytes(20), exp: lived() + PENDING_MS };
    return { id: pendingApp.id, ...enrolment(owner().username, pendingApp.secret), recoveryLeft: owner().recovery.length };
  });

  route('POST', '/api/auth/authenticator/complete', { auth: 'session' }, (ctx) => {
    const p = pendingApp;
    // After a restart, for example, the hub can't tell whether this one was finished. Whoever is told that the old one counts may delete the new one.
    if (!p || p.id !== ctx.body.id || p.session !== ctx.session.hash) throw new HttpError(409, 'unknown', 'The hub no longer knows this step. Keep both entries in the app for now. If the Security log says “Authenticator replaced”, the new one counts, otherwise the present one.');
    const code = S.plain(ctx.body.code);
    if (p.done) return { recoveryCodes: askedAgain(p, code, ctx) };
    if (p.exp < lived()) throw new HttpError(409, 'expired', 'This took too long. Your present authenticator still counts. Start again.');
    if (!S.rateLimit(`authenticator:${p.id}`, 10, PENDING_MS)) {
      pendingApp = null;
      throw new HttpError(429, 'rate_limited', 'Too many wrong codes. Your present authenticator still counts. Start again.');
    }
    const k = /^\d{6}$/.test(code) ? S.totpVerify(p.secret, code, 0) : null;
    if (k === null) throw new HttpError(400, 'bad_code', 'That code did not match. Check that it comes from the new entry in the app, and that the clock of your phone is right.');
    const codes = Array.from({ length: 10 }, S.recoveryCode), recovery = codes.map((c) => S.sha256(S.normalizeRecovery(c)));
    transaction(() => {
      col.meta.update('owner', { totp: S.seal(S.b32encode(p.secret), 'totp'), totpLast: k, recovery });
      killSessions((s) => s.hash !== ctx.session.hash);
      // Nor does a device get in that has shown a code of the old one, and was only waiting.
      for (const d of col.devices.all()) {
        if (d.status === 'pending') col.devices.del(d.id);
        else if (d.preauthUntil) col.devices.update(d.id, { preauthUntil: null });
      }
      audit('owner', 'authenticator_changed', 'new recovery codes, all other sign-ins ended', ctx.ip);
    });
    pendingApp = { id: p.id, session: p.session, exp: p.exp, done: S.sha256(code), recovery: recovery.join() };
    return { recoveryCodes: codes };
  });

  /* ----- devices, sessions, audit ----- */

  route('GET', '/api/security/log', { auth: 'session' }, (ctx) => {
    const before = Number(ctx.query.get('before') || Number.MAX_SAFE_INTEGER), who = ctx.query.get('who') || undefined;
    if (!Number.isSafeInteger(before) || before < 1 || (who && !isWho(who))) throw new HttpError(400, 'bad_value');
    return auditPage({ before, who });
  });

  route('GET', '/api/security', { auth: 'session' }, (ctx) => ({
    devices: col.devices
      .all()
      .filter((d) => d.status !== 'pending' || d.expires > lived())
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((d) => ({ id: d.id, name: d.name, status: d.status, created: d.created, lastSeen: d.lastSeen, ip: d.ip, ua: d.ua, current: d.id === ctx.device.id })),
    sessions: col.sessions
      .all()
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((s) => ({ id: s.id, deviceId: s.deviceId, created: dateOf(s.created), lastSeen: dateOf(s.lastSeen), ip: s.ip, current: s.hash === ctx.session.hash })),
    recoveryLeft: owner().recovery.length,
    audit: auditTail(150),
    posture: {
      https: cfg.secure,
      loopback: cfg.loopback,
      origin: cfg.origin,
      home: homeOrigin(),
      trustProxy: cfg.trustProxy,
      idleMinutes: Math.round(cfg.sessionIdleMs / 60_000),
      maxDays: Math.round(cfg.sessionMaxMs / 86_400_000),
    },
  }));

  // The owner types the code shown on the NEW device: approving proves they are looking at it.
  route('POST', '/api/devices/:id/approve', { auth: 'sudo' }, (ctx) => {
    const d = col.devices.get(ctx.params.id);
    if (!d || d.status !== 'pending' || d.expires < lived()) throw new HttpError(404, 'not_found', 'That request has expired.');
    if (!S.rateLimit(`approve:${d.id}`, 5, PENDING_MS)) {
      col.devices.del(d.id);
      throw new HttpError(429, 'rate_limited', 'Too many wrong codes. Sign in on the new device again.');
    }
    const given = S.plain(ctx.body.code).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!S.safeEqual(given, d.approvalCode.replace('-', ''))) throw new HttpError(400, 'bad_code', 'That is not the code shown on the new device.');
    transaction(() => {
      col.devices.update(d.id, { status: 'trusted', preauthUntil: Math.min(d.expires, lived() + 5 * 60_000), approvalCode: null, expires: null });
      audit('owner', 'device_trusted', `"${d.name}" approved from "${ctx.device.name}"`, ctx.ip);
    });
    return { ok: true };
  });

  route('POST', '/api/devices/:id/revoke', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const d = col.devices.get(ctx.params.id);
    if (!d) throw new HttpError(404, 'not_found');
    transaction(() => {
      killSessions((s) => s.deviceId === d.id);
      if (d.status === 'pending') col.devices.del(d.id);
      else col.devices.update(d.id, { status: 'revoked' });
      audit('owner', 'device_revoked', `"${d.name}"`, ctx.ip);
    });
    return { ok: true, self: d.id === ctx.device.id };
  });

  route('DELETE', '/api/devices/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const d = col.devices.get(ctx.params.id);
    if (!d || d.status !== 'revoked') throw new HttpError(404, 'not_found');
    col.devices.del(d.id);
    return { ok: true };
  });

  route('PATCH', '/api/devices/:id', { auth: 'session' }, (ctx) => {
    const d = col.devices.get(ctx.params.id);
    if (!d) throw new HttpError(404, 'not_found');
    col.devices.update(d.id, { name: S.cleanText(ctx.body.name, 60, d.name) });
    return { ok: true };
  });

  route('DELETE', '/api/sessions/:id', { auth: 'session', emptyOk: true }, (ctx) => {
    const s = col.sessions.find((x) => x.id === ctx.params.id);
    if (!s) throw new HttpError(404, 'not_found');
    killSessions((x) => x === s);
    audit('owner', 'session_ended', '', ctx.ip);
    return { ok: true, self: s.hash === ctx.session.hash };
  });

  route('GET', '/api/auth/device-status', { auth: 'public' }, (ctx) => {
    const d = deviceFromCookie(ctx);
    return { status: !d ? 'unknown' : d.status === 'pending' && d.expires < lived() ? 'unknown' : d.status };
  });
}
