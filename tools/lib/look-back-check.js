// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of what piles up over time: several alerts at once, the history of one project, a removed sensor, the whole log.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { openDatabase } from './database.js';
import { Hub } from './hub.js';

export async function lookBackChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8'), H = 3_600_000;
  try {
    await hub.start();
    await hub.claim();
    const shed = await hub.project('Shed', 3), yard = await hub.project('Yard', 3);
    const report = await hub.controller(shed);
    await report({ ph: 6 });
    const node = (await hub.call('GET', `/api/projects/${shed.id}`)).project.nodeList[0];
    await hub.stop();
    const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db')), t = Date.now();
    const add = db.prepare('INSERT INTO alerts (project, kind, subject, simulated, label, value, bound, unit, opened, cleared, reason, acked) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [i, id] of [shed.id, shed.id, yard.id].entries()) add.run(id, 'high', 'ph', 'pH', 7.1, 6.5, 'pH', t - (90 - i) * H, t - 80 * H, 'over', null);
    add.run(shed.id, 'offline', node.id, 'Pretend controller', t - 50 * H, null, '', t - 50 * H, null, null, null);
    add.run(shed.id, 'high', 'ph', 'pH', 7.24, 6.5, 'pH', t - 51 * H, null, null, null);
    db.prepare("UPDATE docs SET data = json_set(data, '$.lastSeen', ?) WHERE col = 'nodes' AND id = ?").run(t - 50 * H, node.id);
    const hour = db.prepare('INSERT INTO hourly (project, channel, simulated, hour, n, ms, avg, min, max) VALUES (?, ?, 0, ?, 60, 3600000, ?, ?, ?)');
    for (let i = 0; i < 20 * 24; i++) hour.run(shed.id, 'old_ph', Math.floor(t / H) * H - (24 * 30 - i) * H, 6 + Math.sin(i / 40) / 2, 5.4, 6.6);
    const note = db.prepare("INSERT INTO audit (ts, actor, action, detail, ip) VALUES (?, ?, ?, ?, '127.0.0.1')");
    for (let i = 0; i < 220; i++) note.run(t - 1000, i % 2 ? 'owner' : 'ai:Claude', i % 2 ? 'design_updated' : 'mcp:get_telemetry', `Shed ${i}`);
    db.close();
    await hub.start();
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const press = (sel, text) => page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.innerText.trim() === ${JSON.stringify(text)} && !x.disabled); e?.click(); return !!e; })()`, `"${text}"`);
      const choose = (sel, text) => page.until(`(() => { const e = document.querySelector(${JSON.stringify(sel)}), o = [...(e?.options ?? [])].find((x) => x.text === ${JSON.stringify(text)}); if (!o) return false; e.value = o.value; e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`, `"${text}"`);
      const go = (hash) => page.eval(`(location.hash = ${JSON.stringify(hash)}, 1)`);
      const look = async (what) => {
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${what} scrolls sideways`);
        if (shots) await page.screenshot(path.join(shots, `${size}-look-back-${what}.png`), true);
        if (source) await axeCheck(page, source);
      };
      await check(`${size}: a project card shows its alerts, and when its equipment was last heard from`, async () => {
        await page.goto(`${hub.origin}/#/`);
        const card = `[...document.querySelectorAll('main a.pcard')].find((x) => x.querySelector('h2').innerText === 'Shed')?.innerText ?? ''`;
        await page.until(`(${card}).includes('2 alerts') && (${card}).includes('last heard 2 days ago')`, size === 'desktop' ? 'both' : 'both, acknowledged');
        assert.equal(await page.eval(`(${card}).includes('2 alerts seen')`), size === 'phone');
        await look('cards');
      });
      await check(`${size}: several alerts are acknowledged after a look at the list`, async () => {
        await go('#/alerts');
        await page.until(`document.querySelectorAll('article.alert').length === 2`);
        if (size === 'phone') return assert.equal(await page.eval(`[...document.querySelectorAll('main button')].some((b) => b.innerText.includes('at once'))`), false, 'both are acknowledged');
        await press('main button', 'Acknowledge 2 at once');
        await page.until(`document.querySelectorAll('.modal .ack-list li').length === 2`);
        await look('acknowledge');
        await press('.modal button', 'Acknowledge these');
        await page.until(`document.querySelectorAll('article.alert').length === 2 && !document.querySelector('article.alert.new')`, 'both to be acknowledged, and still there');
        await page.until(`document.activeElement?.matches('article.alert')`, 'the keyboard to be on the first of them');
        await page.until(`document.querySelector('.alert-flag .lbl').textContent === 'Alerts'`);
      });
      await check(`${size}: the history of alerts can be narrowed down to a project`, async () => {
        const lines = (n) => page.until(`document.querySelectorAll('main tbody tr').length === ${n}`, `${n} lines`);
        await lines(3);
        await choose('select[aria-label="Project"]', 'Yard');
        await lines(1);
        await look('alerts');
        await choose('select[aria-label="Project"]', 'All projects');
        await lines(3);
      });
      await check(`${size}: the readings of a removed sensor are on the History tab`, async () => {
        await go(`#/p/${shed.id}/history`);
        await choose('main .card select', 'old_ph (removed)');
        await page.until(`document.querySelector('.chart .line')?.getAttribute('d')?.length > 50`, 'its line');
        await press('.seg button', '5 years');
        await look('removed');
      });
      await check(`${size}: the log opens as a whole`, async () => {
        await go('#/security');
        await press('main button', 'Show older entries');
        const lines = (n) => page.until(`document.querySelectorAll('.log tbody tr').length === ${n}`, `${n} entries`);
        await lines(100);
        await press('main button', 'Show more');
        await lines(200);
        await choose('main .row select', 'You and the hub');
        await page.until(`![...document.querySelectorAll('.log tbody tr')].some((r) => r.cells[1].innerText.startsWith('ai:'))`, 'only what the owner did');
        await look('log');
      });
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}
