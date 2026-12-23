// SPDX-License-Identifier: AGPL-3.0-or-later
// Shows how large the app's files are, and fails when starting it takes much longer or needs much more
// memory than it did. Needs no browser, so GitHub runs it for every change. The limits leave a lot of
// room: they are there to catch a mistake, not small differences between computers.
// Real times on real screens: `npm run measure` and docs/performance.md.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Hub, ROOT } from './lib/hub.js';

// Without `max`, the number is only shown.
const CHECKS = {
  first: { name: 'First screen, sent', unit: 'KB' },
  all: { name: 'All files of the app, sent', unit: 'KB' },
  start: { name: 'Start-up to first page', max: 2000, unit: 'ms' },
  memory: { name: 'Memory when idle', max: 150, unit: 'MB' },
};

const get = (hub, url, zipped) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: hub.port, path: url, agent: false, headers: { Host: new URL(hub.origin).host, ...(zipped && { 'Accept-Encoding': 'gzip' }) } }, (r) => {
    const parts = [];
    r.on('data', (c) => parts.push(c)).on('error', reject).on('end', () => (r.statusCode === 200 ? resolve(Buffer.concat(parts)) : reject(new Error(`${url} answered ${r.statusCode}.`))));
  }).on('error', reject).setTimeout(10_000, function () { this.destroy(new Error(`${url} did not answer.`)); });
});

/** The page and everything it loads by itself. Not part of it: what is loaded later
 *  with import(), and pictures added by JavaScript. */
async function firstScreen(hub) {
  const found = new Set(['/']);
  for (const url of found) { // grows while it is read
    if (!/(\/|\.js|\.css)$/.test(url)) continue;
    const text = (await get(hub, url)).toString();
    const links = url.endsWith('.css') ? /(?:@import\s*|url\(\s*)['"]?(?!data:|#|url\()([^'")\s;]+)/g : url.endsWith('.js') ? /^\s*(?:import|export)\s*(?:[\w\s{},*$]*?\sfrom\s*)?['"]([^'"]+)['"]/gm : /\s(?:src|href)="([^"#]+)"/g;
    for (const [, to] of text.matchAll(links)) found.add(new URL(to, hub.origin + url).pathname);
  }
  return [...found];
}

const weigh = async (hub, urls) => (await Promise.all(urls.map((u) => get(hub, u, true)))).reduce((n, b) => n + b.length, 0) / 1024;

const hub = await Hub.create();
const got = {};
try {
  const starts = [];
  for (let i = 0; i < 5; i++) {
    await hub.stop();
    starts.push(await hub.start());
  }
  got.start = starts.sort((a, b) => a - b)[2];
  await hub.claim();
  await hub.project('Demo grow rack', 3);
  await new Promise((r) => setTimeout(r, 10_000));
  got.memory = hub.residentMB();

  const first = await firstScreen(hub);
  if (!first.includes('/js/app.js') || !first.includes('/css/app.css') || first.length < 10) throw new Error(`Only found ${first.join(', ')}. This check no longer understands how the page loads its files.`);
  got.first = await weigh(hub, first);
  const files = fs.readdirSync(path.join(ROOT, 'public'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.name.startsWith('.'));
  got.all = await weigh(hub, files.map((f) => `/${path.relative(path.join(ROOT, 'public'), path.join(f.parentPath, f.name)).replaceAll('\\', '/')}`));
} finally {
  await hub.destroy();
}

const rows = Object.entries(CHECKS).map(([k, { name, max, unit }]) => ({ name, now: `${Math.round(got[k])} ${unit}`, limit: max ? `limit ${max} ${unit}` : 'no limit', ok: !max || got[k] <= max }));
for (const r of rows) console.log(`${r.ok ? 'ok      ' : 'TOO MUCH'}  ${r.name.padEnd(28)}${r.now.padStart(8)}   ${r.limit}`);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| ${process.platform} | Now | Limit |\n|---|---|---|\n${rows.map((r) => `| ${r.ok ? '' : '**Too much:** '}${r.name} | ${r.now} | ${r.limit} |`).join('\n')}\n`);
if (process.env.GITHUB_ACTIONS) console.log(`::notice::${rows.map((r) => `${r.name}: ${r.now}`).join(', ')}`);
for (const r of rows) if (!r.ok && process.env.GITHUB_ACTIONS) console.log(`::error::${r.name}: ${r.now}, ${r.limit}`);
if (rows.some((r) => !r.ok)) {
  console.error('\nFind out why before raising a limit in tools/check-speed.js.');
  process.exitCode = 1;
}
