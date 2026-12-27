// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of opening the app without its hub: what is shown, what is stored, when it is
// erased, and that a press made while disconnected never reaches the hardware. Has its own hub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Hub, OWNER, ROOT } from './hub.js';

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
    await hub.project('Pump station', { description: 'SECRET-DESCRIPTION' });
    const live = await hub.project('Workshop air', { description: 'SECRET-DESCRIPTION' });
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
      const allowed = ['channelDefs', 'id', 'links', 'linksOnline', 'name', 'nodes', 'nodesOnline', 'scene', 'sim', 'tier', 'tierName', 'values'];
      for (const p of k.projects) assert.deepEqual(Object.keys(p).sort(), allowed);
      assert.doesNotMatch(text, /SECRET-/);
      for (const secret of [hub.csrf, OWNER, ...Object.values(hub.cookies)]) assert.ok(!text.includes(secret), 'a secret was saved');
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
      const said = await fx.errors(fx.events.splice(before));
      assert.deepEqual(said.filter((t) => !/Trusted Types policy|injection sink/.test(t)), []);
    });

    // Again, because on a busy computer the first report may be too long ago by now to count as fresh.
    await report({ [sensor.key]: value, [pump.key]: 0 });
    await page.eval(`location.hash = '${D}'`);
    await page.until(`document.querySelector('${SWITCH}') && !document.querySelector('${SWITCH}').disabled && document.querySelector('.mark.ok .dot.pulse')`);
    await hub.stop();
    await check('offline: controls are off as soon as the connection is lost', async () => {
      await page.until(`document.querySelector('${SWITCH}').disabled`, 'the switch to be disabled', 10_000);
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
      let arrived = [];
      for (const until = Date.now() + 10_000; !arrived.length && Date.now() < until; await wait(250)) arrived = (await report({ [sensor.key]: value, [pump.key]: 0 })).commands;
      assert.deepEqual(arrived.map((c) => c.channel), [pump.key]);
    });

    /** Start the app until it is the version with this mark. It may open as the old one only after the update had its 10 seconds. */
    const startNew = async (mark) => {
      for (let n = 1; ; n++) {
        const from = performance.now();
        await page.reload();
        await page.until(`document.querySelector('.pcard:not(.add)')`, 'the app to open');
        if (await page.eval(`!!window.${mark}`)) return;
        const took = Math.round(performance.now() - from);
        assert.ok(took >= 10_000 && n < 3, `start ${n} opened the old version after ${took} ms`);
      }
    };
    await check('offline: a new version of the app replaces the old one whole', async () => {
      await phone.close();
      await hub.stop();
      const f = path.join(copy, 'public/js/catalog.js');
      fs.appendFileSync(f, '\nwindow.__newVersion = true;\n');
      await hub.start();
      await page.goto(`${hub.origin}/#/`);
      await startNew('__newVersion');
      const names = await page.eval('caches.keys()');
      assert.equal(names.length, 1, `versions kept: ${names}`);
      assert.equal(await page.eval(`document.documentElement.dataset.shell`), names[0].replace('eg-app-', ''));
    });
    await check('offline: an update that cannot be installed does not hold up the start', async () => {
      const f = path.join(copy, 'public/sw.js'), good = fs.readFileSync(f), shell = () => page.eval('document.documentElement.dataset.shell');
      const before = await shell();
      await hub.stop();
      fs.appendFileSync(f, "\nSHELL.files['/missing.js'] = 'x';\n");
      await hub.start();
      const start = async () => {
        const from = performance.now();
        await page.reload();
        await page.until(`document.querySelector('.pcard:not(.add)')`, 'the app to open', 40_000);
        return performance.now() - from;
      };
      // The app waits 10 seconds for an update at most, so a start that waited for this one never takes less. A slow computer may need
      // as long for a moment, so it gets a few tries: each start looks for the update again.
      const took = [];
      while (took.length < 4 && !(took.at(-1) < 10_000)) took.push(Math.round(await start()));
      assert.equal(await shell(), before);
      await hub.stop();
      fs.writeFileSync(f, good);
      await hub.start();
      const plain = await start();
      assert.ok(took.at(-1) < 10_000, `the starts took ${took.join(', ')} ms, and ${Math.round(plain)} ms without an update`);
    });
    await check('offline: a page without the worker opens again once for another version', async () => {
      const other = await open();
      const look = (v) => other.eval(`(Object.defineProperty(navigator.serviceWorker, 'controller', { configurable: true, value: null }), window.__before = 1, import('/js/offline.js').then((m) => m.updateApp('${v}')))`).catch(() => true);
      await other.eval(`(sessionStorage.setItem('eg-updated', 'other plain'), 1)`);
      assert.equal(await look('other'), false, 'only one try');
      await look('newer');
      await other.until(`!window.__before && document.querySelector('.pcard:not(.add)')`, 'the page to open again');
      await other.until(`sessionStorage.getItem('eg-updated') === null`);
      await other.close();
    });
    await check('offline: another tab that is still open moves to the new version too', async () => {
      const { context } = await fx.send('browsingContext.create', { type: 'window', userContext: page.userContext });
      const other = Object.assign(Object.create(Object.getPrototypeOf(page)), { browser: fx, context, userContext: page.userContext });
      await other.goto(`${hub.origin}/`);
      await other.until(`document.querySelector('.pcard:not(.add)')`);
      await hub.stop();
      fs.appendFileSync(path.join(copy, 'public/js/catalog.js'), '\nwindow.__third = true;\n');
      await hub.start();
      await startNew('__third');
      await other.until(`window.__third && document.querySelector('.pcard:not(.add)')`, 'the other tab to follow');
      await fx.send('browsingContext.close', { context });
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
    await silentLink(fx, check);
  } finally {
    await hub.destroy();
  }
}

