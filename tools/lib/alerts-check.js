// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of the Alerts screen, on its own hub with made-up alerts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';
import { openDatabase } from './database.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const KINDS = ['low', 'high', 'end', 'silent', 'offline', 'stop', 'limited', 'unprotected', 'dosing', 'off', 'pump', 'wait'];
const STATES = [{}, { acked: -1 }, { snoozed: 1 }, { acked: -1, snoozed: 1 }, { recovering: true }, { simulated: true }];

/** The page is given these alerts in place of the hub's. axe-core then looks at them all. */
async function everyAlert(fx, hub, project, check, source) {
  const t = Date.now(), at = (hours) => (hours ? t + hours * 3_600_000 : null);
  const one = { project: project.id, projectName: project.name, label: 'pH', value: 7.24, bound: 6.5, unit: 'pH', opened: at(-2), acked: null, snoozed: null, detail: null, recovering: false, simulated: false };
  const all = KINDS.flatMap((kind) => STATES.map((s) => ({ ...one, ...s, kind, value: ['silent', 'offline'].includes(kind) ? at(-3) : 7.24, detail: kind === 'limited' ? 'its longest run is over' : ['stop', 'dosing', 'off', 'pump', 'wait'].includes(kind) ? 'The hub restarted during a dose of pH down. Look at the tank and the pumps before you press Continue.' : null, acked: at(s.acked), snoozed: at(s.snoozed) })))
    .map((a, i) => ({ id: i + 1, ...a }));
  all.push({ ...one, id: 'door', kind: 'high', label: 'Door', value: 1, bound: 0.5, unit: '', detail: 'Open', by: ['Zigbee at home (Front door)', 'Controller in the hall'] });
  all.push({ ...one, id: 'date', project: null, projectName: 'Hub', kind: 'date', value: t, bound: at(-1500) });
  all.push({ ...one, id: 'notify-x', project: null, projectName: 'Hub', kind: 'notify', label: 'push.home', value: null, bound: null });
  all.push({ ...one, id: 'notify-off-x', project: null, projectName: 'Hub', kind: 'notify-off', subject: 'x', label: 'push.home', value: null, bound: null });
  const quiet = all.filter((a) => a.snoozed);
  for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) for (const theme of ['dark', 'light']) {
    const page = await fx.page({ width, height, cookies: hub.cookies, preload: `() => { try { localStorage.setItem('eg-theme', '${theme}'); } catch {} }` });
    await page.goto(`${hub.origin}/#/alerts`);
    await page.until(`document.querySelector('.alert') && document.querySelector('tbody tr')`);
    await page.eval(`import('/js/api.js').then(({ api }) => { const get = api.get; api.get = async (...a) => (a[0] === '/api/alerts' ? { open: window.__open } : get(...a)); return 1; })`);
    for (const [name, open] of [['every kind', all], ['only snoozed ones', quiet], ['none', []]]) {
      await check(`axe, ${size}, ${theme}: open alerts, ${name}`, async () => {
        await page.eval(`(window.__open = ${JSON.stringify(open)}, window.dispatchEvent(new Event('eg:alerts')), 1)`);
        await page.until(`document.querySelectorAll('.alert').length === ${open.length}`, 'the alerts');
        await axeCheck(page, source);
      });
    }
    await page.close();
  }
}

