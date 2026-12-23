// SPDX-License-Identifier: AGPL-3.0-or-later
// Measures the app with a lot in it: many projects and a year of history, all simulated.
// Goals (docs/performance.md): a click responds within 100 ms, a screen opens within 1 second,
// and scrolling, panning and live readings stay smooth, also while the hub is busy for somebody else.
//
//   npm run measure:scale                      50 projects
//   npm run measure:scale -- --projects 10     fewer, for a quick look
//
// Every project gets a year of hourly history. Single readings, one every 10 seconds, are only
// written for 30 days of one project and one day of the others: a full month for all would be
// 100 million rows. Each project is looked up apart, so the others hardly change its speed.
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Hub } from './lib/hub.js';
import { Firefox } from './lib/firefox.js';

const { values: opt } = parseArgs({ options: { projects: { type: 'string', default: '50' }, runs: { type: 'string', default: '5' } } });
const COUNT = Math.max(1, Number(opt.projects) || 50), RUNS = Math.max(1, Number(opt.runs) || 5);
const HOUR = 3_600_000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const middle = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const rows = [];
/** @param goal the most it may take, or nothing if there is no goal for it */
const note = (name, list, goal) => rows.push({ name, middle: middle(list), worst: Math.max(...list), goal });

function yearOfHours(hub, projects) {
  const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { timeout: 5000 });
  const add = db.prepare('INSERT OR REPLACE INTO hourly (project, channel, simulated, hour, n, ms, avg, min, max) VALUES (?, ?, 1, ?, 360, 3600000, ?, ?, ?)');
  const end = Date.now() - (Date.now() % HOUR);
  let n = 0;
  for (const p of projects) {
    db.exec('BEGIN');
    for (const c of p.channelDefs) {
      if (c.kind !== 'sensor' || c.type !== 'number') continue;
      const swing = (c.max - c.min) * 0.06, base = (c.max + c.min) / 2;
      for (let i = 365 * 24; i > 0; i--, n++) {
        const v = base + swing * (Math.sin(i / 24 * 2 * Math.PI) + Math.sin(i / 500));
        add.run(p.id, c.key, end - i * HOUR, v, v - swing * 0.3, v + swing * 0.3);
      }
    }
    db.exec('COMMIT');
  }
  db.close();
  return n;
}

// Notes how long after a click the page first changed and when `ready` was true, as painted.
const PROBE = `() => {
  let armed = null;
  const painted = (fn) => requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => fn(performance.now()); c.port2.postMessage(0); });
  const look = () => {
    const a = armed;
    if (!a?.t0) return;
    if (!a.first) { a.first = true; painted((t) => (a.response = t - a.t0)); }
    if (!a.done && a.ready()) { a.done = true; painted((t) => (a.took = t - a.t0)); }
  };
  new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener('click', (e) => { if (armed && !armed.t0) { armed.t0 = e.timeStamp; } }, true);
  window.__arm = (ready) => { armed = window.__click = { ready, t0: 0 }; };
  // The time between frames while something moves: \`step\` is called before each frame.
  window.__frames = (n, step) => new Promise((done, stuck) => { setTimeout(() => stuck(new Error("The browser stopped drawing.")), 20_000); const times = []; let last = 0, i = 0; const go = (t) => { if (last) times.push(t - last); last = t; if (i++ >= n) return done(times); step(i); requestAnimationFrame(go); }; requestAnimationFrame(go); });
}`;
async function click(page, selector, ready) {
  await page.until(`document.querySelector(${JSON.stringify(selector)})`, selector);
  await page.eval(`__arm(() => ${ready})`);
  await page.click(selector);
  await page.until('__click.took', `the result of clicking ${selector}`, 30_000);
  return page.eval('[__click.response, __click.took]');
}

