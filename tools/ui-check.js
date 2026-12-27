// SPDX-License-Identifier: AGPL-3.0-or-later
// Opens every screen in a real browser (Firefox) at desktop and phone size, light and dark, on a
// throwaway hub, and checks what a person would notice: errors, sideways scrolling, charts that
// update in place, and what happens when the hub stops and comes back.
//
//   npm run check:ui                      checks only
//   npm run check:ui -- --shots <folder>  also saves a picture of each screen
//   npm run check:ui -- --failed <folder> saves a picture of the screen when a check fails
//   npm run check:ui -- --minutes <n>     gives up after so long (10 unless said) and tells where it was
//   npm run check:ui -- --axe <file>      also runs the accessibility checker axe-core, see test/axe
// A new screen only has to be added in furnish(): every check of all screens then includes it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Hub, running as started } from './lib/hub.js';
import { Firefox, asked, lastUsed } from './lib/firefox.js';
import { accessChecks } from './lib/access-check.js';
import { offlineChecks } from './lib/offline-check.js';
import { alertChecks } from './lib/alerts-check.js';
import { fullChartChecks } from './lib/chart-check.js';
import { wordsChecks } from './lib/words-check.js';
import { aiChecks } from './lib/ai-check.js';
import { connectChecks } from './lib/connect-check.js';
import { firstChecks } from './lib/first-check.js';
import { boardChecks } from './lib/board-check.js';
import { namesChecks } from './lib/names-check.js';
import { sameChecks } from './lib/same-check.js';
import { tidyChecks } from './lib/tidy-check.js';
import { copyChecks } from './lib/copy-check.js';
import { homeChecks } from './lib/home-check.js';
import { lateChecks } from './lib/late-check.js';
import { sourceChecks } from './lib/source-check.js';
import { lookBackChecks } from './lib/look-back-check.js';
import { manyChecks } from './lib/many-check.js';
import { LEFTOVER, signInChecks } from './lib/signin-check.js';
import { reachChecks } from './lib/reach-check.js';
import { twinChecks } from './lib/twin-check.js';
import { colorChecks } from './lib/colors-check.js';

const { values: opt } = parseArgs({ options: { shots: { type: 'string' }, failed: { type: 'string' }, axe: { type: 'string' }, minutes: { type: 'string', default: '10' } } });
if (opt.shots) fs.mkdirSync(opt.shots, { recursive: true });
const minutes = Number(opt.minutes);
if (!(minutes > 0)) throw new Error('--minutes needs a number above 0.');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const says = (e) => String(e?.message ?? e);
/** Waits only so long, because a browser that hangs would not answer this either. */
const picture = (name, context) => opt.failed && fx && Promise.race([fx.pictures(opt.failed, name, context), wait(10_000).then(() => { throw new Error('no answer'); })])
  .catch((e) => console.log(`      No picture: ${e.message}`));
const LIMIT_MS = 150_000; // the slowest check waits up to two minutes for the app to recover
const running = new Set();
let finished = 'the start', over = false;
const never = new Promise(() => {});
async function check(name, fn) {
  const used = new Set(), from = Date.now();
  let timer;
  running.add(name);
  try {
    await Promise.race([lastUsed.run(used, fn), new Promise((_, no) => { timer = setTimeout(() => no(new Error('No end after 150 seconds.')), LIMIT_MS); })]);
    console.log(`ok    ${name}`);
  } catch (e) {
    if (over) await never; // the time is up, and only the clean-up goes on
    failed++;
    console.log(`FAIL  ${name}\n      ${says(e).split('\n').slice(0, 6).join('\n      ')}`);
    const refused = asked.filter((x) => x.status === 429 && x.at >= from).map((x) => x.url);
    if (refused.length) console.log(`      Meanwhile a test hub refused ${refused.length} requests with 429, too many: ${[...new Set(refused)].slice(0, 3).join(', ')}`);
    if (used.size) await picture(name, [...used].at(-1));
  } finally {
    clearTimeout(timer);
    running.delete(name);
    finished = `"${name}"`;
  }
}

// A step between two checks can hang as well. Then this says where, instead of leaving no result at all.
const whole = setTimeout(async () => {
  over = true;
  console.log(`FAIL  not done after ${minutes} minutes\n      ${running.size ? `Still running: ${[...running].join('; ')}` : 'No check was running.'}\n      The last one that ended: ${finished}`);
  await picture('not done');
  // Every check has hubs of its own. What does not end by itself is ended, so that nothing goes on after this.
  await Promise.race([Promise.allSettled([...started].map((x) => (x instanceof Hub ? x.destroy() : x.close()))), wait(10_000)]);
  for (const x of started) x.proc?.kill('SIGKILL');
  process.exit(1);
}, minutes * 60_000);

