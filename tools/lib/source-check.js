// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks that made-up values are never taken for real ones, and that the app says what live hardware does not do.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

export async function sourceChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  try {
    await hub.start();
    await hub.claim();
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const { project } = await hub.call('POST', '/api/projects', { name: `Workshop (${size})`, tier: 1 }), P = `#/p/${project.id}`, url = `/api/projects/${project.id}`;
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const go = (tab) => page.eval(`(location.hash = '${P}/${tab}', 1)`);
      const press = (sel, text = '') => page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.innerText.includes(${JSON.stringify(text)}) && !x.disabled); e?.click(); return e; })()`, `${sel} "${text}"`);
      const says = (text, sel = 'main') => page.until(`document.querySelector(${JSON.stringify(sel)})?.innerText.includes(${JSON.stringify(text)})`, `"${text}"`);
      const look = async (name) => {
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${name} scrolls sideways`);
        if (shots) await page.screenshot(path.join(shots, `${size}-source-${name}.png`), true);
        if (source) await axeCheck(page, source);
      };
      const { node, key } = await hub.call('POST', `${url}/nodes`, { name: 'Shed computer' }), sync = hub.node(node.id, key);

      await check(`${size}: an output can be added from the Automation tab`, async () => {
        await page.goto(`${hub.origin}/${P}/automation`);
        await press('.blank button', 'Add output');
        await page.until(`document.querySelector('.modal .field input')`);
        await page.eval(`(() => { const e = document.querySelector('.modal .field input'); e.value = 'Fan'; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await look('add-output');
        await press('.modal .btn.primary', 'Add output');
        await page.until(`document.querySelector('.widget[data-key="fan"]')`);
      });
      await hub.call('PATCH', url, { sim: false });
      await sync({ values: { fan: 0 } });
      await check(`${size}: a schedule on live hardware says that it does not run`, async () => {
        const { base, doc } = await hub.call('GET', `${url}/automation`);
        await hub.call('PUT', `${url}/automation`, { base, doc: { ...doc, programs: [{ id: 's1', name: 'Air it', type: 'schedule', on: true, output: 'fan', value: 1, days: [1, 2, 3, 4, 5, 6, 7], from: '06:00', to: '22:00' }] } });
        await go('automation');
        await says('Not running: schedules and rules do not switch live hardware yet.');
        await look('schedule');
      });
      await check(`${size}: the reason of a controller that refuses is shown`, async () => {
        await go('dashboard');
        await sync({ values: { fan: 0 } });
        await page.until(`document.querySelector('.widget:not(.stale) .switch')`);
        // The hub's answer to the press comes last here, as it can on a busy computer. It must not hide the reason.
        await page.eval(`(() => { const real = window.fetch, held = new Promise((go) => { window.answer = go; }); window.fetch = async (...a) => { const r = await real(...a); if (/commands$/.test(String(a[0]))) await held; return r; }; return 1; })()`);
        await page.click('.widget .switch');
        let id;
        for (let i = 0; !id && i < 50; i++) {
          id = (await sync({ values: { fan: 0 } })).commands[0]?.id;
          await new Promise((r) => setTimeout(r, 100));
        }
        await sync({ values: { fan: 0 }, refused: { [id]: 'the door is open' } });
        await says('The controller did not carry this out: the door is open', '.widget');
        await page.eval('(window.answer(), 1)');
        await new Promise((r) => setTimeout(r, 300));
        await says('The controller did not carry this out: the door is open', '.widget');
        assert.equal(await page.eval(`document.querySelector('.widget .switch').getAttribute('aria-checked')`), 'false');
        await look('refused');
      });
      await check(`${size}: going to Simulation is asked first, and made-up values look different`, async () => {
        await go('hardware');
        const pick = `.seg [data-v="sim"]`, chosen = `document.querySelector('${pick}').getAttribute('aria-pressed')`;
        await press(pick);
        await says('made-up values', '.modal');
        await look('question');
        await press('.modal .actions button', 'Cancel');
        await page.until(`${chosen} === 'false'`);
        assert.equal((await hub.call('GET', url)).project.sim, false, 'nothing was switched');
        await press(pick);
        await press('.modal .actions button', 'Show made-up values');
        await page.until(`${chosen} === 'true'`);
        for (const tab of ['dashboard', 'twin', 'history', 'automation', 'hardware']) {
          await go(tab);
          await says('These values are made up. The project is in Simulation, so what Shed computer sends is ignored.');
        }
        await go('dashboard');
        await page.until(`document.querySelector('.pretend .widget:not(.stale)')`);
        assert.equal(await page.eval(`getComputedStyle(document.querySelector('.widget')).borderTopStyle`), 'dashed');
        assert.ok(!(await page.eval(`document.querySelector('main').innerText`)).includes('Receiving data'));
        assert.ok(await page.eval(`document.querySelector('.linkbar.hidden')`), 'the page says that the connection is lost');
        await look('simulated');
        await hub.call('PATCH', url, { sim: false });
        await page.until(`!document.querySelector('.pretend') && document.querySelector('.ignored.hidden')`, 'the real readings');
      });
      await check(`${size}: an on/off sensor can warn in a state, and the alert says so`, async () => {
        await go('dashboard');
        await press('[data-add="sensor"]');
        await page.until(`document.querySelector('.modal .field input')`);
        const set = (label, value) => page.eval(`(() => { const e = [...document.querySelectorAll('.modal .field')].find((f) => f.innerText.startsWith(${JSON.stringify(label)})).querySelector('input, select'); e.value = ${JSON.stringify(value)}; for (const n of ['input', 'change']) e.dispatchEvent(new Event(n, { bubbles: true })); })()`);
        await set('Name', 'Door');
        await press('.modal .seg button', 'On or off');
        await set('What the states are called', '0');
        await set('Warn when it is', '1');
        assert.equal(await page.eval(`[...document.querySelectorAll('.modal .field')].find((f) => f.innerText.startsWith('Warn when it is')).querySelector('select').selectedOptions[0].textContent`), 'Open');
        await set('For at least', '10');
        await look('warn-form');
        await press('.modal .btn.primary', 'Add sensor');
        await page.until(`document.querySelector('.widget[data-key="door"]')`);
        await sync({ values: { fan: 0, door: 0 } });
        await says('Warns when it is “Open”', '.widget[data-key="door"]');
        const until = Date.now() + 20_000;
        let open;
        while (!open && Date.now() < until) {
          await sync({ values: { fan: 0, door: 1 } });
          open = (await hub.call('GET', '/api/alerts')).open.find((a) => a.subject === 'door' && a.project === project.id);
          await new Promise((r) => setTimeout(r, 1000));
        }
        assert.ok(open, 'no alert');
        await page.until(`document.querySelector('.widget.warn[data-key="door"]')`);
        await page.eval(`(location.hash = '#/alerts', 1)`);
        await says('Door is “Open”');
        await look('warn-alert');
        // Changing it later shows what was chosen, and a time in words.
        await go('dashboard');
        await press('[data-edit="door"]');
        await page.until(`[...document.querySelectorAll('.modal .field')].find((f) => f.innerText.startsWith('Warn when it is'))?.querySelector('select').value === '1'`);
        await set('For at least', '600');
        assert.ok(!(await page.eval(`document.querySelector('.modal').innerText`)).includes('undefined'));
        await press('.modal .btn.primary', 'Save');
        await says('Warns when it is “Open” for 10 minutes', '.widget[data-key="door"]');
      });
      await check(`${size}: a project is deleted only after its running output is switched off`, async () => {
        let on = 1;
        const beat = async () => {
          for (const c of (await sync({ values: { fan: on, door: 0 } })).commands) {
            on = c.value;
            await sync({ values: { fan: on, door: 0 }, acks: [c.id] });
          }
        };
        const button = `[...document.querySelectorAll('.modal .actions button')].find((b) => b.innerText === 'Delete project')`;
        await beat();
        await go('settings');
        await press('main .btn.danger', 'Delete');
        await says('Not confirmed as off: Fan', '.modal');
        assert.ok(await page.eval(`${button}.disabled`), 'it could be deleted while the fan runs');
        await look('still-on');
        await press('.modal .btn', 'Switch off now');
        await says('waits for its answer', '.modal');
        for (let i = 0; on && i < 50; i++) {
          await beat();
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(on, 0, 'the controller was told');
        await page.until(`!${button}.disabled`, 'the button after "off" is confirmed');
        // It starts again while the window is open: it can be switched off again.
        on = 1;
        await beat();
        await says('Not confirmed as off: Fan', '.modal');
        await press('.modal .btn', 'Switch off now');
        for (let i = 0; on && i < 50; i++) {
          await beat();
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(on, 0, 'the controller was told again');
        await page.until(`!${button}.disabled`, 'the button after the second "off"');
        await press('.modal .actions button', 'Cancel');
      });
      await check(`${size}: the window to delete a project closes when somebody else has deleted it`, async () => {
        const other = (await hub.call('POST', '/api/projects', { name: 'Spare', template: 'empty' })).project;
        await page.eval(`(location.hash = '#/p/${other.id}/settings', 1)`);
        await press('main .btn.danger', 'Delete');
        await page.until(`document.querySelector('.modal')`);
        await hub.call('DELETE', `/api/projects/${other.id}`, { accepted: [] });
        await page.until(`!document.querySelector('.modal')`, 'the window to close');
        await page.until(`location.hash === '#/'`, 'the overview');
      });
      await check(`${size}: large numbers, lengths of time and older readings are easy to read`, async () => {
        const home = (await hub.call('POST', '/api/projects', { name: 'House', tier: 1 })).project, U = `/api/projects/${home.id}`;
        await hub.call('PATCH', U, { sim: false });
        const pi = await hub.call('POST', `${U}/nodes`, { name: 'Raspberry Pi' }), send = hub.node(pi.node.id, pi.key);
        const found = [['meter', 'Energy', 'kWh'], ['up', 'Running for', 's'], ['shed', 'Shed', '°C']].map(([name, label, unit]) => ({ name, label, unit, type: 'number' }));
        await send({ values: {}, found });
        const [link] = (await hub.call('GET', `${U}/links`)).links;
        const { fields } = (await hub.call('POST', `/api/links/${link.id}/fields`, { add: found.map(({ name, label }) => ({ name, label })) })).link;
        await send({ values: {}, readings: { meter: 1234567.891, up: 90000, shed: [18.4, 700] } });
        await page.eval(`(location.hash = '#/p/${home.id}/dashboard', 1)`);
        const reads = (name, words) => page.until(`document.querySelector('.widget[data-key="${fields.find((f) => f.name === name).channel}"]')?.innerText.replace(/\\s+/g, ' ').includes('${words}')`, words);
        await reads('meter', '1 234 567.89');
        await reads('up', '1 d 1 h');
        await reads('shed', '11 min ago');
        assert.equal(await page.eval(`document.querySelectorAll('.widget.stale').length`), 0, 'it is not silent, only older');
        await look('readable');
      });
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}
