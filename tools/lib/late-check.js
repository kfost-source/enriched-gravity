// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks that a project page misses nothing between reading the project and the start of its live
// connection. The connection waits here until the check lets it go. Has its own hub.
import assert from 'node:assert/strict';
import { Hub } from './hub.js';

const label = (p) => p.channelDefs[0].label;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs in the page: live connections wait for `__go()`, `__drop()` ends them, and `__reads` counts how often the project was read. */
const HOLD = String(() => {
  const Real = window.EventSource, get = window.fetch, waiting = [], open = [];
  try { localStorage.setItem('eg-keep-readings', 'no'); } catch {} // the copy for offline use reads the projects by itself; the empty page before the app has no storage
  window.__reads = 0;
  window.fetch = (url, ...rest) => { if (/^\/api\/projects\/[^/]+$/.test(url) && (rest[0]?.method ?? 'GET') === 'GET') window.__reads++; return get(url, ...rest); };
  window.EventSource = class {
    static OPEN = 1;
    static CLOSED = 2;
    #real; #url; #ended = false; #heard = [];
    constructor(url) { this.#url = url; waiting.push(this); }
    get readyState() { return this.#ended ? 2 : this.#real?.readyState ?? 0; }
    addEventListener(...a) { this.#heard.push(a); }
    close() { this.#ended = true; this.#real?.close(); }
    go() {
      if (this.#ended) return;
      this.#real = new Real(this.#url);
      for (const a of this.#heard) this.#real.addEventListener(...a);
      this.#real.onerror = () => this.onerror?.();
      open.push(this);
    }
    drop() { if (this.#ended) return; this.close(); this.onerror?.(); }
  };
  window.__waiting = () => waiting.length;
  window.__go = () => { waiting.splice(0).forEach((x) => x.go()); return 1; };
  window.__drop = () => { open.splice(0).forEach((x) => x.drop()); return 1; };
});

export async function lateChecks(fx, check) {
  const hub = await Hub.create(), timers = [];
  try {
    await hub.start();
    await hub.claim();
    const design = (p, changes) => hub.call('PUT', `/api/projects/${p.id}/design`, changes);
    const renamed = (p) => design(p, { channels: p.channelDefs.map((c, i) => (i ? c : { ...c, label: 'New name of it' })) });
    /** A page that has read the project, and whose live connection has not begun. */
    const open = async (p, tab, ready) => {
      const page = await fx.page({ cookies: hub.cookies, preload: HOLD });
      await page.goto(`${hub.origin}/#/p/${p.id}/${tab}`);
      await page.until(`window.__waiting?.() && ${ready}`, `${tab} to load`);
      assert.equal(await page.eval('__reads'), 1);
      return page;
    };
    const says = (words) => `document.querySelector('main').innerText.includes(${JSON.stringify(words)})`;
    /** Let the live connection begin. The page may read the project once more, and only if something changed. */
    const go = async (page, found, reads) => {
      await page.eval('__go()');
      await page.until(`${found} && document.querySelector('.linkbar.hidden')`, `${found} after the connection began`);
      await wait(1500);
      assert.equal(await page.eval('__reads'), reads, 'times the project was read');
    };
    const type = (selector, words) => `(() => { const e = document.querySelector('${selector}'); e.focus(); e.value = '${words}'; e.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`;

    await check('late connection: the first controller shows, although it came before the connection', async () => {
      const p = await hub.project('Late controller');
      await hub.call('PATCH', `/api/projects/${p.id}`, { sim: false });
      const mark = `document.querySelector('.marks a.mark')`, page = await open(p, 'hardware', says('Without one, no output of this project can be switched'));
      await page.until(`document.querySelector('.connect .choice:nth-child(3)')`);
      await page.click('.connect .choice:nth-child(3)');
      await page.until(`document.querySelector('.modal input')`);
      await page.eval(type('.modal input', 'Half a na'));
      const report = await hub.controller(p), send = () => report({}).catch(() => {});
      await report({});
      timers.push(setInterval(send, 3000));
      await wait(500);
      assert.match(await page.eval(`${mark}.innerText`), /nothing connected yet/, 'the page heard of it in another way, so this check proves nothing');
      await go(page, `/1 of 1 online/.test(${mark}.innerText)`, 2);
      assert.match(await page.eval(`${mark}.className`), /\bok\b/);
      assert.equal(await page.eval(`${says('Pretend controller')} && document.querySelector('.modal input').value`), 'Half a na', 'the open window or what was typed is gone');
      await page.close();
    });
    await check('late connection: a changed design shows, also after the connection was lost', async () => {
      const p = await hub.project('Late design'), page = await open(p, 'dashboard', says(label(p)));
      await renamed(p);
      await wait(500);
      assert.equal(await page.eval(says('New name of it')), false);
      await go(page, says('New name of it'), 2);
      await page.eval('__drop()');
      await page.until(`__waiting()`, 'the next connection');
      await design(p, { channels: p.channelDefs });
      await page.eval('__go()');
      await page.until(`${says(label(p))} && document.querySelector('.linkbar.hidden')`, 'the design changed meanwhile');
      await wait(1500);
      const reads = await page.eval('__reads');
      assert.ok(reads <= 4, `the project was read ${reads} times`); // once when the connection was lost, once when it was back
      await wait(1500);
      assert.equal(await page.eval('__reads'), reads, 'it goes on reading');
      await page.close();
    });
    await check('late connection: what is being typed stays, and a page that missed nothing reads nothing again', async () => {
      const p = await hub.project('Late words'), page = await open(p, 'ai', `document.querySelector('textarea')`);
      await page.eval(type('textarea', 'my unsaved words'));
      await renamed(p);
      await hub.call('PATCH', `/api/projects/${p.id}`, { brief: 'written on another device' });
      await go(page, says('changed somewhere else'), 2);
      assert.equal(await page.eval(`document.querySelector('textarea').value`), 'my unsaved words');
      await page.close();
      const quiet = await open(p, 'dashboard', says('New name of it'));
      await go(quiet, says('New name of it'), 1);
      await quiet.close();
    });
  } finally {
    timers.forEach(clearInterval);
    await hub.destroy();
  }
}
