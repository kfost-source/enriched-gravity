// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of what is told apart: sensors and outputs with one name, sign-ins beside their device, and the
// dialogs and warnings of plant records and dosing.
import assert from 'node:assert/strict';
import path from 'node:path';
import { Hub } from './hub.js';

const SIZES = [['wide', 1024, 768], ['phone', 375, 812]];

export async function sameChecks(fx, check, shots) {
  for (const [size, width, height] of SIZES) { // a hub for each: one sign-in gets 600 answers a minute
    const hub = await Hub.create();
    try {
      await hub.start();
      await hub.claim();
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const picture = (name) => shots && page.screenshot(path.join(shots, `${size}-same-${name}.png`));
      const go = async (hash, ready) => { await page.goto(`${hub.origin}/#/`); await page.eval(`(location.hash = '${hash}', 1)`); await page.until(ready); };
      const button = (words, inside) => `[...document.querySelectorAll('${inside} button')].find((b) => (b.getAttribute('aria-label') || b.innerText).trim().startsWith(${JSON.stringify(words)}))`;
      const press = async (words, inside = 'main') => { await page.until(button(words, inside)); await page.eval(`(${button(words, inside)}.click(), 1)`); };
      const text = (selector) => page.eval(`document.querySelector('${selector}')?.innerText ?? ''`);
      const close = async () => { await page.key('\uE00C'); await page.until(`!document.querySelector('.modal')`); };

      /* ----- one name for two ----- */
      const project = await hub.project('Pump station'), P = `/api/projects/${project.id}`, base = `#/p/${project.id}`;
      const sensor = (key, label) => ({ key, label, kind: 'sensor', unit: '°C', min: 0, max: 100 });
      await hub.call('PUT', `${P}/design`, { channels: [sensor('temp', 'Temperature'), sensor('temp_2', 'Temperature'), sensor('level', 'Level'),
        { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' }, { key: 'pump_2', label: 'Pump', kind: 'actuator', type: 'boolean' }] });
      await hub.call('PATCH', P, { sim: false });
      const first = await hub.controller(project, 'Shed'), second = await hub.controller(project, 'Workshop');
      const names = `[...document.querySelectorAll('.widget .head > :first-child')].map((e) => e.innerText.split('\\n').map((x) => x.trim()).filter(Boolean).join('|'))`;

      await check(`${size}: sensors and outputs with one name say where they come from, others stay as they are`, async () => {
        await go(`${base}/dashboard`, `document.querySelectorAll('.widget').length === 5`);
        assert.equal((await page.eval(names))[0], 'Temperature|temp', 'the key, until something is known');
        await first({ temp: 20, level: 40 });
        await second({ temp_2: 30 });
        await page.until(`${names}[1] === 'Temperature|Workshop'`);
        assert.deepEqual(await page.eval(names), ['Temperature|Shed', 'Temperature|Workshop', 'Level', 'Pump|pump', 'Pump|pump_2']);
        await picture('dashboard');
        await go(`${base}/history`, `document.querySelector('main select')`);
        assert.deepEqual(await page.eval(`[...document.querySelector('main select').options].map((o) => o.text)`), ['Temperature (Shed)', 'Temperature (Workshop)', 'Level', 'Pump (pump)', 'Pump (pump_2)']);
        await go(`${base}/automation`, `document.querySelectorAll('.auto-out').length === 2`);
        assert.deepEqual(await page.eval(`[...document.querySelectorAll('.auto-out .from')].map((e) => e.innerText)`), ['pump', 'pump_2']);
        await press('Schedule');
        await page.until(`document.querySelector('.modal select')`);
        assert.ok((await page.eval(`[...document.querySelectorAll('.modal option')].map((o) => o.text).join()`)).includes('Pump (pump),Pump (pump_2)'));
        await close();
      });
      await check(`${size}: a name that is taken is allowed, and another one is offered`, async () => {
        await go(`${base}/dashboard`, button('Change Temperature (Workshop)', 'main'));
        await press('Change Temperature (Workshop)');
        await page.until(`document.querySelector('.modal input')`);
        assert.equal(await page.eval(`document.querySelector('.modal input').value`), 'Temperature', 'the name alone is what can be changed');
        await close();
        await press('Add sensor');
        await page.until(`document.querySelector('.modal input')`);
        const type = (name) => page.eval(`((e) => { e.value = '${name}'; e.dispatchEvent(new Event('input', { bubbles: true })); return 1; })(document.querySelector('.modal input'))`);
        await type('Humidity');
        assert.equal(await page.eval(`document.querySelector('.modal .taken').getClientRects().length`), 0);
        await type('Level');
        assert.match(await text('.modal .taken'), /Another one is called “Level”/);
        await picture('taken');
        await press('Call it', '.modal .taken');
        assert.equal(await page.eval(`document.querySelector('.modal input').value`), 'Level 2');
        await type('Level');
        await press('Add sensor', '.modal .actions');
        await page.until(`document.querySelectorAll('.widget').length === 6 && !document.querySelector('.modal')`);
        assert.deepEqual((await page.eval(names)).filter((x) => x.startsWith('Level')), ['Level|Shed', 'Level|level_2'], 'kept, and told apart');
      });

      /* ----- plant records and dosing ----- */
      const tank = await hub.project('Mixing station'), T = `/api/projects/${tank.id}`;
      const out = (key, label) => ({ key, label, kind: 'actuator', type: 'boolean' }), number = (key, unit, max, usual) => ({ key, label: key, kind: 'sensor', unit, min: 0, max, sim: { model: 'constant', value: usual } });
      await hub.call('PUT', `${T}/design`, { channels: [number('ph', 'pH', 14, 7), number('ec', 'mS/cm', 5, 1.3), number('level', '%', 100, 60), out('mixer', 'Mixer'), out('acid', 'Lower the pH')] });
      const { batch } = await hub.call('POST', `${T}/batches`, { plant: 'basil' }), records = `#/p/${tank.id}/plants/${batch.id}`;

      await check(`${size}: every dialog of plant records opens, also to change what was logged`, async () => {
        await go(records, button('Add to log', 'main'));
        for (const [opens, title] of [['Change stage', /stage/i], ['Edit', /Edit batch/], ['Edit plan', /Edit stages/], ['Finish batch', /Finish/], ['Add to log', /log/i]]) {
          await press(opens);
          await page.until(`document.querySelector('.modal h2')`);
          assert.match(await text('.modal h2'), title, opens);
          if (opens !== 'Add to log') await close();
        }
        await press('Note', '.modal .seg');
        await page.eval(`((e) => { e.value = 'Looks well'; e.dispatchEvent(new Event('input', { bubbles: true })); return 1; })(document.querySelector('.modal textarea'))`);
        await press('Save', '.modal .actions');
        await page.until(`!document.querySelector('.modal') && document.querySelector('main').innerText.includes('Looks well')`);
        await press('Edit note');
        await page.until(`document.querySelector('.modal textarea')`);
        assert.equal(await page.eval(`document.querySelector('.modal textarea').value`), 'Looks well');
        await close();
      });
      await check(`${size}: dosing says why it cannot run, and finishing its batch says what that means`, async () => {
        const D = `#/p/${tank.id}/dosing`, a = await hub.call('GET', `${T}/automation`);
        const limits = { acid: { safe: 0, maxOnSec: 22, restSec: 60, maxDailySec: 60, interlocks: [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 30, clear: 35 }] } };
        await hub.call('PUT', `${T}/automation`, { base: a.base, doc: { ...a.doc, limits } });
        const plan = { version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: batch.id, litres: 40, feeds: [], acid: { output: 'acid', mlPerSec: 0.5, doseMl: 5, dailyMl: 30 }, mixSec: 120, steadySec: 30, oppositeSec: 3600, maxDoses: 9, calibrateDays: 30 };
        await hub.call('PUT', `${T}/dosing`, { base: (await hub.call('GET', `${T}/dosing`)).base, plan });
        await hub.call('POST', `${T}/dosing/preview`, {});
        await hub.call('POST', `${T}/stop`, {});
        await go(D, button('Switch on', 'main'));
        assert.match(await text('main .card [role=status]'), /emergency stop is on/);
        assert.equal(await page.eval(`${button('Switch on', 'main')}.disabled`), true);
        await picture('dosing');
        await go(records, button('Finish batch', 'main'));
        await press('Finish batch');
        await page.until(`document.querySelector('.modal .notice')`);
        assert.match(await text('.modal .notice'), /nothing is dosed until you choose another batch/);
        await close();
        await hub.call('PATCH', `${T}/batches/${batch.id}`, { finished: Date.now() });
        await go(D, `document.querySelector('main dl')?.innerText.includes('which is finished')`);
      });

      /* ----- sign-ins ----- */
      await check(`${size}: each sign-in stands beside its device and can be ended, also one whose device is not listed`, async () => {
        await go('#/security', `document.querySelector('.sign-in')`);
        assert.equal(await page.eval(`document.querySelectorAll('.sign-in button').length`), 1);
        // The hub never leaves one behind, so the page is told of one here. What it asks the hub to end is kept, not sent.
        await page.eval(`(() => {
          const real = window.fetch;
          window.ended = [];
          window.fetch = async (url, o) => {
            if (String(url).startsWith('/api/sessions/') && o?.method === 'DELETE') { window.ended.push(String(url)); return new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }); }
            const r = await real(url, o);
            if (String(url) !== '/api/security') return r;
            const d = await r.json();
            d.sessions.push({ ...d.sessions[0], id: 'other', deviceId: 'gone', current: false, ip: '10.9.8.7' });
            return new Response(JSON.stringify(d), { status: r.status, headers: r.headers });
          };
          location.hash = '#/';
          return 1;
        })()`);
        await page.until(`!document.querySelector('.sign-in')`);
        await page.eval(`(location.hash = '#/security', 1)`);
        await page.until(`document.querySelectorAll('.sign-in').length === 2`);
        const row = `[...document.querySelectorAll('.sign-in')].find((e) => e.innerText.includes('10.9.8.7'))`;
        assert.match(await page.eval(`${row}.closest('tr').innerText`), /Not in this list/);
        await picture('sign-ins');
        const at = await page.eval(`(() => { const b = ${row}.querySelector('button'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })()`);
        assert.ok(at, 'its button can be reached');
        await page.eval(`(${row}.querySelector('button').click(), 1)`);
        await page.until(`window.ended.length`);
        assert.deepEqual(await page.eval('window.ended'), ['/api/sessions/other']);
      });
    } finally {
      await hub.destroy();
    }
  }
}
