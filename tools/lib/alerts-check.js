// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of the Alerts screen, on its own hub with made-up alerts.
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hub } from './hub.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function alertChecks(fx, check, shots) {
  const hub = await Hub.create();
  try {
    await hub.start();
    await hub.claim();
    const live = await hub.project('Line 1', 3), sim = await hub.project('Line 2', 3);
    const report = await hub.controller(live);
    await report({ ph: 6 });
    const node = (await hub.call('GET', `/api/projects/${live.id}`)).project.nodeList[0];
    await hub.stop();
    const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db')), t = Date.now(), H = 3_600_000;
    const add = db.prepare('INSERT INTO alerts (project, kind, subject, simulated, label, value, bound, unit, opened, cleared, reason, acked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 55; i++) add.run(live.id, 'high', 'ph', 0, 'pH', 7.1, 6.5, 'pH', t - 90 * H + i * H, t - 89.5 * H + i * H, 'over', null);
    add.run(live.id, 'offline', node.id, 0, 'Pretend controller', t - 2 * H, null, '', t - 2 * H, null, null, null);
    add.run(live.id, 'high', 'ph', 0, 'pH', 7.24, 6.5, 'pH', t - H, null, null, null);
    add.run(sim.id, 'low', 'ph', 1, 'pH', 5.1, 5.5, 'pH', t - H, null, null, null);
    db.prepare("UPDATE docs SET data = json_set(data, '$.lastSeen', ?) WHERE col = 'nodes' AND id = ?").run(t - 2 * H, node.id);
    db.close();
    await hub.start();
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const text = (sel) => page.eval(`document.querySelector('${sel}')?.innerText ?? ''`);
      await page.goto(`${hub.origin}/`);
      if (size === 'desktop') {
        await check('alerts: the mark counts what needs attention, without simulations', () => page.until(`document.querySelector('.alert-flag:not(.hidden)')?.innerText === '2 alerts'`));
        await page.eval(`location.hash = '#/alerts'`);
        await page.until(`document.querySelectorAll('.alert').length === 3 && document.querySelectorAll('tbody tr').length === 50`);
        if (shots) await page.screenshot(path.join(shots, 'desktop-alerts.png'));
        await check('alerts: acknowledging keeps the alert but stops counting it', async () => {
          await page.click('.alert.new .btn.primary');
          await page.until(`document.querySelector('.alert-flag:not(.hidden)')?.innerText === '1 alert'`);
          assert.equal(await page.eval(`document.querySelectorAll('.alert').length`), 3);
          assert.match(await text('main'), /Acknowledged just now/);
        });
        await check('alerts: a redraw keeps the keyboard where it was', async () => {
          await page.eval(`document.querySelector('.alert.new .btn.primary').focus()`);
          // As if this list had been drawn from other data: everything is drawn again.
          await page.eval(`(async () => { const { api } = await import('/js/api.js'); const get = api.get; api.get = async (...a) => { const r = await get(...a); if (a[0] === '/api/alerts') { r.open[0].value += 1; api.get = get; } return r; }; window.__old = document.activeElement; window.dispatchEvent(new Event('eg:alerts')); })()`);
          await page.until(`!__old.isConnected`);
          assert.equal(await page.eval(`document.activeElement.innerText`), 'Acknowledge');
        });
        await check('alerts: a snooze moves the alert aside, and can be ended', async () => {
          await page.click('.alert.new .snooze summary');
          await page.click('.alert.new .snooze button');
          await page.until(`!document.querySelector('.alert-flag:not(.hidden)')`);
          assert.match(await text('main'), /Snoozed until/);
          if (shots) await page.screenshot(path.join(shots, 'desktop-alerts-snoozed.png'));
          await page.eval(`[...document.querySelectorAll('.alert button')].find((b) => b.innerText === 'End snooze').click()`);
          await page.until(`document.querySelector('.alert-flag:not(.hidden)')?.innerText === '1 alert'`);
        });
        await check('alerts: an alert that ends moves to the history, and older ones can be shown', async () => {
          await hub.call('DELETE', `/api/nodes/${node.id}`);
          await wait(1500);
          await page.eval(`window.dispatchEvent(new Event('eg:alerts'))`);
          await page.until(`document.querySelectorAll('.alert').length === 2 && document.querySelector('tbody tr').innerText.includes('Pretend controller')`, 'the alert of the removed controller to end');
          await page.eval(`[...document.querySelectorAll('main button')].find((b) => b.innerText === 'Show older').click()`);
          await page.until(`document.querySelectorAll('tbody tr').length === 56`);
        });
      } else {
        await check('alerts, phone: fits the screen', async () => {
          await hub.call('POST', `/api/projects/${live.id}/stop`);
          for (let i = 0; i < 50 && !(await hub.call('GET', '/api/alerts')).open.some((a) => a.kind === 'stop'); i++) await wait(100);
          await page.eval(`location.hash = '#/alerts'`);
          await page.until(`document.querySelector('main').innerText.includes('The emergency stop is on') && document.querySelector('tbody tr')`);
          assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
          for (const [name, hash] of [['overview', '#/'], ['project', `#/p/${live.id}/dashboard`], ['security', '#/security']]) {
            await page.eval(`location.hash = '${hash}'`);
            await wait(700);
            await page.eval('scrollTo(0, document.documentElement.scrollHeight)');
            await wait(100);
            const [seen, text] = await page.eval(`(() => { const f = document.querySelector('.alert-flag'), r = f.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return [f.contains(top) && r.right <= innerWidth, f.innerText]; })()`);
            assert.ok(seen && text === '1 alert', `${name}: the mark is not in sight at the end of the page (${text})`);
            if (shots && name === 'project') await page.screenshot(path.join(shots, 'phone-alert-mark.png'));
          }
          assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
          await page.click('.alert-flag');
          await page.until(`location.hash === '#/alerts' && document.querySelector('.alert')`);
          if (shots) await page.screenshot(path.join(shots, 'phone-alerts.png'));
        });
      }
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}