/** An owner and projects for a started hub, and every screen with them: its name, its address and what it shows when it is ready. */
async function furnish(hub) {
  await hub.claim();
  const rack = await hub.project('Pump station', { description: 'Two basins, a pump and its sensors.' });
  const machine = await hub.project('Nutrient Dosing Machine', { start: 'ndm-v3' });
  hub.fillHistory(rack, { minutes: 24 * 60, everySec: 60 });
  const P = `#/p/${rack.id}`;
  const screens = [
    ['overview', '#/', '.pcard:not(.add)'], ['twin', P, '.twin-label.placed'], ['dashboard', `${P}/dashboard`, '.widget:not(.stale) .sparkline .line[d]'],
    ['history', `${P}/history`, '.chart .line[d]'],
    ['automation', `${P}/automation`, 'main section.card h2 + .chip'], ['guide', `${P}/guide`, '.step'], ['plants', `${P}/plants`, '.btn.primary'], ['dosing', `${P}/dosing`, '.btn.primary'], ['hardware', `${P}/hardware`, '.connect .linked > li'], ['project-ai', `${P}/ai`, 'textarea'], ['settings', `${P}/settings`, '.form-grid'],
    ['new-project', '#/new', '.scale'], ['ai', '#/ai', '.split'], ['online', '#/online', '.split'], ['security', '#/security', '.log tbody tr'], ['alerts', '#/alerts', '.alert, .blank'], ['app-settings', '#/settings', '.appearance'],
    ['machine', `#/p/${machine.id}/dashboard`, 'svg.mimic'], ['machine-twin', `#/p/${machine.id}`, '.twin-label.placed'],
  ];

  // Live hardware, played by a pretend controller that reports only when told to.
  const live = await hub.project('Workshop air', { description: 'On live hardware.' });
  const report = await hub.controller(live);
  // Equipment that sends readings, for the list on the Hardware tab.
  const { secret } = await hub.call('POST', `/api/projects/${rack.id}/links`, { name: 'Compressor', connector: 'python' });
  await fetch(`${hub.origin}/api/in/${secret}?pressure=6.5`);
  const written = await hub.project('Water tank', { description: 'For trying the forms.' });
  await hub.call('PATCH', `/api/projects/${written.id}`, { sim: false });
  return { hub, rack, machine, live, report, written, screens };
}
const furnished = async () => {
  const hub = await Hub.create();
  try {
    await hub.start();
    return await furnish(hub);
  } catch (e) {
    await hub.destroy();
    throw e;
  }
};

