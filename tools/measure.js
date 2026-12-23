// SPDX-License-Identifier: AGPL-3.0-or-later
// Measures how fast the hub starts, how much memory it holds, how heavy the page is and
// how quickly it responds. Method and results: docs/performance.md.
//
//   npm run measure                       this version
//   npm run measure -- --root <folder>    another copy of the hub, measured the same way
//   npm run measure -- --runs 9 --json    more repeats, machine-readable output
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Hub, ROOT, freePort } from './lib/hub.js';
import { slowLink } from './lib/slow-link.js';
import { Firefox } from './lib/firefox.js';

const { values: opt } = parseArgs({ options: { root: { type: 'string', default: ROOT }, runs: { type: 'string', default: '5' }, idle: { type: 'string', default: '10' }, json: { type: 'boolean', default: false } } });
const RUNS = Math.max(1, Number(opt.runs) || 5);
const SLOW = 150;
const root = path.resolve(opt.root);
const say = (m) => console.error(m);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = (list) => {
  const a = [...list].sort((x, y) => x - y);
  return { median: Math.round(a[a.length >> 1]), worst: Math.round(a.at(-1)) };
};

function residentMB(pid) {
  if (process.platform === 'win32') {
    const bytes = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: 'utf8' });
    return Number(bytes) / 1048576;
  }
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })) / 1024;
}

// Runs before the page's own code. `__watch(name, test)` notes when `test` first became true and
// the browser had painted it; `__arm(test)` does the same from the next click onwards.
const PROBE = `() => {
  const M = (window.__m = { marks: {} });
  const painted = (fn) => requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => fn(performance.now()); c.port2.postMessage(0); });
  const checks = new Map();
  const look = () => { for (const [k, t] of checks) if (t()) { checks.delete(k); painted((at) => (M.marks[k] = at)); } };
  let armed = null;
  new MutationObserver(() => {
    look();
    if (armed && armed.t0 && !armed.first) { armed.first = true; const a = armed; painted((at) => (a.response = at - a.t0)); }
    if (armed && armed.t0 && !armed.done && armed.test()) { armed.done = true; const a = armed; painted((at) => (a.ready = at - a.t0)); }
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  window.__watch = (k, t) => { checks.set(k, t); look(); };
  window.__arm = (test) => { armed = M.click = { test, t0: 0 }; };
  addEventListener('click', (e) => { if (armed && !armed.t0) armed.t0 = e.timeStamp; }, true);
  const num = (e) => /\\d/.test(e.textContent);
  // Usable: a sensor on the dashboard shows a real reading.
  M.dash = () => [...document.querySelectorAll('.widget:not(.skeleton) .val')].some(num);
  // Charts: every sensor chart has its history (at least 30 points).
  M.charts = () => { const l = [...document.querySelectorAll('.widget:not(.skeleton) svg.sparkline')]; return l.length > 0 && l.every((s) => { const p = s.querySelector('polyline, path.line'); return p && (p.getAttribute('points') || p.getAttribute('d') || '').split(/[ LMHV]+/).length > 30; }); };
  M.home = () => !!document.querySelector('a.pcard:not(.add):not(.skeleton)') && !!document.querySelector('.stat .value') && ![...document.querySelectorAll('.stat .value')].some((e) => !num(e));
  __watch('dashboard', M.dash);
  __watch('charts', M.charts);
}`;

/** Click something, then report when the page first changed and when the target content was there. */
async function click(page, selector, ready) {
  await page.until(`document.querySelector(${JSON.stringify(selector)})`, selector);
  await page.eval(`__arm(${ready})`);
  await page.click(selector);
  await page.until('__m.click.ready', `result of clicking ${selector}`);
  await wait(60);
  return page.eval('({ response: __m.click.response, ready: __m.click.ready })');
}

