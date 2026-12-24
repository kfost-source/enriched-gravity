// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of a dashboard with many sensors: the search, the compact view, and that nothing old or unconfirmed looks certain in it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

const rooms = ['Workshop', 'Pump station', 'Battery room', 'Tank yard', 'Boiler room'];
const channels = rooms.flatMap((group, i) => [
  { key: `temperature_${i}`, label: `${group} temperature`, group, kind: 'sensor', type: 'number', unit: '°C', min: -40, max: 125, widget: 'gauge' },
  { key: `level_${i}`, label: `${group} level`, group, kind: 'sensor', type: 'number', unit: '%', min: 0, max: 100, widget: 'level', warnLow: 20 },
  { key: `power_${i}`, label: `${group} power`, group, kind: 'sensor', type: 'number', unit: 'W', min: 0, max: 10_000 },
  { key: `door_${i}`, label: `${group} door`, group, kind: 'sensor', type: 'boolean' },
  { key: `fan_${i}`, label: `${group} fan`, group, kind: 'actuator', type: 'boolean' },
  { key: `valve_${i}`, label: `${group} valve`, group, kind: 'actuator', type: 'number', unit: '%', min: 0, max: 100, step: 5 },
]);

export async function boardChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  try {
    await hub.start();
    await hub.claim();
    const site = await hub.project('Site', { design: { channels } }), small = await hub.project('Small', { design: { channels: channels.slice(0, 6) } });
    const report = await hub.controller(site);
    // The last room is silent, and nothing was ever heard of its outputs.
    await report(Object.fromEntries(channels.filter((c) => !c.key.endsWith('_4')).map((c) => [c.key, c.key === 'level_1' ? 5 : c.type === 'boolean' ? c.kind === 'actuator' : 50])));

    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      await check(`${size}: a long dashboard has a search and a compact view`, async () => {
        const page = await fx.page({ width, height, cookies: hub.cookies });
        const seen = `[...document.querySelectorAll('.widget')].filter((w) => w.checkVisibility())`;
        const type = (text) => page.eval(`(() => { const e = document.querySelector('.board-tools input'); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
        const view = (name) => page.eval(`([...document.querySelectorAll('.board-tools button')].find((b) => b.innerText === '${name}').click(), 1)`);
        const card = (key) => `document.querySelector('.widget[data-key="${key}"]')`;
        await page.goto(`${hub.origin}/#/p/${site.id}/dashboard`);
        await page.until(`${card('level_1')}?.classList.contains('warn')`, 'the readings');
        assert.ok(await page.eval(`!!document.querySelector('.board.compact')`), 'so many are compact from the start');
        const height1 = await page.eval('document.documentElement.scrollHeight');
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'it scrolls sideways');
        assert.deepEqual(await page.eval(`${seen}.filter((w) => w.querySelector('.head span').scrollWidth > w.querySelector('.head span').clientWidth + 1).length`), 0, 'no name is cut off');
        // Each has its button to change it, in the first line at the right edge, and it opens the form.
        assert.deepEqual(await page.eval(`${seen}.filter((w) => { const b = w.querySelector('[data-edit]')?.getBoundingClientRect(), r = w.getBoundingClientRect(); return !b || b.top > r.top + 20 || r.right - b.right > 12 || b.width < 24; }).map((w) => w.dataset.key)`), []);
        await page.eval(`(${card('level_2')}.querySelector('[data-edit]').click(), 1)`);
        await page.until(`document.querySelector('.modal')?.innerText.includes('Remove')`, 'the form to change it');
        await page.key('\uE00C');
        await page.until(`!document.querySelector('.modal')`);
        // What needs a look says so in words here too.
        assert.match(await page.eval(`${card('level_1')}.innerText`), /Too low: under 20 %/);
        assert.match(await page.eval(`${card('level_4')}.innerText`), /No reading yet/);
        for (const key of ['fan_4', 'valve_4']) assert.match(await page.eval(`${card(key)}.innerText`), /–[^]*Not confirmed yet/, 'an output that nobody has confirmed');
        assert.doesNotMatch(await page.eval(`${card('fan_4')}.querySelector('.val').innerText`), /Off/);
        if (shots) await page.screenshot(path.join(shots, `${size}-board-compact.png`));
        if (source) await axeCheck(page, source);

        await type('PUMP lev');
        assert.deepEqual(await page.eval(`${seen}.map((w) => w.dataset.key)`), ['level_1']);
        assert.equal(await page.eval(`[...document.querySelectorAll('.board h2')].filter((x) => x.checkVisibility()).map((x) => x.innerText).join()`), 'Pump station');
        assert.match(await page.eval(`document.querySelector('.board-tools [role=status]').innerText`), /1 of 30/);
        await type('nothing like this');
        assert.match(await page.eval(`document.querySelector('main').innerText`), /Nothing here has that name/);
        await type('');
        assert.equal(await page.eval(`${seen}.length`), 30);

        await view('Cards');
        assert.ok(await page.eval(`!document.querySelector('.board.compact') && document.documentElement.scrollHeight > ${height1} * 1.4`));
        await page.eval('(location.reload(), 1)');
        await page.until(`${card('level_1')}?.classList.contains('warn')`, 'the readings again');
        assert.ok(await page.eval(`!document.querySelector('.board.compact')`), 'the choice stays');
        await page.goto(`${hub.origin}/#/p/${small.id}/dashboard`);
        await page.until(`document.querySelectorAll('.widget').length === 6`);
        assert.equal(await page.eval(`!!document.querySelector('.board-tools')`), false, 'a short one needs neither');
        await page.close();
      });
    }
  } finally {
    await hub.destroy();
  }
}
