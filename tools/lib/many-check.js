// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of an overview with many projects: finding one, and the archive.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

export async function manyChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  try {
    await hub.start();
    await hub.claim();
    const ids = {};
    for (const name of ['Greenhouse north', 'Greenhouse south', 'Rain barrels', 'Battery shed', 'Workshop air', 'Cellar', 'Pond pump', 'Chicken door']) ids[name] = (await hub.call('POST', '/api/projects', { name })).project.id;
    for (const [size, width, height, name] of [['desktop', 1280, 800, 'Cellar'], ['phone', 390, 844, 'Pond pump']]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const press = (sel, text) => page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.innerText.trim() === ${JSON.stringify(text)} && !x.disabled); e?.click(); return !!e; })()`, `"${text}"`);
      const find = (text) => page.eval(`(() => { const e = document.querySelector('.page-find'); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      const shows = (names) => page.until(`[...document.querySelectorAll('main a.pcard h2')].filter((x) => x.checkVisibility()).map((x) => x.innerText).sort().join() === ${JSON.stringify([...names].sort().join())}`, `only ${names}`);
      const look = async (what) => {
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${what} scrolls sideways`);
        if (shots) await page.screenshot(path.join(shots, `${size}-many-${what}.png`), true);
        if (source) await axeCheck(page, source);
      };
      await check(`${size}: a project is found by a part of its name`, async () => {
        await page.goto(`${hub.origin}/#/`);
        await page.until(`document.querySelectorAll('main a.pcard h2').length === 8`);
        await find('GRÉEN');
        await shows(['Greenhouse north', 'Greenhouse south']);
        await look('found');
        await find('nothing like it');
        await shows([]);
        assert.match(await page.eval(`document.querySelector('main').innerText`), /No project has this in its name/);
        await find('');
      });
      await check(`${size}: an archived project leaves the list, can be found, and comes back`, async () => {
        await page.eval(`(location.hash = '#/p/${ids[name]}/settings', 1)`);
        await press('main button', 'Archive');
        await page.until(`document.querySelector('.modal')?.innerText.includes('raises no alerts')`);
        await look('question');
        await press('.modal .actions button', 'Archive');
        await page.until(`document.querySelector('main details summary')?.innerText === 'Archived (1)'`, 'the archive');
        assert.ok(!(await page.eval(`document.querySelector('.nav.projects').textContent`)).includes(name), 'it is still in the menu');
        await find(name.slice(0, 4));
        await shows([name]);
        await look('archive');
        await page.eval(`(location.hash = '#/p/${ids[name]}/dashboard', 1)`);
        await page.until(`document.querySelector('.notice.archived:not(.hidden)')`);
        await look('archived');
        await page.eval(`(location.hash = '#/p/${ids[name]}/settings', 1)`);
        await page.until(`document.querySelector('main')?.innerText.includes('Delete project')`);
        assert.ok(!(await page.eval(`document.querySelector('main').innerText`)).includes('Archive project'));
        await press('.notice.archived button', 'Take out of the archive');
        await page.until(`document.querySelector('.notice.archived.hidden')`);
        await page.until(`document.querySelector('main').innerText.includes('Archive project')`, 'the way back into the archive');
      });
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}