const hub = await Hub.create();
let fx;
try {
  await hub.start();
  await hub.claim();
  const projects = [];
  for (let i = 1; i <= COUNT; i++) projects.push(await hub.project(`Station ${i}`, { description: 'Used for measuring.' }));
  await hub.stop();
  console.error('writing simulated history');
  const hours = yearOfHours(hub, projects);
  for (const [i, p] of projects.entries()) hub.fillHistory(p, { minutes: i ? 1440 : 30 * 1440 });
  note('Start-up to first page', [await hub.start()], 2000);
  const first = projects[0], ch = first.channelDefs.find((c) => c.kind === 'sensor' && c.type === 'number');
  const asked = async (name, url, goal) => {
    const took = [];
    for (let i = 0; i < RUNS; i++) { const t = performance.now(); await hub.call('GET', url); took.push(performance.now() - t); }
    note(name, took, goal);
  };
  const H = `/api/projects/${first.id}/history?channel=${ch.key}&minutes=`, Y = `/api/projects/${first.id}/summary?channel=${ch.key}&tz=America/Los_Angeles&days=`;
  await asked('Hub: list of projects', '/api/projects');
  await asked('Hub: one hour of a sensor', `${H}60`);
  await asked('Hub: 30 days of a sensor', `${H}43200`);
  await asked('Hub: a year of a sensor, by day', `${Y}365`);

  fx = await Firefox.launch();
  const page = await fx.page({ cookies: hub.cookies, preload: PROBE });
  const seen = {}, keep = (name, [response, took]) => { (seen[name] ||= { response: [], took: [] }).response.push(response); seen[name].took.push(took); };
  await page.goto(`${hub.origin}/#/security`);
  await page.until(`document.querySelector('.table')`);
  let moving;
  for (let i = 0; i < RUNS; i++) {
    keep('Overview', await click(page, 'nav a[href="#/"]', `document.querySelectorAll('a.pcard:not(.add)').length === ${COUNT}`));
    keep('A project', await click(page, `a.pcard[href="#/p/${first.id}"]`, `!!document.querySelector('.twin canvas, .twin svg.plan')`));
    keep('Its dashboard', await click(page, `.tabs a[href="#/p/${first.id}/dashboard"]`, `[...document.querySelectorAll('.widget:not(.skeleton) .val')].some((e) => /\\d/.test(e.textContent))`));
    keep('Chart of a sensor', await click(page, `.widget[data-key="${ch.key}"] .spark-btn`, `!!document.querySelector('.modal .chart .line')?.getAttribute('d')`));
    for (const [label, n] of [['24 hours', 24], ['30 days', 30]]) {
      await page.eval(`[...document.querySelectorAll('.modal .seg button')].find((b) => b.textContent === '${label}').id = 'pick${n}'`);
      keep(`Chart: ${label}`, await click(page, `#pick${n}`, `!!document.querySelector('.modal .chart > svg:not(.hidden) .line') && document.querySelector('.modal .chart > .skel').classList.contains('hidden')`));
    }
    if (!i) {
      await page.click('.chart-tools [aria-label="Zoom in"]');
      await wait(600);
      moving = await page.eval(`(() => { const svg = document.querySelector('.modal .chart > svg'), r = svg.getBoundingClientRect(); return __frames(120, (n) => svg.dispatchEvent(new WheelEvent('wheel', { deltaX: n % 60 < 30 ? 12 : -12, clientX: r.x + 200, clientY: r.y + 100, cancelable: true }))); })()`);
    }
    await page.eval(`[...document.querySelectorAll('.modal button')].find((b) => b.textContent === 'Close').click()`);
    await wait(300);
    await page.click('.tabs .more');
    keep('History', await click(page, `.tabs a[data-tab="history"]`, `!!document.querySelector('.chart .line')?.getAttribute('d')`));
    await page.eval(`[...document.querySelectorAll('.seg button')].find((b) => b.textContent === '1 year').id = 'year'`);
    await page.eval(`window.__old = document.querySelector('.chart .line').getAttribute('d')`);
    keep('History: 1 year', await click(page, '#year', `document.querySelector('.chart .line')?.getAttribute('d') && document.querySelector('.chart .line').getAttribute('d') !== window.__old`));
  }
  // All simulations are running while this is measured. Readings come every few seconds.
  await page.goto(`${hub.origin}/#/p/${first.id}/dashboard`);
  await page.until(`document.querySelector('.widget .switch:not([disabled])')`);
  const live = await page.eval(`(async () => {
    const frames = [];
    let changes = 0, last = 0, on = true;
    new MutationObserver(() => changes++).observe(document.querySelector('main'), { subtree: true, childList: true, characterData: true });
    const f = (t) => { if (last) frames.push(t - last); last = t; if (on) requestAnimationFrame(f); };
    requestAnimationFrame(f);
    await new Promise((r) => setTimeout(r, 15000));
    on = false;
    return { changes, frames };
  })()`);
  if (!live.changes) throw new Error('No live readings arrived.');
  note('Live readings: time per frame', live.frames, 34);
  const flips = [], busy = [];
  const flip = async (into) => {
    const before = await page.eval(`document.querySelector('.widget .switch').getAttribute('aria-checked')`);
    await page.eval(`(() => { document.querySelector('.widget .switch').closest('.widget').querySelector('.state').textContent = ''; __arm(() => /^Applied/.test(document.querySelector('.widget .switch').closest('.widget').querySelector('.state').innerText)); return 1; })()`);
    await page.click('.widget .switch');
    await page.until(`document.querySelector('.widget .switch').getAttribute('aria-checked') !== '${before}' && __click.took`, 'the switch to change');
    into.push(await page.eval('__click.took'));
    await wait(400);
  };
  for (let i = 0; i < RUNS; i++) await flip(flips);
  // Somebody else looks at 30 days of a sensor at the same time.
  let asking = true;
  const waits = []; // the hub allows 600 questions a minute
  const pings = (async () => { while (asking) { const t = performance.now(); await hub.call('GET', '/api/state'); waits.push(performance.now() - t); await wait(120); } })();
  const others = (async () => { while (asking) await hub.call('GET', `${H}43200`); })();
  try { for (let i = 0; i < RUNS; i++) await flip(busy); } finally { asking = false; await others; await pings; }
  note('Hub: a small question meanwhile', waits, 100);
  note('Switch: applied by the simulation', flips, 100);
  note('Switch, while the hub reads long histories', busy, 100);
  const opened = async (name, clear) => {
    const took = [];
    for (let i = 0; i < RUNS; i++) {
      const fresh = clear ? await fx.page({ cookies: hub.cookies, preload: PROBE }) : page;
      await fresh.goto('about:blank');
      await fresh.goto(`${hub.origin}/#/`);
      took.push(await fresh.eval(`new Promise((done) => { const look = () => (document.querySelectorAll('a.pcard:not(.add)').length === ${COUNT} ? requestAnimationFrame(() => setTimeout(() => done(performance.now()))) : setTimeout(look, 2)); look(); })`));
      if (clear) await fresh.close();
    }
    note(name, took, 1000);
  };
  await opened('First visit, overview is there', true);
  await opened('Opening the app again, overview is there', false);
  for (const [name, s] of Object.entries(seen)) { note(`${name}: responds`, s.response, 100); note(`${name}: ready`, s.took, 1000); }
  await page.eval(`location.hash = '#/'`);
  await page.until(`document.querySelectorAll('a.pcard:not(.add)').length === ${COUNT}`);
  await wait(500);
  const frames = await page.eval(`__frames(120, (i) => scrollTo(0, i * 25))`);
  note('Scrolling the overview: time per frame', frames, 34);
  note('Moving a zoomed chart: time per frame', moving, 34);
  await page.close();
  console.log(`${COUNT} projects, ${hours.toLocaleString('en-US')} hourly rows, ${RUNS} runs each, ${fx.version}\n`);
  for (const r of rows) console.log(`${r.goal === undefined ? '      ' : r.middle <= r.goal ? 'ok    ' : 'MISSED'}  ${r.name.padEnd(42)}${`${r.middle.toFixed(r.middle < 10 ? 1 : 0)} ms`.padStart(9)}   slowest ${`${r.worst.toFixed(0)} ms`.padStart(8)}${r.goal === undefined ? '' : `   goal ${r.goal} ms`}`);
} finally {
  await fx?.close();
  await hub.destroy();
}
