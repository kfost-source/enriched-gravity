// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of a dashboard with many sensors: the search, the compact view, and that nothing old or unconfirmed looks certain in it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

const rooms = ['Workshop', 'Pump station', 'Battery room', 'Tank yard', 'Boiler room'];
const channels = rooms.flatMap((group, i) => [
  { key: `temperature_${i}`, label: `${group} temperature`, group, kind: 'sensor', type: 'number', unit: '°C', min: -40, max: 125, widget: 'gauge' },
  { key: `level_${i}`, label: `${group} level`, group, kind: 'sensor', type: 'number', unit: '%', min: 0, max: 100, widget: 'level', warnLow: 20 },
  { key: `power_${i}`, label: `${group} power`, group, kind: 'sensor', type: 'number', unit: 'W', min: 0, max: 10_000 },
  { key: `door_${i}`, label: `${group} door`, group, kind: 'sensor', type: 'boolean' },
  { key: `fan_${i}`, label: `${group} fan`, group, kind: 'actuator', type: 'boolean' },
  { key: `valve_${i}`, label: `${group} valve`, group, kind: 'actuator', type: 'number', unit: '%', min: 0, max: 100, step: 5 },
]);

export async function boardChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  try {
    await hub.start();
    await hub.claim();
    const site = await hub.project('Site', { design: { channels } }), small = await hub.project('Small', { design: { channels: channels.slice(0, 6) } });
    await hub.call('PATCH', `/api/projects/${site.id}`, { sim: false });
    const { node, key } = await hub.call('POST', `/api/projects/${site.id}/nodes`, { name: 'Shed computer' }), sync = hub.node(node.id, key);
    const report = (values, more) => sync({ values, ...more });
    // The last room is silent, and nothing was ever heard of its outputs.
    await report(Object.fromEntries(channels.filter((c) => !c.key.endsWith('_4')).map((c) => [c.key, c.key === 'level_1' ? 5 : c.type === 'boolean' ? c.kind === 'actuator' : 50])));

    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      await check(`${size}: a long dashboard has a search and a compact view`, async () => {
        const page = await fx.page({ width, height, cookies: hub.cookies });
        const seen = `[...document.querySelectorAll('.widget')].filter((w) => w.checkVisibility())`;
        const type = (text) => page.eval(`(() => { const e = document.querySelector('.board-tools input'); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
        const view = (name) => page.eval(`([...document.querySelectorAll('.board-tools button')].find((b) => b.innerText === '${name}').click(), 1)`);
        const card = (key) => `document.querySelector('.widget[data-key="${key}"]')`;
        await report({ level_1: 5 }); // from now, however long the round before took
        await page.goto(`${hub.origin}/#/p/${site.id}/dashboard`);
        await page.until(`${card('level_1')}?.classList.contains('warn')`, 'the readings');
        assert.ok(await page.eval(`!!document.querySelector('.board.compact')`), 'so many are compact from the start');
        const height1 = await page.eval('document.documentElement.scrollHeight');
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), 'it scrolls sideways');
        for (const key of ['temperature_0', 'level_0', 'power_0']) assert.ok(await page.eval(`(() => { const [n, v] = ['.head span', '.val'].map((q) => ${card(key)}.querySelector(q).getBoundingClientRect()); return v.left >= n.right && v.top < n.bottom && v.bottom > n.top; })()`), `${key}: the value stands beside the name`);
        assert.deepEqual(await page.eval(`${seen}.filter((w) => w.querySelector('.head span').scrollWidth > w.querySelector('.head span').clientWidth + 1).length`), 0, 'no name is cut off');
        // Each has its button to change it, in the first line at the right edge, and it opens the form.
        assert.deepEqual(await page.eval(`${seen}.filter((w) => { const b = w.querySelector('[data-edit]')?.getBoundingClientRect(), r = w.getBoundingClientRect(); return !b || b.top > r.top + 20 || r.right - b.right > 12 || b.width < 24; }).map((w) => w.dataset.key)`), []);
        await page.eval(`(${card('level_2')}.querySelector('[data-edit]').click(), 1)`);
        await page.until(`document.querySelector('.modal')?.innerText.includes('Remove')`, 'the form to change it');
        await page.key('\uE00C');
        await page.until(`!document.querySelector('.modal')`);
        // What needs a look says so in words here too.
        await report({ level_1: 5 }); // on a slow computer the one from before is old by now, and the card says that instead
        await page.until(`${card('level_1')}.innerText.includes('Too low: under 20 %')`, 'why it warns');
        assert.match(await page.eval(`${card('level_4')}.innerText`), /No reading yet/);
        for (const key of ['fan_4', 'valve_4']) assert.match(await page.eval(`${card(key)}.innerText`), /–[^]*Not confirmed yet/, 'an output that nobody has confirmed');
        assert.doesNotMatch(await page.eval(`${card('fan_4')}.querySelector('.val').innerText`), /Off/);
        if (shots) await page.screenshot(path.join(shots, `${size}-board-compact.png`));
        if (source) await axeCheck(page, source);

        // The card of an old value has an edge of its own. A dashed one means something else: made up.
        const edge = (key) => page.eval(`(() => { const c = getComputedStyle(${card(key)}); return [c.borderTopStyle, parseFloat(c.borderLeftWidth) > parseFloat(c.borderTopWidth)]; })()`);
        assert.deepEqual(await edge('level_4'), ['solid', true]);
        // Why a controller refused is said here as well.
        await report({ fan_0: 0 });
        await page.until(`${card('fan_0')}.querySelector('.switch').getAttribute('aria-checked') === 'false'`);
        await page.eval(`(${card('fan_0')}.querySelector('.switch').click(), 1)`);
        let id;
        for (let i = 0; !id && i < 50; i++) {
          id = (await report({ fan_0: 0 })).commands.find((c) => c.value === 1)?.id; // not an "off" that is still owed
          await new Promise((r) => setTimeout(r, 100));
        }
        await report({ fan_0: 0 }, { refused: { [id]: 'the door is open' } });
        await page.until(`${card('fan_0')}.innerText.includes('The controller did not carry this out: the door is open')`);
        // A reading that says itself that nobody knows how old it is.
        await report({ level_3: [47, null] });
        await page.until(`${card('level_3')}.classList.contains('stale') && ${card('level_3')}.innerText.includes('Not known how old')`, 'the unknown age');
        assert.match(await page.eval(`${card('level_3')}.innerText`), /47/);
        assert.deepEqual(await edge('level_3'), ['solid', true]);
        assert.ok(await page.eval(`${card('level_3')}.querySelector('.state').checkVisibility()`));
        if (shots) await page.screenshot(path.join(shots, `${size}-board-unknown-age.png`));
        if (source) await axeCheck(page, source);
        await report({ level_3: 50 });
        await page.until(`!${card('level_3')}.classList.contains('stale')`, 'a reading from now');

        // Made-up values: a dashed edge, no green light, and the page says that the equipment is ignored.
        await hub.call('PATCH', `/api/projects/${site.id}`, { sim: true });
        await page.until(`document.querySelector('.pretend .compact .widget[data-key="level_4"]:not(.stale)') && document.querySelector('main').innerText.includes('so what Shed computer sends is ignored')`, 'the simulation');
        assert.equal((await edge('level_4'))[0], 'dashed');
        assert.equal(await page.eval(`getComputedStyle(${card('level_4')}.querySelector('.dot')).backgroundColor`), 'rgba(0, 0, 0, 0)');
        if (shots) await page.screenshot(path.join(shots, `${size}-board-simulated.png`));
        if (source) await axeCheck(page, source);
        await hub.call('PATCH', `/api/projects/${site.id}`, { sim: false });
        await report({ level_1: 5, fan_0: 1 });
        await page.until(`!document.querySelector('.pretend') && ${card('level_1')}.classList.contains('warn')`, 'the real readings');

        await type('PUMP lev');
        assert.deepEqual(await page.eval(`${seen}.map((w) => w.dataset.key)`), ['level_1']);
        assert.equal(await page.eval(`[...document.querySelectorAll('.board h2')].filter((x) => x.checkVisibility()).map((x) => x.innerText).join()`), 'Pump station');
        assert.match(await page.eval(`document.querySelector('.board-tools [role=status]').innerText`), /1 of 30/);
        await type('nothing like this');
        assert.match(await page.eval(`document.querySelector('main').innerText`), /Nothing here has that name/);
        await type('');
        assert.equal(await page.eval(`${seen}.length`), 30);

        await view('Cards');
        assert.ok(await page.eval(`!document.querySelector('.board.compact') && document.documentElement.scrollHeight > ${height1} * 1.2`));
        await page.reload();
        await page.until(`${card('level_1')}?.classList.contains('warn')`, 'the readings again');
        assert.ok(await page.eval(`!document.querySelector('.board.compact')`), 'the choice stays');
        await page.goto(`${hub.origin}/#/p/${small.id}/dashboard`);
        await page.until(`document.querySelectorAll('.widget').length === 6`);
        assert.equal(await page.eval(`!!document.querySelector('.board-tools')`), false, 'a short one needs neither');
        await page.close();
      });
    }
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      await check(`${size}: a dashboard is arranged with buttons and the keyboard, and parts of it are hidden`, async () => {
        const p = await hub.project(`Order (${size})`, { design: { channels: channels.slice(0, 18) } }), page = await fx.page({ width, height, cookies: hub.cookies });
        const card = (key) => `document.querySelector('.widget[data-key="${key}"]')`, order = `[...document.querySelectorAll('main .board h2')].filter((x) => x.checkVisibility()).map((x) => x.innerText).join()`;
        const press = (text) => page.until(`(() => { const b = [...document.querySelectorAll('.modal button')].find((x) => x.innerText.trim() === '${text}'); b?.click(); return !!b; })()`, text);
        const tick = (...keys) => page.eval(`(${JSON.stringify(keys)}.forEach((k) => document.querySelector('.arrange [data-key="' + k + '"] input').click()), 1)`);
        const open = async () => { await page.until(`(() => { const b = document.querySelector('[data-arrange]'); b?.click(); return !!b; })()`, 'the button'); await page.until(`document.querySelector('.modal .arrange')`); };
        const saved = async () => { await press('Save'); await page.until(`!document.querySelector('.modal')`, 'it is saved'); };
        /** Press the switches of outputs in the very moment when this comes into sight. */
        const pressWhen = (sel, ...outputs) => page.eval(`(() => { const o = new MutationObserver(() => { if (!document.querySelector('${sel}')?.checkVisibility()) return; o.disconnect(); for (const k of ${JSON.stringify(outputs)}) document.querySelector('.widget[data-key="' + k + '"] .switch').click(); }); o.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] }); return 1; })()`);
        await page.goto(`${hub.origin}/#/p/${p.id}/dashboard`);
        await page.until(`${card('door_1')}`);
        await open();
        assert.ok(await page.eval(`(() => { const m = document.querySelector('.modal'); return m.scrollWidth <= m.clientWidth && document.documentElement.scrollWidth <= innerWidth; })()`), 'it scrolls sideways');
        if (shots) await page.screenshot(path.join(shots, `${size}-arrange.png`));
        if (source) await axeCheck(page, source);
        // With the keyboard: the same button moves it on, until it is at the end.
        await page.eval(`(document.querySelector('.arrange [data-key="level_0"] .down').focus(), 1)`);
        const first = `document.querySelector('.arrange ul').innerText`;
        for (let i = 0; i < 2; i++) {
          const before = await page.eval(first);
          // Firefox can lose a key when another check opens a window at that moment. So press again, in front, but only if nothing moved.
          for (let tries = 0; tries < 4 && (await page.eval(first)) === before; tries++) {
            await fx.send('browsingContext.activate', { context: page.context });
            await page.key('\uE007');
            await page.until(`${first} !== ${JSON.stringify(before)}`, 'it has moved', 2000).catch(() => {});
          }
          assert.notEqual(await page.eval(first), before, 'the key moves it');
        }
        assert.deepEqual(await page.eval(`[...document.querySelectorAll('.arrange ul')][0].innerText.split('\\n').map((x) => x.trim()).filter(Boolean)`), ['temperature', 'power', 'door', 'level', 'fan', 'valve'].map((x) => `Workshop ${x}`));
        assert.equal(await page.eval(`document.activeElement.getAttribute('aria-label')`), 'Move Workshop level down');
        await page.eval(`(document.querySelectorAll('.arrange .head .down')[0].click(), 1)`);
        assert.equal(await page.eval(`document.activeElement.getAttribute('aria-label')`), 'Move the group Workshop down');
        await tick('power_1', 'power_2');
        await page.eval(`(() => { const e = document.querySelector('.arrange-bar input'); e.value = 'Energy'; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await press('Move to group');
        await tick('level_2', 'door_2', 'fan_2');
        await press('Hide');
        await saved();
        await page.until(`${order} === 'Energy,Pump station,Workshop,Battery room'`, 'the new order');
        await page.until(`!${card('level_2')}.checkVisibility() && !${card('fan_2')}.checkVisibility() && document.querySelector('.board-tools').innerText.includes('3 hidden')`, 'three are hidden');
        if (shots) await page.screenshot(path.join(shots, `${size}-arranged.png`));
        if (source) await axeCheck(page, source);
        // An output that goes on by itself comes back into sight, and goes away again.
        await pressWhen('.widget[data-key="fan_2"]', 'fan_1');
        await hub.call('POST', `/api/projects/${p.id}/commands`, { channel: 'fan_2', value: 1, source: 'simulation', pressed: Date.now() });
        await page.until(`${card('fan_2')}.checkVisibility() && document.querySelector('.board-tools').innerText.includes('2 hidden')`, 'the fan that is on');
        assert.match(await page.eval(`${card('fan_1')}.innerText`), /Not sent: the page has just moved/, 'a press in the moment when it moves');
        await open();
        await tick('fan_2', 'fan_1');
        await hub.call('POST', `/api/projects/${p.id}/commands`, { channel: 'fan_1', value: 1, source: 'simulation', pressed: Date.now() });
        await press('Hide');
        await press('Save');
        await page.until(`/is on. Switch it off first/.test(document.querySelector('.modal .error').innerText)`, 'what is on is not hidden');
        await press('Cancel');
        for (const channel of ['fan_1', 'fan_2']) await hub.call('POST', `/api/projects/${p.id}/commands`, { channel, value: 0, source: 'simulation', pressed: Date.now() });
        await page.until(`!${card('fan_2')}.checkVisibility()`, 'it is hidden again');
        // While some are hidden, the emergency stop still floats at the end of the page and can be pressed.
        await page.eval('(scrollTo(0, document.body.scrollHeight), 1)');
        await page.until(`(() => { const r = document.querySelector('.estop button').getBoundingClientRect(); return scrollY > 200 && r.height > 0 && !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.estop'); })()`, 'the emergency stop at the end of the page');
        await page.eval('(scrollTo(0, 0), 1)');
        await page.eval(`(document.querySelector('[data-hidden]').click(), 1)`);
        await page.until(`${card('level_2')}.checkVisibility() && ${card('level_2')}.innerText.includes('Hidden')`, 'all are shown');
        await page.eval(`(document.querySelector('[data-hidden]').click(), 1)`);
        await page.until(`!${card('level_2')}.checkVisibility()`);
        // The form changes how a number is shown.
        await page.eval(`(${card('level_1')}.querySelector('[data-edit]').click(), 1)`);
        await page.until(`document.querySelector('.modal')?.innerText.includes('Show it as')`);
        const choose = (label, value) => page.eval(`(() => { const e = [...document.querySelectorAll('.modal .field')].find((f) => f.innerText.startsWith('${label}')).querySelector('select'); e.value = '${value}'; e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
        await choose('Show it as', 'stat');
        await choose('Decimals', '3');
        if (shots) await page.screenshot(path.join(shots, `${size}-looks.png`), true);
        if (source) await axeCheck(page, source);
        await saved();
        await page.until(`!${card('level_1')}.querySelector('.levelbar') && /^\\d+\\.\\d{3} ?%/.test(${card('level_1')}.querySelector('.val').innerText)`, 'a number with three decimals');
        // "Undo" brings back the order and what was hidden.
        await open();
        await tick('level_2', 'temperature_0');
        await press('Show');
        await page.eval(`(document.querySelectorAll('.arrange .head .down')[0].click(), 1)`);
        await saved();
        await page.until(`${order}.startsWith('Pump station,Energy') && ${card('level_2')}.checkVisibility()`, 'it is shown');
        await page.until(`(() => { const b = [...document.querySelectorAll('.toast button, .toasts button')].filter((x) => x.innerText.trim() === 'Undo').at(-1); b?.click(); return !!b; })()`, '"Undo"');
        await page.until(`${order}.startsWith('Energy,Pump station') && !${card('level_2')}.checkVisibility()`, 'both are back');
        await page.eval('(document.activeElement.blur(), 1)'); // after a dialog, the keyboard is back on the gear, which shows its tip
        // What warns or is silent is listed above, also if it is hidden, and leads to its card.
        const listed = `[...document.querySelectorAll('.attention:not(.hidden) li')].map((x) => x.innerText.replace(/\\s+/g, ' ')).join('; ')`, revision = async () => (await hub.call('GET', `/api/projects/${p.id}`)).project.revision;
        assert.equal(await page.eval(listed), '', 'nothing needs attention');
        await hub.call('POST', `/api/projects/${p.id}/commands`, { channel: 'fan_0', value: 1, source: 'simulation', pressed: Date.now() });
        await page.until(`${card('fan_0')}.querySelector('.switch').getAttribute('aria-checked') === 'true'`, 'one that is on');
        // Opening the dashboard is no movement: a press right after counts.
        await page.goto(`${hub.origin}/#/alerts`);
        await page.until(`!document.querySelector('.widget')`);
        await page.eval(`(() => { const o = new MutationObserver(() => { const b = document.querySelector('.widget[data-key="fan_1"]:not(.stale) .switch'); if (b && !b.disabled) { o.disconnect(); b.click(); } }); o.observe(document.body, { subtree: true, childList: true, attributes: true }); location.hash = '#/p/${p.id}/dashboard'; return 1; })()`);
        await page.until(`/Applied|Not sent/.test(${card('fan_1')}?.innerText)`, 'an answer to a press right after the dashboard opens');
        assert.doesNotMatch(await page.eval(`${card('fan_1')}.innerText`), /just moved/); // it may say that the page is still connecting
        await hub.call('POST', `/api/projects/${p.id}/commands`, { channel: 'fan_1', value: 0, source: 'simulation', pressed: Date.now() });
        await page.until(`${card('fan_1')}.querySelector('.switch').getAttribute('aria-checked') === 'false'`, 'off again');
        await pressWhen('.attention', 'fan_0', 'fan_1');
        await hub.call('PATCH', `/api/projects/${p.id}/channels/level_2`, { revision: await revision(), channel: { warnLow: 90 } });
        await page.until(`/^Battery room level \\d+\\.\\d ?% Too low: under 90 %$/.test(${listed})`, 'the list');
        assert.match(await page.eval(`${card('fan_1')}.innerText`), /Not sent: the page has just moved/, 'a press in the moment when the list appears');
        await page.until(`${card('fan_0')}.innerText.includes('Applied') && ${card('fan_0')}.querySelector('.switch').getAttribute('aria-checked') === 'false'`, '"off" is always sent');
        assert.ok(!(await page.eval(`${card('level_2')}.checkVisibility()`)), 'it is hidden');
        if (shots) await page.screenshot(path.join(shots, `${size}-attention.png`));
        if (source) await axeCheck(page, source);
        await page.eval(`(document.querySelector('.attention button').click(), 1)`);
        await page.until(`${card('level_2')}.checkVisibility() && document.activeElement === ${card('level_2')}`, 'its card');
        await hub.call('PATCH', `/api/projects/${p.id}/channels/level_2`, { revision: await revision(), channel: { warnLow: 20 } });
        await page.until(`${listed} === ''`, 'nothing to look at any more');
        // An alert leads to a hidden one.
        await page.goto(`${hub.origin}/#/alerts`);
        await page.goto(`${hub.origin}/#/p/${p.id}/dashboard?show=level_2`);
        await page.until(`${card('level_2')}?.checkVisibility() && ${card('level_2')}.classList.contains('sought') && (() => { const r = ${card('level_2')}.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`, 'the one the alert is about');
        assert.ok(!(await page.eval('location.hash')).includes('?'));
        await hub.call('PATCH', `/api/projects/${p.id}/channels/level_1`, { revision: (await hub.call('GET', `/api/projects/${p.id}`)).project.revision, channel: { label: 'Another name' } });
        await page.until(`document.querySelector('main').innerText.includes('Another name') && ${card('level_2')}.classList.contains('sought')`, 'it is still marked when the page is drawn again');
        await page.eval(`(location.hash = '#/p/${p.id}/dashboard?show=temperature_1', 1)`);
        await page.until(`${card('temperature_1')}.classList.contains('sought') && !location.hash.includes('?')`, 'another one, from the dashboard itself');
        // A group of which everything is hidden goes with its heading.
        const now = (await hub.call('GET', `/api/projects/${p.id}`)).project;
        await hub.call('POST', `/api/projects/${p.id}/arrange`, { revision: now.revision, order: now.channelDefs.map((c) => ({ key: c.key, group: c.group })), hidden: ['power_1', 'power_2'] });
        await page.goto(`${hub.origin}/#/alerts`);
        await page.goto(`${hub.origin}/#/p/${p.id}/dashboard`);
        await page.reload();
        await page.until(`document.querySelector('[data-hidden]') && !${card('power_1')}.checkVisibility() && ${order} === 'Pump station,Workshop,Battery room'`, 'the group and its heading are gone');
        await page.close();
      });
    }
  } finally {
    await hub.destroy();
  }
}
