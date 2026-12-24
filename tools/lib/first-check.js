// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of the first steps of a new owner: from an empty hub to a project, with nothing but a name.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

export async function firstChecks(fx, check, shots, axe) {
  const source = axe && fs.readFileSync(axe, 'utf8');
  await Promise.all([['desktop', 1280, 800], ['phone', 375, 812]].map(async ([size, width, height]) => {
    const hub = await Hub.create();
    try {
      await hub.start();
      await hub.claim();
      const page = await fx.page({ width, height, cookies: hub.cookies, preload: () => {
        Object.defineProperty(navigator, 'share', { value: async (what) => { window.shared = what.text; } });
      } });
      const picture = (name) => shots && page.screenshot(path.join(shots, `${size}-${name}.png`));
      const press = (words) => page.eval(`([...document.querySelectorAll('.create-bar button')].find((b) => b.textContent.includes(${JSON.stringify(words)})).click(), 1)`);
      const type = (selector, text) => page.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.value = ${JSON.stringify(text)}; for (const n of ['input', 'change']) e.dispatchEvent(new Event(n, { bubbles: true })); return 1; })()`);
      const brief = () => page.eval(`document.querySelector('textarea.mono').value`);
      const only = async () => (await hub.call('GET', '/api/projects')).projects;

      await page.goto(`${hub.origin}/#/`);
      await check(`${size}: an empty hub says where to start`, async () => {
        await page.until(`document.querySelector('.pcard.add')`);
        assert.match(await page.eval(`document.querySelector('.grid > :first-child').innerText`), /Start here[^]*connect your equipment/);
        await picture('first-overview');
      });
      await check(`${size}: a new project needs only a name, and the brief says nothing that was not said`, async () => {
        await page.goto(`${hub.origin}/#/new`);
        await page.until(`document.querySelector('.create-bar')`);
        const bar = () => page.eval(`(() => { const r = [...document.querySelectorAll('.create-bar button')].at(-1).getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return r.bottom <= innerHeight && !!hit?.closest('.create-bar'); })()`);
        assert.ok(await bar(), 'the button is in sight at once');
        await picture('first-new');
        if (source) await axeCheck(page, source);
        const empty = await brief();
        assert.doesNotMatch(empty, /ESP32|Wi-Fi|USD|New to this|Indoors|Mains|SCALE|non-negotiable/);
        assert.match(empty, /I have not said: how big it should be, where it lives, power/);
        await press('Create project');
        assert.match(await page.eval(`document.querySelector('.create-bar .error').textContent`), /Give the project a name/);

        await page.eval(`(() => { for (const d of document.querySelectorAll('.part')) d.open = true; return 1; })()`);
        assert.ok(await bar(), 'and also with everything unfolded');
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'it scrolls sideways');
        await page.eval(`(document.querySelector('.scale-ticks button:nth-child(3)').click(), 1)`);
        await page.eval(`(() => { const s = [...document.querySelectorAll('.part select')].find((x) => [...x.options].some((o) => o.value === 'esp32')); s.value = 'raspberry_pi'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
        const chosen = await brief();
        assert.match(chosen, /SCALE: 3 of 6, Complete machine/);
        assert.match(chosen, /- Controller: Raspberry Pi\n/);
        assert.match(chosen, /I have not said: where it lives, power, water source, connectivity, budget/);
        assert.doesNotMatch(chosen, /USD/);
        if (source) await axeCheck(page, source);
        await type('input[required]', 'Workshop');
        await press('Create project');
        await page.until(`/^#\\/p\\/[^/]+\\/dashboard$/.test(location.hash) && document.querySelector('main').innerText.includes('Nothing to show yet')`, 'its dashboard');
        const [p] = await only();
        assert.equal(p.name, 'Workshop');
        await page.eval(`(location.hash = '#/', 1)`);
        await page.until(`document.querySelector('.pcard h2')`);
        await page.eval(`(location.hash = '#/p/${p.id}', 1)`);
        await page.until(`document.querySelector('.tabs [data-tab="dashboard"]')?.classList.contains('active')`, 'without a model a project opens with its dashboard');
      });
      await check(`${size}: from the name straight to connecting equipment, with a code that can be sent on`, async () => {
        await page.eval(`(location.hash = '#/new', 1)`);
        await page.until(`document.querySelector('.create-bar')`);
        await type('input[required]', 'Pump station');
        await press('Create and connect');
        await page.until(`location.hash.endsWith('/hardware') && document.querySelectorAll('.connect .choices .choice').length === 3`, 'the ways to connect');
        await page.click('.connect .choices .choice:nth-child(2)');
        await page.until(`document.querySelector('.modal .whole')`);
        assert.ok(await page.eval(`[...document.querySelectorAll('.modal .whole')].every((e) => e.getClientRects().length === 1)`), 'the code stays on one line');
        const line = await page.eval(`document.querySelector('.modal .codeblock').textContent`), code = await page.eval(`document.querySelector('.modal .whole').textContent`);
        assert.ok(line.startsWith('python3 hardware/home.py http') && line.endsWith(` ${code}`));
        await page.eval(`([...document.querySelectorAll('.modal .steps button')].find((b) => b.innerText.includes('Send')).click(), 1)`);
        assert.equal(await page.eval('window.shared'), line);
        assert.ok(await page.eval(`(() => { const r = document.querySelector('.modal .waiting').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`), 'what it waits for is in sight');
        await picture('first-connect');
      });
      await check(`${size}: backups are easy to find, and each one fits its line`, async () => {
        const PHRASE = 'copper lantern river maple';
        await page.eval(`(location.hash = '#/settings', 1)`);
        await page.until(`document.querySelector('a[href="#/security/backups"]')`);
        await page.click('a[href="#/security/backups"]');
        await page.until(`(() => { const r = document.querySelector('#backups h2')?.getBoundingClientRect(); return document.querySelector('#backups .btn.primary') && document.querySelectorAll('.table').length && r.top >= 0 && r.bottom < innerHeight; })()`, 'the backups in sight');
        assert.equal(await page.eval(`document.querySelector('.nav.primary .active')?.innerText.trim()`), 'Security');
        await page.click('#backups .btn.primary');
        await page.until(`document.querySelectorAll('.modal input').length === 3`);
        await page.eval(`(() => { const [own, one, two] = document.querySelectorAll('.modal input'); own.value = ${JSON.stringify(hub.password)}; one.value = two.value = '${PHRASE}'; two.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1; })()`);
        await page.until(`!document.querySelector('.modal') && document.querySelector('.rows li')`, 'a backup, made with Enter', 60_000);
        assert.ok(await page.eval(`(() => { const box = document.querySelector('#backups').getBoundingClientRect(); return [...document.querySelectorAll('.rows button')].every((b) => b.getBoundingClientRect().right <= box.right) && document.querySelector('.rows b').getClientRects().length === 1; })()`), 'nothing is cut off, and the date takes one line');
        await picture('first-backups');
        if (source) await axeCheck(page, source);
      });
      await check(`${size}: the page for the AI connection starts with Claude and ChatGPT, and says why a button is off`, async () => {
        await page.eval(`(location.hash = '#/ai', 1)`);
        await page.until(`document.querySelectorAll('.split .card').length >= 2`);
        const cards = await page.eval(`[...document.querySelectorAll('main .card')].slice(0, 3).map((c) => c.innerText)`);
        assert.match(cards[0], /^Claude[^]*Possible once this hub has a public HTTPS address/);
        assert.match(cards[1], /^ChatGPT[^]*Possible once this hub has a public HTTPS address/);
        assert.match(cards[2], /^Connect right now[^]*claude mcp add/);
        await picture('first-ai');
      });
      await page.close();
    } finally {
      await hub.destroy();
    }
  }));
}