/** Setting up messages outside the app. The hub thinks it reaches a server in the home network, and that is a pretend one here. */
async function outsideChecks(page, port, got, check, shots, size) {
  const press = (text, within = 'main') => page.eval(`(() => { const b = [...document.querySelectorAll('${within} button')].filter((x) => x.innerText.trim() === ${JSON.stringify(text)}).at(-1); if (!b) return 0; b.click(); return 1; })()`).then((ok) => assert.ok(ok, `no button "${text}"`));
  const shown = (text) => page.until(`document.body.innerText.includes(${JSON.stringify(text)})`, text);
  await check(`${size}: messages outside the app: add my own server, test it, switch it on`, async () => {
    await shown('Outside the app');
    await page.until(`[...document.querySelectorAll('main button')].some((b) => b.innerText.includes('To my phone'))`);
    await press('To my phone (ntfy)');
    await shown('ntfy.sh is a public server');
    if (shots) await page.screenshot(path.join(shots, `${size}-messages-add.png`));
    assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
    await press('My own server', '.modal');
    await page.eval(`(() => { const i = document.querySelector('.modal input[inputmode=url]'); i.value = 'http://push.home:${port}'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
    await press('Add', '.modal');
    await shown('Is this your own server?');
    await press('Yes, it is mine', '.modal');
    await shown('Now on your phone');
    if (shots) await page.screenshot(path.join(shots, `${size}-messages-phone.png`));
    await page.eval(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), document.querySelector('.overlay').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })), 1)`);
    await shown('Now on your phone'); // the topic cannot be shown again, so only the button closes it
    await press('I have it', '.modal');
    await page.until(`!document.querySelector('.modal')`);
    await press('Send a test');
    await shown('Last message delivered');
    assert.match(got.at(-1).message, /This is a test/);
    await press('Switch on');
    await shown('Switch on messages?');
    assert.ok(!(await page.eval(`document.querySelector('.modal').innerText`)).includes('many messages'), 'a test before changes the example');
    if (shots) await page.screenshot(path.join(shots, `${size}-messages-on.png`));
    await press('Switch on', '.modal');
    await page.until(`!document.querySelector('.modal') && [...document.querySelectorAll('main .chip')].some((c) => c.innerText === 'On')`);
    assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
    await page.eval(`([...document.querySelectorAll('h2')].find((x) => x.innerText === 'Outside the app').scrollIntoView(), 1)`);
    if (shots) await page.screenshot(path.join(shots, `${size}-messages.png`));
  });
  await check(`${size}: messages outside the app: change and switch off`, async () => {
    await press('Change');
    await page.eval(`(() => { const s = document.querySelector('.modal select'); s.value = '2'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    await shown('Reached 31.2 °C; the limit is 28 °C.');
    await press('Save', '.modal');
    await shown('Also readings and reasons. No reminders.');
    await press('Switch off');
    await page.until(`[...document.querySelectorAll('main .chip')].some((c) => c.innerText === 'Off')`);
  });
  await check(`${size}: messages outside the app: the window for e-mail`, async () => {
    await press('By e-mail');
    await shown('Your address there');
    if (shots) await page.screenshot(path.join(shots, `${size}-messages-mail.png`));
    await page.eval(`(() => { const s = document.querySelector('.modal select'); s.value = ''; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    await shown('It has to take mail on port 465');
    assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
    await press('Add', '.modal');
    await shown('Enter the name of the mail server'); // and nothing was sent anywhere
    await press('Cancel', '.modal');
    await page.until(`!document.querySelector('.modal')`);
  });
}

export async function alertChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), net = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'eg-net-')), 'net.json'), got = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c)).on('end', () => { got.push(JSON.parse(text)); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.writeFileSync(net, JSON.stringify({ names: { 'push.home': ['192.168.7.20'] }, there: ['192.168.7.20'] }));
  try {
    await hub.start();
    await hub.claim();
    const live = await hub.project('Line 1', 3), sim = await hub.project('Line 2', 3);
    // Its made-up values stay below the limit, or its alert would end by itself after a minute.
    const ph = sim.channelDefs.find((c) => c.key === 'ph');
    await hub.call('PATCH', `/api/projects/${sim.id}/channels/ph`, { revision: sim.revision, channel: { warnLow: ph.max - 1, warnHigh: null } });
    const report = await hub.controller(live);
    await report({ ph: 6 });
    const node = (await hub.call('GET', `/api/projects/${live.id}`)).project.nodeList[0];
    await hub.stop();
    const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db')), t = Date.now(), H = 3_600_000;
    const add = db.prepare('INSERT INTO alerts (project, kind, subject, simulated, label, value, bound, unit, opened, cleared, reason, acked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 55; i++) add.run(live.id, 'high', 'ph', 0, 'pH', 7.1, 6.5, 'pH', t - 90 * H + i * H, t - 89.5 * H + i * H, 'over', null);
    add.run(live.id, 'offline', node.id, 0, 'Pretend controller', t - 2 * H, null, '', t - 2 * H, null, null, null);
    add.run(live.id, 'high', 'ph', 0, 'pH', 7.24, 6.5, 'pH', t - H, null, null, null);
    add.run(sim.id, 'low', 'ph', 1, 'pH', 5.1, 5.5, 'pH', t - H, null, null, null);
    db.prepare("UPDATE docs SET data = json_set(data, '$.lastSeen', ?) WHERE col = 'nodes' AND id = ?").run(t - 2 * H, node.id);
    db.close();
    await hub.start({ TEST_NET: net, NODE_OPTIONS: `--import ${pathToFileURL(path.resolve(import.meta.dirname, '../../test/support/pretend-net.js')).href}` });
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const text = (sel) => page.eval(`document.querySelector('${sel}')?.innerText ?? ''`);
      await page.goto(`${hub.origin}/`);
      if (size === 'desktop') {
        await check('alerts: the mark counts what needs attention, without simulations', () => page.until(`document.querySelector('.alert-flag.on')?.querySelector('.lbl').textContent === '2 alerts'`));
        await page.eval(`location.hash = '#/alerts'`);
        await page.until(`document.querySelectorAll('.alert').length === 3 && document.querySelectorAll('tbody tr').length === 50`);
        await check('alerts: the project in the line below an alert can be told from the text around it', async () => {
          assert.equal(await page.eval(`[...document.querySelectorAll('.alert p a')].every((a) => getComputedStyle(a).textDecorationLine === 'underline')`), true);
        });
        if (shots) await page.screenshot(path.join(shots, 'desktop-alerts.png'));
        for (const [mode, wide] of [['full', 1280], ['icons', 1280], ['tabs', 1280], ['tabs', 900], ['full', 1280]]) {
          await check(`alerts: the mark has its place in the menu (${mode}, ${wide} wide)`, async () => {
            await fx.send('browsingContext.setViewport', { context: page.context, viewport: { width: wide, height: 800 } });
            await page.eval(`(window.egMenu.set('${mode}'), location.hash = '#/p/${live.id}/automation', 1)`);
            await page.until(`document.querySelector('.estop button') && document.querySelector('main section.card')`);
            await wait(300);
            const seen = () => page.eval(`(() => { const on = (el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }; const f = document.querySelector('.alert-flag.on'); return [on(f), on(document.querySelector('.estop button')), document.documentElement.scrollWidth <= innerWidth, f.querySelector('.count').getBoundingClientRect().width > 0 || f.querySelector('.lbl').getBoundingClientRect().width > 30, [...document.querySelectorAll('.nav.primary a')].every(on)]; })()`);
            assert.deepEqual(await seen(), [true, true, true, true, true]);
            if (shots) await page.screenshot(path.join(shots, `desktop-alert-mark-${mode}-${wide}.png`));
            await page.eval('(scrollTo(0, document.body.scrollHeight), 1)');
            await wait(200);
            assert.deepEqual(await seen(), [true, true, true, true, true], 'at the end of the page');
          });
        }
        await page.eval(`location.hash = '#/alerts'`);
        await page.until(`document.querySelectorAll('.alert').length === 3 && document.querySelectorAll('tbody tr').length === 50`);
        await check('alerts: acknowledging keeps the alert but stops counting it', async () => {
          await page.click('.alert.new .btn.primary');
          await page.until(`document.querySelector('.alert-flag.on')?.querySelector('.lbl').textContent === '1 alert'`);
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
          await page.until(`!document.querySelector('.alert-flag.on')`);
          assert.match(await text('main'), /Snoozed until/);
          if (shots) await page.screenshot(path.join(shots, 'desktop-alerts-snoozed.png'));
          await page.eval(`[...document.querySelectorAll('.alert button')].find((b) => b.innerText === 'End snooze').click()`);
          await page.until(`document.querySelector('.alert-flag.on')?.querySelector('.lbl').textContent === '1 alert'`);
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
            const [seen, text] = await page.eval(`(() => { const f = document.querySelector('.alert-flag'), r = f.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return [f.contains(top) && r.right <= innerWidth, f.querySelector('.lbl').textContent]; })()`);
            assert.ok(seen && text === '1 alert', `${name}: the mark is not in sight at the end of the page (${text})`);
            if (name === 'project') {
              const clear = await page.eval(`(() => { const a = document.querySelector('.estop > *').getBoundingClientRect(), b = document.querySelector('.alert-flag').getBoundingClientRect(); const top = document.elementFromPoint(a.x + a.width / 2, a.y + a.height / 2); return !!top?.closest('.estop') && (a.top >= b.bottom || a.left >= b.right || a.bottom <= b.top || a.right <= b.left); })()`);
              assert.ok(clear, 'the emergency stop and the mark cover each other');
            }
            if (shots && name === 'project') await page.screenshot(path.join(shots, 'phone-alert-mark.png'));
          }
          assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
          await page.click('.alert-flag');
          await page.until(`location.hash === '#/alerts' && document.querySelector('.alert')`);
          if (shots) await page.screenshot(path.join(shots, 'phone-alerts.png'));
        });
      }
      await page.eval(`location.hash = '#/alerts'`);
      await outsideChecks(page, server.address().port, got, check, shots, size);
      await page.close();
    }

    // The hub was off for two months, or its date is wrong. Only the owner can say.
    await hub.stop();
    const later = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
    later.prepare("UPDATE docs SET data = json_set(data, '$.trusted', ?1, '$.date', ?1) WHERE col = 'meta' AND id = 'clock'").run(Date.now() - 60 * 24 * H);
    later.close();
    await hub.start();
    for (const [size, width, height] of [['phone', 390, 844], ['desktop', 1280, 800]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      await page.goto(`${hub.origin}/#/alerts`);
      await check(`alerts: a doubtful date asks the owner, ${size}`, async () => {
        await page.until(`document.querySelector('.alert[data-id="date"] button')?.innerText === 'The date is right'`);
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'scrolls sideways');
        if (shots) await page.screenshot(path.join(shots, `${size}-alert-date.png`));
        if (size !== 'desktop') return;
        await page.click('.alert[data-id="date"] button');
        await page.until(`!document.querySelector('.alert[data-id="date"]') && [...document.querySelectorAll('.alert')].some((x) => x.innerText.includes('The emergency stop is on'))`, 'only the alert about the date to go'); // others may end by themselves meanwhile
      });
      await page.close();
    }

    // Which alerts are open during the checks of all screens depends on the time they take, so here is every kind in every state.
    if (axe) await everyAlert(fx, hub, live, check, fs.readFileSync(axe, 'utf8'));

    // On this hub and last, because it ends the sign-in.
    await check('no old project name stays in the window title or for a screen reader', async () => {
      const page = await fx.page({ cookies: hub.cookies });
      const named = () => page.eval(`[document.title, document.querySelector('.shell > .sr-only[role=status]')?.textContent ?? '']`);
      await page.goto(`${hub.origin}/#/`);
      await page.until(`document.querySelector('.pcard')`);
      await page.eval(`location.hash = '#/p/${live.id}/dashboard'`);
      await page.until(`document.title.includes('Line 1') && document.querySelector('.widget')`);
      assert.deepEqual(await named(), ['Dashboard, Line 1 · Enriched Gravity', 'Dashboard, Line 1']);
      await hub.call('PATCH', `/api/projects/${live.id}`, { name: 'Line 9' });
      await page.until(`document.title.includes('Line 9')`, 'the new name', 30_000); // the app asks for the names every 15 seconds
      assert.deepEqual(await named(), ['Dashboard, Line 9 · Enriched Gravity', '']);
      await page.eval(`location.hash = '#/p/${sim.id}/dashboard'`);
      await page.until(`document.title.includes('Line 2')`);
      // A live stream that is asked for while the sign-in ends is refused, and the browser reports that as an error.
      await page.until(`document.querySelector('.marks .dot.pulse')`, 'the live stream');
      await page.click('[aria-label="Sign out"]');
      await page.until(`document.querySelector('.gate-panel input')`);
      assert.deepEqual(await named(), ['Sign in · Enriched Gravity', '']);
      assert.equal(await page.eval(`document.documentElement.textContent.includes('Line 2')`), false);
      await page.close();
    });
  } finally {
    await hub.destroy();
    server.close();
    fs.rmSync(path.dirname(net), { recursive: true, force: true });
  }
}
