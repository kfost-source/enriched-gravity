// SPDX-License-Identifier: AGPL-3.0-or-later
// Enriched Gravity server: one hardened HTTP(S) listener, no third-party code.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { cfg } from './config.js';
import { log } from './log.js';
import { col, db, markDatabase } from './store.js';
import { stopOnSignal } from './shutdown.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { registerAuth, loadSession, allowanceOf, initSetup, isKnown } from './auth.js';
import { registerProjects } from './projects.js';
import { registerChannels } from './channels.js';
import { registerDesignBack } from './design-back.js';
import { registerTelemetry, startTelemetry } from './telemetry.js';
import { registerPlants } from './plants.js';
import { registerPhotos } from './photos.js';
import { registerHistory, startHistory } from './history.js';
import { registerAutomation, saveRunningTimes, startAutomation } from './automation.js';
import { registerAlerts, startAlerts } from './alerts.js';
import { registerNotify, startNotify } from './notify.js';
import { registerMachine } from './machine.js';
import { registerHealth } from './health.js';
import { removalsEnded } from './backup.js';
import { lived, registerClock, saveClock } from './lived.js';
import { registerBackups, startBackups, stopBackups } from './backup-api.js';
import { registerMcp } from './mcp.js';
import { registerOAuth } from './oauth.js';
import { registerAi } from './ai.js';
import { registerOnline } from './online.js';
import { registerLinks, startLinks } from './links.js';
import { registerHardwareFiles } from './hardware-files.js';
import { dropStrangers, homeAuthority, homeServer, registerHome, startHome } from './home-network.js';

/* ---------- routes ---------- */

const live = new Set(); // answers that stay open: the live views
const routes = [];
/**
 * auth: 'public'  browser endpoint that works signed-out (same-origin checks apply)
 *       'session' signed-in owner on a trusted device
 *       'sudo'    signed-in owner who re-proved possession of the authenticator recently
 *       'open'    machine endpoint that authenticates itself (bearer token, node signature, OAuth)
 * away: whether it also answers at the address for the home network. Unless this says otherwise, 'open' ones do not.
 */
function route(method, pattern, opts, handler) {
  const keys = [];
  const rx = new RegExp(
    '^' +
      pattern
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/:[a-zA-Z]+/g, (m) => (keys.push(m.slice(1)), '([A-Za-z0-9_-]{1,64})')) +
      '$',
  );
  routes.push({ method, pattern, rx, keys, opts, handler });
}
registerAuth(route);
registerProjects(route);
registerChannels(route);
registerDesignBack(route);
registerTelemetry(route);
registerPlants(route);
registerPhotos(route);
registerAutomation(route);
registerClock(route);
registerMachine(route);
registerHistory(route);
registerAlerts(route);
registerNotify(route);
registerHealth(route);
registerBackups(route);
registerMcp(route);
registerOAuth(route);
registerAi(route);
registerOnline(route);
registerLinks(route);
registerHardwareFiles(route, homeAuthority);
registerHome(route);

/* ---------- static files: an exact allow-list built at start-up, so no path can escape ---------- */

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8', // the font's licence
};
const statics = new Map();
const models = new Map(); // 3D models are large: each is read and compressed when somebody first opens its 3D view
function addStatic(name, buf) {
  // Compressed once here. Only these fixed public files are: replies that hold private data never are.
  const gz = /\.(html|css|js|svg|json|webmanifest)$/.test(name) ? zlib.gzipSync(buf, { level: 9 }) : null;
  statics.set(name, {
    buf,
    gz: gz && gz.length < buf.length ? gz : null,
    type: TYPES[path.extname(name)],
    etag: `"${sum(buf)}"`,
  });
}
const sum = (buf) => crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 22);
(function walk(dir, prefix) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, `${prefix}${ent.name}/`);
    else if (ent.isFile() && prefix === '/models/' && ent.name.endsWith('.bin')) models.set(`${prefix}${ent.name}`, { file: full, body: null });
    else if (ent.isFile() && TYPES[path.extname(ent.name)]) addStatic(`${prefix}${ent.name}`, fs.readFileSync(full));
  }
})(cfg.publicDir, '/');

// One name for this exact set of files. The page and the offline worker (sw.js) both carry it, so
// a browser that opened a saved copy of the app can tell when the hub has another version.
const shell = sum([...statics].map(([name, f]) => name + f.etag).sort().join('\n'));
const fillIn = (name, from, to) => {
  const text = statics.get(name).buf.toString('utf8');
  if (text.split(from).length !== 2) throw new Error(`${name} has no single place for the version of the app`);
  addStatic(name, Buffer.from(text.replace(from, () => to)));
};
fillIn('/index.html', '<html lang="en">', `<html lang="en" data-shell="${shell}">`);
fillIn('/sw.js', 'const SHELL = null;', `const SHELL = ${JSON.stringify({
  version: shell,
  files: Object.fromEntries([...statics].filter(([name]) => name !== '/sw.js' && !name.endsWith('.txt'))
    .map(([name, f]) => [name === '/index.html' ? '/' : name, f.etag.slice(1, -1)])),
})};`);
const SPA_PATHS = new Set(['/', '/oauth/authorize']);

