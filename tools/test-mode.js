// SPDX-License-Identifier: AGPL-3.0-or-later
// Test mode: the app, already signed in as a made-up owner, on throwaway simulated data.
//
//   npm run test-mode                  then open http://localhost:8790
//   npm run test-mode -- --port 8791
//
// There is no sign-in bypass in the server, so there is nothing for a setting to switch on.
// This separate program starts the ordinary server on an empty temporary folder, completes the
// ordinary first-time setup itself, and relays the browser to it with that made-up owner's
// session attached. The hub still makes every Host, Origin, CSRF and permission check.
import http from 'node:http';
import net from 'node:net';
import { parseArgs } from 'node:util';
import { Hub } from './lib/hub.js';

const stopWith = (msg) => {
  console.error(`\n[test mode] ${msg}\n`);
  process.exit(1);
};

/* ---------- refuse anything that looks like a real hub ---------- */

// EG_URL and EG_TOKEN belong to the connector bridge, not to the hub, and are not passed on.
const settings = Object.keys(process.env).filter((k) => /^EG_/i.test(k) && !/^EG_(URL|TOKEN)$/i.test(k));
if (settings.length) stopWith(`Refusing to start: hub settings are present (${settings.join(', ')}). Test mode takes none of them, so it can never run on a real hub's address, certificate or data.`);
if (/^prod/i.test(process.env.NODE_ENV || '')) stopWith('Refusing to start: NODE_ENV says this is a production system.');

let port;
try {
  port = Number(parseArgs({ options: { port: { type: 'string', default: '8790' } } }).values.port);
} catch (e) {
  stopWith(`${e.message} The only option is --port.`);
}
if (!Number.isInteger(port) || port < 1024 || port > 65535) stopWith('--port must be a number from 1024 to 65535.');
if (port === 8787) stopWith('Port 8787 is the ordinary address of a real hub. Choose another.');

const origin = `http://localhost:${port}`;
const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);

/* ---------- what test mode does not do ---------- */

const MAX_BODY = 6 * 1024 * 1024; // as much as the hub accepts for a photo

