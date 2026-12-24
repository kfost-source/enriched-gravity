// SPDX-License-Identifier: AGPL-3.0-or-later
// Measures the app with a lot in it: many projects and a year of history, all simulated.
// Goals (docs/performance.md): a click responds within 100 ms, a screen opens within 1 second,
// and scrolling, panning and live readings stay smooth, also while the hub is busy for somebody else.
//
//   npm run measure:scale                      50 projects
//   npm run measure:scale -- --projects 10     fewer, for a quick look
//   npm run measure:scale -- --only machine    just the dosing machine: its 3D model and its control screen
//   npm run measure:scale -- --root <folder>  another copy of the app, measured the same way
//   npm run measure:scale -- --no-card        3D is drawn by the processor instead of the graphics card (Windows)
//   npm run measure:scale -- --slow 1          hub and browser share one processor core with one other busy program
//
// --slow is only a stand-in for a small computer: it takes processor time away, but memory, disk,
// network and graphics stay as fast as they are here. Nothing replaces trying the real one.
//
// Every project gets a year of hourly history. Single readings, one every 10 seconds, are only
// written for 30 days of one project and one day of the others: a full month for all would be
// 100 million rows. Each project is looked up apart, so the others hardly change its speed.
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Hub } from './lib/hub.js';
import { Firefox } from './lib/firefox.js';

const { values: opt } = parseArgs({ options: { projects: { type: 'string', default: '50' }, runs: { type: 'string', default: '5' }, slow: { type: 'string' }, only: { type: 'string' }, root: { type: 'string' }, 'no-card': { type: 'boolean', default: false } } });
const COUNT = Math.max(1, Number(opt.projects) || 50), RUNS = Math.max(1, Number(opt.runs) || 5);
const SLOW = opt.slow === undefined ? null : Math.min(8, Math.max(0, Number(opt.slow) || 0));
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
  window.__frames = (n, step) => new Promise((done, stuck) => { const until = performance.now() + 6000; setTimeout(() => stuck(new Error("The browser stopped drawing.")), 40_000); const times = []; let last = 0, i = 0; const go = (t) => { if (last) times.push(t - last); last = t; if (i++ >= n || (t > until && times.length > 9)) return done(times); step(i); requestAnimationFrame(go); }; requestAnimationFrame(go); });
  // The detailed 3D model: __model(true) waits for a click, __model() tells how long after it the
  // model was drawn and the graphics had finished. __drawn counts the pictures it is part of.
  let big = null, from = 0, tell = null, answer = null;
  window.__drawn = 0;
  const G = WebGLRenderingContext.prototype, { bufferData, drawElements, clear } = G;
  let counted = false;
  G.clear = function (...a) { counted = false; return clear.apply(this, a); };
  G.bufferData = function (...a) { if (a[1]?.byteLength > 1e6) big = this; return bufferData.apply(this, a); };
  G.drawElements = function (...a) {
    const r = drawElements.apply(this, a);
    if (big === this && !counted) {
      counted = true;
      window.__drawn++;
      if (from) { const t0 = from; from = 0; queueMicrotask(() => { this.readPixels(0, 0, 1, 1, this.RGBA, this.UNSIGNED_BYTE, new Uint8Array(4)); painted((t) => tell(t - t0)); }); }
    }
    return r;
  };
  window.__model = (arm) => { if (!arm) return answer; big = null; from = 0; answer = new Promise((r) => (tell = r)); addEventListener('click', (e) => (from = e.timeStamp), { capture: true, once: true }); return 1; };
}`;
async function click(page, selector, ready) {
  await page.until(`document.querySelector(${JSON.stringify(selector)})`, selector);
  await page.eval(`__arm(() => ${ready})`);
  await page.click(selector);
  await page.until('__click.took', `the result of clicking ${selector}`, 30_000);
  return page.eval('[__click.response, __click.took]');
}

/** Keep this program, and all it starts from now on, on one core, next to `n` programs that never rest. */
function slowDown(n) {
  const core = os.cpus().length - 1; // where a processor has fast and economical cores, the last is an economical one
  if (process.platform === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${process.pid}).ProcessorAffinity = [IntPtr]${2 ** core}`]);
  else execFileSync('taskset', ['-a', '-cp', String(core), String(process.pid)]); // Linux
  return Array.from({ length: n }, () => spawn(process.execPath, ['-e', `setInterval(() => { try { process.kill(${process.pid}, 0); } catch { process.exit(); } const t = Date.now(); while (Date.now() - t < 200); }, 0)`], { stdio: 'ignore', windowsHide: true }));
}