/** Only the compressed form is kept, and it is always sent that way: every browser understands it. */
async function serveModel(req, res, m) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return plain(res, 405, 'Method not allowed');
  // Whoever opens one version may want the other next, so both are made ready, away from the main thread.
  for (const any of new Set([m, ...models.values()])) {
    any.body ??= fs.promises.readFile(any.file).then((file) => promisify(zlib.gzip)(file));
    any.body.catch(() => (any.body = null)); // the next request tries again
  }
  let body;
  try {
    body = await m.body;
  } catch (e) {
    log.error('model_unreadable', 'A 3D model could not be read.', { error: e });
    return plain(res, 500, 'The 3D model could not be read');
  }
  m.etag ??= `"${sum(body)}"`;
  const headers = { ETag: m.etag, 'Cache-Control': 'no-cache' };
  if (req.headers['if-none-match'] === m.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, 'Content-Encoding': 'gzip' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function serveStatic(req, res, pathname) {
  // They are large. In a home network, somebody who asks for many and reads none could fill the memory.
  if (models.has(pathname)) return req.home && !req.known ? plain(res, 403, 'Sign in first') : serveModel(req, res, models.get(pathname));
  const f = statics.get(SPA_PATHS.has(pathname) ? '/index.html' : pathname);
  if (!f) return plain(res, 404, 'Not found');
  if (req.method !== 'GET' && req.method !== 'HEAD') return plain(res, 405, 'Method not allowed');
  const gz = f.gz && /\bgzip\b(?!\s*;\s*q=0(\.0*)?\s*(,|$))/.test(String(req.headers['accept-encoding'] || ''));
  const etag = gz ? `${f.etag.slice(0, -1)}-gz"` : f.etag;
  const headers = { ETag: etag, 'Cache-Control': 'no-cache', ...(f.gz ? { Vary: 'Accept-Encoding' } : {}) };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const body = gz ? f.gz : f.buf;
  res.writeHead(200, { ...headers, 'Content-Type': f.type, 'Content-Length': body.length, ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function plain(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

/* ---------- request pipeline ---------- */

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const API_PREFIX = /^\/(api\/|mcp$|oauth\/(token|register)$|\.well-known\/)/;

async function handle(req, res) {
  S.securityHeaders(res);

  const at = req.home ?? cfg; // the address that was asked: the hub's own, or the one for the home network
  // Host allow-list: defeats DNS rebinding and stray virtual-host traffic.
  if (!at.allowedHosts.has(String(req.headers.host || '').toLowerCase())) return plain(res, 421, 'Misdirected request');
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return plain(res, 405, 'Method not allowed');
  if (req.url.length > 2048) return plain(res, 414, 'URI too long');

  let url;
  try {
    url = new URL(req.url, cfg.origin);
  } catch {
    return plain(res, 400, 'Bad request');
  }
  const pathname = url.pathname;
  if (req.home && pathname === '/oauth/authorize') return plain(res, 404, 'Not found');
  if (!API_PREFIX.test(pathname)) return serveStatic(req, res, pathname);

  const ip = S.clientIp(req);
  let match = null;
  const ctx = { req, res, at, url, query: url.searchParams, params: {}, body: null, raw: null, ip, shell, cookies: S.parseCookies(req) };
  try {
    const allowance = allowanceOf(ctx);
    const crowded = !!allowance && !S.rateLimit(allowance, 600, 60_000);
    const tooMany = () => new HttpError(429, 'rate_limited', 'Too many requests.');

    let pathKnown = false;
    for (const r of routes) {
      const m = r.rx.exec(pathname);
      if (!m) continue;
      pathKnown = true;
      if (r.method !== req.method) continue;
      match = r;
      r.keys.forEach((k, i) => (ctx.params[k] = m[i + 1]));
      break;
    }
    // The emergency stop and switching off still work for the signed-in owner, however much was asked of the hub.
    // So does opening the page that has them, a few times a minute: what the page asks by itself does not count here.
    const opens = () => match?.opts.shows && allowance.startsWith('session:') && req.headers['x-eg-background'] !== '1' && S.rateLimit(`opens:${allowance}`, 60, 60_000);
    if (crowded && !match?.opts.urgent && !opens()) throw tooMany();
    ctx.crowded = crowded;
    if (req.home && match && !(match.opts.away ?? match.opts.auth !== 'open')) throw new HttpError(404, 'not_found', 'The hub does this only at its own address.');
    if (!match) throw new HttpError(pathKnown ? 405 : 404, pathKnown ? 'method_not_allowed' : 'not_found');
    const { opts } = match;

    if (opts.auth !== 'open') {
      // Browser-facing endpoints: same-origin only, custom header required, then CSRF token.
      const sfs = req.headers['sec-fetch-site'];
      if (sfs && sfs !== 'same-origin' && !(sfs === 'none' && req.method === 'GET')) throw new HttpError(403, 'cross_site');
      if (UNSAFE.has(req.method)) {
        if (!at.allowedOrigins.has(req.headers.origin)) throw new HttpError(403, 'bad_origin');
        if (req.headers['x-eg-request'] !== 'fetch') throw new HttpError(403, 'csrf');
      }
      loadSession(ctx, req.headers['x-eg-background'] === '1' || /\/stream$/.test(url.pathname));
      if (opts.auth === 'session' || opts.auth === 'sudo') {
        if (!ctx.session) throw crowded ? tooMany() : new HttpError(401, 'unauthenticated');
        if (UNSAFE.has(req.method) && !S.safeEqual(req.headers['x-eg-csrf'] || '', ctx.session.csrf)) throw new HttpError(403, 'csrf');
        if (opts.auth === 'sudo' && ctx.session.sudoUntil < lived()) {
          throw new HttpError(403, 'step_up_required', 'Confirm with your authenticator code.');
        }
      }
    }

    opts.before?.(ctx); // refuses before the body is taken in
    if (UNSAFE.has(req.method)) {
      ctx.raw = await S.readBody(req, opts.limit || 64 * 1024);
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (opts.anyType) {
        // Small devices often name no type, or a wrong one. The handler looks at the content itself.
      } else if (type === 'application/json') {
        if (!opts.unparsed) ctx.body = S.parseJson(ctx.raw);
      } else if (type === 'application/x-www-form-urlencoded' && opts.form) {
        ctx.body = Object.fromEntries(new URLSearchParams(ctx.raw.toString('utf8')));
      } else if (ctx.raw.length || !opts.emptyOk) {
        throw new HttpError(415, 'unsupported_media_type', 'Send application/json.');
      } else ctx.body = {};
      // The body can take a while to arrive. The sign-in may have ended since it was checked.
      if (ctx.session && !col.sessions.get(ctx.session.hash)) throw new HttpError(401, 'unauthenticated');
    }

    const out = await match.handler(ctx);
    if (ctx.streaming) return void live.add(res.once('close', () => live.delete(res)));
    if (res.writableEnded) return;
    if (out && (out.__status || out.__headers)) {
      const { __status = 200, __headers, body, ...rest } = out;
      S.sendJson(res, __status, body !== undefined ? body : rest, __headers);
    } else S.sendJson(res, 200, out ?? { ok: true });
  } catch (e) {
    if (res.headersSent) return res.destroy();
    if (e instanceof HttpError) {
      return S.sendJson(res, e.status, { error: e.code, message: e.message !== e.code ? e.message : undefined }, e.headers);
    }
    // The route, not the address: an address can hold codes. The number leads the owner to this line.
    const ref = S.rid(4);
    log.error('request_failed', 'unhandled error in a request.', { ref, method: req.method, route: match?.pattern, error: e });
    S.sendJson(res, 500, { error: 'internal_error', message: `Something went wrong in the hub. Its log says more, under ${ref}.` });
  }
}

/* ---------- listener ---------- */

const listener = (req, res) => {
  handle(req, res).catch(() => res.destroy());
};
const serverOpts = { maxHeaderSize: 16 * 1024 };
const server =
  cfg.tlsCert && cfg.tlsKey
    ? https.createServer({ ...serverOpts, cert: fs.readFileSync(cfg.tlsCert), key: fs.readFileSync(cfg.tlsKey), minVersion: 'TLSv1.2' }, listener)
    : http.createServer(serverOpts, listener);
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 64;
server.on('clientError', (_e, socket) => socket.destroy());

server.listen(cfg.port, cfg.host, () => {
  log.info('listening', `v${cfg.version} listening on ${cfg.host}:${cfg.port}, serving ${cfg.origin}`);
  if (!cfg.secure) log.info('plain_http', 'Only this computer can open the app, which is the normal start. "Going online" in README.md says how to reach it from elsewhere.');
  initSetup();
  startLinks();
  startTelemetry();
  startAutomation();
  startHistory();
  startAlerts();
  startNotify();
  startBackups();
  startHome(listener, (req) => isKnown({ at: req.home, cookies: S.parseCookies(req) }));
});

server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  log.error('port_in_use', `Port ${cfg.port} is already in use, perhaps by a hub that is still running.`);
  process.exit(1);
});
// The running times come right before the end: outputs still count while the hub waits.
stopOnSignal({ servers: () => [server, homeServer()].filter(Boolean), live, first: dropStrangers, finish: [stopBackups, () => removalsEnded(3000), saveRunningTimes, saveClock, markDatabase, () => db.close()] });
