// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of what must stay in sight on a small screen: tables, dialogs, tiles, the top of a project, long forms.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

export async function tidyChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  try {
    await hub.start();
    await hub.claim();
    const p = await hub.project('Pump station', { description: 'Two basins, a pump and its sensors, in the shed behind the house.' });
    hub.fillHistory(p, { minutes: 60 });
    const machine = await hub.project('Nutrient Dosing Machine', { start: 'ndm-v3', tier: 3 }), base = `#/p/${p.id}`;
    await Promise.all([['desktop', 1024, 768], ['phone', 375, 812]].map(async ([size, width, height]) => {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const picture = (name) => shots && page.screenshot(path.join(shots, `${size}-tidy-${name}.png`));
      const go = async (hash, ready) => { await page.goto(`${hub.origin}/#/`); await page.eval(`(location.hash = '${hash}', 1)`); await page.until(ready); };
      const press = (words, inside = 'main') => page.eval(`([...document.querySelectorAll('${inside} button')].find((b) => b.innerText.trim() === ${JSON.stringify(words)}).click(), 1)`);
      const inSight = (element) => page.eval(`(() => { const e = ${element}, r = e.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && e.contains(hit); })()`);

      await check(`${size}: nothing in the tables of the Security page is cut off`, async () => {
        await go('#/security', `document.querySelectorAll('.stack').length === 3`);
        assert.deepEqual(await page.eval(`[...document.querySelectorAll('.table-wrap')].filter((w) => w.scrollWidth > w.clientWidth + 1).length`), 0);
        assert.equal(await page.eval(`getComputedStyle(document.querySelector('.stack td[data-label]'), '::before').content.includes('Status')`), size === 'phone', 'on the phone each value has the name of its column');
        assert.ok(await page.eval(`[...document.querySelectorAll('.stack')].every((t) => t.role === 'table' && [...t.rows].every((r) => r.role === 'row'))`), 'it stays a table');
        await picture('security');
        if (source) await axeCheck(page, source);
      });
      await check(`${size}: the button that saves is in sight in every long dialog`, async () => {
        for (const [tab, opens, saves] of [['dashboard', 'Add sensor', 'Add sensor'], ['dashboard', 'Add output', 'Add output'], ['automation', 'Schedule', 'Save'], ['automation', 'Rule', 'Save'], ['automation', 'Limits', 'Save limits']]) {
          await go(`${base}/${tab}`, `[...document.querySelectorAll('main button')].some((b) => b.innerText.trim() === '${opens}')`);
          await press(opens);
          await page.until(`document.querySelector('.modal')`);
          const last = `document.querySelector('.modal .actions .btn:last-child')`;
          assert.equal(await page.eval(`${last}.innerText`), saves);
          assert.ok(await inSight(last), `${opens}: at the top`);
          await page.eval(`(document.querySelector('.modal').scrollTo(0, 1e6), 1)`);
          assert.ok(await inSight(last), `${opens}: at the end`);
          // A mistake is said beside the button, not somewhere below the edge.
          await press(saves, '.modal');
          if (opens === 'Limits') await page.until(`!document.querySelector('.modal')`);
          else {
            await page.until(`document.querySelector('.modal .actions .error').textContent`);
            assert.ok(await inSight(`document.querySelector('.modal .actions .error')`), `${opens}: what is wrong`);
            if (opens === 'Add sensor') await picture('add-sensor');
            await page.key('\uE00C');
          }
        }
      });
      await check(`${size}: a mistake in a folded part of a form unfolds it`, async () => {
        await go(`${base}/dashboard`, `document.querySelector('[data-add="sensor"]')`);
        await press('Add sensor');
        await page.until(`document.querySelector('.modal details')`);
        assert.equal(await page.eval(`document.querySelector('.modal details').open`), false);
        await page.eval(`(() => { const [name] = document.querySelectorAll('.modal .input'), key = document.querySelector('.modal .input.mono'); name.value = 'Flow'; key.value = 'Not a key'; key.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
        await press('Add sensor', '.modal');
        assert.match(await page.eval(`document.querySelector('.modal .error').textContent`), /key begins with a small letter/);
        assert.ok(await page.eval(`document.querySelector('.modal details').open && document.activeElement.matches('.mono')`));
        await page.key('\uE00C');
      });
      await check(`${size}: the emergency stop stands beside the name of the project`, async () => {
        await go(`${base}/dashboard`, `document.querySelector('.widget .val')?.innerText.match(/\\d/)`);
        const [name, stop, about] = await page.eval(`['h1', '.estop', '.title p'].map((q) => { const r = document.querySelector('.page-head ' + q).getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })`);
        assert.ok(stop[0] >= name[2] - 1 && stop[1] < name[3] && stop[3] > name[1], `${stop} is not beside ${name}`);
        if (size === 'phone') assert.ok(about[1] >= name[3] - 1 && about[1] >= stop[3] - 1, 'the description comes below both');
      });
      await check(`${size}: every tile has its gear in the corner${size === 'phone' ? ', and its value in the same place' : ''}`, async () => {
        await go(`${base}/dashboard`, `document.querySelectorAll('.widget.sensor .gear').length > 5`);
        const tiles = await page.eval(`[...document.querySelectorAll('.widget.sensor')].map((w) => { const r = w.getBoundingClientRect(), g = w.querySelector('.gear').getBoundingClientRect(), v = w.querySelector('.val').getBoundingClientRect(); return [w.dataset.key, Math.round(r.right - g.right), Math.round(g.top - r.top), Math.round(v.left - r.left), Math.round(v.top - r.top)]; })`);
        assert.ok(tiles.length > 5);
        for (const [key, right, top, left, down] of tiles) {
          assert.ok(right >= 0 && right < 14 && top >= 0 && top < 16, `${key}: the gear is ${right} from the right and ${top} from the top`);
          if (size === 'phone') assert.deepEqual([left, down], tiles[0].slice(3), key);
        }
        await picture('tiles');
      });
      await check(`${size}: the settings of a project are folded, and saving stays in sight`, async () => {
        await go(`${base}/settings`, `document.querySelector('.create-bar')`);
        const save = `document.querySelector('.create-bar .primary')`;
        assert.ok(await inSight(save));
        assert.ok(await page.eval(`document.documentElement.scrollHeight`) < 2200, 'it is a short page');
        await picture('settings');
        await page.eval(`(() => { for (const d of document.querySelectorAll('.part')) d.open = true; return 1; })()`);
        assert.ok(await inSight(save), 'and also with everything unfolded');
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'it scrolls sideways');
        if (source) await axeCheck(page, source);
        await page.eval(`(() => { const e = document.querySelector('.part select'); e.value = 'outdoor'; e.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
        await page.eval(`(${save}.click(), 1)`);
        await page.until(`document.querySelector('.toast.ok')?.innerText.includes('Settings saved')`);
        assert.equal((await hub.call('GET', `/api/projects/${p.id}`)).project.settings.environment, 'outdoor');
      });
      await check(`${size}: no choice is cut off, and what stands beside the tabs stays in its row`, async () => {
        for (const m of [p, machine]) {
          for (const tab of ['dashboard', 'hardware', 'guide', 'history']) {
            await go(`#/p/${m.id}/${tab}`, `document.querySelector('.tabs .active') && document.querySelector('.marks .mark') && document.querySelector('main .card, main .widget')`);
            assert.deepEqual(await page.eval(`[...document.querySelectorAll('main .seg')].filter((x) => x.scrollWidth > x.clientWidth + 1).map((x) => x.innerText)`), [], tab);
            if (size === 'desktop') assert.ok(await page.eval(`(() => { const [a, b] = ['.tabs', '.marks'].map((q) => document.querySelector(q).getBoundingClientRect()); return b.top < a.bottom && b.left >= a.right; })()`), `${m.name}, ${tab}: the marks slip into a row of their own`);
          }
        }
        await go('#/ai', `document.querySelector('main .seg')`);
        assert.deepEqual(await page.eval(`[...document.querySelectorAll('main .seg')].filter((x) => x.scrollWidth > x.clientWidth + 1).length`), 0);
      });
      await check(`${size}: a brief can be saved once it was changed`, async () => {
        const mine = await hub.project(`Brief ${size}`);
        await go(`#/p/${mine.id}/ai`, `document.querySelector('main textarea')`);
        const save = `[...document.querySelectorAll('main button')].find((b) => b.innerText === 'Save')`;
        const write = (text) => page.eval(`(() => { const t = document.querySelector('main textarea'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
        assert.equal(await page.eval(`${save}.disabled`), true);
        await write(`Keep it dry. ${size}`);
        assert.equal(await page.eval(`${save}.disabled`), false);
        await page.eval(`(${save}.click(), 1)`);
        await page.until(`document.querySelector('.toast.ok')?.innerText.includes('Brief saved') && ${save}.disabled`);
      });
      await check(`${size}: a chart begins with the first reading and marks no period that it does not show`, async () => {
        const fresh = await hub.project(`New ${size}`);
        hub.fillHistory(fresh, { minutes: 12 });
        const marked = () => page.eval(`[...document.querySelectorAll('.chart')].at(-1).parentElement.querySelector('.seg [aria-pressed="true"]')?.innerText ?? null`);
        const share = () => page.eval(`(() => { const c = [...document.querySelectorAll('.chart')].at(-1), l = c.querySelector('.line').getBoundingClientRect(); return l.width / c.getBoundingClientRect().width; })()`);
        const drawn = `[...document.querySelectorAll('.chart')].at(-1)?.querySelector('.line').getAttribute('d')?.length > 40`;
        await go(`#/p/${fresh.id}/history`, `${drawn} && document.querySelector('.chart-where').innerText.includes('Readings since')`);
        assert.equal(await marked(), null);
        assert.ok(await share() > 0.7, 'the readings fill the chart');
        await picture('first-day');
        await press('24 hours');
        await page.until(`document.querySelector('.chart-where').innerText.includes('Zoom with') && ${drawn}`);
        assert.equal(await marked(), '24 hours');
        await page.until(`(${`(() => { const c = document.querySelector('.chart'), l = c.querySelector('.line').getBoundingClientRect(); return l.width / c.getBoundingClientRect().width; })()`}) < 0.1`, 'the whole day');
        await page.click('.chart-tools [aria-label="Zoom in"]');
        assert.equal(await marked(), null, 'zoomed in');
        await press('Full view');
        assert.equal(await marked(), '24 hours');
      });
    }));
  } finally {
    await hub.destroy();
  }
}