async function screens(fx, hub, id) {
  const got = { cold: [], coldCharts: [], reload: [], openProject: [], openProjectAgain: [], tab: [], overview: [], toggle: [] };
  let weight;
  const dash = `${hub.origin}/#/p/${id}/dashboard`;
  for (let i = 0; i < RUNS; i++) {
    const page = await fx.page({ cookies: hub.cookies, preload: PROBE });
    await page.goto(dash);
    await page.until('__m.marks.charts', 'dashboard charts');
    const m = await page.eval('__m.marks');
    got.cold.push(m.dashboard);
    got.coldCharts.push(m.charts);
    weight ??= await page.eval(`(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const all = [nav, ...performance.getEntriesByType('resource')].filter((e) => !e.name.includes('/api/'));
      return { files: all.length, sent: all.reduce((n, e) => n + e.transferSize, 0), unpacked: all.reduce((n, e) => n + e.decodedBodySize, 0) };
    })()`);
    await page.reload();
    await page.until('__m.marks.dashboard', 'dashboard after reload');
    got.reload.push(await page.eval('__m.marks.dashboard'));

    got.overview.push(await click(page, 'nav a[href="#/"]', '__m.home'));
    got.openProject.push(await click(page, `a.pcard[href="#/p/${id}"]`, `() => !!document.querySelector('.twin canvas, .twin svg.plan')`));
    got.tab.push(await click(page, `.tabs a[href="#/p/${id}/dashboard"]`, '__m.dash'));
    await wait(1200);
    got.toggle.push(await click(page, '.widget button.switch', `() => true`));
    await page.close();
  }
  const pair = (l) => ({ response: stats(l.map((x) => x.response)), ready: stats(l.map((x) => x.ready)) });
  return { weight, coldDashboard: stats(got.cold), coldCharts: stats(got.coldCharts), reloadDashboard: stats(got.reload), overview: pair(got.overview), openProject: pair(got.openProject), openDashboardTab: pair(got.tab), flipSwitch: stats(got.toggle.map((x) => x.response)) };
}

const out = { version: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, date: new Date().toISOString().slice(0, 10), runs: RUNS, node: process.version, system: `${os.type()} ${os.release()}, ${os.cpus()[0].model.trim()}, ${Math.round(os.totalmem() / 2 ** 30)} GB` };

const hubs = [], links = [];
async function prepared(delay) {
  const front = delay ? await freePort() : 0;
  const hub = await Hub.create({ root, origin: front ? `http://localhost:${front}` : undefined });
  hubs.push(hub);
  if (front) links.push(await slowLink(front, hub.port, delay));
  await hub.start();
  await hub.claim();
  const project = await hub.project('Demo grow rack', 3, 'Made-up project used for measuring.');
  await hub.stop();
  hub.fillHistory(project); // 30 minutes of made-up readings, so charts have something to draw
  return { hub, project };
}

let fx;
try {
  say(`Measuring ${root}`);
  const local = await prepared(0);
  const starts = [];
  for (let i = 0; i < RUNS; i++) {
    starts.push(await local.hub.start());
    if (i < RUNS - 1) await local.hub.stop();
  }
  out.startMs = stats(starts);
  say(`start-up ${out.startMs.median} ms; waiting ${opt.idle} s for idle memory`);
  await wait(Number(opt.idle) * 1000);
  out.idleMB = Math.round(residentMB(local.hub.proc.pid) * 10) / 10;

  fx = await Firefox.launch();
  out.browser = fx.version;
  say('same computer');
  out.sameComputer = await screens(fx, local.hub, local.project.id);
  out.afterUseMB = Math.round(residentMB(local.hub.proc.pid) * 10) / 10;
  say(`slower connection (+${SLOW} ms per reply)`);
  const slow = await prepared(SLOW);
  await slow.hub.start();
  out.slowLink = await screens(fx, slow.hub, slow.project.id);
} finally {
  await fx?.close();
  for (const close of links) close();
  await Promise.all(hubs.map((h) => h.destroy()));
}

if (opt.json) console.log(JSON.stringify(out, null, 2));
else {
  const kb = (n) => `${(n / 1024).toFixed(0)} KB`, ms = (s) => `${s.median} ms (worst ${s.worst})`;
  const A = out.sameComputer, B = out.slowLink;
  console.log(`Enriched Gravity ${out.version}, ${out.date}, ${out.runs} runs, median (worst)
${out.system}; Node ${out.node}; ${out.browser}

Start-up to first page     ${ms(out.startMs)}
Memory, idle ${opt.idle} s          ${out.idleMB} MB
Page weight                ${kb(A.weight.sent)} sent, ${kb(A.weight.unpacked)} unpacked, ${A.weight.files} files

                           same computer            +${SLOW} ms per reply`);
  const line = (l, f) => console.log(`${l.padEnd(27)}${ms(f(A)).padEnd(25)}${ms(f(B))}`);
  line('First visit, dashboard', (s) => s.coldDashboard);
  line('First visit, all charts', (s) => s.coldCharts);
  line('Reload, dashboard', (s) => s.reloadDashboard);
  line('Open overview: responds', (s) => s.overview.response);
  line('Open overview: ready', (s) => s.overview.ready);
  line('Open project: responds', (s) => s.openProject.response);
  line('Open project: ready', (s) => s.openProject.ready);
  line('Dashboard tab: responds', (s) => s.openDashboardTab.response);
  line('Dashboard tab: ready', (s) => s.openDashboardTab.ready);
  line('Flip a switch: responds', (s) => s.flipSwitch);
}
