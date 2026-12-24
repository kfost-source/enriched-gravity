// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of connecting equipment, on its own hub: from an empty project to a live dashboard, once
// with a secret address and once with a program that pairs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

export async function connectChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    await hub.start();
    await hub.claim();
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const { project } = await hub.call('POST', '/api/projects', { name: `Workshop (${size})`, tier: 1 });
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const press = (sel, text = '') => page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.innerText.includes(${JSON.stringify(text)}) && !x.disabled); e?.click(); return e; })()`, `${sel} "${text}"`);
      const look = async (name) => {
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${name} scrolls sideways`);
        assert.ok(await page.eval(`(() => { const m = document.querySelector('.modal'); return !m || m.scrollWidth <= m.clientWidth; })()`), `the dialog scrolls sideways: ${name}`);
        if (shots) await page.screenshot(path.join(shots, `${size}-connect-${name}.png`));
        if (source) await axeCheck(page, source);
      };
      const widgets = `[...document.querySelectorAll('.widget')].map((w) => w.querySelector('.head').innerText + ' ' + w.querySelector('.val').innerText.replace(/\\s+/g, '')).join('; ')`;

      await check(`${size}: connect equipment with a secret address`, async () => {
        await page.goto(`${hub.origin}/#/p/${project.id}/dashboard`);
        await press('.blank a', 'Connect equipment');
        await press('.connect .choice', 'It sends them itself');
        await page.until(`document.querySelector('.kinds')`);
        await look('kinds');
        await press('.kinds .choice', 'Shelly');
        await press('.modal .actions button', 'Make its address');
        await page.until(`document.querySelector('.steps .codeblock')`);
        await look('address');
        const address = (await page.eval(`document.querySelector('.steps .codeblock').innerText`)).split('?')[0];
        assert.equal((await post(address, { shed: { temperature: 21.5 }, door: 'open' })).readings, 2);
        await press('.modal button', 'Choose what to show');
        await page.until(`document.querySelectorAll('.found li').length === 2`);
        await press('.found input');
        await look('readings');
        await press('.modal .btn.primary', 'Add 1 to the dashboard');
        await page.until(`${widgets} === 'Shed temperature 21.5°C'`, 'the reading on the dashboard');
        await post(address, { shed: { temperature: 23 } });
        await page.until(`${widgets} === 'Shed temperature 23.0°C'`, 'the next reading');
        assert.equal(await page.eval(`document.querySelectorAll('.widget.stale').length`), 0);
      });
      await check(`${size}: connect a program with a code`, async () => {
        await page.eval(`(location.hash = '#/p/${project.id}/hardware', 1)`);
        await press('.connect .choice', 'A program fetches them');
        await page.until(`document.querySelector('.steps .codeblock')`);
        await look('code');
        const [, , address, code] = (await page.eval(`document.querySelector('.steps .codeblock').innerText`)).trim().split(/\s+/);
        assert.equal(address, hub.origin);
        const node = await post(`${hub.origin}/api/node/v1/pair`, { code, name: 'Shed computer' });
        assert.ok(node.key);
        const sync = hub.node(node.node, node.key);
        const rooms = Array.from({ length: 14 }, (_, i) => ({ name: `room/${i + 1}`, label: `Room ${i + 1}`, unit: '°C', type: 'number' }));
        await sync({ values: {}, found: [...rooms, { name: 'tank/level', label: 'Tank level', unit: '%', type: 'number' }] });
        await press('.modal button', 'Choose what to show');
        const picked = `document.querySelector('.modal .actions .primary').innerText`;
        await press('.found-head .all input');
        await page.until(`${picked} === 'Add 15 to the dashboard'`, 'all of them picked');
        await look('found-all');
        await press('.found-head .all input');
        await page.until(`${picked} === 'Add to the dashboard'`, 'none of them picked');
        // A long list can be searched, and "pick all" then means what is in sight.
        await page.eval(`(() => { const e = document.querySelector('.found-head [type=search]'); e.value = 'LEVEL'; e.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
        await press('.found-head .all input');
        await press('.found li:not(.hidden) button', 'Change');
        await page.until(`document.querySelector('.found .form:not(.hidden) input').value === 'Tank level'`, 'the details of the picked one');
        await look('found');
        await press('.modal .btn.primary', 'Add 1 to the dashboard');
        await page.until(`document.querySelectorAll('.widget').length === 2`);
        const reply = await sync({ values: {}, readings: { 'tank/level': 63 } });
        assert.deepEqual(reply.picked, ['tank/level']);
        await page.until(`${widgets}.includes('Tank level 63.0%')`, 'the reading of the program');
        await page.eval(`(location.hash = '#/p/${project.id}/hardware', 1)`);
        await page.until(`document.querySelectorAll('.linked > li').length === 2`);
        await look('list');
      });
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}
