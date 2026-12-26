// SPDX-License-Identifier: AGPL-3.0-or-later
// Cryptographic and HTTP hardening primitives. Node built-ins only.
import crypto from 'node:crypto';
import net from 'node:net';
import { cfg, masterKey } from './config.js';
import { uptime } from './clock.js';

export const now = () => Date.now();
export const rid = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Constant-time comparison of two strings of any length. */
export function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

/* ---------- passwords: scrypt (memory-hard), parameters stored with the hash ---------- */

const scryptAsync = (pw, salt, N, r, p) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(pw.normalize('NFKC'), salt, 64, { N, r, p, maxmem: 512 * 1024 * 1024 }, (e, k) =>
      e ? reject(e) : resolve(k),
    ),
  );

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const [N, r, p] = [cfg.scryptN, 8, 1];
  const key = await scryptAsync(pw, salt, N, r, p);
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(pw, stored) {
  const [alg, N, r, p, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const key = await scryptAsync(String(pw), Buffer.from(salt, 'base64url'), +N, +r, +p);
  return crypto.timingSafeEqual(key, Buffer.from(hash, 'base64url'));
}

const COMMON = ['password', '123456', 'qwerty', 'letmein', 'hydroponic', 'enrichedgravity', 'admin'];
export function passwordProblem(pw, username = '') {
  if (typeof pw !== 'string' || pw.length < 12) return 'Use at least 12 characters.';
  if (pw.length > 256) return 'Use at most 256 characters.';
  if (new Set(pw).size < 6) return 'Use more varied characters.';
  const low = pw.toLowerCase();
  if (username && low.includes(username.toLowerCase())) return 'Do not include your username.';
  if (COMMON.some((c) => low.replace(/[^a-z0-9]/g, '').startsWith(c))) return 'That password is too easy to guess.';
  return null;
}

/* ---------- secrets at rest: AES-256-GCM under the instance master key ---------- */

export function seal(plaintext, label) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  c.setAAD(Buffer.from(label));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}

export function unseal(sealed, label) {
  const raw = Buffer.from(sealed, 'base64url');
  const d = crypto.createDecipheriv('aes-256-gcm', masterKey, raw.subarray(0, 12));
  d.setAAD(Buffer.from(label));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

export const hmacHex = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest('hex');

/* ---------- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) ---------- */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function b32encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function b32decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of str.replace(/[\s=-]/g, '').toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export function totpAt(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const o = h[19] & 15;
  const n = (((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000;
  return String(n).padStart(6, '0');
}
/** Returns the matched time-step, or null. A step can be used once (replay protection). `at`: when the code arrived. */
export function totpVerify(secret, code, lastCounter = 0, at = now()) {
  const c = Math.floor(at / 30_000);
  let hit = null;
  for (const k of [c, c - 1, c + 1]) {
    if (safeEqual(totpAt(secret, k), code) && k > lastCounter && hit === null) hit = k;
  }
  return hit;
}

/* ---------- recovery codes ---------- */

const RC = 'abcdefghjkmnpqrstuvwxyz23456789';
export function recoveryCode() {
  const b = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += RC[b[i] % RC.length] + (i % 4 === 3 && i < 11 ? '-' : '');
  return s;
}
export const normalizeRecovery = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/* ---------- fixed-window rate limiting ---------- */

/** The body of a request, as an object or a list. */
export function parseJson(raw) {
  let body = null;
  try {
    body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
  } catch {}
  if (body === null || typeof body !== 'object') throw new HttpError(400, 'bad_json');
  return body;
}

const buckets = new Map();
/** Not by the date and time: once they are set back, everybody would be locked out until the old time comes round. */
export function rateLimit(key, max, windowMs) {
  const t = uptime();
  let b = buckets.get(key);
  if (!b || b.reset <= t) {
    b = { n: 0, reset: t + windowMs };
    buckets.set(key, b);
  }
  b.n += 1;
  return b.n <= max;
}
setInterval(() => {
  const t = uptime();
  for (const [k, b] of buckets) if (b.reset <= t) buckets.delete(k);
}, 60_000).unref();

/* ---------- HTTP helpers ---------- */

/** Some proxies add the port: 192.0.2.1:4000 or [2001:db8::1]:4000. Each connection has another one, so it is no part of who asks. */
const withoutPort = (at) => /^\[(.+)\](:\d+)?$/.exec(at)?.[1] ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(at)?.[1] ?? at;

export function clientIp(req) {
  if (cfg.trustProxy && !req.home) {
    const xff = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (xff.length) return withoutPort(xff[xff.length - 1]); // the entry our own proxy appended
  }
  return req.socket.remoteAddress || 'unknown';
}

/**
 * What counts as one place when requests are counted. A home or a rented server gets a whole IPv6 network
 * of 2^64 addresses, so there the network counts, not the address.
 */
export function placeOf(ip) {
  const plain = String(ip).split('%')[0].toLowerCase();
  if (!net.isIPv6(plain)) return plain;
  // An IPv4 address at the end takes the place of two groups.
  const [head, tail] = plain.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => `${(a * 256 + +b).toString(16)}:${(c * 256 + +d).toString(16)}`).split('::').map((half) => (half ? half.split(':') : []));
  const groups = (tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head).map((g) => parseInt(g, 16));
  if (groups[5] === 0xffff && !groups.slice(0, 5).some(Boolean)) return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.'); // IPv4 in another form
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function setCookie(res, name, value, maxAgeSec) {
  const attrs = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(maxAgeSec)}`];
  if ((res.req.home ?? cfg).secure) attrs.push('Secure');
  const prev = res.getHeader('Set-Cookie') || [];
  res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : [prev]), attrs.join('; ')]);
}
export const clearCookie = (res, name) => setCookie(res, name, '', 0);

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  // The app writes no HTML at all. The one policy allowed starts the offline worker: it can only ever
  // return /sw.js, and its name cannot be used twice (see public/js/offline.js).
  'trusted-types eg-offline',
].join('; ');

export function securityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader(
    'Permissions-Policy',
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()',
  );
  // Not at the address for the home network: the rule would also reach other programs that this computer serves under its name.
  if (cfg.secure) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
}

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, late = null;
    const chunks = [];
    const refuse = (headers) => reject(Object.assign(new HttpError(413, 'payload_too_large'), { headers }));
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) return chunks.push(c);
      // What still comes is dropped. Whoever is cut off while sending may never see the answer, so it waits a moment for the end.
      chunks.length = 0;
      late ??= setTimeout(refuse, 2000, { Connection: 'close' }).unref();
    });
    req.on('end', () => (late ? refuse() : resolve(Buffer.concat(chunks))));
    req.on('error', () => reject(new HttpError(400, 'bad_request')));
  });
}

export function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

/** Text from a request that should be a string: anything else counts as empty, whatever it claims to be. */
export const plain = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

export { cleanText } from './text.js';
