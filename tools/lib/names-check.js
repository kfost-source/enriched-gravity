// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks with names that have no place to break, as controllers and entities often have. No page may
// become wider than the window by them: on a phone that would push the emergency stop out of sight.
import assert from 'node:assert/strict';
import path from 'node:path';
import { Hub } from './hub.js';

const LONG = 'compressor_and_dryer_in_the_basement_by_the_pumps_no_2';
/** Long names that differ, each at most `most` characters. */
const named = (what, most = 60) => `${what}_${LONG}`.slice(0, most);

/** What reaches out of the window, its dialog or the box it stands in, and short words that are broken for lack of room. Whatever scrolls by itself, or cuts off on purpose, may. */
const OUT = `(() => {
  const out = [], w = document.documentElement.clientWidth, dialog = document.querySelector('.modal'), top = dialog ?? document.body;
  const say = (what, e) => out.push(what + ': ' + e.tagName.toLowerCase() + '.' + e.className + ' "' + e.innerText.trim().slice(0, 50) + '"');
  if (document.documentElement.scrollWidth > w) out.push('the page is ' + document.documentElement.scrollWidth + ' wide');
  if (dialog && dialog.scrollWidth > dialog.clientWidth) out.push('the dialog scrolls sideways');
  const texts = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  for (const range = document.createRange(); texts.nextNode();) {
    const e = texts.currentNode.parentElement;
    if (!texts.currentNode.data.trim() || e.closest('svg, script, style, .sr-only, .skip, option')) continue;
    for (const word of texts.currentNode.data.matchAll(/\\S{2,14}(?!\\S)/g)) {
      if (/\\S/.test(texts.currentNode.data[word.index - 1] ?? ' ')) continue; // the end of a long one
      range.setStart(texts.currentNode, word.index);
      range.setEnd(texts.currentNode, word.index + word[0].length);
      if (e.offsetWidth > 1 && new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1 && !/[-/·]/.test(word[0])) say('"' + word[0] + '" is broken', e);
    }
    range.selectNodeContents(texts.currentNode);
    const { left, right, width } = range.getBoundingClientRect();
    if (!width) continue;
    for (let box = e; box; box = box.parentElement) {
      if (getComputedStyle(box).overflowX !== 'visible') break;
      if (!box.matches('.card, .notice, .widget, .btn, button, .chip, .modal, body')) continue;
      const r = box === document.body ? { left: 0, right: w } : box.getBoundingClientRect();
      if (left < r.left - 1 || right > r.right + 1) { say('out of its box', e); break; }
    }
  }
  const stop = document.querySelector('.estop .btn');
  if (stop) {
    const r = stop.getBoundingClientRect();
    if (r.left < 0 || r.right > w || r.top < 0 || r.bottom > innerHeight) out.push('the emergency stop is out of sight');
    else if (!stop.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) out.push('something lies over the emergency stop');
  }
  return out.slice(0, 8);
})()`;

