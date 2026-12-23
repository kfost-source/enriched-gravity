// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of opening the app without its hub: what is shown, what is stored, when it is
// erased, and that a press made while disconnected never reaches the hardware. Has its own hub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Hub, ROOT } from './hub.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const KEPT = `new Promise((res) => { const r = indexedDB.open('eg-offline', 1); r.onupgradeneeded = () => r.result.createObjectStore('kept'); r.onsuccess = () => { const g = r.result.transaction('kept').objectStore('kept').get('last'); g.onsuccess = () => { r.result.close(); res(JSON.stringify(g.result ?? null)); }; }; })`;

export async function offlineChecks(fx, check, shots) {
  const hub = await Hub.create();
  // A second copy of the program, so a check can change a file as an update would.
  const copy = fs.mkdtempSync(path.join(hub.dataDir, 'app-'));
  for (const d of ['server', 'public', 'package.json']) fs.cpSync(path.join(ROOT, d), path.join(copy, d), { recursive: true });
  hub.root = copy;
  try {
    await hub.start();
    await hub.claim();
    await hub.project('Demo sim rack', 3, 'SECRET-DESCRIPTION');
    const live = await hub.project('Demo live rack', 3, 'SECRET-DESCRIPTION');
    await hub.call('PATCH', `/api/projects/${live.id}`, { brief: 'SECRET-BRIEF' });
    const report = await hub.controller(live);
    const sensor = live.channelDefs.find((c) => c.kind === 'sensor' && c.type === 'number'), pump = live.channelDefs.find((c) => c.kind === 'actuator' && c.type === 'boolean');
    const value = Math.round(sensor.min + (sensor.max - sensor.min) * 0.4);
    await report({ [sensor.key]: value, [pump.key]: 0 });
    const D = `#/p/${live.id}/dashboard`, SWITCH = `.widget[data-key="${pump.key}"] .switch`;
    const kept = async (page) => JSON.parse(await page.eval(KEPT));
    const open = async (more = {}) => {
      const page = await fx.page({ cookies: hub.cookies, ...more });
      await page.goto(`${hub.origin}/`);
      await page.until(`document.querySelector('.pcard:not(.add)')`);
      for (let i = 0; i < 200 && (await kept(page))?.projects.length !== 2; i++) await wait(50);
      assert.equal((await kept(page))?.projects.length, 2, 'the readings were not saved');
      return page;
    };

    const page = await open(), phone = await open({ width: 390, height: 844 });
    await check('offline: only the listed fields are saved', async () => {
      const k = await kept(page), text = JSON.stringify(k);
      assert.deepEqual(Object.keys(k).sort(), ['gap', 'projects', 'saved', 'signIn', 'until']);
      const allowed = ['channelDefs', 'id', 'name', 'nodes', 'nodesOnline', 'scene', 'sim', 'tier', 'tierName', 'values'];
      for (const p of k.projects) assert.deepEqual(Object.keys(p).sort(), allowed);
      assert.doesNotMatch(text, /SECRET-/);
      for (const secret of [hub.csrf, 'demo-grower', ...Object.values(hub.cookies)]) assert.ok(!text.includes(secret), 'a secret was saved');
      assert.equal(k.projects.find((p) => p.id === live.id).values[sensor.key].v, value);
      assert.ok(k.until > k.saved && k.until - k.saved <= 8 * 3_600_000 + 5000, 'kept longer than the sign-in');
    });
    await check('offline: the saved app files hold no hub data', async () => {
      const urls = await page.eval(`(async () => { const out = []; for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) out.push(new URL(r.url).pathname + new URL(r.url).search); return out; })()`);
      assert.ok(urls.includes('/') && urls.includes('/js/app.js'));
      assert.deepEqual(urls.filter((u) => u !== '/' && !fs.existsSync(path.join(ROOT, 'public', u))), []);
    });
    await check('offline: the page policy allows the worker file and nothing else', async () => {
      const before = fx.events.length;
      const r = await page.eval(`(async () => {
        const tried = [], refused = async (fn) => { try { await fn(); tried.push('allowed'); } catch (e) { tried.push(e.name); } };
        await refused(() => trustedTypes.createPolicy('eg-offline', { createScriptURL: (x) => x }));
        await refused(() => trustedTypes.createPolicy('other', { createScriptURL: (x) => x }));
        await refused(() => navigator.serviceWorker.register('/js/app.js'));
        await refused(() => navigator.serviceWorker.register('/sw.js'));
        await refused(() => { document.createElement('script').src = '/js/app.js'; });
        await refused(() => { document.createElement('div').innerHTML = '<b>x</b>'; });
        const regs = await navigator.serviceWorker.getRegistrations();
        return [...tried, regs.length, new URL(regs[0].active.scriptURL).pathname];
      })()`);
      assert.deepEqual(r, [...Array(6).fill('TypeError'), 1, '/sw.js']);
      // The browser reports each refusal as an error. These, and only these, were asked for.
      await wait(300);
      const said = fx.events.splice(before).filter((e) => e.params.level === 'error').map((e) => e.params.text);
      assert.deepEqual(said.filter((t) => !/Trusted Types policy|injection sink/.test(t)), []);
    });

    await page.eval(`location.hash = '${D}'`);
    await page.until(`document.querySelector('${SWITCH}') && !document.querySelector('${SWITCH}').disabled && document.querySelector('.chip.ok .dot.pulse')`);
    await hub.stop();
    await check('offline: controls are off as soon as the connection is lost', async () => {
      await page.until(`document.querySelector('${SWITCH}').disabled`, 'the switch to be disabled', 5000);
      await page.click(SWITCH);
      assert.equal(await page.eval(`document.querySelector('${SWITCH}').getAttribute('aria-checked')`), 'false');
    });
    for (const [p, size] of [[page, 'desktop'], [phone, 'phone']]) {
      await check(`offline, ${size}: the app opens with the last readings and their age`, async () => {
        await p.goto(`${hub.origin}/`);
        await p.until(`document.querySelectorAll('.offline .pcard').length === 2`);
        assert.match(await p.eval(`document.querySelector('.offline-bar').innerText`), /Not connected to the hub[\s\S]*readings from .*\d.*\((just now|.* ago)\)/);
        assert.ok(await p.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
        if (shots) await p.screenshot(path.join(shots, `${size}-offline.png`));
        await p.eval(`location.hash = '${D}'`);
        await p.until(`document.querySelector('.widget[data-key="${sensor.key}"] .val')?.innerText.includes('${value}')`);
        assert.equal(await p.eval(`document.querySelectorAll('.widget:not(.stale), .widget .switch:not([disabled]), .widget input:not([disabled]), .widget .btn:not([disabled])').length`), 0, 'something looks live or can be pressed');
        assert.ok(await p.eval(`!!document.querySelector('.offline-bar')`));
        assert.ok(await p.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
        if (shots) await p.screenshot(path.join(shots, `${size}-offline-dashboard.png`));
      });
    }
    await check('offline: the twin opens, other screens say they need the hub', async () => {
      await page.eval(`location.hash = '#/p/${live.id}'`);
      await page.until(`document.querySelector('.twin-label.placed')`);
      if (shots) await page.screenshot(path.join(shots, 'desktop-offline-twin.png'));
      await page.eval(`location.hash = '#/security'`);
      await page.until(`document.querySelector('main').innerText.includes('needs the hub')`);
    });
    await check('offline: a press while disconnected is not sent when the hub returns', async () => {
      await page.eval(`location.hash = '${D}'`);
      await page.until(`document.querySelector('${SWITCH}')`);
      await page.click(SWITCH);
      // Even a request made behind the screen's back fails at once instead of waiting.
      assert.equal(await page.eval(`import('/js/api.js').then((m) => m.api.post('/api/projects/${live.id}/commands', { channel: '${pump.key}', value: 1 })).then(() => 'sent', (e) => e.code)`), 'offline');
      await hub.start();
      await page.until(`!document.querySelector('.offline-bar') && document.querySelector('${SWITCH}') && !document.querySelector('${SWITCH}').disabled`, 'the app to return by itself', 25_000);
      const r = await report({ [sensor.key]: value, [pump.key]: 0 });
      assert.deepEqual(r.commands, []);
      // The same press, now that the hub is back, does arrive: the check above can fail.
      await page.click(SWITCH);
      await wait(500);
      assert.deepEqual((await report({ [sensor.key]: value, [pump.key]: 0 })).commands.map((c) => c.channel), [pump.key]);
    });

    await check('offline: a new version of the app replaces the old one whole', async () => {
      await phone.close();
      await hub.stop();
      const f = path.join(copy, 'public/js/catalog.js');
      fs.appendFileSync(f, '\nwindow.__newVersion = true;\n');
      await hub.start();
      await page.goto(`${hub.origin}/#/`);
      await page.reload();
      await page.until(`window.__newVersion && document.querySelector('.pcard:not(.add)')`, 'the new version');
      const names = await page.eval('caches.keys()');
      assert.equal(names.length, 1, `versions kept: ${names}`);
      assert.equal(await page.eval(`document.documentElement.dataset.shell`), names[0].replace('eg-app-', ''));
    });
    await check('offline: signing out erases the copy, and another tab cannot bring it back', async () => {
      const id = (await kept(page)).signIn;
      const { context } = await fx.send('browsingContext.create', { type: 'window', userContext: page.userContext });
      const other = Object.assign(Object.create(Object.getPrototypeOf(page)), { browser: fx, context, userContext: page.userContext });
      await other.goto(`${hub.origin}/`);
      await other.until(`document.querySelector('.pcard:not(.add)')`);
      await wait(1500);
      await page.eval(`[...document.querySelectorAll('.side-foot button')].find((b) => b.innerText.includes('Sign out')).click()`);
      await page.until(`document.querySelector('.gate-panel input')`);
      assert.equal(await kept(page), null);
      await other.eval(`import('/js/offline.js').then((m) => m.save())`);
      assert.equal(await kept(page), null, `sign-in ${id} was written back`);
      await fx.send('browsingContext.close', { context });
      await hub.stop();
      await page.reload();
      await page.until(`document.body.innerText.includes('Cannot reach the hub')`);
      assert.equal(await page.eval(`document.querySelectorAll('.pcard').length`), 0);
    });
    await page.close();
  } finally {
    await hub.destroy();
  }
}
