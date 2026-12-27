// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of copying a project: the dialog, and what the copy says about its schedules and its dosing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

const sensor = (key, max, value) => ({ key, label: key, kind: 'sensor', type: 'number', unit: '', min: 0, max, sim: { model: 'constant', value } });
const output = (key, initial = 0) => ({ key, label: key, kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1, initial });
const pump = (key) => ({ output: key, mlPerSec: 0.5, doseMl: 5, dailyMl: 60 });
const held = { safe: 0, maxOnSec: 25, restSec: 60, maxDailySec: 130, interlocks: [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 30, clear: 35 }] };

export async function copyChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  try {
    await hub.start();
    await hub.claim();
    const { id } = await hub.project('Shed', 3), base = `/api/projects/${id}`;
    await hub.call('PUT', `${base}/design`, { scene: { objects: [] }, channels: [sensor('ph', 14, 6), sensor('ec', 10, 1.5), sensor('level', 100, 80), output('mixer', 1), output('acid'), output('feed'), output('fan')] });
    const { batch } = await hub.call('POST', `${base}/batches`, { plant: 'basil', stages: [{ id: 'one', name: 'One', days: 100, targets: { ph: [5.5, 6.5], ec: [1.2, 1.8] } }] });
    const a = await hub.call('GET', `${base}/automation`);
    await hub.call('PUT', `${base}/automation`, { base: a.base, doc: { ...a.doc, limits: { acid: held, feed: held }, programs: [{ id: 's1', name: 'Fresh air', type: 'schedule', on: true, output: 'fan', value: 1, days: [1, 2, 3], from: '08:00', to: '10:00' }] } });
    const d = await hub.call('GET', `${base}/dosing`);
    await hub.call('PUT', `${base}/dosing`, { base: d.base, plan: { version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: batch.id, litres: 100, acid: pump('acid'), feeds: [pump('feed')], mixSec: 120, steadySec: 30, oppositeSec: 14_400, maxDoses: 10, calibrateDays: 30 } });
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const press = (sel, text) => page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.innerText.trim() === ${JSON.stringify(text)} && !x.disabled); e?.click(); return !!e; })()`, `"${text}"`);
      const says = (text) => page.until(`document.querySelector('main').innerText.includes(${JSON.stringify(text)})`, `"${text}"`);
      const look = async (what) => {
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${what} scrolls sideways`);
        if (shots) await page.screenshot(path.join(shots, `${size}-copy-${what}.png`), true);
        if (source) await axeCheck(page, source);
      };
      let copy;
      await check(`${size}: a project is copied from its settings, and the copy opens`, async () => {
        await page.goto(`${hub.origin}/#/p/${id}/settings`);
        await press('main button', 'Copy');
        await page.until(`document.querySelector('.modal input')?.value === 'Shed (copy)'`, 'a name for it');
        await look('dialog');
        await page.eval(`(document.querySelector('.modal input').value = 'Shed ${size}', 1)`);
        await press('.modal button', 'Copy');
        await page.until(`!document.querySelector('.modal') && location.hash.startsWith('#/p/') && !location.hash.includes(${JSON.stringify(id)})`, 'the copy');
        await says(`Shed ${size}`);
        copy = await page.eval(`location.hash.split('/')[2]`);
      });
      await check(`${size}: the copy says what to do before anything runs`, async () => {
        await page.eval(`(location.hash = '#/p/${copy}/automation', 1)`);
        await says('All of your schedules and rules are off.');
        await look('automation');
        await page.eval(`(location.hash = '#/p/${copy}/dosing', 1)`);
        await says('Next: add a batch under Plant records');
        await says('no batch yet');
        assert.ok(await page.eval(`[...document.querySelectorAll('main button')].filter((b) => ['Run a preview', 'Switch on'].includes(b.innerText.trim())).every((b) => b.disabled)`));
        await look('dosing');
      });
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}
