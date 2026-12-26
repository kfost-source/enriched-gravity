// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of connecting equipment, on its own hub: from an empty project to a live dashboard, once
// with a secret address and once with a program that pairs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

export async function connectChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    await hub.start();
    await hub.claim();
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const { project } = await hub.call('POST', '/api/projects', { name: `Workshop (${size})`, tier: 1 });
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const press = (sel, text = '') => page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.innerText.includes(${JSON.stringify(text)}) && !x.disabled); e?.click(); return e; })()`, `${sel} "${text}"`);
      const look = async (name) => {
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${name} scrolls sideways`);
        assert.ok(await page.eval(`(() => { const m = document.querySelector('.modal'); return !m || m.scrollWidth <= m.clientWidth; })()`), `the dialog scrolls sideways: ${name}`);
        if (shots) await page.screenshot(path.join(shots, `${size}-connect-${name}.png`));
        if (source) await axeCheck(page, source);
      };
      const widgets = `[...document.querySelectorAll('.widget')].map((w) => w.querySelector('.head').innerText + ' ' + w.querySelector('.val').innerText.replace(/\\s+/g, '')).join('; ')`;

      await check(`${size}: connect equipment with a secret address`, async () => {
        await page.goto(`${hub.origin}/#/p/${project.id}/dashboard`);
        await press('.blank a', 'Connect equipment');
        await press('.connect .choice', 'It sends them itself');
        await page.until(`document.querySelector('.kinds')`);
        await look('kinds');
        await press('.kinds .choice', 'Shelly');
        await press('.modal .actions button', 'Make its address');
        await page.until(`document.querySelector('.steps .codeblock')`);
        await look('address');
        const address = (await page.eval(`document.querySelector('.steps .codeblock').innerText`)).split('?')[0];
        assert.equal((await post(address, { shed: { temperature: 21.5 }, door: 'open' })).readings, 2);
        await press('.modal button', 'Choose what to show');
        await page.until(`document.querySelectorAll('.found li').length === 2`);
        await press('.found li[data-words*="shed"] input');
        await look('readings');
        // Nothing is in this project yet, so it goes to live hardware without a question, but not without saying so.
        assert.match(await page.eval(`document.querySelector('.modal').innerText`), /Adding these shows live readings/);
        await press('.modal .btn.primary', 'Add 1 to the dashboard');
        await page.until(`${widgets} === 'Shed temperature 21.5°C'`, 'the reading on the dashboard');
        await post(address, { shed: { temperature: 23 } });
        await page.until(`${widgets} === 'Shed temperature 23.0°C'`, 'the next reading');
        assert.equal(await page.eval(`document.querySelectorAll('.widget.stale').length`), 0);
        assert.match(await page.eval(`document.querySelector('.marks').innerText`), /Live hardware/);
      });
      await check(`${size}: a project with something in it is never switched to live hardware without a question`, async () => {
        const simulated = async (p) => (await hub.call('GET', `/api/projects/${p.id}`)).project.sim;
        const offer = async (p) => {
          const { link, secret } = await hub.call('POST', `/api/projects/${p.id}/links`, { name: 'Meter' });
          await post(`${hub.origin}/api/in/${secret}`, { power: '312 W' });
          await page.goto(`${hub.origin}/#/p/${p.id}/hardware`);
          await press('.linked button', 'Choose what to show');
          await page.until(`document.querySelector('.modal .found li')`);
          return link;
        };
        const asked = `!!document.querySelector('.modal .check b') && document.querySelector('.modal').innerText.includes('Show live hardware from now on')`;
        const add = async () => { await press('.modal .btn.primary', 'Add 1 to the dashboard'); await page.until(`!document.querySelector('.modal')`); };
        const untick = `[...document.querySelectorAll('.modal .check')].find((x) => x.innerText.includes('Show live hardware')).click()`;

        // With outputs.
        const full = await hub.project(`Full (${size})`);
        await offer(full);
        assert.ok(await page.eval(asked), 'a project with outputs asks');
        await page.eval(`(${untick}, 1)`);
        await add();
        assert.equal(await simulated(full), true, 'the answer counts');

        // Without outputs, but with a schedule that was made for one.
        const left = await hub.project(`Schedule left (${size})`), url = `/api/projects/${left.id}/automation`;
        const { doc, base } = await hub.call('GET', url), out = left.channelDefs.find((c) => c.kind === 'actuator');
        await hub.call('PUT', url, { base, doc: { ...doc, programs: [{ id: 'a', name: 'Morning', on: true, output: out.key, value: out.max, type: 'schedule', days: [1], from: '08:00', to: '09:00' }] } });
        await hub.call('PUT', `/api/projects/${left.id}/design`, { channels: [] });
        await offer(left);
        assert.ok(await page.eval(asked), 'a project with a schedule asks');
        await page.eval(`(${untick}, 1)`);
        await add();
        assert.equal(await simulated(left), true);

        // Empty when the dialog opened, but not any more when the button is pressed.
        const { project: late } = await hub.call('POST', '/api/projects', { name: `Late (${size})`, tier: 1 });
        await offer(late);
        assert.equal(await page.eval(asked), false);
        await hub.call('PUT', `/api/projects/${late.id}/design`, { channels: full.channelDefs });
        await press('.modal .btn.primary', 'Add 1 to the dashboard');
        await page.until(`${asked} && document.querySelector('.modal .error').innerText.includes('Choose if it should show live hardware')`, 'the question');
        assert.equal(await simulated(late), true, 'nothing was switched');
      });
      await check(`${size}: what an AI connection took away is asked about before live hardware`, async () => {
        const simulated = async (p) => (await hub.call('GET', `/api/projects/${p.id}`)).project.sim;
        const { token } = await hub.call('POST', '/api/ai/tokens', { name: `Agent (${size})`, scopes: ['read', 'design'], days: 1 });
        const p = await hub.project(`Redesigned (${size})`), gone = p.channelDefs.find((c) => c.kind === 'sensor');
        const { result } = await fetch(`${hub.origin}/mcp`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_channels', arguments: { project_id: p.id, revision: p.revision, channels: p.channelDefs.filter((c) => c !== gone).map(({ sim, ...c }) => c) } } }),
        }).then((r) => r.json());
        assert.equal(result.isError, false, result.content[0].text);
        const question = `[...document.querySelectorAll('.modal')].some((m) => m.innerText.includes('Use live hardware with these changes?') && m.innerText.includes(${JSON.stringify(gone.label)}))`;

        await page.goto(`${hub.origin}/#/p/${p.id}/hardware`);
        await press('.seg button', 'Live hardware');
        await page.until(question, 'the question on the Hardware tab');
        await look('taken-away');
        await press('.modal .actions button', 'Cancel');
        await page.until(`!document.querySelector('.modal')`);
        assert.equal(await simulated(p), true);
        assert.match(await page.eval(`document.querySelector('.seg [aria-pressed="true"], .seg [aria-checked="true"], .seg .on')?.innerText ?? ''`), /Simulation/, 'the switch goes back');

        const { link, secret } = await hub.call('POST', `/api/projects/${p.id}/links`, { name: 'Meter' });
        await post(`${hub.origin}/api/in/${secret}`, { power: '312 W' });
        await page.goto(`${hub.origin}/#/p/${p.id}/hardware`);
        await press('.linked button', 'Choose what to show');
        await page.until(`document.querySelector('.modal .found li')`);
        await press('.modal .btn.primary', 'Add 1 to the dashboard');
        await page.until(question, 'the question while readings are chosen');
        await page.eval(`([...document.querySelectorAll('.modal')].at(-1).querySelector('.actions button:last-child').click(), 1)`);
        await page.until(`!document.querySelector('.modal')`);
        assert.equal(await simulated(p), false);
        assert.ok(link.id);
      });
      await check(`${size}: connect a program with a code`, async () => {
        await page.eval(`(location.hash = '#/p/${project.id}/hardware', 1)`);
        await press('.connect .choice', 'A program fetches them');
        await page.until(`document.querySelector('.steps .codeblock')`);
        await look('code');
        const [, , address, code] = (await page.eval(`document.querySelector('.steps .codeblock').innerText`)).trim().split(/\s+/);
        assert.equal(address, hub.origin);
        const node = await post(`${hub.origin}/api/node/v1/pair`, { code, name: 'Shed computer' });
        assert.ok(node.key);
        const sync = hub.node(node.node, node.key);
        const rooms = Array.from({ length: 14 }, (_, i) => ({ name: `room/${i + 1}`, label: `Room ${i + 1}`, unit: '°C', type: 'number' }));
        await sync({ values: {}, found: [...rooms, { name: 'tank/level', label: 'Tank level', unit: '%', type: 'number' }, { name: 'mains/power', label: 'Mains power', unit: 'W', type: 'number' }] });
        await press('.modal button', 'Choose what to show');
        // By name, whatever order they arrive in, and 2 before 10.
        assert.deepEqual(await page.eval(`[...document.querySelectorAll('.found .name b')].map((b) => b.innerText).filter((x) => !/Room [3-9]|Room 1\\d/.test(x))`), ['Mains power', 'Room 1', 'Room 2', 'Tank level']);
        const picked = `document.querySelector('.modal .actions .primary').innerText`;
        await press('.found-head .all input');
        await page.until(`${picked} === 'Add 16 to the dashboard'`, 'all of them picked');
        await look('found-all');
        await press('.found-head .all input');
        await page.until(`${picked} === 'Add to the dashboard'`, 'none of them picked');
        // A long list can be searched, and "pick all" then means what is in sight.
        await page.eval(`(() => { const e = document.querySelector('.found-head [type=search]'); e.value = 'LEVEL'; e.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
        await press('.found-head .all input');
        await press('.found li:not(.hidden) button', 'Change');
        await page.until(`document.querySelector('.found .form:not(.hidden) input').value === 'Tank level'`, 'the details of the picked one');
        assert.equal(await page.eval(`document.querySelector('.found li[data-words*="mains"] .form .field:last-child input').value`), '10000', 'a scale that fits the unit');
        await look('found');
        await press('.modal .btn.primary', 'Add 1 to the dashboard');
        await page.until(`document.querySelectorAll('.widget').length === 2`);
        const reply = await sync({ values: {}, readings: { 'tank/level': 63 } });
        assert.deepEqual(reply.picked, ['tank/level']);
        await page.until(`${widgets}.includes('Tank level 63.0%')`, 'the reading of the program');
        await page.eval(`(location.hash = '#/p/${project.id}/hardware', 1)`);
        await page.until(`document.querySelectorAll('.linked > li').length === 2`);
        assert.equal(await page.eval(`document.querySelector('main').innerText.split('Shed computer').length - 1`), 1, 'the program is listed once');
        await look('list');
        // What was approved on that computer is offered here, by its key.
        await sync({ values: { kitchen_fan: false, water_level: 41.5 }, outputs: ['kitchen_fan'] });
        await page.until(`document.querySelectorAll('[data-add$="kitchen_fan"], [data-add$="water_level"]').length === 2`, 'one way to add each');
        await look('offers');
        await press('[data-add="actuator-kitchen_fan"]', 'Add as an output');
        await page.until(`document.querySelector('.modal input')?.value === 'Kitchen fan'`, 'its name');
        assert.deepEqual(await page.eval(`[...document.querySelectorAll('.modal .mono')].map((e) => [e.value, e.readOnly])`), [['kitchen_fan', true]]);
        await look('offered');
        await press('.modal .btn.primary', 'Add output');
        await page.until(`!document.querySelector('.modal') && [...document.querySelectorAll('.widget')].some((e) => e.innerText.includes('Kitchen fan'))`, 'it is on the dashboard');
        await page.eval(`(location.hash = '#/p/${project.id}/hardware', 1)`);
        await page.until(`document.querySelectorAll('[data-add$="kitchen_fan"], [data-add$="water_level"]').length === 1`, 'only the other one is left');
      });
      await check(`${size}: the way for a small board, and the key for any other controller`, async () => {
        const words = `document.querySelector('.modal')?.innerText ?? ''`;
        const open = async () => {
          await page.goto(`${hub.origin}/#/p/${project.id}/hardware`);
          await page.reload(); // the same address again would leave the page as it is
          await press('.connect .choice', 'My own controller board');
          await page.until(`${words}.includes('Add a controller')`);
        };
        await open();
        assert.match(await page.eval(words), /only answers on its own computer/);
        await look('controller');
        await press('.modal button', 'Set up a small board');
        await page.until(`${words}.includes('needs a public address')`, 'why a board cannot reach this hub');
        assert.equal(await page.eval(`document.querySelector('.modal .codeblock')`), null, 'no code that would be of no use');
        await look('board-address');
        // The same hub behind a public address.
        await open();
        await page.eval(`import('/js/api.js').then((m) => { m.session.state.origin = 'https://hub.example.org'; return 1; })`);
        await press('.modal button', 'Set up a small board');
        await page.until(`/^python3 hardware\\/board\\.py https:\\/\\/hub\\.example\\.org \\S+$/.test(document.querySelector('.steps .codeblock')?.innerText.trim())`, 'the line for the board');
        await look('board');
        const code = (await page.eval(`document.querySelector('.steps .codeblock').innerText`)).trim().split(/\s+/).at(-1);
        assert.ok((await post(`${hub.origin}/api/node/v1/pair`, { code, name: 'Shed board' })).key, 'the code works');
        await page.until(`${words}.includes('Shed board is paired. Go on in the terminal')`);

        await open();
        await page.eval(`(document.querySelector('.modal input').value = 'Bench', 1)`);
        await press('.modal .btn.primary', 'Create key');
        await page.until(`${words}.includes('EG_NODE_KEY=')`);
        await look('key');
        assert.match(await page.eval(words), /Before its readings count/);
        await page.press(4, 4); // beside it
        await page.key('\uE00C'); // Escape
        assert.ok(await page.eval(`${words}.includes('EG_NODE_KEY=')`), 'the key is shown only once, so only its button closes it');
        await press('.modal button', 'I saved it');
        await page.until(`document.querySelector('main table')?.innerText.includes('Bench')`, 'the new controller in the list');
      });
      await check(`${size}: without a public address, the program is offered for what is in the same network`, async () => {
        await page.goto(`${hub.origin}/#/p/${project.id}/hardware`);
        await page.reload();
        await press('.connect .choice', 'It sends them itself');
        await press('.modal .notice button', 'Use the program');
        await page.until(`document.querySelectorAll('.modal').length === 1 && document.querySelector('.steps .codeblock')?.innerText.includes('home.py')`, 'the line for the program');
      });
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}