export async function namesChecks(fx, check, shots) {
  const hub = await Hub.create();
  try {
    await hub.start();
    await hub.claim();
    const post = (secret, body) => fetch(`${hub.origin}/api/in/${secret}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const channels = [
      { key: 'flow', label: named('flow'), kind: 'sensor', unit: 'L/min', min: 0, max: 10, warnHigh: 1, group: named('group', 30), sim: { model: 'noise', base: 5, amplitude: 1 } },
      { key: 'level', label: named('level'), kind: 'sensor', unit: '%', min: 0, max: 100, widget: 'gauge', sim: { model: 'noise', base: 50, amplitude: 1 } },
      { key: 'pump', label: named('pump'), kind: 'actuator', type: 'boolean' },
      { key: 'valve', label: named('valve'), kind: 'actuator', unit: '%', min: 0, max: 100, step: 5 },
    ];
    const project = async (name) => (await hub.call('PUT', `/api/projects/${(await hub.project(name)).id}/design`, { channels })).project;
    const sim = await project(named('simulated')), live = await project(named('live'));
    for (const p of [sim, live]) {
      const url = `/api/projects/${p.id}`, { base, doc } = await hub.call('GET', `${url}/automation`);
      const schedule = { id: 's', name: named('schedule', 40), on: true, output: 'pump', value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '06:00', to: '22:00' };
      const rule = { id: 'r', name: named('rule', 40), on: true, output: 'valve', value: 80, type: 'rule', sensor: 'level', when: 'above', start: 80, stop: 70 };
      await hub.call('PUT', `${url}/automation`, { base, doc: { ...doc, programs: [schedule, rule], limits: { pump: { maxOnSec: 5, restSec: 600 } } } });
      p.batch = (await hub.call('POST', `${url}/batches`, { plant: 'basil', name: named('batch', 40) })).batch.id;
      await hub.call('PATCH', url, { sim: false });
      const { node, key } = await hub.call('POST', `${url}/nodes`, { name: named('controller') });
      await hub.node(node.id, key)({ values: { flow: 5, level: 20, pump: 0, [named('other', 40)]: 3 }, found: [{ name: named('found', 40), label: named('found'), type: 'number' }, { name: named('shown', 40), label: named('shown'), type: 'number' }] });
      const { links } = await hub.call('GET', `${url}/links`);
      assert.equal(links[0]?.fields.length, 2, 'what the program found');
      await hub.call('POST', `/api/links/${links[0].id}/fields`, { add: [{ name: named('shown', 40), to: 'flow' }] });
      const { secret } = await hub.call('POST', `${url}/links`, { name: named('address') });
      await post(secret, { [named('device', 40)]: { [named('reading', 40)]: 21.5 } });
    }
    await hub.call('PATCH', `/api/projects/${sim.id}`, { sim: true });

    for (const [size, width, height] of [['desktop', 1024, 768], ['phone', 375, 812], ['small phone', 320, 568]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const look = async (name) => {
        await new Promise((r) => setTimeout(r, 400));
        if (shots) await page.screenshot(path.join(shots, `${size.replace(' ', '-')}-names-${name}.png`));
        return (await page.eval(OUT)).map((x) => `${name}: ${x}`);
      };
      /** Go to a page, and wait until it stands there instead of the one before. */
      const go = async (hash) => {
        const head = `document.querySelector('main .page-head')?.innerText`, before = await page.eval(`${head} ?? ''`);
        await page.eval(`(location.hash = '${hash}', 1)`);
        await page.until(`${head} && ${head} !== ${JSON.stringify(before)} && !document.querySelector('main .skel:not(.hidden, .chart *)')`, hash);
      };
      await page.goto(`${hub.origin}/#/settings`);
      await page.until(`document.querySelector('main .page-head')`);
      await check(`${size}: long names stay within the pages`, async () => {
        const wrong = [];
        for (const at of ['', 'alerts', 'ai', 'security', 'settings', 'online', 'new']) {
          await go(`#/${at}`);
          wrong.push(...await look(at || 'home'));
        }
        for (const [what, p] of [['sim', sim], ['live', live]]) {
          for (const tab of ['dashboard', 'twin', 'automation', 'dosing', 'plants', 'hardware', 'guide', 'history', 'ai', 'settings']) {
            await go(`#/p/${p.id}/${tab}`);
            await page.until(`document.querySelector('.estop .btn')`);
            wrong.push(...await look(`${what}-${tab}`));
          }
        }
        assert.deepEqual(wrong, []);
      });
      await check(`${size}: long names stay within the dialogs`, async () => {
        const wrong = [];
        for (const [tab, sel, text] of [['dashboard', '.widget .spark-btn', ''], ['dashboard', '.widget.sensor .gear', ''], ['automation', 'main button', 'Schedule'], ['automation', 'main button', 'Rule'], ['automation', 'main button', 'Limits'], ['automation', 'main button', 'Edit'], ['hardware', '.linked button', 'Choose what to show'], ['hardware', '.linked button', 'Readings'], ['hardware', 'main .btn.danger, main button', 'Remove'], ['hardware', '.seg [data-v="sim"]', ''], [`plants/${live.batch}`, 'main button', 'Edit plan'], ['settings', 'main .btn.danger, main button', 'Delete']]) {
          await go('#/');
          await go(`#/p/${live.id}/${tab}`);
          await page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => (x.innerText + (x.ariaLabel ?? '')).includes('${text}') && !x.closest('.estop')); e?.click(); return e; })()`, `${tab}: ${sel} "${text}"`);
          await page.until(`document.querySelector('.modal')`, `the dialog of ${tab}: ${sel} "${text}"`);
          wrong.push(...await look(`dialog-${tab.split('/')[0]}-${text.split(' ')[0] || sel.replace(/\W+/g, '')}`));
          await page.key('\uE00C');
          await page.until(`!document.querySelector('.modal')`);
        }
        assert.deepEqual(wrong, []);
      });
    }
  } finally {
    await hub.destroy();
  }
}
