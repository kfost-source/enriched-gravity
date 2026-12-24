// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks that the pages say what is true: which stop there is, whether a controller is really
// connected, what schedules can do, and that the hub is out of reach. Has its own hub.
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hub, OWNER } from './hub.js';

const HOUR = 3_600_000;

export async function wordsChecks(fx, check, shots) {
  const hub = await Hub.create();
  let beat = 0;
  try {
    await hub.start();
    await hub.claim();
    const machine = await hub.project('Nutrient Dosing Machine', { start: 'ndm-v3' }), tank = await hub.project('Pump station'), live = await hub.project('Workshop air');
    const page = await fx.page({ cookies: hub.cookies });
    await page.goto(`${hub.origin}/`);
    await page.until(`document.querySelector('.pcard')`);
    const M = `#/p/${machine.id}`, T = `#/p/${tank.id}`, L = `#/p/${live.id}`;
    const open = (hash, found) => page.eval(`(location.hash = '${hash}', 1)`).then(() => page.until(`location.hash === '${hash}' && ${found}`, `${found} on ${hash}`));
    const text = (inside = 'main') => page.eval(`document.querySelector('${inside}').innerText`);
    const says = (words, inside = 'main') => `document.querySelector('${inside}')?.innerText.includes(${JSON.stringify(words)})`;
    const picture = (name) => shots && page.screenshot(path.join(shots, `${name}.png`));
    const source = `document.querySelector('.marks a.mark')`;
    const mark = () => page.eval(`[${source}.innerText.trim(), ${source}.className]`);
    const bar = `document.querySelector('.hub-lost:not(.hidden)')`;

    await check('Settings names the stop that the project has', async () => {
      const stop = `document.querySelector('.estop button')?.getClientRects().length > 0`;
      await open(`${M}/settings`, says('Turning it off only stops'));
      assert.match(await text(), /use the red button on it/);
      assert.doesNotMatch(await text(), /press “Emergency stop”/);
      assert.equal(await page.eval(stop), false);
      await open(`${T}/settings`, says('Turning it off only stops'));
      assert.match(await text(), /press “Emergency stop” at the top of this page/);
      assert.equal(await page.eval(stop), true);
    });
    await check('Automation says what it cannot do, also before anything is set up', async () => {
      await open(`${T}/automation`, says('Outputs'));
      assert.match(await text(), /only run in Simulation for now/);
      await open(`${M}/automation`, says('The machine runs by itself'));
      assert.doesNotMatch(await text(), /Add a schedule or a rule|What happened/);
      await picture('machine-automation');
    });
    await check('history opens on the readings there are, and a chosen period stays', async () => {
      const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { timeout: 5000 });
      const add = db.prepare('INSERT OR REPLACE INTO hourly (project, channel, simulated, hour, n, ms, avg, min, max) VALUES (?, ?, 1, ?, 60, 3600000, 50, 40, 60)');
      const key = tank.channelDefs.find((c) => c.kind === 'sensor').key, now = Math.floor(Date.now() / HOUR) * HOUR;
      for (let i = 1; i <= 20; i++) add.run(tank.id, key, now - i * HOUR);
      db.close();
      const zoomed = `document.querySelector('.chart svg').classList.contains('zoomed')`;
      // Seen from where it is late in the evening, all of these hours are on one day. A day is one point, placed at noon.
      const ahead = ((22 - new Date().getUTCHours() + 36) % 24) - 12, zone = `Etc/GMT${ahead > 0 ? '-' : '+'}${Math.abs(ahead)}`;
      await page.eval(`(() => { const real = Intl.DateTimeFormat.prototype.resolvedOptions; Intl.DateTimeFormat.prototype.resolvedOptions = function () { return { ...real.call(this), timeZone: '${zone}' }; }; return 1; })()`);
      await open(`${T}/history`, `document.querySelector('.chart .line')?.getAttribute('d').split('L').length > 15`);
      assert.equal(await page.eval(zoomed), true, 'a day of readings was shown as a month');
      await picture('history-first-day');
      await page.click('.seg button:nth-child(3)');
      await page.until(`document.querySelector('.chart .line')?.getAttribute('d') && !${zoomed}`, 'the whole period');
      await page.eval(`(() => { const s = document.querySelector('main select'); s.value = s.options[1].value; s.dispatchEvent(new Event('change')); return 1; })()`);
      await page.until(`document.querySelector('.chart')`);
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(await page.eval(zoomed), false, 'the chosen period was changed');
    });
    await check('a new project says what to do, and a pasted design where it went', async () => {
      const { project } = await hub.call('POST', '/api/projects', { name: 'Empty', tier: 2 });
      await open(`#/p/${project.id}`, says('Nothing here yet'));
      assert.equal(await page.eval(`!!document.querySelector('.twin')`), false);
      await picture('project-empty');
      assert.deepEqual(await page.eval(`[...document.querySelectorAll('main .blank .btn')].map((b) => b.innerText.trim())`), ['Connect equipment', 'Add sensor', 'Add output', 'Go to the AI tab']);
      await page.click('main .blank a.btn[href$="/ai"]');
      await page.until(`location.hash.endsWith('/ai') && document.querySelectorAll('main textarea').length === 2`);
      const paste = async (value) => {
        await page.eval(`(() => { const t = document.querySelectorAll('main textarea')[1]; t.value = ${JSON.stringify(value)}; const b = [...document.querySelectorAll('main button')].find((x) => x.innerText.trim() === 'Validate and apply'); b.id = 'apply'; return 1; })()`);
        await page.click('#apply');
      };
      await paste('{ "channels": [');
      await page.until(says('not complete JSON'));
      await paste('{"channels":[{"key":"x"}]}');
      await page.until(says('Nothing was changed. In channel number 1'));
      await paste(JSON.stringify({ channels: tank.channelDefs, scene: tank.scene }));
      await page.until(`document.querySelector('main .notice.ok:not(.hidden) a[href$="/dashboard"]')`, 'the way to the dashboard');
      await open(`#/p/${project.id}/twin`, `document.querySelector('.twin')`);
    });
    await check('a sensor and an output can be added by hand', async () => {
      const { project } = await hub.call('POST', '/api/projects', { name: 'By hand', tier: 2 });
      await open(`#/p/${project.id}/dashboard`, says('Nothing to show yet'));
      const fill = (label, value) => page.eval(`(() => { const f = [...document.querySelectorAll('.modal label.field')].find((x) => x.firstChild.textContent.startsWith('${label}')).querySelector('input, select'); f.value = '${value}'; f.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
      await page.click('[data-add="sensor"]');
      await page.until(`document.querySelector('.modal')`);
      await page.click('.modal .btn.primary');
      await page.until(says('Give it a name', '.modal'));
      for (const [label, value] of [['Name', 'Tank level'], ['Unit', '%'], ['Usual value', 60], ['Warn below', 20]]) await fill(label, value);
      assert.equal(await page.eval(`document.querySelector('.modal .mono').value`), 'tank_level');
      await picture('add-sensor');
      await page.click('.modal .btn.primary');
      await page.until(`!document.querySelector('.modal') && /\\d/.test(document.querySelector('.widget[data-key="tank_level"] .val')?.innerText)`, 'the new sensor with a value');
      await page.until(`document.activeElement?.dataset.add === 'sensor'`, 'the keyboard back on the button');
      await page.click('[data-add="actuator"]');
      await page.until(`document.querySelector('.modal')`);
      await fill('Name', 'Tank level');
      assert.equal(await page.eval(`document.querySelector('.modal .mono').value`), 'tank_level_2', 'a key in use is not offered');
      await fill('Name', 'Heater');
      await page.click('.modal .seg [data-v="number"]');
      await fill('Lowest', 20);
      await page.until(says('It starts at 20', '.modal'));
      await picture('add-output');
      // An AI changes the design meanwhile: said, and the second press works.
      await hub.call('PUT', `/api/projects/${project.id}/design`, { guide: { steps: [] } });
      await page.click('.modal .btn.primary');
      await page.until(says('changed meanwhile', '.modal'));
      await new Promise((r) => setTimeout(r, 500));
      await page.click('.modal .btn.primary');
      await page.until(`!document.querySelector('.modal') && document.querySelector('.widget[data-key="heater"] .val')?.innerText.startsWith('20')`, 'the new output at its lowest value');
      await picture('added-by-hand');
      await open(`${M}/dashboard`, `document.querySelector('.widget')`);
      assert.equal(await page.eval(`!!document.querySelector('[data-add], [data-edit]')`), false, 'a machine brings its own devices');

      await open(`#/p/${project.id}/dashboard`, `document.querySelector('[data-edit="heater"]')`);
      await hub.call('POST', `/api/projects/${project.id}/commands`, { channel: 'heater', value: 50 });
      await page.click('[data-edit="heater"]');
      await page.until(says('Change “Heater”', '.modal'));
      await fill('Highest', 90);
      await page.click('.modal .btn.primary');
      await page.until(says('Switch it off first', '.modal'));
      await picture('change-output');
      await page.click('.modal .error .btn');
      await page.until(says('It is off. Try again', '.modal'));
      await page.click('.modal .btn.primary');
      await page.until(`!document.querySelector('.modal') && document.querySelector('.widget[data-key="heater"] input')?.max === '90'`, 'the new range');
      await page.click('[data-edit="tank_level"]');
      await page.until(says('Change “Tank level”', '.modal'));
      await fill('Name', 'Main tank');
      await picture('change-sensor');
      await page.click('.modal .btn.primary');
      await page.until(`!document.querySelector('.modal') && document.querySelector('.widget[data-key="tank_level"]')?.innerText.includes('Main tank')`, 'the new name');
      await page.until(`document.activeElement?.dataset.edit === 'tank_level'`, 'the keyboard back on the button');
      await picture('change-dashboard');
      await page.click('[data-edit="heater"]');
      await page.until(`document.querySelector('.modal .danger')`);
      await page.click('.modal .danger');
      await page.until(says('Remove “Heater”?', '.modal'));
      await picture('remove-output');
      await page.click('.modal .actions .danger');
      await page.until(`!document.querySelector('.modal') && !document.querySelector('.widget[data-key="heater"]') && document.querySelector('.widget')`, 'the output gone');
      assert.equal(await page.eval(`document.querySelectorAll('.toast .btn').length`), 1, 'only the newest change can be undone at once');
      await picture('undo');
      await page.click('.toast .btn');
      await page.until(`document.querySelector('.widget[data-key="heater"] input')?.max === '90'`, 'the output back');
    });
    await check('the design changes are listed, with a way back', async () => {
      const { projects } = await hub.call('GET', '/api/projects'), { id } = projects.find((p) => p.name === 'By hand');
      await open(`#/p/${id}/settings`, says('Went back to before: output "Heater" (heater) removed'));
      const press = (text) => page.eval(`(() => { document.querySelector('#press')?.removeAttribute('id'); [...document.querySelectorAll('main li')].find((x) => x.innerText.includes(${JSON.stringify(text)})).querySelector('button').id = 'press'; return 1; })()`).then(() => page.click('#press'));
      await picture('design-changes');
      await press('Sensor "Main tank" (tank_level) changed');
      await page.until(says('Changes: Main tank.', '.modal'));
      await picture('go-back');
      await page.click('.modal .actions .danger');
      await page.until(`!document.querySelector('.modal') && document.querySelector('main li').innerText.includes('Went back to before: sensor "Main tank"')`, 'the way back in the list');
      const { project } = await hub.call('GET', `/api/projects/${id}`);
      assert.deepEqual(project.channelDefs.map((c) => c.label), ['Tank level', 'Heater']);
      await hub.call('POST', `/api/projects/${id}/commands`, { channel: 'heater', value: 50 });
      await press('Output "Heater" (heater) added');
      await page.until(says('Heater is on. Switch it off first', '.modal'));
    });
    await check('the dashboard says why a limit holds an output back', async () => {
      const pump = tank.channelDefs.find((c) => c.kind === 'actuator' && c.type === 'boolean');
      const a = await hub.call('GET', `/api/projects/${tank.id}/automation`);
      await hub.call('PUT', `/api/projects/${tank.id}/automation`, { base: a.base, doc: { ...a.doc, limits: { [pump.key]: { maxOnSec: 5, restSec: 600 } } } });
      await open(`${T}/dashboard`, `document.querySelector('.widget[data-key="${pump.key}"] .switch')`);
      await hub.call('POST', `/api/projects/${tank.id}/commands`, { channel: pump.key, value: 1 }).catch(() => {});
      await page.until(`/takes a break/.test(document.querySelector('.widget[data-key="${pump.key}"] .why:not(.hidden)')?.innerText)`, 'the reason', 20_000);
      await page.eval(`(document.querySelector('.widget[data-key="${pump.key}"]').scrollIntoView({ block: 'center' }), 1)`);
      await picture('dashboard-held-back');
    });
    await check('the preview tells times in the zone of the project, and names it', async () => {
      const pump = tank.channelDefs.find((c) => c.kind === 'actuator' && c.type === 'boolean'), url = `/api/projects/${tank.id}/automation`;
      const a = await hub.call('GET', url);
      const programs = [{ id: 'early', name: 'Early', on: true, output: pump.key, value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '06:00', to: '06:01' }];
      await hub.call('PUT', url, { base: a.base, doc: { ...a.doc, timeZone: 'Asia/Tokyo', limits: {}, programs } });
      await open(`${T}/automation`, says('Run a preview'));
      await page.eval(`([...document.querySelectorAll('main button')].find((b) => b.innerText.includes('Run a preview')).id = 'preview', 1)`);
      await page.click('#preview');
      await page.until(`document.querySelector('.lanes')`, 'the preview', 20_000);
      assert.match(await text(), /Times are in the time zone of the project, Asia\/Tokyo/);
      assert.match(await page.eval(`document.querySelector('.lane[aria-label^="${pump.label}"]').getAttribute('aria-label')`), /First: \D*0?6:00/);
      await picture('preview-zone');
    });
    await check('a new password is asked for twice', async () => {
      await open('#/security', `document.querySelector('.table')`);
      await page.eval(`([...document.querySelectorAll('main button')].find((b) => b.innerText.trim() === 'Change password').id = 'change', 1)`);
      await page.click('#change');
      await page.until(`document.querySelectorAll('.modal input[type=password]').length === 3`);
      await page.eval(`(() => { document.querySelectorAll('.modal input').forEach((e, i) => (e.value = ['made up', 'a new made-up one', 'a new made-up two'][i])); return 1; })()`);
      await page.click('.modal .btn.primary');
      await page.until(`/not the same/.test(document.querySelector('.modal .error').innerText)`);
      await page.eval(`([...document.querySelectorAll('.modal button')].find((b) => b.innerText.trim() === 'Cancel').click(), 1)`);
    });
    await check('live hardware is only green while a controller is online', async () => {
      await open(`${T}/hardware`, says('until then the project runs in simulation'));
      await hub.call('PATCH', `/api/projects/${live.id}`, { sim: false });
      await open(`${L}/hardware`, says('Without one, no output of this project can be switched'));
      assert.doesNotMatch(await text(), /runs in simulation/);
      let [words, look] = await mark();
      assert.match(words, /nothing connected yet/);
      assert.match(look, /warn/);
      const report = await hub.controller(live), send = () => report({ [live.channelDefs[0].key]: 50 }).catch(() => {});
      await send();
      beat = setInterval(send, 3000);
      await page.until(`/1 of 1 online/.test(${source}.innerText)`, 'the controller');
      [, look] = await mark();
      assert.match(look, /\bok\b/);
    });
    await check('every page says that the hub is out of reach, and a last count is not shown as if it were current', async () => {
      await open('#/', says('1 of 1 online'));
      await open(`${L}/hardware`, `/1 of 1 online/.test(${source}?.innerText)`);
      await hub.stop();
      await page.until(`/not known/.test(${source}.innerText)`, 'the count to go');
      const [words, look] = await mark();
      assert.doesNotMatch(words, /\d of \d/);
      assert.match(look, /warn/);
      await page.until(says('Not known', '.table'));
      assert.equal(await page.eval(`!!${bar}`), false, 'said twice');
      for (const hash of ['#/', '#/security', '#/settings', '#/ai', '#/new']) {
        await open(hash, bar);
        assert.equal(await page.eval(`[...document.querySelectorAll('.hub-lost, .linkbar')].filter((e) => e.getClientRects().length).length`), 1);
      }
      await open('#/', says('Hardware not known'));
      assert.doesNotMatch(await text(), /1 of 1/);
      await picture('overview-link-lost');
      await hub.start();
      await page.until(`!${bar} && ${says('1 of 1 online')}`, 'recovery', 20_000);
    });
    await check('a restore says how to finish it, and that it worked', async () => {
      const PHRASE = 'copper lantern river maple';
      await hub.call('POST', '/api/backups', { passphrase: PHRASE, password: hub.password });
      const ready = async (what) => { for (let i = 0; i < 100; i++) { const d = await hub.call('GET', '/api/backups'); if (!d.job?.running && what(d)) return d; await new Promise((r) => setTimeout(r, 200)); } throw new Error('The hub did not finish.'); };
      const { backups: [backup] } = await ready((d) => d.backups.length);
      await hub.call('POST', '/api/restore', { passphrase: PHRASE, password: hub.password, backup: backup.id });
      await ready((d) => d.ready);
      await open('#/security', says('Restart the hub to go back'));
      assert.match(await text(), /npm start/);
      assert.match(await text(), /npm run service -- restart/);
      await page.eval(`(document.querySelector('.notice code').scrollIntoView({ block: 'center' }), 1)`);
      await picture('restore-ready');
      await hub.stop();
      await hub.start();
      await page.until(`${says('You are restoring a backup')} && document.querySelector('form')`, 'the sign-in page', 30_000);
      assert.doesNotMatch(await text('body'), /20\d\d/, 'nobody who is not signed in learns when');
      await picture('restore-sign-in');
      // A code works once, so the one from the last half minute may be refused.
      for (let i = 0; i < 8; i++) {
        await page.eval(`(() => { const [user, pass, code] = document.querySelectorAll('form input'); user.value = '${OWNER}'; pass.value = '${hub.password}'; code.value = '${hub.code()}'; return 1; })()`);
        await page.click('form button[type=submit]');
        await new Promise((r) => setTimeout(r, 1500));
        if (await page.eval(`!document.querySelector('form')`)) break;
        await new Promise((r) => setTimeout(r, 4000));
      }
      await page.until(says('Your backup is back in place', '.modal'), 'the good news');
      await picture('restore-done');
      await page.click('.modal .btn.primary');
      await page.reload();
      await page.until(`document.querySelector('main h1')`);
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(await page.eval(`!!document.querySelector('.modal')`), false, 'said twice');
    });
    await page.close();
  } finally {
    clearInterval(beat);
    await hub.destroy();
  }
}