/** Returns why a request is not available in test mode, or null when it is. */
function refusal(method, pathname, body) {
  if (pathname.startsWith('/api/node/') || (method === 'POST' && /^\/api\/projects\/[^/]+\/nodes$/.test(pathname))) return 'Test mode is simulation only: hardware cannot be connected.';
  if (method === 'PATCH' && /^\/api\/projects\/[^/]+$/.test(pathname)) {
    let sim;
    try {
      sim = JSON.parse(body.toString('utf8'))?.sim;
    } catch {
      /* the hub rejects it */
    }
    if (sim !== undefined && sim !== true) return 'Test mode is simulation only: live hardware cannot be switched on.';
  }
  if (pathname === '/api/ai/brainstorm') return 'Brainstorming is off in test mode because it can cost money.';
  if (method === 'POST' && /^\/api\/backups(\/|$)/.test(pathname)) return 'Backups are off in test mode: they need the password, and its made-up owner has none you could know.';
  // Its one made-up sign-in could not be replaced: nobody knows the password.
  if (pathname === '/api/auth/logout' || (method === 'DELETE' && /^\/api\/(sessions|devices)\//.test(pathname)) || /^\/api\/devices\/[^/]+\/revoke$/.test(pathname)) return 'Test mode is always signed in. Close it with Ctrl+C in its window.';
  return null;
}

const BAR = '<p class="test-mode-bar" role="note"><b>TEST MODE</b> Made-up owner, simulated data. Everything is deleted when it closes.</p>';
const BAR_CSS = `.test-mode-bar { position: sticky; top: 0; z-index: 70; margin: 0; height: 30px; padding: 0 12px; font-size: 12.5px; line-height: 30px; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #1c1300; background: #f2b84b; }
.test-mode-bar b { letter-spacing: 0.08em; margin-right: 6px; }
.side { top: 30px; height: calc(100vh - 30px); }
@media (max-width: 860px) { .side { height: auto; } }
`;

const NO_WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('eg-app-')) await caches.delete(k);
  await self.registration.unregister();
  for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) await c.navigate(c.url).catch(() => {});
})()));
`;

/** Put the notice into the page itself, so it shows whatever the app is doing. */
function mark(html) {
  const out = html
    .replace(/ data-shell="[^"]*"/, '') // without a version the page starts no offline worker
    .replace('</head>', '<link rel="stylesheet" href="/test-mode.css" /></head>')
    .replace('<body>', `<body>${BAR}`)
    .replace('<title>', '<title>[TEST] ');
  if (!out.includes(BAR) || !out.includes('/test-mode.css')) throw new Error('The test mode notice could not be added to the page.');
  return out;
}

/* ---------- the relay ---------- */

const json = (res, status, message) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify({ error: 'test_mode', message }));
};

const fetchJson = (hub, url, headers) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: hub.port, path: url.pathname + url.search, headers }, (r) => {
    const parts = [];
    r.on('data', (c) => parts.push(c)).on('error', reject).on('end', () => { try { resolve({ status: r.statusCode, data: JSON.parse(Buffer.concat(parts).toString('utf8')) }); } catch (e) { reject(e); } });
  }).on('error', reject);
});

let ready = false;

async function relay(hub, req, res) {
  // The hub checks this too. It is repeated here because this program attaches the session.
  if (!hosts.has(String(req.headers.host || '').toLowerCase())) return json(res, 421, 'Misdirected request.');
  let url;
  try {
    url = new URL(req.url, origin);
    // The hub reads the address again. Forward it only if both readings agree, so the
    // refusals below can never be looking at a different path from the one the hub runs.
    const again = new URL(url.pathname + url.search, origin);
    if (url.origin !== origin || again.origin !== origin || again.pathname !== url.pathname || again.search !== url.search) throw new Error('ambiguous');
  } catch {
    return json(res, 400, 'Bad request.');
  }
  if (!ready) return json(res, 503, 'Test mode is still starting. Reload in a moment.');
  // No offline copy here. If a real hub used this address before, its worker would open the app
  // without the notice, so it is told to remove itself.
  if (url.pathname === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(NO_WORKER);
  }
  if (url.pathname === '/test-mode.css') {
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(BAR_CSS);
  }

  const parts = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) return json(res, 413, 'Too large.');
    parts.push(c);
  }
  const body = Buffer.concat(parts);
  const why = refusal(req.method, url.pathname, body);
  if (why) return json(res, 403, why);

  // Sensitive actions need an authenticator code from the last hour here: enter a real one when due.
  if (req.method !== 'GET' && req.method !== 'HEAD' && Date.now() - hub.confirmed > 50 * 60_000) await hub.confirm().catch(() => {});

  // Browsers share cookies between ports, so a real hub's cookies on this computer could arrive
  // here. They are dropped, and none are sent back, so test mode can neither see nor replace them.
  const { cookie, connection, 'transfer-encoding': _te, 'content-length': _cl, ...headers } = req.headers;
  headers.cookie = hub.cookieHeader;
  if (size) headers['content-length'] = String(size);
  // A page left open since a real hub used this address knows another sign-in. Told that it has ended,
  // it starts again, and then gets the page with the notice.
  const csrf = req.headers['x-eg-csrf'];
  if (req.method === 'GET' && csrf && csrf !== hub.csrf && url.pathname.startsWith('/api/') && url.pathname !== '/api/state') {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(JSON.stringify({ error: 'unauthenticated' }));
  }
  // A page saved from a real hub at this address compares versions before it draws anything. This is
  // never its version, so it fetches the app again and gets the page with the notice.
  if (url.pathname === '/api/state' && req.method === 'GET') {
    const r = await fetchJson(hub, url, headers);
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(JSON.stringify({ ...r.data, shell: 'test-mode' }));
  }
  // Anything that could be a page is fetched whole and uncompressed, so the notice can be added.
  if (!/^\/(api|js|css)\//.test(url.pathname)) {
    delete headers['if-none-match'];
    delete headers['accept-encoding'];
  }

  const up = http.request({ host: '127.0.0.1', port: hub.port, method: req.method, path: url.pathname + url.search, headers }, (r) => {
    const { 'set-cookie': _sc, connection: _c, 'keep-alive': _ka, ...reply } = r.headers;
    if (req.method === 'HEAD' || !/^text\/html/i.test(reply['content-type'] || '')) {
      res.writeHead(r.statusCode, reply);
      r.on('error', () => res.destroy());
      return r.pipe(res);
    }
    const html = [];
    r.on('data', (c) => html.push(c)).on('error', () => res.destroy()).on('end', () => {
      try {
        const out = Buffer.from(mark(Buffer.concat(html).toString('utf8')));
        const { etag, ...rest } = reply;
        res.writeHead(r.statusCode, { ...rest, 'content-length': out.length, 'cache-control': 'no-store' });
        res.end(out);
      } catch (e) {
        json(res, 500, e.message); // never show the app without the notice
      }
    });
  });
  up.on('error', () => (res.headersSent ? res.destroy() : json(res, 502, 'The test hub is not answering.')));
  res.on('close', () => up.destroy());
  up.end(body);
}

/* ---------- start and stop ---------- */

const hub = await Hub.create({ origin });
const front = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => relay(hub, req, res).catch(() => res.destroy()));

let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  front.close();
  front.closeAllConnections();
  await hub.destroy().catch((e) => console.error(`[test mode] Could not delete ${hub.dataDir}: ${e.message}`));
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => stop());
if (process.send) process.on('disconnect', () => stop()); // started by a test: end with it

try {
  // Take the address first: a clash should be reported before anything else happens. Windows lets
  // two programs share a port when one listens on every address, so look for an answer as well.
  const taken = await new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port, timeout: 1000 }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false)).on('timeout', () => { s.destroy(); resolve(false); });
  });
  if (taken) throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
  await new Promise((resolve, reject) => front.once('error', reject).listen(port, '127.0.0.1', resolve));
  await hub.start({ EG_STEPUP_MIN: '60', EG_SESSION_IDLE_MIN: '20160' });
  await hub.claim();
  for (const [name, tier, text] of [
    ['Demo greenhouse', 5, 'Made-up example: a small greenhouse.'],
    ['Demo countertop', 2, 'Made-up example: herbs on a kitchen counter.'],
    ['Demo grow rack', 3, 'Made-up example: a rack of leafy greens.'],
  ]) hub.fillHistory(await hub.project(name, tier, text), { minutes: 24 * 60, everySec: 60 });
  ready = true;
  hub.exited.then(() => {
    if (!stopping) { console.error('[test mode] The test hub stopped unexpectedly.'); stop(1); }
  });
  console.log(`\n[test mode] Ready: open ${origin}\n[test mode] Signed in as a made-up owner, with simulated projects. Not for real use.\n[test mode] Press Ctrl+C to close it and delete its data.\n`);
  process.send?.({ ready: true, origin, address: front.address().address, hubPort: hub.port, dataDir: hub.dataDir });
} catch (e) {
  if (!stopping) console.error(e.code === 'EADDRINUSE' ? `\n[test mode] Port ${port} is already in use. Try: npm run test-mode -- --port ${port + 1}\n` : `\n[test mode] Could not start: ${e.message}\n`);
  await stop(1);
}
