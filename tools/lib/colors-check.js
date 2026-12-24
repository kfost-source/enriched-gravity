// SPDX-License-Identifier: AGPL-3.0-or-later
// The owner's own colours in a real browser: they show at once and after a reload, and the general look follows them,
// but nothing on a dashboard or a twin does.
import assert from 'node:assert/strict';

const CHOSEN = { accent: '#3b82f6', good: '#c084fc', bg: '#10203a', card: '#1b2f52', text: '#ffe9c9' };
/** Every colour of every element in dashboards and twins. What readings change is left out: words, sizes and places are not compared. */
const INSIDE = `(() => { const names = ['color', 'background-color', 'border-top-color', 'border-bottom-color', 'fill', 'stroke', 'outline-color', 'box-shadow', 'color-scheme'];
  return [...document.querySelectorAll('.twin, .widgets, .hmi')].flatMap((box) => [box, ...box.querySelectorAll('*')].map((e) => { const c = getComputedStyle(e); return e.tagName + '.' + (e.getAttribute('class') || '') + ' ' + names.map((n) => c.getPropertyValue(n)).join(' '); })); })()`;

export async function colorChecks(fx, hub, screens, check) {
  const page = await fx.page({ cookies: hub.cookies });
  const token = (name) => page.eval(`getComputedStyle(document.documentElement).getPropertyValue('${name}').trim()`);
  const choose = (colors) => page.eval(`(() => { window.egColors.set(${JSON.stringify(colors)}); return 1; })()`);
  await page.goto(`${hub.origin}/#/settings`);
  await page.until(`document.querySelector('.color-row')`);

  await check('a colour picked in Settings shows at once, stays after a reload, and can be taken back', async () => {
    const before = await token('--accent-fill');
    await page.eval(`(() => { const e = document.querySelector('[data-color="accent"]'); e.value = '#3b82f6'; e.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
    await page.until(`getComputedStyle(document.querySelector('.color-look .btn.primary')).backgroundColor === 'rgb(59, 130, 246)'`, 'the button to turn blue');
    await page.eval(`(() => { const e = document.querySelectorAll('.color-row .hex')[1]; e.value = 'C8F'; e.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    assert.equal(await page.eval(`document.querySelector('[data-color="good"]').value`), '#cc88ff');
    await page.eval(`(() => { const e = document.querySelectorAll('.color-row .hex')[1]; e.value = 'blue'; e.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    assert.equal(await page.eval(`document.querySelectorAll('.color-row .hex')[1].value`), '#cc88ff', 'not a code, so nothing changes');
    await page.goto(`${hub.origin}/?again#/settings`);
    await page.until(`document.querySelector('.color-row')`);
    assert.equal(await page.eval(`document.querySelector('[data-color="accent"]').value`), '#3b82f6');
    assert.equal(await token('--accent-fill'), '#3b82f6');
    await page.click('.colors > .btn');
    assert.equal(await token('--accent-fill'), before);
    assert.equal(await page.eval(`[...document.documentElement.style].filter((x) => x !== '--tabs').join()`), '', 'nothing is left behind');
  });

  for (const theme of ['dark', 'light']) {
    await check(`own colours, ${theme}: dashboards and twins stay as they are`, async () => {
      await page.eval(`(() => { window.egTheme.set('${theme}'); return 1; })()`);
      for (const [name, hash, ready] of screens.filter(([n]) => ['dashboard', 'twin', 'machine', 'machine-twin'].includes(n))) {
        await choose({});
        await page.eval(`location.hash = ${JSON.stringify(hash)}`);
        await page.until(`document.querySelector(${JSON.stringify(ready)}) && !document.querySelector('.skeleton')`, `${name} to load`);
        // Both looks are read in one go, so that no new reading comes between them. Transitions would show halfway colours.
        const [changed, count] = await page.eval(`(() => {
          for (const e of document.querySelectorAll('.twin, .widgets, .hmi, .twin *, .widgets *, .hmi *')) e.style.setProperty('transition', 'none', 'important');
          const a = ${INSIDE}; window.egColors.set(${JSON.stringify(CHOSEN)}); const b = ${INSIDE};
          return [a.map((x, i) => (x === b[i] ? null : x + ' became ' + b[i])).filter(Boolean).slice(0, 5), a.length]; })()`);
        assert.ok(count > 20, `${name}: only ${count} elements`);
        assert.deepEqual(changed, [], name);
        assert.equal(await page.eval(`getComputedStyle(document.body).backgroundColor`), 'rgb(16, 32, 58)', 'the page around it does change');
      }
    });
  }
  await page.close();
}