/** Memory held by the browser, all its parts together, in MB. */
function browserMB(pid) {
  if (process.platform !== 'win32') return NaN;
  const all = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"name='firefox.exe'\" | Select-Object ProcessId,ParentProcessId,PrivatePageCount | ConvertTo-Json"], { encoding: 'utf8' }));
  const ours = new Set([pid]);
  for (let n = 0; n !== ours.size;) { n = ours.size; for (const p of all) if (ours.has(p.ParentProcessId)) ours.add(p.ProcessId); }
  return all.filter((p) => ours.has(p.ProcessId)).reduce((sum, p) => sum + p.PrivatePageCount, 0) / 1048576;
}

const hub = await Hub.create(opt.root ? { root: path.resolve(opt.root) } : {});
let fx, rivals = [];
try {
  await hub.start();
  await hub.claim();
  const projects = [];
  for (let i = 1; i < COUNT; i++) projects.push(await hub.project(`Station ${i}`, { description: 'Used for measuring.' }));
  const machine = await hub.project('Nutrient Dosing Machine', { start: 'ndm-v3' });
  projects.push(machine);
  await hub.stop();
  console.error('writing simulated history');
  const hours = yearOfHours(hub, projects);
  for (const [i, p] of projects.entries()) hub.fillHistory(p, { minutes: i ? 1440 : 30 * 1440 });
  if (SLOW !== null) rivals = slowDown(SLOW);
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

  fx = await Firefox.launch(opt['no-card'] ? { 'webgl.angle.force-warp': true } : {});
  const page = await fx.page({ cookies: hub.cookies, preload: PROBE });
  let moving;
  const seen = {}, keep = (name, [response, took]) => { (seen[name] ||= { response: [], took: [] }).response.push(response); seen[name].took.push(took); };
  // A press at the moment somebody opens the 3D model for the first time since the hub started.
  const pump = first.channelDefs.find((c) => c.kind === 'actuator' && c.type === 'boolean'), pressed = [], loaded = [];
  for (let i = 0; i < RUNS; i++) {
    await hub.stop();
    await hub.start();
    await hub.call('GET', '/api/state');
    await wait(300);
    const t = performance.now();
    const model = new Promise((done, no) => http.get({ host: '127.0.0.1', port: hub.port, path: '/models/ndm-v3.bin', agent: false, headers: { Host: new URL(hub.origin).host, Cookie: hub.cookieHeader, 'Accept-Encoding': 'gzip, deflate, br' } }, (r) => { r.resume(); r.on('end', () => (r.statusCode === 200 ? done(performance.now() - t) : no(new Error(`The model: ${r.statusCode}`)))); }).on('error', no));
    let ready = false, slowest = 0;
    model.then(() => (ready = true), () => (ready = true));
    do {
      await wait(10);
      const from = performance.now();
      await hub.call('POST', `/api/projects/${first.id}/commands`, { channel: pump.key, value: 0 });
      slowest = Math.max(slowest, performance.now() - from);
    } while (!ready && performance.now() - t < 20_000);
    pressed.push(slowest);
    loaded.push(await model);
  }
  note('Hub: slowest press as the 3D file is first read', pressed, 100);
  note('Hub: first sending of the 3D file', loaded);
  if (opt.only !== 'machine') {
    await page.goto(`${hub.origin}/#/security`);
    await page.until(`document.querySelector('.table')`);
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
  }
  // The dosing machine: its detailed 3D model and its control screen.
  const M = `#/p/${machine.id}`, shown = [], again = [], memory = [];
  let turning, zooming, working, screen, graphics;
  for (let i = 0; i < RUNS; i++) {
    const fresh = await fx.page({ cookies: hub.cookies, preload: PROBE });
    await fresh.goto(`${hub.origin}/`);
    await fresh.until(`document.querySelector('a.pcard[href="${M}"]')`);
    await wait(1500); // what the app does once it is idle
    const open = async (into, selector) => {
      await fresh.eval('__model(true)');
      await fresh.click(selector);
      const took = await fresh.eval('Promise.race([__model(), new Promise((r) => setTimeout(r, 30_000, null))])');
      if (took === null) throw new Error('The 3D model did not appear.');
      into.push(took);
    };
    const before = browserMB(fx.proc.pid);
    await open(shown, `a.pcard[href="${M}"]`);
    await wait(1500);
    memory.push(browserMB(fx.proc.pid) - before);
    if (!i) {
      graphics = await fresh.eval(`(() => { const gl = document.createElement('canvas').getContext('webgl'); const x = gl.getExtension('WEBGL_debug_renderer_info'); return gl.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : gl.RENDERER); })()`);
      await wait(1000);
      working = await fresh.eval('__frames(240, () => {})');
      const drag = (step) => fresh.eval(`(() => { const c = document.querySelector('.twin canvas'), r = c.getBoundingClientRect(), at = (type, x) => c.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, button: 0, buttons: 1, clientX: r.x + x, clientY: r.y + r.height / 2 })); c.setPointerCapture = () => {}; ${step} })()`);
      const before = await fresh.eval('__drawn');
      turning = await drag(`at('pointerdown', 300); return __frames(180, (n) => at('pointermove', 300 + n * 3)).then((f) => { at('pointerup', 840); return f; });`);
      if (!((await fresh.eval('__drawn')) - before > 9)) throw new Error('The 3D model did not turn.');
      zooming = await drag(`return __frames(120, (n) => c.dispatchEvent(new WheelEvent('wheel', { deltaY: n < 60 ? -40 : 40, clientX: r.x + 400, clientY: r.y + 300, bubbles: true, cancelable: true })));`);
    }
    keep('Machine: its control screen', await click(fresh, `.tabs a[href="${M}/dashboard"]`, `!!document.querySelector('svg.mimic')`));
    if (!i) { await wait(500); screen = await fresh.eval('__frames(900, () => {})'); }
    await open(again, '.tabs a[data-tab="twin"], .tabs a');
    await fresh.close();
  }
  for (const [name, s] of Object.entries(seen)) { note(`${name}: responds`, s.response, 100); note(`${name}: ready`, s.took, 1000); }
  note('Machine: 3D model is there, first time', shown, 1000);
  note('Machine: 3D model is there, again', again, 1000);
  note('Machine: 3D page left alone, per frame', working, 34);
  note('Machine: turning the model, per frame', turning, 34);
  note('Machine: zooming the model, per frame', zooming, 34);
  note('Machine: live control screen, per frame', screen, 34);
  await page.goto(`${hub.origin}/#/`);
  await page.until(`document.querySelectorAll('a.pcard:not(.add)').length === ${COUNT}`);
  await wait(500);
  const frames = await page.eval(`__frames(120, (i) => scrollTo(0, i * 25))`);
  note('Scrolling the overview: time per frame', frames, 34);
  if (moving) note('Moving a zoomed chart: time per frame', moving, 34);
  await page.close();
  console.log(`${COUNT} projects, ${hours.toLocaleString('en-US')} hourly rows, ${RUNS} runs each, ${fx.version}, graphics: ${graphics}${SLOW === null ? '' : `\nSlowed down: one processor core, shared with ${SLOW} other busy program${SLOW === 1 ? '' : 's'}. Only a stand-in for a small computer.`}\n`);
  console.log(`Memory the 3D page adds in the browser: ${memory.map((m) => Math.round(m)).join(', ')} MB\n`);
  for (const r of rows) console.log(`${r.goal === undefined ? '      ' : r.middle <= r.goal ? 'ok    ' : 'MISSED'}  ${r.name.padEnd(42)}${`${r.middle.toFixed(r.middle < 10 ? 1 : 0)} ms`.padStart(9)}   slowest ${`${r.worst.toFixed(0)} ms`.padStart(8)}${r.goal === undefined ? '' : `   goal ${r.goal} ms`}`);
} finally {
  for (const p of rivals) p.kill();
  await fx?.close();
  await hub.destroy();
}