const hub = await Hub.create();
let fx;
try {
  await hub.start();
  const gateOrigin = hub.origin;
  fx = await Firefox.launch({}, { watch: true });
  console.log(fx.version);

  // Signed out first: the setup screen.
  for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
    await check(`${size}: first-time setup`, async () => {
      const page = await fx.page({ width, height });
      await page.goto(gateOrigin);
      await page.until(`document.querySelector('.gate-panel input')`);
      assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
      if (opt.shots) await page.screenshot(path.join(opt.shots, `${size}-setup.png`));
      await page.close();
    });
  }

  const { rack, machine, live, report, written, screens: SCREENS } = await furnish(hub);
  const P = `#/p/${rack.id}`, L = `#/p/${live.id}`;
  const sensor = live.channelDefs.find((c) => c.kind === 'sensor' && c.type === 'number'), pump = live.channelDefs.find((c) => c.kind === 'actuator' && c.type === 'boolean');
  const near = (f) => Math.round(sensor.min + (sensor.max - sensor.min) * f);
  const shownNow = `parseFloat(document.querySelector('.widget[data-key="${sensor.key}"] .val').innerText)`;
  async function liveChecks() {
    const page = await fx.page({ cookies: hub.cookies });
    const go = (hash, ready) => page.eval(`location.hash = ${JSON.stringify(hash)}`).then(() => page.until(`document.querySelector(${JSON.stringify(ready)})`));
    await report({ [sensor.key]: near(0.4), [pump.key]: 0 });
    await page.goto(`${hub.origin}/${L}/dashboard`);
    await check('reopening a dashboard shows the newest reading, not the remembered one', async () => {
      await page.until(`${shownNow} === ${near(0.4)}`, 'the first reading');
      await go('#/', '.pcard:not(.add)');
      await report({ [sensor.key]: near(0.6), [pump.key]: 1 });
      await go(`${L}/dashboard`, '.widget .val');
      await page.until(`${shownNow} === ${near(0.6)}`, 'the newer reading', 3000);
      assert.equal(await page.eval(`document.querySelector('.widget[data-key="${pump.key}"] .switch').getAttribute('aria-checked')`), 'true');
    });
    await check('a command that is not delivered puts the switch back', async () => {
      await report({ [sensor.key]: near(0.6), [pump.key]: 0 });
      await page.until(`document.querySelector('.widget[data-key="${pump.key}"] .switch').getAttribute('aria-checked') === 'false'`);
      await page.click(`.widget[data-key="${pump.key}"] .switch`);
      await page.until(`document.querySelector('.widget[data-key="${pump.key}"] .state').innerText.startsWith('Not confirmed')`, 'the hub to give up', 45_000);
      assert.equal(await page.eval(`document.querySelector('.widget[data-key="${pump.key}"] .switch').getAttribute('aria-checked')`), 'false');
    });
    await check('a press carries its own time and source, and presses keep their order', async () => {
      const W = `.widget[data-key="${pump.key}"]`, press = () => page.eval(`document.querySelector('${W} .switch').click()`);
      // Several presses at a fixed pace, made within the page: on a busy computer, each call from here takes too long.
      const presses = (...pauses) => page.eval(`(async () => { for (const ms of ${JSON.stringify(pauses)}) { await new Promise((r) => setTimeout(r, ms)); document.querySelector('${W} .switch').click(); } return 1; })()`);
      // New readings, so that no sensor goes silent meanwhile: the list of those moves the page, and holds a press back.
      await report({ [sensor.key]: near(0.6), [pump.key]: 0 });
      await page.until(`!document.querySelector('.widget[data-key="${sensor.key}"]').classList.contains('stale')`, 'the new reading');
      await wait(800);
      // Answers are made up and slow, and what is sent is written down.
      await page.eval(`(() => { const real = window.fetch; window.__sent = []; window.__answer = { status: 200, body: { status: 'sent', source: 'live hardware' } };
        window.fetch = async (u, o) => { if (!String(u).endsWith('/commands')) return real(u, o); __sent.push({ ...JSON.parse(o.body), at: performance.now() }); await new Promise((r) => setTimeout(r, 600)); return new Response(JSON.stringify(__answer.body), { status: __answer.status, headers: { date: new Date().toUTCString() } }); }; return 1; })()`);
      // On: sent. Off: sent at once, without waiting for the first. On: waits. Off: at once, and the waiting "on" is dropped.
      await presses(0, 0, 0, 0);
      await wait(200);
      assert.deepEqual((await page.eval('__sent')).map((x) => x.value), [1, 0, 0]);
      await wait(1500);
      const sent = await page.eval('__sent');
      assert.equal(sent.length, 3, 'a dropped press was sent after all');
      assert.ok(sent.every((x) => x.source === 'live hardware'));
      // The hub started moments ago, so its clock and this computer's agree.
      assert.ok(Math.abs(sent[0].pressed - Date.now()) < 5000, `pressed ${sent[0].pressed}`);
      await presses(0, 100, 0); // on, off, and on again: that one waits, and keeps the time of its own press
      await wait(1500);
      const last = (await page.eval('__sent')).slice(3);
      assert.deepEqual(last.map((x) => x.value), [1, 0, 1]);
      assert.ok(last[2].at - last[0].at > 500, 'it did not wait');
      assert.ok(last[2].pressed - last[0].pressed < 450, 'the time of sending was used, not of the press');
      const says = (text) => page.until(`document.querySelector('${W} .state').innerText.includes(${JSON.stringify(text)})`, text);
      await page.eval(`(__answer = { status: 200, body: { status: 'acked', source: 'simulation' } }, 1)`);
      await press();
      await says('went to the simulation');
      await page.eval(`(__answer = { status: 409, body: { error: 'too_late', message: 'This press reached the hub too late.' } }, 1)`);
      await press();
      await says('Not sent: This press reached the hub too late.');
      await wait(1500);
      assert.equal((await page.eval('__sent')).length, 8, 'a refused press was sent again');
    });
    await check('"off" is sent at once by a slider, and without the time of the hub', async () => {
      // A widget by itself, whose answers take a while.
      const sent = await page.eval(`import('/js/widgets.js').then(async ({ createWidget }) => {
        const sent = [], from = performance.now(); let pressed = 1;
        const make = (ch) => { const w = createWidget({ key: 'x', label: 'x', kind: 'actuator', unit: '', min: 0, max: 100, step: 1, ...ch }, { losses: () => 0, press: () => ({ source: 'live hardware', pressed }), command: (key, value) => { sent.push([value, performance.now() - from < 300]); return new Promise((r) => setTimeout(() => r({ status: 'sent' }), 600)); } }); document.body.append(w.el); return w.el; };
        const el = make({ type: 'number' }), range = el.querySelector('input'), set = (v) => { range.value = v; range.dispatchEvent(new Event('input')); el.querySelector('.primary').click(); };
        set(100); await new Promise((r) => setTimeout(r, 100)); set(0);
        pressed = undefined;
        const sw = make({ type: 'boolean', max: 1 }).querySelector('.switch');
        sw.click(); // on: refused, and put back
        sw.setAttribute('aria-checked', 'true');
        sw.click(); // off
        await new Promise((r) => setTimeout(r, 900));
        return sent;
      })`);
      assert.deepEqual(sent, [[100, true], [0, true], [0, true]]);
    });
    await check('an output with a range has a button that sends exactly its safe value', async () => {
      const seen = await page.eval(`import('/js/widgets.js').then(async ({ createWidget }) => {
        const seen = [];
        for (const [min, max, safe] of [[-30, 100], [0, 100], [10, 40], [0, 100, 40], [-1, 1, 0.123]]) {
          let own; const sent = [];
          const w = createWidget({ key: 'x', label: 'Valve', kind: 'actuator', type: 'number', unit: '%', min, max, step: (max - min) / 100, precision: 0 }, { losses: () => 0, off: safe === undefined ? undefined : () => own, press: () => ({ source: 'live hardware' }), command: async (key, value) => { sent.push(value); return { status: 'acked' }; } });
          own = safe; // the owner sets it while the page is open
          document.body.append(w.el);
          w.tick(Date.now());
          const off = w.el.querySelector('[data-off]'), range = w.el.querySelector('input'), apply = w.el.querySelector('.primary');
          range.value = max; range.dispatchEvent(new Event('input'));
          off.click(); // needs no time of the hub, and drops the setting that was being chosen
          await new Promise((r) => setTimeout(r, 20));
          w.lock(true);
          seen.push([off.textContent, off.getAttribute('aria-label'), sent.join(), apply.disabled, off.disabled, !!off.dataset.tip]);
          w.el.remove();
        }
        return seen;
      })`);
      const rest = [true, true, true];
      assert.deepEqual(seen, [['Off', 'Valve: Off', '0', ...rest], ['Off', 'Valve: Off', '0', ...rest], ['Set to 10 %', 'Valve: Set to 10 %', '10', ...rest],
        ['Set to 40 %', 'Valve: Set to 40 %', '40', ...rest], ['Set to 0.123 %', 'Valve: Set to 0.123 %', '0.123', ...rest]]);
    });
    await check('while the hub does not know the safe values, nothing claims that an output is off', async () => {
      const seen = await page.eval(`import('/js/widgets.js').then(async ({ createWidget }) => {
        const seen = [];
        for (const type of ['number', 'boolean']) {
          let unknown = true; const sent = [];
          const w = createWidget({ key: 'x', label: 'Air pump', kind: 'actuator', type, unit: type === 'number' ? '%' : '', min: 0, max: type === 'number' ? 100 : 1, step: 1 }, { losses: () => 0, off: () => 0, safeUnknown: () => unknown, press: () => ({ source: 'live hardware', pressed: 1 }), command: async (key, value) => { sent.push(value); return { status: 'acked' }; } });
          document.body.append(w.el);
          const b = w.el.querySelector('[data-off]') ?? w.el.querySelector('.switch'), state = w.el.querySelector('.state');
          w.update(1, Date.now());
          const label = b.textContent;
          b.click();
          await new Promise((r) => setTimeout(r, 20));
          const said = state.textContent;
          unknown = false;
          w.tick(Date.now());
          seen.push([label, said, b.textContent, sent.join()]);
          w.el.remove();
        }
        return seen;
      })`);
      const said = 'Each controller used its own safe value, which may not be off.';
      assert.deepEqual(seen, [['Set to safe value', said, 'Off', '0'], ['', said, '', '0']]);
    });
    await page.close();
  }
  async function aboutCheck() {
    await check('Settings end with the version, and a link to the notes for it that exist', async () => {
      const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      const page = await fx.page({ cookies: hub.cookies });
      await page.goto(`${hub.origin}/#/settings`);
      await page.until(`document.querySelector('.about')`);
      const [last, said, link, address] = await page.eval(`(() => { const e = document.querySelector('.about'), a = e.querySelector('a'); return [!e.nextElementSibling, e.querySelector('dd').innerText, a.innerText, a.href]; })()`);
      assert.deepEqual([last, said, link], [true, version, `What changed in version ${version}`]);
      const [file, heading] = address.replace('https://github.com/kfost-source/enriched-gravity/blob/main/', '').split('#');
      const headings = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').match(/^#+ .+$/gm).map((x) => x.replace(/^#+ /, '').toLowerCase().replace(/[^\w -]/g, '').replace(/ /g, '-')); // as GitHub makes them
      assert.ok(headings.includes(heading), `${file} has no heading #${heading}`);
      await page.close();
    });
  }
  async function formChecks() {
    const page = await fx.page({ cookies: hub.cookies });
    const guide = written.guide.steps[0].id;
    await page.goto(`${hub.origin}/#/p/${written.id}/ai`);
    await page.until(`document.querySelector('textarea')`);
    await check('unsaved text survives changes made elsewhere', async () => {
      await page.eval(`(() => { const t = document.querySelector('textarea'); t.focus(); t.value = 'my unsaved words'; t.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
      await hub.call('POST', `/api/projects/${written.id}/steps/${guide}`, { done: true });
      await wait(600);
      assert.equal(await page.eval(`document.querySelector('textarea').value`), 'my unsaved words');
      assert.equal(await page.eval(`!!document.querySelector('main .notice.warn:not(.hidden):not(.linkbar)')`), false, 'warned about an unrelated change');
      await hub.call('PATCH', `/api/projects/${written.id}`, { brief: 'written on another device' });
      await page.until(`document.querySelector('main').innerText.includes('changed somewhere else')`);
      assert.equal(await page.eval(`document.querySelector('textarea').value`), 'my unsaved words');
      await page.eval(`[...document.querySelectorAll('main .notice button')].find((b) => b.innerText.includes('latest')).click()`);
      await page.until(`document.querySelector('textarea').value === 'written on another device'`);
    });
    await check('saving a brief does not warn about itself', async () => {
      await page.eval(`(() => { const t = document.querySelector('textarea'); t.value = 'saved words'; t.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
      await page.click('main .btn.primary');
      await page.until(`document.querySelector('.toast')?.innerText.includes('Brief saved')`);
      await wait(600);
      assert.equal(await page.eval(`document.querySelector('main').innerText.includes('changed somewhere else')`), false);
      assert.equal(await page.eval(`document.querySelector('textarea').value`), 'saved words');
    });
    await check('the Hardware tab does not move after it has appeared', async () => {
      const where = `Math.round(document.querySelector('main .seg')?.getBoundingClientRect().y + scrollY)`;
      await page.eval(`(() => { const o = new MutationObserver(() => { if (!document.querySelector('main .seg')) return; o.disconnect(); window.__first = ${where}; }); o.observe(document.querySelector('main'), { childList: true, subtree: true }); return 1; })()`);
      await page.click('.tabs .more');
      await page.click('.tabs a[data-tab="hardware"]');
      await page.until(`document.querySelector('main .seg') && document.querySelector('.card.connect')`);
      await wait(500);
      assert.equal(await page.eval(where), await page.eval('window.__first'));
    });
    await check('a refused data source change is not shown as done', async () => {
      await page.eval(`(() => { window.__fetch = fetch; window.fetch = (u, o) => (o?.method === 'PATCH' ? Promise.reject(new TypeError('blocked')) : __fetch(u, o)); return 1; })()`);
      await page.click('main .seg button[data-v="sim"]');
      await page.until(`document.querySelector('main .seg button[data-v="live"]').getAttribute('aria-pressed') === 'true' && document.querySelector('.toast.bad, .toast')?.innerText.includes('Not changed')`);
    });
    await page.close();
  }
  async function chartChecks() {
    const page = await fx.page({ cookies: hub.cookies });
    await page.goto(`${hub.origin}/`);
    // The chart is given made-up answers directly, so odd shapes of data can be tried.
    const draw = (points, more = '') => page.eval(`(async () => {
      const { createChart } = await import('/js/chart.js'), { api } = await import('/js/api.js');
      const now = Date.now(); api.get = async (p) => { const m = Number(/minutes=(\\d+)/.exec(p)[1]); return { points: (${points})(now).filter((q) => q[0] > now - m * 60000) }; };
      document.querySelector('#t')?.remove(); const box = document.createElement('div'); box.id = 't'; box.style.width = '600px'; document.body.prepend(box);
      const c = createChart('p', { key: 'k', label: 'K', unit: 'pH', type: 'number', min: 0, max: 14, precision: 1 }); box.append(c.el);
      const settle = async () => { for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 250)); if (!box.querySelector('.skel:not(.hidden)')) return; } }; await settle(); ${more}
      const out = { line: box.querySelector('.line').getAttribute('d') || '', text: box.innerText, icon: box.querySelector('.blank svg')?.getBoundingClientRect().width || 0 }; c.destroy(); box.remove(); return out; })()`);
    await check('charts cope with one reading, slow readings and none', async () => {
      const one = await draw('(n) => [[n - 60000, 6]]');
      assert.match(one.line, /^M[\d.]+ [\d.]+m-2 0a2 2 [^M]+$/);
      const slow = await draw('(n) => Array.from({ length: 15 }, (_, i) => [n - (15 - i) * 180000, 6 + i / 10])');
      assert.equal(slow.line.split('L').length, 15, 'readings three minutes apart are joined');
      const old = await draw('(n) => [[n - 7200000, 5], [n - 7100000, 7]]');
      assert.match(old.text, /No readings in this period/);
      assert.doesNotMatch(old.text, /\d pH/);
      assert.ok(old.icon > 0 && old.icon < 60, `icon is ${old.icon} px wide`);
      const day = await draw('(n) => [[n - 7200000, 5], [n - 7100000, 7]]', `box.querySelectorAll('.seg button')[2].click(); await settle();`);
      assert.match(day.text, /Latest, 1 hour ago/);
    });
    await page.close();
  }

  await Promise.all([liveChecks(), aboutCheck(), formChecks(), chartChecks(), twinChecks(fx, hub, machine, check), colorChecks(fx, hub, SCREENS, check), ...[['desktop', 1280, 800], ['phone', 390, 844]].flatMap(([size, width, height]) => ['dark', 'light'].map(async (theme) => {
    const page = await fx.page({ width, height, cookies: hub.cookies, preload: `() => { try { localStorage.setItem('eg-theme', '${theme}'); } catch {} }` });
    await page.goto(`${hub.origin}/`);
    for (const [name, hash, ready] of SCREENS) {
      await check(`${size}, ${theme}: ${name}`, async () => {
        await page.eval(`location.hash = ${JSON.stringify(hash)}`);
        await page.until(`document.querySelector(${JSON.stringify(ready)}) && !document.querySelector('.skeleton')`, `${name} to load`);
        assert.equal(await page.eval('document.documentElement.dataset.theme'), theme);
        const wide = await page.eval('document.documentElement.scrollWidth - innerWidth');
        assert.ok(wide <= 0, `scrolls sideways by ${wide} px`);
        assert.equal(await page.eval(LEFTOVER), null, 'a missing value is printed');
        if (size === 'phone') {
          assert.equal(await page.eval(`[...document.querySelectorAll('.nav.primary a')].filter((a) => a.getBoundingClientRect().height < 44 || !a.innerText.trim()).length`), 0, 'small or unlabelled navigation');
        }
        if (opt.shots) { await wait(400); await page.screenshot(path.join(opt.shots, `${size}-${theme}-${name}.png`), name === 'dashboard' && size === 'phone'); }
      });
    }
    await page.close();
  }))]);

  await accessChecks({ fx, furnished, check, axe: opt.axe });

  // Each has its own hub, and all spend most of their time waiting.
  await Promise.all([offlineChecks(fx, check, opt.shots), fullChartChecks(fx, check, opt.shots), alertChecks(fx, check, opt.shots, opt.axe), wordsChecks(fx, check, opt.shots), lateChecks(fx, check), connectChecks(fx, check, opt.shots, opt.axe), aiChecks(fx, check, opt.shots, opt.axe), boardChecks(fx, check, opt.shots, opt.axe), firstChecks(fx, check, opt.shots, opt.axe), sourceChecks(fx, check, opt.shots, opt.axe), manyChecks(fx, check, opt.shots, opt.axe), lookBackChecks(fx, check, opt.shots, opt.axe), copyChecks(fx, check, opt.shots, opt.axe), signInChecks(fx, check, opt.shots, opt.axe), reachChecks(fx, check, opt.shots, opt.axe), tidyChecks(fx, check, opt.shots, opt.axe), namesChecks(fx, check, opt.shots), sameChecks(fx, check, opt.shots), homeChecks(fx, check, opt.shots, opt.axe)]);

  const page = await fx.page({ cookies: hub.cookies });
  await page.goto(`${hub.origin}/${P}/dashboard`);
  const LINE = `.widget:not(.stale) .sparkline .line[d]`;
  await page.until(`document.querySelector('${LINE}')`);
  await check('charts update without redrawing the page', async () => {
    await wait(800);
    await page.eval(`(() => { window.__n = 0; window.__line = document.querySelector('${LINE}'); window.__d = __line.getAttribute('d'); new MutationObserver((l) => { for (const m of l) for (const x of m.addedNodes) if (x.nodeType === 1) __n++; }).observe(document.body, { childList: true, subtree: true }); return 1; })()`);
    await wait(3300);
    assert.equal(await page.eval(`__line.isConnected && __line.getAttribute('d') !== __d`), true, 'the line did not move');
    assert.equal(await page.eval('__n'), 0, 'elements were added while only values changed');
  });
  await check('the 3D view shows its first picture, whatever arrives first, and again after it was hidden', async () => {
    const page = await fx.page({ cookies: hub.cookies, preload: String(() => {
      // The browser may report "hidden" and "visible" in one go; the model comes late, and there is no room at first.
      const Watch = window.IntersectionObserver, get = window.fetch;
      window.IntersectionObserver = class extends Watch { constructor(fn, o) { super((seen, me) => fn([{ isIntersecting: false }, ...seen], me), o); } };
      window.fetch = async (url, ...rest) => { if (String(url).includes('/models/')) await new Promise((r) => setTimeout(r, 1500)); return get(url, ...rest); };
      document.addEventListener('DOMContentLoaded', () => { document.body.style.display = 'none'; setTimeout(() => { document.body.style.display = ''; }, 1000); });
    }) });
    await page.goto(`${hub.origin}/#/p/${machine.id}`);
    await page.until(`document.querySelector('.twin-label.placed')`, 'the first picture');
    await page.eval(`(() => { document.querySelector('.twin').style.display = 'none'; return 1; })()`);
    await wait(300);
    await page.eval(`(() => { document.querySelectorAll('.twin-label.placed').forEach((e) => e.classList.remove('placed')); document.querySelector('.twin').style.display = ''; return 1; })()`);
    await page.until(`document.querySelector('.twin-label.placed')`, 'a picture after it was hidden');
    await page.close();
  });
  await check('the dashboard of the machine fits and stays readable at every common width, whatever the menu', async () => {
    await Promise.all(['full', 'icons', 'tabs'].map(async (menu) => {
      const page = await fx.page({ width: 1024, height: 800, cookies: hub.cookies, preload: `() => { try { localStorage.setItem('eg-menu', '${menu}'); } catch {} }` });
      await page.goto(`${hub.origin}/#/p/${machine.id}/dashboard`);
      await page.until(`document.querySelector('svg.mimic')`);
      const same = await page.eval(`(() => { const [a, b] = ['wide', 'narrow'].map((k) => [...document.querySelectorAll('svg.mimic.' + k + ' .device')].map((e) => e.dataset.tag).join()); return a.length > 100 && a === b; })()`);
      assert.ok(same, 'the two drawings of the flow show different devices');
      for (const width of [390, 768, 1024, 1152, 1280, 1366, 1440, 1536, 1920]) {
        await page.resize(width, 800);
        await page.until(`innerWidth === ${width}`);
        const { shown, cut, says, smallest, tiles, broken } = await page.eval(`(() => {
          document.querySelectorAll('.hmi .stat .value')[1].firstChild.textContent = '18.88'; // a long reading
          const flows = [...document.querySelectorAll('svg.mimic')].filter((e) => e.getBoundingClientRect().width), svg = flows[0], scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
          const all = [...document.querySelectorAll('.hmi .stat:not(.wide)')], line = (e) => parseFloat(getComputedStyle(e).lineHeight);
          return { shown: flows.length, cut: svg.getBoundingClientRect().width - svg.parentNode.clientWidth, says: document.querySelector('.flow-more').offsetHeight > 0,
            smallest: Math.min(...[...svg.querySelectorAll('text')].map((e) => parseFloat(getComputedStyle(e).fontSize))) * scale,
            tiles: new Set(all.map((e) => [Math.round(e.getBoundingClientRect().width), e.offsetHeight].join('x'))).size,
            broken: all.filter((e) => e.scrollWidth > e.clientWidth || e.querySelector('.value').offsetHeight > line(e.querySelector('.value')) * 1.5).map((e) => e.innerText) };
        })()`);
        const where = `${width} px, menu "${menu}"`;
        assert.equal(shown, 1, `${where}: drawings of the flow`);
        assert.ok(smallest > 10.9, `${where}: words of ${smallest.toFixed(1)} px in the process flow`);
        assert.equal(says, cut >= 1, `${where}: ${Math.round(cut)} px of the flow are out of sight, and the sign for it is ${says ? '' : 'not '}there`);
        if (width >= 1280) assert.ok(!says, `${where}: the flow does not fit`);
        assert.deepEqual([tiles, broken], [1, []], `${where}: uneven tiles or a broken reading`);
      }
      await page.close();
    }));
  });
  await check('the menu can be open, icons only or tabs on top, and is remembered', async () => {
    const shape = () => page.eval(`(() => { const r = document.querySelector('.side').getBoundingClientRect(); return [Math.round(r.width), r.height < 60, document.documentElement.scrollWidth <= innerWidth]; })()`);
    const choose = async (mode) => { await page.click('.side-foot .drop > button'); await page.click(`.side-foot [data-menu-mode="${mode}"]`); await wait(80); };
    await choose('icons');
    assert.deepEqual(await shape(), [68, false, true]);
    await choose('tabs');
    assert.deepEqual((await shape()).slice(1), [true, true]);
    const tabs = await page.eval(`(() => { const middle = (el) => { const r = document.createRange(); r.selectNodeContents(el); const b = r.getBoundingClientRect(); return b.top + b.height / 2; };
      const shown = [...document.querySelector('.brand').children].find((x) => x.getBoundingClientRect().width > 2);
      return [...document.querySelectorAll('.side .nav a:not(.alert-flag)')].map((a) => [Math.round(a.getBoundingClientRect().width), Math.abs(middle(a.querySelector('.lbl, .name')) - middle(shown)) <= 1]); })()`);
    assert.ok(tabs.length > 5 && tabs.every(([w, level]) => w === tabs[0][0] && level), `tabs of unequal width, or not level with the logo: ${JSON.stringify(tabs)}`);
    const covered = await page.eval(`[...document.querySelectorAll('.nav.primary a, .alert-flag, .nav.projects a.active')].filter((a) => { const r = a.getBoundingClientRect(); return [r.left + 12, r.right - 12].some((x) => !a.contains(document.elementFromPoint(x, r.top + r.height / 2))); }).map((a) => a.innerText)`);
    assert.deepEqual(covered, [], 'covered by another tab');
    await page.reload();
    await page.until(`document.querySelector('${LINE}')`);
    assert.deepEqual((await shape()).slice(1), [true, true], 'forgotten after a reload');
    await choose('full');
    assert.deepEqual(await shape(), [256, false, true]);
  });
  await check('the logo can be hidden, and the menu moves into its place', async () => {
    const first = () => page.eval(`(() => { const [a, b] = ['.brand', '.nav.primary a'].map((x) => document.querySelector(x).getBoundingClientRect()); return [a.width > 0, Math.round(b.left), Math.round(b.top), Math.round(b.width), document.documentElement.scrollWidth <= innerWidth]; })()`);
    for (const mode of ['full', 'icons', 'tabs']) {
      await page.eval(`(window.egLogo.set('shown'), window.egMenu.set('${mode}'), 1)`);
      const [seen, x, y, w] = await first();
      assert.equal(seen, true, mode);
      await page.eval(`(window.egLogo.set('hidden'), 1)`);
      const [still, x2, y2, w2, fits] = await first();
      assert.deepEqual([still, fits], [false, true], mode);
      assert.ok(mode === 'tabs' ? x2 < 20 && w2 >= w : x2 === x && y2 < y - 25, `${mode}: from ${x}, ${y} (${w} wide) to ${x2}, ${y2} (${w2} wide)`);
    }
    await page.reload();
    await page.until(`document.querySelector('${LINE}')`);
    assert.equal((await first())[0], false, 'forgotten after a reload');
    await page.eval(`(location.hash = '#/settings', 1)`);
    await page.until(`document.querySelector('.appearance [data-v="shown"]')`);
    await page.click('.appearance [data-v="shown"]');
    assert.equal((await first())[0], true, 'the switch on the Settings page does not work');
    await page.eval(`(window.egMenu.set('full'), location.hash = '${P}/dashboard', 1)`);
    await page.until(`document.querySelector('${LINE}')`);
  });
  await check('everything to press in the menus says what it is for', async () => {
    const silent = await page.eval(`[...document.querySelectorAll('.side a, .side button, .tabbar a, .tabbar button, .page-head a, .page-head button')].filter((b) => !b.dataset.tip && !b.closest('.side .drop-list')).map((b) => b.outerHTML.slice(0, 90))`);
    assert.deepEqual(silent, []);
    await page.eval('(scrollTo(0, 0), 1)');
    await wait(100);
    const at = await page.eval(`(() => { const r = document.querySelector('.tabs .more').getBoundingClientRect(); return [Math.round(r.x + 10), Math.round(r.y + 10)]; })()`);
    await page.hover(5, 5);
    await page.hover(...at);
    await page.until(`document.querySelector('.tip-box:not(.hidden)')?.innerText.includes('History')`, 'the popup');
    await page.hover(5, 5);
    await page.until(`document.querySelector('.tip-box.hidden')`);
    await page.eval(`(document.querySelector('.tabs a').focus(), 1)`);
    await page.key('\uE004');
    await page.until(`document.querySelector('.tip-box:not(.hidden)') && document.activeElement.getAttribute('aria-describedby') === 'tip-box'`, 'the popup with the keyboard');
    await page.hover(5, 5);
  });
  await check('a long press on the emergency stop with a finger stops', async () => {
    const sent = await page.eval(`(async () => { const real = window.fetch, sent = []; window.fetch = async (u, o) => (String(u).endsWith('/stop') ? (sent.push(1), new Response('{"stop":false}')) : real(u, o));
      const b = document.querySelector('.estop button'), at = { bubbles: true, cancelable: true, pointerType: 'touch' };
      const r = b.getBoundingClientRect(); Object.assign(at, { clientX: r.x + 5, clientY: r.y + 5 });
      b.dispatchEvent(new PointerEvent('pointerdown', at)); await new Promise((r) => setTimeout(r, 800)); b.dispatchEvent(new PointerEvent('pointerup', at)); // and no click, as on some phones
      await new Promise((r) => setTimeout(r, 200)); window.fetch = real; return sent.length; })()`);
    assert.equal(sent, 1);
  });
  await check('the emergency stop stays in sight at the end of a page', async () => {
    const seen = `(() => { const r = document.querySelector('.estop button').getBoundingClientRect(); return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.estop'); })()`;
    await page.eval('(scrollTo(0, document.body.scrollHeight), 1)');
    await wait(200);
    assert.ok((await page.eval('scrollY')) > 100, 'the page is too short for this check');
    assert.ok(await page.eval(seen), 'out of sight, or covered');
    await page.eval('(scrollTo(0, 0), 1)');
    await wait(200);
    assert.ok(await page.eval(`${seen} && !document.querySelector('.estop.away')`), 'not back in its place');
  });
  await check('the logo tells what its name stands for, until the next press', async () => {
    const says = `document.querySelector('.tip-box:not(.hidden)')?.innerText.startsWith('Gravity pulls disconnected objects into orbit')`;
    await page.click('.brand');
    await page.until(says);
    await page.hover(700, 500);
    await wait(200);
    assert.ok(await page.eval(says), 'it closed by itself');
    await page.click('.brand');
    await page.until(`document.querySelector('.tip-box.hidden')`);
  });
  await check('"More" opens and closes with the keyboard', async () => {
    await page.eval(`(document.querySelector('.tabs .more').focus(), 1)`);
    await page.key('\uE015');
    assert.equal(await page.eval(`document.activeElement.dataset.tab`), 'history');
    for (let i = 0; i < 5; i++) await page.key('\uE015');
    assert.equal(await page.eval(`document.activeElement.dataset.tab`), 'settings', 'the last one is out of reach');
    await page.key('\uE00C');
    assert.deepEqual(await page.eval(`[document.activeElement.className.includes('more'), document.querySelector('.tabs .drop-list').classList.contains('hidden')]`), [true, true]);
  });
  await check('switching tabs keeps one live connection', async () => {
    for (const t of ['guide', 'twin', 'dashboard']) {
      if (t === 'guide') await page.click('.tabs .more');
      await page.click(`.tabs a[data-tab="${t}"]`);
      await page.until(`document.querySelector('.tabs a.active').dataset.tab === '${t}'`);
    }
    const n = await page.eval(`performance.getEntriesByType('resource').filter((e) => e.name.endsWith('/stream')).length`);
    assert.ok(n <= 1, `${n} streams opened`);
  });
  await check('a chart opens full size with units, a readout and a table', async () => {
    await page.click('.spark-btn');
    await page.until(`document.querySelector('.modal .chart .line')?.getAttribute('d')`);
    const box = await page.eval(`(() => { const r = document.querySelector('.modal .chart svg').getBoundingClientRect(); return [r.x + r.width * 0.6, r.y + r.height / 2].map(Math.round); })()`);
    await page.hover(...box);
    await page.until(`!document.querySelector('.chart .tip').classList.contains('hidden')`);
    assert.match(await page.eval(`document.querySelector('.chart .tip').innerText`), /\d.*%[\s\S]*\d/);
    if (opt.shots) await page.screenshot(path.join(opt.shots, 'desktop-chart.png'));
    await page.click('.modal .seg button:nth-child(3)');
    await page.until(`!document.querySelector('.chart > .skel:not(.hidden)')`);
    await page.click('.modal details.data summary');
    await page.until(`document.querySelectorAll('.modal .chart-table tbody tr').length > 20`);
    await page.key('\uE00C');
    await page.until(`!document.querySelector('.modal')`);
  });
  await check('a switch reacts, and the hub confirms it', async () => {
    const was = await page.eval(`document.querySelector('.widget .switch').getAttribute('aria-checked')`);
    await page.click('.widget .switch');
    await page.until(`document.querySelector('.widget .switch').getAttribute('aria-checked') !== '${was}'`);
    await page.until(`[...document.querySelectorAll('.widget .state')].some((e) => e.textContent === 'Applied')`);
  });
  await check('fast clicking never mixes two screens', async () => {
    await page.eval(`(() => { for (const x of ['#/security', '#/ai', '#/new', '#/', '#/security', '#/']) location.hash = x; return 1; })()`);
    await page.until(`document.querySelector('.pcard')`);
    await wait(500);
    assert.equal(await page.eval(`document.querySelectorAll('main h1').length`), 1);
    assert.equal(await page.eval(`document.querySelector('main h1').innerText`), 'Overview');
  });
  await check('a missing project says so', async () => {
    await page.eval(`location.hash = '#/p/p_missing'`);
    await page.until(`document.querySelector('main').innerText.includes('does not exist')`);
  });
  const errors = await fx.errors();
  await check('no errors in the browser console', () => assert.deepEqual(errors.filter((t) => !/p_missing/.test(t)), []));

  await check('no test hub is asked close to the 600 requests a minute that it allows', () => {
    const last = {}, most = {}; // of the last minute, and the most in any minute, by hub
    for (const { at, url } of asked) {
      const { origin } = new URL(url), times = (last[origin] ??= []);
      times.push(at);
      while (times[0] <= at - 60_000) times.shift();
      most[origin] = Math.max(most[origin] ?? 0, times.length);
    }
    const busiest = Math.max(...Object.values(most));
    console.log(`      At most ${busiest} requests in a minute to one hub`);
    assert.ok(busiest > 50, 'the requests are not counted');
    assert.ok(busiest <= 500, `${busiest} in a minute: give some checks a hub of their own`);
  });

  await check('losing the hub is explained, and it recovers by itself', async () => {
    await page.eval(`location.hash = '${P}/dashboard'`);
    await page.until(`document.querySelector('${LINE}')`);
    await hub.stop();
    await page.until(`document.querySelector('.linkbar:not(.hidden)')`, 'the connection notice');
    assert.match(await page.eval(`document.querySelector('.linkbar').innerText`), /readings shown are from/);
    if (opt.shots) await page.screenshot(path.join(opt.shots, 'desktop-link-lost.png'));
    await page.eval(`location.hash = '#/security'`);
    await page.until(`document.querySelector('main .blank button')`, 'an error with a way to retry');
    if (opt.shots) await page.screenshot(path.join(opt.shots, 'desktop-error.png'));
    await page.eval(`location.hash = '${P}/dashboard'`);
    await page.until(`document.querySelector('.linkbar:not(.hidden)')`);
    await hub.start();
    await page.until(`document.querySelector('.linkbar.hidden') && document.querySelector('${LINE}')`, 'recovery', 20_000);
    await page.until(`document.querySelector('.marks .dot.pulse')`);
  });
  await page.close();
} catch (e) {
  if (over) await never;
  over = true; // the checks that are still running lose their browser below, and that is no news
  console.log(`FAIL  stopped early\n      ${says(e)}`);
  await picture('stopped');
  throw e;
} finally {
  await fx?.close();
  await hub.destroy();
}
clearTimeout(whole);
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exitCode = failed ? 1 : 0;
