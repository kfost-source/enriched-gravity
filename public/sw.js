// SPDX-License-Identifier: AGPL-3.0-or-later
// Lets the app open when the hub cannot be reached. It keeps the app's own public files and
// nothing else: it never sees, stores or repeats a reading, a command or any other hub request.

// The hub fills this in when it starts: { version, files: { path: checksum } }. Any change to the
// app therefore changes this file, which is how the browser knows to fetch the new version.
const SHELL = null;
const PREFIX = 'eg-app-';
const NAME = PREFIX + SHELL.version;
const PAGES = ['/', '/oauth/authorize']; // one page file serves both

/** One complete version or none, so files of two versions can never be mixed. */
async function fill() {
  const cache = await caches.open(NAME);
  await Promise.all(Object.entries(SHELL.files).map(async ([path, sum]) => {
    const res = await fetch(path, { cache: 'no-cache', credentials: 'omit', redirect: 'error' });
    const got = (res.headers.get('etag') || '').replace(/^"|(-gz)?"$/g, '');
    if (!res.ok || got !== sum) throw new Error(`${path} does not belong to this version`);
    await cache.put(path, res);
  }));
}

self.addEventListener('install', (e) => e.waitUntil(fill().catch(async (err) => {
  await caches.delete(NAME);
  throw err;
})));

self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith(PREFIX) && k !== NAME) await caches.delete(k);
  await self.clients.claim();
})()));

// A page that has just found out it is out of date asks for the new version, then reloads itself.
self.addEventListener('message', (e) => { if (e.data === 'use-now') self.skipWaiting(); });

self.addEventListener('fetch', (e) => {
  const { request } = e, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' ? !PAGES.includes(url.pathname) : url.search || !Object.hasOwn(SHELL.files, url.pathname)) return;
  e.respondWith(caches.open(NAME).then((c) => c.match(request.mode === 'navigate' ? '/' : url.pathname)).then((r) => r || fetch(request)));
});
