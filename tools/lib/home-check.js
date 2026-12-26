// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of "In the same house": open the hub to the home network, read the steps for each device, close it again.
// The hub of this check believes that 127.0.0.0 is a home network, so nothing is opened to a real one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { axeCheck } from './access-check.js';
import { Hub, ROOT } from './hub.js';

export async function homeChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8'), networks = path.join(hub.dataDir, 'networks.json');
  try {
    fs.writeFileSync(networks, '{"lan":"127.0.0.1/8"}');
    await hub.start({ TEST_NETWORKS: networks, NODE_OPTIONS: `--import ${pathToFileURL(path.join(ROOT, 'test/support/network.js')).href}` });
    await hub.claim();
    const { project } = await hub.call('POST', '/api/projects', { name: 'Workshop', tier: 1 });
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const press = (sel, text) => page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.innerText.includes(${JSON.stringify(text)}) && !x.disabled); e?.click(); return e; })()`, `${sel} "${text}"`);
      const says = (text) => page.until(`document.querySelector('main').innerText.includes(${JSON.stringify(text)})`, text);
      const look = async (name) => {
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${name} scrolls sideways`);
        assert.doesNotMatch(await page.eval(`document.querySelector('main').innerText`), /null|undefined|NaN/, name);
        if (shots) await page.screenshot(path.join(shots, `${size}-home-${name}.png`));
        if (source) await axeCheck(page, source);
      };
      await check(`${size}: Security and Settings lead to the page for other devices`, async () => {
        for (const [at, text] of [['security', 'let it reach this hub'], ['settings', 'Use this hub from a phone']]) {
          await page.goto(`${hub.origin}/#/${at}`);
          await press('main a', text);
          await says('Open the hub to your home network');
        }
      });
      await check(`${size}: open the hub to the home network, and close it`, async () => {
        await page.goto(`${hub.origin}/#/online`);
        await says('Open the hub to your home network');
        await says('lan: 127.0.0.1');
        await look('closed');
        // In several networks, the owner says which one is at home.
        fs.writeFileSync(networks, '{"lan":"127.0.0.1/8","tun0":"127.8.0.1/16"}');
        await page.until(`document.querySelector('main select')`, 'the choice between two networks');
        assert.equal(await page.eval(`document.querySelector('main .btn.primary').disabled`), true);
        await look('several');
        await page.eval(`(() => { const s = document.querySelector('main select'); s.value = '0'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
        await press('main .btn.primary', 'Open to my home network');
        await says('https://workshop.local:');
        await says('https://127.0.0.1:');
        assert.ok(await page.eval(`!!document.querySelector('.qr svg')`), 'the code for the phone');
        for (const [name, text] of [['Android', 'CA certificate'], ['Raspberry Pi', 'scp enriched-gravity'], ['Another computer', 'Keychain Access'], ['iPhone or iPad', 'Certificate Trust Settings']]) {
          await press('main .seg button', name);
          await says(text);
          await look(name.split(' ')[0].toLowerCase());
        }
        await page.eval(`(location.hash = '#/p/${project.id}/hardware', 1)`);
        await press('.connect .choice', 'A program fetches them');
        await page.until(`/ https:\\/\\/workshop\\.local:\\d+ /.test(document.querySelector('.modal .codeblock')?.innerText)`, 'the line for a computer in the house');
        await press('.modal button', 'Close');
        await page.eval(`(location.hash = '#/online', 1)`);
        await press('main .btn', 'Close');
        await says('Open to my home network');
        fs.writeFileSync(networks, '{"lan":"127.0.0.1/8"}');
        assert.equal((await hub.call('GET', '/api/home')).works, false);
      });
      await check(`${size}: the public ways are one press away`, async () => {
        await press('main .seg button', 'From anywhere');
        await says('Three ways');
        assert.equal(await page.eval(`[...document.querySelectorAll('main h2')].filter((x) => x.offsetParent && x.innerText.includes('home network')).length`), 0);
        await page.goto(`${hub.origin}/#/online/anywhere`);
        await says('Three ways');
      });
    }
  } finally {
    await hub.destroy();
  }
}