/** A connection that goes silent instead of closing, and what an app left alone must not do. */
async function silentLink(fx, check) {
  const front = net.createServer(), pairs = new Set();
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  const hub = await Hub.create({ origin: `http://localhost:${front.address().port}` });
  let silent = false, late = 0; // late: hold back what the live stream says for so long
  let streams = 'work'; // or 'cut' (ended at once), 'hang' (never answered) or 'refuse'; other requests go through
  front.on('connection', (a) => {
    const b = net.connect(hub.port, '127.0.0.1'), pair = [a, b];
    pairs.add(pair);
    if (silent) pair.forEach((s) => s.pause());
    a.on('data', (d) => {
      if (/^GET \S+\/stream /.test(d.toString('latin1'))) {
        pair.live = true;
        if (streams === 'cut') return a.destroy();
        if (streams === 'hang') return;
        if (streams === 'refuse') return a.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      }
      b.write(d);
    });
    b.on('data', (d) => (pair.live && late ? setTimeout(() => a.write(d), late) : a.write(d)));
    if (silent) pair.forEach((s) => s.pause());
    for (const s of pair) s.on('error', () => {}).on('close', () => { pair.forEach((x) => x.destroy()); pairs.delete(pair); });
  });
  const cut = (how) => { streams = how; for (const x of pairs) if (x.live) x[0].destroy(); };
  const hush = (on) => { silent = on; for (const p of pairs) for (const s of p) on ? s.pause() : s.resume(); };
  try {
    await hub.start();
    await hub.claim();
    const p = await hub.project('Workshop air'), report = await hub.controller(p);
    const pump = p.channelDefs.find((c) => c.kind === 'actuator' && c.type === 'boolean'), sensor = p.channelDefs.find((c) => c.key === 'ph');
    await report({ ph: 6, [pump.key]: 0 });
    const page = await fx.page({ cookies: hub.cookies }), SWITCH = `.widget[data-key="${pump.key}"] .switch`;
    const ready = `document.querySelector('${SWITCH}') && !document.querySelector('${SWITCH}').disabled`;
    const lastUse = async () => (await (await fetch(`${hub.origin}/api/state`, { headers: { Cookie: hub.cookieHeader, 'X-EG-Background': '1' } }).catch(() => null))?.json())?.lastUse;
    await page.goto(`${hub.origin}/#/p/${p.id}/dashboard`);
    await page.until(`${ready} && document.querySelector('.mark.ok .dot.pulse')`);
    for (let i = 0; i < 200 && !JSON.parse(await page.eval(KEPT)); i++) await wait(50);
    const save = (more) => page.eval(`import('/js/offline.js').then(async (m) => { m.noteReadings('${p.id}', ${more}); await m.save(); })`).then(() => page.eval(KEPT)).then((x) => JSON.parse(x).projects[0].values.ph.v);
    await check('offline: the copy takes the newest reading, and never a simulated one for real hardware', async () => {
      assert.equal(await save(`true, { ph: 9 }, { ph: Date.now() + 1000 }`), 6);
      assert.equal(await save(`false, { ph: 8 }, { ph: 1000 }`), 6);
      assert.equal(await save(`false, { ph: 7 }, { ph: Date.now() + 1000 }`), 7);
      assert.ok(sensor);
    });
    await check('offline: a press on a silent connection is not called "not sent", and controls go off', async () => {
      hush(true);
      await page.click(SWITCH);
      await page.until(`document.querySelector('.widget[data-key="${pump.key}"] .state').innerText.includes('may or may not')`, 'the press to be given up', 15_000);
      assert.equal(await page.eval(`document.querySelector('${SWITCH}').disabled`), true);
      assert.ok(await page.eval(`!!document.querySelector('.linkbar:not(.hidden)')`));
      hush(false);
      await page.until(`${ready} && document.querySelector('.linkbar.hidden')`, 'the page to recover', 30_000);
    });
    await check('offline: a silent connection is noticed without a press', async () => {
      hush(true);
      await page.until(`document.querySelector('${SWITCH}').disabled && document.querySelector('.linkbar:not(.hidden)')`, 'the silence to be noticed', 40_000);
      hush(false);
      await page.until(`${ready} && document.querySelector('.linkbar.hidden')`, 'the page to recover', 30_000);
    });
    await check('offline: "off" keeps working while only the live stream is down', async () => {
      await report({ ph: 6, [pump.key]: 1 });
      await page.until(`document.querySelector('${SWITCH}').getAttribute('aria-checked') === 'true'`);
      await page.eval(`(() => { window.__locked = 0; new MutationObserver(() => { if (document.querySelector('${SWITCH}').disabled) __locked++; }).observe(document.querySelector('${SWITCH}'), { attributes: true }); return 1; })()`);
      cut('cut');
      await page.until(`document.querySelector('.linkbar:not(.hidden)')`, 'the notice');
      await wait(7000); // several tries to reconnect
      streams = 'hang';
      await wait(33_000); // longer than the silence that starts a new connection
      assert.ok(await page.eval(`!!document.querySelector('.linkbar:not(.hidden)')`), 'the stream came back');
      assert.equal(await page.eval('__locked'), 0, 'the switch was disabled');
      await page.click(SWITCH);
      let commands = [];
      for (let i = 0; i < 20 && !commands.length; i++) { await wait(100); ({ commands } = await report({ ph: 6, [pump.key]: 1 })); }
      assert.deepEqual(commands.map((c) => [c.channel, c.value]), [[pump.key, 0]]);
      await page.eval(`(document.querySelector('.widget[data-key="${pump.key}"] .state').textContent = '', 1)`);
      streams = 'work';
      cut('work');
      await page.until(`${ready} && document.querySelector('.linkbar.hidden')`, 'the page to recover', 40_000);
      await report({ ph: 6, [pump.key]: 0 });
    });
    await check('offline: the warning that an "off" was never confirmed stays when the connection drops and returns', async () => {
      const state = () => page.eval(`document.querySelector('.widget[data-key="${pump.key}"] .state').innerText`);
      // The hub gives up on an "off" after five minutes. To save that time, its message is put into the live stream here.
      const frame = `event: command\ndata: ${JSON.stringify({ id: 'made-up', channel: pump.key, value: 0, status: 'expired', by: 'owner' })}\n\n`;
      for (const x of pairs) if (x.live) x[0].write(`${Buffer.byteLength(frame).toString(16)}\r\n${frame}\r\n`);
      await page.until(`/never confirmed.*Check at the equipment/.test(document.querySelector('.widget[data-key="${pump.key}"] .state').innerText)`, 'the warning');
      hush(true);
      await page.until(`document.querySelector('${SWITCH}').disabled && document.querySelector('.linkbar:not(.hidden)')`, 'the silence to be noticed', 40_000);
      assert.match(await state(), /never confirmed/, 'wiped off when the connection dropped');
      hush(false);
      await page.until(`${ready} && document.querySelector('.linkbar.hidden')`, 'the page to recover', 30_000);
      assert.match(await state(), /never confirmed/, 'wiped off when the connection returned');
    });
    const light = p.channelDefs.find((c) => c.kind === 'actuator' && c.type === 'number'), CARD = `.widget[data-key="${light.key}"]`;
    const setting = (v) => `(() => { const c = document.querySelector('${CARD}'), r = c.querySelector('input'); r.value = ${v}; r.dispatchEvent(new Event('input')); c.querySelector('.primary').click(); return 1; })()`;
    const set = (v) => page.eval(setting(v));
    const says = () => page.eval(`document.querySelector('${CARD} .state').innerText`);
    const level = (f) => Math.round(light.min + (light.max - light.min) * f);
    let shown = light.min; // what the pretend controller has set
    /** The controller asks until it has been told something, and does it. */
    const told = async (ms = 4000) => {
      for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
        const c = (await report({ [light.key]: shown })).commands.find((x) => x.channel === light.key);
        if (c) return (shown = c.value);
      }
      return null;
    };
    await check('presses: a late message from the hub does not make a newer setting look older', async () => {
      assert.equal(await page.eval(`import('/js/dom.js').then(() => document.querySelector('${CARD} .primary').textContent)`), 'Apply');
      await report({ ph: 6, [light.key]: shown });
      await wait(500);
      late = 3000;
      await report({ ph: 6.1 });
      await wait(2700);
      await set(level(0.5));
      await wait(900); // the late message has arrived in between
      await set(level(0.7));
      await wait(300);
      late = 0;
      assert.doesNotMatch(await says(), /Not sent/);
      assert.equal(await told(), level(0.7));
    });
    await check('presses: a waiting setting is dropped with the connection, also after changing tabs', async () => {
      await page.eval(`(() => { window.__sent = []; window.__real = window.fetch; window.fetch = async (u, o) => { if (!String(u).endsWith('/commands')) return __real(u, o); __sent.push(JSON.parse(o.body).value); await new Promise((r) => setTimeout(r, 2500)); return new Response('{"status":"sent","source":"live hardware"}', { headers: { date: new Date().toUTCString() } }); }; return 1; })()`);
      await set(level(0.4));
      await wait(100);
      await set(level(0.6));
      await page.click('.tabs .more');
      await page.click('.tabs a[data-tab="guide"]');
      cut('cut');
      await page.until(`document.querySelector('.linkbar:not(.hidden)')`, 'the notice');
      await wait(3500);
      assert.deepEqual(await page.eval('__sent'), [level(0.4)]);
      await page.eval('(window.fetch = __real, 1)');
      streams = 'work';
      await page.click('.tabs a[data-tab="dashboard"]');
      await page.until(`${ready} && document.querySelector('.linkbar.hidden')`, 'the page to recover', 30_000);
    });
    await check('presses: after the computer slept, one refused setting is enough to get going again', async () => {
      // The stream has died without a word, and the stopwatch stood still for a minute.
      for (const x of pairs) if (x.live) for (const s of x) s.pause();
      // In one go with the press: an answer still under way would tell the page the right time in between.
      await page.eval(`(() => { const real = performance.now.bind(performance); performance.now = () => real() - 60_000; })(), ${setting(level(0.3))}`);
      await page.until(`document.querySelector('${CARD} .state').innerText.includes('too late')`).catch(async (e) => { throw new Error(`${e.message}: ${await says()}`); });
      await wait(1500);
      await set(level(0.2));
      assert.equal(await told(), level(0.2), await says());
    });
    /** Requests for the project wait until `answer` or `fail`; everything else goes through. */
    const holdBack = () => page.eval(`(() => { window.__real = window.fetch; window.__held = []; window.fetch = (u, o) => (/\\/api\\/projects\\/[^/?]+$/.test(String(u)) && (o?.method ?? 'GET') === 'GET' ? new Promise((res, rej) => __held.push({ answer: () => res(__real(u, o)), fail: () => rej(new TypeError('connection lost')) })) : __real(u, o)); return 1; })()`);
    const letGo = () => page.eval('(window.fetch = __real, __held.forEach((x) => x.answer()), 1)');
    const off = `document.querySelector('${SWITCH}').disabled`;
    const recovered = async () => {
      await page.until(`${ready} && document.querySelector('.linkbar.hidden')`, 'the page to recover', 40_000);
      await wait(800); // the list of what needs attention can come back with it, and that holds a setting back for a moment
    };
    await check('presses: a setting that an "off" has overtaken does not make the page forget the time', async () => {
      await recovered();
      await holdBack();
      // The setting is under way for a second. Meanwhile somebody switches the output off.
      await page.eval(`(() => { const held = window.fetch; let first = true; window.fetch = async (u, o) => { if (String(u).endsWith('/commands') && first) { first = false; await new Promise((r) => setTimeout(r, 1000)); } return held(u, o); }; return 1; })()`);
      await set(level(0.5));
      await wait(300);
      await hub.call('POST', `/api/projects/${p.id}/commands`, { channel: light.key, value: light.min });
      await page.until(`document.querySelector('${CARD} .state').innerText.includes('"off" reached')`);
      assert.equal(await told(), light.min);
      await set(level(0.6));
      let now = light.min; // "off" is repeated until the next setting takes its place
      for (let i = 0; i < 20 && now === light.min; i++) { await wait(100); now = await told(500); }
      const said = await says();
      await letGo();
      assert.equal(now, level(0.6), said);
    });
    await check('presses: when the hub falls silent after refusing a late one, controls go off soon', async () => {
      await recovered();
      await holdBack();
      await page.eval(`(() => { const held = window.fetch; window.fetch = (u, o) => (String(u).endsWith('/commands') ? Promise.resolve(new Response('{"error":"too_late","message":"This press reached the hub too late."}', { status: 409, headers: { date: new Date().toUTCString() } })) : held(u, o)); return 1; })()`);
      await set(level(0.4));
      await page.until(`${off} && document.querySelector('.linkbar:not(.hidden)')`, 'the controls to be switched off', 4000);
      await letGo();
      await recovered();
      assert.match(await says(), /too late/, 'what became of the press was wiped off when the hub came back');
    });
    await check('presses: a request lost with an old connection does not switch the controls off again', async () => {
      await holdBack();
      cut('work');
      await page.until('__held.length === 1', 'the question to the hub');
      await page.eval('(window.fetch = __real, 1)'); // the next ones are answered
      await recovered();
      await wait(500);
      await page.eval(`(() => { window.__locked = 0; new MutationObserver(() => { if (${off}) __locked++; }).observe(document.querySelector('${SWITCH}'), { attributes: true }); __held[0].fail(); return 1; })()`);
      await wait(700);
      assert.equal(await page.eval('__locked'), 0, 'the switch was disabled');
    });
    await check('presses: a second loss right after the first switches the controls off as well', async () => {
      await holdBack();
      cut('work');
      await page.until(off, 'the first loss', 4000);
      await page.until(`!${off}`, 'the live stream to return', 10_000);
      cut('hang');
      await page.until(off, 'the second loss', 4000);
      await letGo();
      cut('work');
      await recovered();
    });
    await check('presses: settings also work when the hub refuses another live stream', async () => {
      const before = fx.events.length;
      streams = 'refuse';
      await page.reload();
      await page.until(`document.querySelector('${CARD}') && document.querySelector('.linkbar:not(.hidden)')`);
      await wait(500);
      await set(level(0.8));
      assert.equal(await told(), level(0.8), await says());
      await wait(5000); // the next try was refused as well
      await set(level(0.9));
      assert.equal(await told(), level(0.9), await says());
      streams = 'work';
      await page.until(`${ready} && document.querySelector('.linkbar.hidden')`, 'the page to recover', 30_000);
      // The browser reports each refused stream as an error. These were asked for.
      fx.events.push(...fx.events.splice(before).filter((e) => !/\/stream/.test(e.params.text)));
    });
    await check('offline: coming back by itself does not keep the sign-in alive', async () => {
      await page.eval('import("/js/offline.js").then((m) => m.save())');
      await hub.stop();
      await page.reload();
      await page.until(`document.querySelector('.offline-bar')`);
      await hub.start();
      await page.until(`!document.querySelector('.offline-bar') && ${ready}`, 'the app to return', 25_000);
      const back = Date.now();
      await wait(1500);
      const used = await lastUse();
      assert.ok(used < back - 1500, `counted as used ${back - used} ms before`);
    });
    await check('offline: a removed copy stays away until the hub has answered again', async () => {
      const last = (then) => page.eval(`import('/js/offline.js').then((m) => ${then})`).then(() => page.eval(KEPT)).then(JSON.parse);
      assert.ok(await last('m.save()'));
      await hub.stop();
      assert.equal(await last('m.removeCopy().then(m.save)'), null);
      // An error page from something in front of the hub is not the hub.
      assert.equal(await last(`(async () => {
        const real = window.fetch;
        await new Promise((r) => setTimeout(r, 20));
        window.fetch = async () => new Response('<h1>Bad gateway</h1>', { status: 502 });
        const code = await import('/js/api.js').then((a) => a.api.get('/api/state')).catch((e) => e.code);
        window.fetch = real;
        if (code !== 'offline') throw new Error(code);
        return m.save();
      })()`), null);
      await hub.start();
      await page.reload();
      await page.until(ready);
      for (let i = 0; i < 200 && !JSON.parse(await page.eval(KEPT)); i++) await wait(50);
      assert.ok(JSON.parse(await page.eval(KEPT)));
    });
    await check('offline: an expired copy is erased, not shown', async () => {
      await page.eval('import("/js/offline.js").then((m) => m.save())');
      await hub.stop();
      await page.eval(`new Promise((res) => { const r = indexedDB.open('eg-offline', 1); r.onsuccess = () => { const tx = r.result.transaction('kept', 'readwrite'), s = tx.objectStore('kept'); s.get('last').onsuccess = (e) => s.put({ ...e.target.result, until: Date.now() - 1 }, 'last'); tx.oncomplete = () => { r.result.close(); res(1); }; }; })`);
      await page.reload();
      await page.until(`document.body.innerText.includes('Cannot reach the hub')`);
      assert.equal(JSON.parse(await page.eval(KEPT)), null);
    });
    await check('offline: a sign-in ended elsewhere erases the copy at the next start', async () => {
      await hub.start();
      await page.reload();
      await page.until(ready);
      for (let i = 0; i < 200 && !JSON.parse(await page.eval(KEPT)); i++) await wait(50);
      assert.ok(JSON.parse(await page.eval(KEPT)));
      await page.goto('about:blank'); // so that only the start of the app can notice
      await hub.call('POST', '/api/auth/logout');
      await page.goto(`${hub.origin}/`);
      await page.until(`document.querySelector('.gate-panel input')`);
      assert.equal(JSON.parse(await page.eval(KEPT)), null);
    });
    await page.close();
  } finally {
    front.close();
    for (const p of pairs) p.forEach((s) => s.destroy());
    await hub.destroy();
  }
}
