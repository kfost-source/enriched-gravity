// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of signing in on a device that the hub does not know, on its own hub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub, OWNER, totp } from './hub.js';

/** What a page prints when a value is missing, instead of leaving it out. Gives the first place, or null. */
export const LEFTOVER = `(() => {
  const all = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = all.nextNode());) if (/^\\s*(null|undefined|NaN|false|true|\\[object \\w+\\])\\s*$/.test(n.data) && !n.parentElement.closest('script, style, pre, code, textarea, .codeblock')) return n.data.trim() + ' after: ' + (n.previousSibling?.textContent || n.parentElement.className);
  return null;
})()`;

export async function signInChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  try {
    await hub.start();
    await setupCheck(fx, check, shots, source);
    await hub.claim();
    let last = Math.floor(hub.confirmed / 30_000);
    /** Each code works once, and the hub accepts the next one a little early. */
    const code = async () => {
      last = Math.max(last + 1, Math.floor(Date.now() / 30_000));
      while (Date.now() < (last - 1) * 30_000 + 1000) await new Promise((r) => setTimeout(r, 200));
      return totp(hub.secret, last * 30_000);
    };
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const page = await fx.page({ width, height });
      const heading = (text) => page.until(`document.querySelector('.gate-panel h2')?.innerText === ${JSON.stringify(text)}`, `"${text}"`);
      const press = (text) => page.eval(`[...document.querySelectorAll('.gate-panel button')].find((b) => b.innerText.trim() === ${JSON.stringify(text)}).click()`);
      const fill = (values) => page.eval(`(() => { const all = document.querySelectorAll('.gate-panel input'); ${JSON.stringify(values)}.forEach((v, i) => (all[i].value = v)); document.querySelector('.gate-panel [type=submit]').click(); })()`);
      const look = async (name) => {
        assert.equal(await page.eval(LEFTOVER), null, name);
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${name} scrolls sideways`);
        if (shots) await page.screenshot(path.join(shots, `${size}-signin-${name}.png`), true);
        if (source) await axeCheck(page, source);
      };
      await check(`${size}: the sign-in page says nothing that belongs to the program`, async () => {
        await page.goto(hub.origin);
        await heading('Sign in');
        await look('page');
      });
      await check(`${size}: a new device without a trusted one at hand gets in with a recovery code`, async () => {
        await fill([OWNER, hub.password, await code()]);
        await heading('Approve this device');
        const shown = await page.eval(`document.querySelector('.bigcode').innerText`);
        await look('waiting');
        await page.goto(`${hub.origin}/?again`); // as an owner does who is stuck
        await heading('Approve this device');
        await press('Use a recovery code');
        await heading('Sign in with a recovery code');
        await look('recovery');
        await press('Back to the approval code');
        await heading('Approve this device');
        assert.equal(await page.eval(`document.querySelector('.bigcode').innerText`), shown, 'the same request');
        assert.equal(await page.eval('document.activeElement.innerText'), 'Use a recovery code', 'the keyboard goes on where it was');
        await press('Use a recovery code');
        await heading('Sign in with a recovery code');
        await fill([OWNER, hub.password, 'aaaa-bbbb-cccc']);
        await page.until(`document.querySelector('.gate-panel .error').innerText.includes('not correct')`, 'the refusal');
        await fill([OWNER, hub.password, hub.recovery.pop()]);
        await page.until(`document.querySelector('.side')`, 'the app');
        await page.until(`document.querySelector('.modal')?.innerText.includes('${hub.recovery.length} are left')`, 'how many codes are left');
        await look('codes-left');
        await page.eval(`([...document.querySelectorAll('.modal button')].find((b) => b.innerText === 'Later').click(), 1)`);
        await page.until(`!document.querySelector('.modal')`);
      });
      await page.close();
    }
    await check('every page that waits for the approval opens the app, also after a request that got lost', async () => {
      const one = await fx.page(), two = await fx.page({ beside: one }), waits = `document.querySelector('.bigcode')`;
      await one.goto(hub.origin);
      await one.until(`document.querySelector('.gate-panel [type=submit]')`);
      await one.eval(`(() => { const all = document.querySelectorAll('.gate-panel input'); ${JSON.stringify([OWNER, hub.password, await code()])}.forEach((v, i) => (all[i].value = v)); document.querySelector('.gate-panel [type=submit]').click(); })()`);
      await one.until(waits, 'the approval code');
      await two.goto(hub.origin);
      await two.until(waits, 'the approval code on the second page');
      await one.eval(`(() => { const real = window.fetch; let lost = false; window.fetch = (url, ...rest) => (!lost && String(url).endsWith('/auth/continue') ? ((lost = true), Promise.reject(new TypeError('lost'))) : real(url, ...rest)); })()`);
      const { id } = (await hub.call('GET', '/api/security')).devices.find((d) => d.status === 'pending');
      await hub.call('POST', `/api/devices/${id}/approve`, { code: await one.eval(`${waits}.innerText`) });
      await Promise.all([one, two].map((page, i) => page.until(`document.querySelector('.side')`, `the app on page ${i + 1}`)));
      await one.close(); // and with it the other, which shares its cookies
    });
    // Last, because it ends every other sign-in.
    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      await check(`${size}: another authenticator takes the place of the present one`, async () => {
        const type = (sel, value) => page.eval(`(() => { const e = document.querySelector('.modal ${sel}'); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        const pressIn = (where, text) => page.until(`(() => { const b = [...document.querySelectorAll('${where} button')].find((x) => x.innerText.trim() === ${JSON.stringify(text)}); b?.click(); return !!b; })()`, `"${text}"`);
        const look = async (name) => {
          assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${name} scrolls sideways`);
          if (shots) await page.screenshot(path.join(shots, `${size}-signin-${name}.png`), true);
          if (source) await axeCheck(page, source);
        };
        await page.goto(`${hub.origin}/#/security`);
        await pressIn('main', 'Replace authenticator');
        await page.until(`document.querySelector('.modal input[type=password]')`);
        await look('replace');
        await type('input[type=password]', hub.password);
        await type('input[maxlength="20"]', hub.recovery.pop());
        await pressIn('.modal', 'Continue');
        await page.until(`document.querySelector('.modal .secret')`, 'the new key');
        await look('new-key');
        hub.secret = (await page.eval(`document.querySelector('.modal .secret').innerText`)).replaceAll(' ', '');
        last = 0;
        await type('input.code', await code());
        await pressIn('.modal', 'Replace');
        await page.until(`document.querySelectorAll('.modal .codes span').length === 10`, 'the new recovery codes');
        hub.recovery = await page.eval(`[...document.querySelectorAll('.modal .codes span')].map((x) => x.innerText)`);
        await look('new-codes');
        await pressIn('.modal', 'I saved them');
      });
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}

/** The three steps of the first setup, each time on an empty hub. */
async function setupCheck(fx, check, shots, source) {
  for (const [size, width, height] of [['small desktop', 1024, 768], ['phone', 375, 812]]) {
    const hub = await Hub.create();
    try {
      await hub.start();
      await check(`${size}: each step of the setup begins at its heading, and the recovery codes can be saved`, async () => {
        const page = await fx.page({ width, height, preload: () => {
          const make = URL.createObjectURL.bind(URL);
          URL.createObjectURL = (blob) => { blob.text().then((t) => { window.saved = t; }); return make(blob); };
          HTMLAnchorElement.prototype.click = function () { window.savedAs = this.download; };
        } });
        const fill = (values) => page.eval(`(() => { const all = document.querySelectorAll('.gate-panel input'); ${JSON.stringify(values)}.forEach((v, i) => (all[i].value = v)); document.querySelector('.gate-panel [type=submit]').click(); return 1; })()`);
        const step = async (title, name) => {
          await page.until(`document.querySelector('.gate-panel h2')?.innerText === ${JSON.stringify(title)}`, title);
          assert.ok(await page.eval(`(() => { const r = document.querySelector('.gate-panel h2').getBoundingClientRect(); return r.top >= 0 && r.bottom < innerHeight; })()`), `${title}: the heading is in sight`);
          assert.deepEqual(await page.eval(`(() => { const edge = document.querySelector('.gate-panel > div').getBoundingClientRect().right + 1; return [...document.querySelectorAll('.gate-panel :is(.btn, .input, .secret, .qr, .codes span)')].filter((e) => e.getBoundingClientRect().right > edge).map((e) => e.innerText); })()`), [], 'nothing sticks out');
          if (shots) await page.screenshot(path.join(shots, `${size.replace(' ', '-')}-setup-${name}.png`));
          if (source) await axeCheck(page, source);
        };
        await page.goto(hub.origin);
        await page.until(`document.querySelector('.gate-panel input')`);
        const token = fs.readFileSync(path.join(hub.dataDir, 'setup-token.txt'), 'utf8').trim(), password = 'copper lantern river maple';
        await fill([token, OWNER, password, password]);
        await step('Add your authenticator', 'authenticator');
        await fill([totp((await page.eval(`document.querySelector('.secret').innerText`)).replace(/\s/g, ''))]);
        await step('Save your recovery codes', 'codes');
        const codes = await page.eval(`[...document.querySelectorAll('.codes span')].map((e) => e.innerText)`);
        assert.match(await page.eval(`document.querySelector('.gate-panel').innerText`), /Do not leave it in the downloads folder/);
        await page.eval(`([...document.querySelectorAll('.gate-panel button')].find((b) => b.innerText.includes('Save as a file')).click(), 1)`);
        await page.until('window.saved');
        assert.equal(await page.eval('window.savedAs'), 'recovery-codes.txt');
        const file = await page.eval('window.saved');
        assert.ok(codes.length > 5 && codes.every((c) => file.includes(c)));
        assert.match(file, /^Recovery codes for Enriched Gravity at http[^]*Keep this secret[^]*opens the account/);
        await page.eval(`(document.querySelector('.gate-panel [type=checkbox]').click(), document.querySelector('.gate-panel .primary').click(), 1)`);
        await page.until(`document.querySelector('.pcard.add')`, 'the Overview');
        await page.close();
      });
    } finally {
      await hub.destroy();
    }
  }
}
