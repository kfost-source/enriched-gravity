// SPDX-License-Identifier: AGPL-3.0-or-later
// Opens every screen in a real browser (Firefox) at desktop and phone size, light and dark, on a
// throwaway hub, and checks what a person would notice: errors, sideways scrolling, charts that
// update in place, and what happens when the hub stops and comes back.
//
//   npm run check:ui                      checks only
//   npm run check:ui -- --shots <folder>  also saves a picture of each screen
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Hub } from './lib/hub.js';
import { Firefox } from './lib/firefox.js';

const { values: opt } = parseArgs({ options: { shots: { type: 'string' } } });
if (opt.shots) fs.mkdirSync(opt.shots, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${e.message.split('\n').slice(0, 6).join('\n      ')}`);
  }
}

const hub = await Hub.create();
let fx;
try {
  await hub.start();
  const gateOrigin = hub.origin;
  [fx] = await Promise.all([Firefox.launch()]);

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

  await hub.claim();
  const rack = await hub.project('Demo grow rack', 3, 'Made-up example: a rack of leafy greens.');
  await hub.project('Demo greenhouse', 5, 'Made-up example: a small greenhouse.');
  hub.fillHistory(rack, { minutes: 24 * 60, everySec: 60 });
  const P = `#/p/${rack.id}`;
  const SCREENS = [
    ['overview', '#/', '.pcard:not(.add)'], ['twin', P, '.twin-label.placed'], ['dashboard', `${P}/dashboard`, '.widget:not(.stale) .sparkline .line[d]'],
    ['guide', `${P}/guide`, '.step'], ['hardware', `${P}/hardware`, '.split'], ['claude', `${P}/claude`, 'textarea'], ['settings', `${P}/settings`, '.form-grid'],
    ['new-project', '#/new', '.scale'], ['ai', '#/ai', '.seg'], ['security', '#/security', '.table'],
  ];

  await Promise.all([['desktop', 1280, 800], ['phone', 390, 844]].flatMap(([size, width, height]) => ['dark', 'light'].map(async (theme) => {
    const page = await fx.page({ width, height, cookies: hub.cookies, preload: `() => { try { localStorage.setItem('eg-theme', '${theme}'); } catch {} }` });
    await page.goto(`${hub.origin}/`);
    for (const [name, hash, ready] of SCREENS) {
      await check(`${size}, ${theme}: ${name}`, async () => {
        await page.eval(`location.hash = ${JSON.stringify(hash)}`);
        await page.until(`document.querySelector(${JSON.stringify(ready)}) && !document.querySelector('.skeleton')`, `${name} to load`);
        assert.equal(await page.eval('document.documentElement.dataset.theme'), theme);
        const wide = await page.eval('document.documentElement.scrollWidth - innerWidth');
        assert.ok(wide <= 0, `scrolls sideways by ${wide} px`);
        if (size === 'phone') {
          assert.equal(await page.eval(`[...document.querySelectorAll('.nav.primary a')].filter((a) => a.getBoundingClientRect().height < 44 || !a.innerText.trim()).length`), 0, 'small or unlabelled navigation');
        }
        if (opt.shots) { await wait(400); await page.screenshot(path.join(opt.shots, `${size}-${theme}-${name}.png`), name === 'dashboard' && size === 'phone'); }
      });
    }
    await page.close();
  })));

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
  await check('switching tabs keeps one live connection', async () => {
    for (const t of ['guide', 'twin', 'dashboard']) {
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
  const errors = fx.events.filter((e) => e.params.level === 'error').map((e) => e.params.text);
  await check('no errors in the browser console', () => assert.deepEqual(errors.filter((t) => !/p_missing/.test(t)), []));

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
    await page.until(`document.querySelector('.page-head .chip.ok')`);
  });
  await page.close();
} finally {
  await fx?.close();
  await hub.destroy();
}
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exitCode = failed ? 1 : 0;
