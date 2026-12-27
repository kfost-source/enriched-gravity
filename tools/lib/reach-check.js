// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks that the emergency stop can be seen and pressed while a dialog is open, with the
// mouse, a finger and the keyboard, and that pressing it loses nothing of what was typed. Has its own hub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { Hub } from './hub.js';

const TAB = '\uE004', SHIFT = '\uE008', ENTER = '\uE007', ESCAPE = '\uE00C', TYPED = 'Half a na';
const STOP = '.estop button';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs in the page: what is wrong with the emergency stop next to the open dialog. */
const LOOK = `(() => {
  const stop = document.querySelector('.estop > *'), cards = [...document.querySelectorAll('.modal')], card = cards.at(-1), wrong = [];
  if (!stop) return ['there is none'];
  const a = stop.getBoundingClientRect(), b = card.getBoundingClientRect(), w = innerWidth, t = innerHeight;
  if (document.querySelectorAll('.estop').length !== 1) wrong.push('there is more than one');
  for (const [x, y] of [[0.5, 0.5], [0.05, 0.5], [0.95, 0.5], [0.5, 0.1], [0.5, 0.9]]) if (!stop.contains(document.elementFromPoint(a.x + a.width * x, a.y + a.height * y))) { wrong.push('something lies over it, or it takes no presses'); break; }
  if (a.left < 0 || a.top < 0 || a.right > w || a.bottom > t || !a.width) wrong.push('it is not in the window');
  if (stop.closest('[inert]')) wrong.push('it is behind the dialog');
  if (stop.closest('[aria-modal="true"]') !== card.closest('[aria-modal="true"]')) wrong.push('a screen reader takes it for a part of the page behind the dialog');
  if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) wrong.push('it covers the dialog');
  if (b.top < 0 || b.bottom > t + 1 || b.left < 0 || b.right > w + 1) wrong.push('the dialog is not wholly in the window');
  if (document.documentElement.scrollWidth > w) wrong.push('the page scrolls sideways');
  return wrong; })()`;

export async function reachChecks(fx, check, shots, axe) {
  const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
  try {
    await hub.start();
    await hub.claim();
    const tank = await hub.project('Pump station'), { project: empty } = await hub.call('POST', '/api/projects', { name: 'Nothing yet', tier: 1 });
    await hub.call('POST', `/api/projects/${tank.id}/batches`, { plant: 'basil' }); // a dosing plan needs one
    const P = `#/p/${tank.id}`, api = `/api/projects/${tank.id}`;
    const stopped = async () => (await hub.call('GET', `${api}/automation`)).stop;
    const release = () => hub.call('POST', `${api}/stop/release`);

    // Every kind of dialog in a project: where it is, and what to press until it is open.
    const DIALOGS = [
      ['chart', 'dashboard', [['.widget .spark-btn', '']]],
      ['sensor', 'dashboard', [['main button', 'Add sensor']]],
      ['output', 'dashboard', [['main button', 'Add output']]],
      ['address', 'hardware', [['.connect .choice', 'It sends them itself']]],
      ['pairing', 'hardware', [['.connect .choice:nth-child(2)', '']]],
      ['controller', 'hardware', [['main button', 'Add ']]],
      ['schedule', 'automation', [['main button', 'Schedule']]],
      ['rule', 'automation', [['main button', 'Rule']]],
      ['limits', 'automation', [['main button', 'Limits']]],
      ['batch', 'plants', [['main .btn.primary', '']]],
      ['dosing plan', 'dosing', [['main .btn.primary', '']]],
      ['delete', 'settings', [['main .btn.danger, main button', 'Delete']]],
    ];

    for (const [size, width, height] of [['desktop', 1280, 800], ['phone', 390, 844], ['small phone', 320, 480]]) {
      const page = await fx.page({ width, height, cookies: hub.cookies });
      const press = (sel, text) => page.until(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.innerText.includes(${JSON.stringify(text)}) && !x.disabled && !x.closest('.estop')); e?.focus(); e?.click(); return e; })()`, `${sel} "${text}"`);
      const typed = `[...document.querySelectorAll('.modal')].at(-1)?.querySelector('input:not([type=checkbox], [type=date], [type=time]), textarea')`;
      const open = async (tab, steps) => {
        await page.eval(`(location.hash = '${P}/${tab}', 1)`);
        await page.until(`document.querySelector('.tabs [aria-current], .tabs .active') && document.querySelector('${STOP}')`);
        for (const [sel, text] of steps) await press(sel, text);
        await page.until(`document.querySelector('.modal') && document.querySelector('.estop')`);
        await wait(150);
        return page.eval(`(() => { const e = ${typed}; if (!e || e.readOnly) return false; e.value = e.type === 'number' ? '12' : '${TYPED}'; e.dispatchEvent(new Event('input', { bubbles: true })); return e.value; })()`);
      };
      /** After a press: the hub has stopped the project, and the dialog is as it was. */
      const held = async (wrote) => {
        await page.until(`document.querySelector('.estop').innerText.startsWith('Stopped')`, 'the stop to get through');
        assert.equal(await stopped(), true, 'the hub did not stop the project');
        assert.ok(await page.eval(`!!document.querySelector('.modal')`), 'the dialog closed');
        if (wrote) assert.equal(await page.eval(`${typed}.value`), wrote, 'what was typed is gone');
        assert.deepEqual(await page.eval(LOOK), []);
      };
      const close = async () => {
        const at = await page.eval('location.hash');
        await page.key(ESCAPE);
        await page.until(`!document.querySelector('.modal')`);
        assert.equal(await page.eval('location.hash'), at);
        assert.ok(await page.eval(`!!document.querySelector('.estop-place .estop') && !document.querySelector('.shell').closest('[inert]')`), 'the emergency stop is not back in its place');
      };
      await page.goto(`${hub.origin}/${P}/dashboard`);
      // Counts what is sent. A phone may send no click after a long press, so here none arrives.
      await page.eval(`(() => { const real = window.fetch; window.__stops = 0; window.fetch = (u, o) => { if (String(u).endsWith('/stop')) window.__stops++; return real(u, o); };
        if (${size !== 'desktop'}) addEventListener('click', (e) => { if (e.target.closest?.('.estop') && !window.__clicks) e.stopImmediatePropagation(); }, true); return 1; })()`);
      for (const [name, tab, steps] of DIALOGS) {
        await check(`${size}: the emergency stop is within reach in a dialog (${name})`, async () => {
          const wrote = await open(tab, steps);
          if (shots) await page.screenshot(path.join(shots, `${size.replace(' ', '-')}-reach-${name.replace(' ', '-')}.png`));
          assert.deepEqual(await page.eval(LOOK), []);
          if (source) await axeCheck(page, source);
          const [x, y] = await page.eval(`(() => { const r = document.querySelector('${STOP}').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
          if (size === 'desktop') await page.press(x, y);
          else await fx.send('input.performActions', { context: page.context, actions: [{ type: 'pointer', id: 'p-touch', parameters: { pointerType: 'touch' }, actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 700 }, { type: 'pointerUp', button: 0 }] }] });
          await held(wrote);
          // A second press, as in a fright, is sent as well and does no harm.
          const sent = await page.eval('__stops');
          await wait(550);
          await page.eval('(window.__clicks = true, 1)');
          await page.click('.estop > *');
          await page.until(`__stops === ${sent + 1}`, 'the second press to be sent');
          await wait(100);
          await held(wrote);
          await page.eval('(window.__clicks = false, 1)');
          // One beside it is a miss, and closes nothing.
          await page.press(x, y + (size === 'desktop' ? 24 : 26));
          await wait(100);
          await held(wrote);
          await close();
          await release();
          await page.until(`document.querySelector('${STOP}')`, 'the release to arrive');
        });
      }
      if (size === 'desktop') {
        await check('the emergency stop can be reached and pressed with the keyboard while a dialog is open', async () => {
          const wrote = await open('automation', [['main button', 'Schedule']]);
          const there = () => page.eval(`!!document.activeElement.closest('.estop')`);
          for (let i = 0; i < 30 && !(await there()); i++) await page.key(TAB);
          assert.ok(await there(), 'the Tab key does not reach it');
          // Firefox shows the focus only in the window in front, and other checks open windows meanwhile. So go there again, in front.
          const shown = () => page.eval(`document.activeElement.matches('.estop *:focus-visible')`);
          for (let i = 0; i < 10 && !(await shown()); i++) {
            await page.browser.send('browsingContext.activate', { context: page.context });
            await page.key(TAB, SHIFT);
            await page.key(TAB);
          }
          assert.ok(await shown(), 'nobody sees that the Tab key reached it');
          await page.key(ENTER);
          await held(wrote);
          assert.ok(await page.eval(`!!document.activeElement.closest('.estop')`), 'the keyboard lost its place');
          await close();
          assert.equal(await page.eval('document.activeElement.innerText'), 'Schedule', 'the keyboard is not back where the dialog was opened');
          await release();
          await page.until(`document.querySelector('${STOP}')`);
        });
        await check('the emergency stop follows to a dialog on top of another one, and back', async () => {
          await open('hardware', [['main button', 'Add ']]);
          await page.eval(`(() => { const real = window.fetch; window.fetch = async (u, o) => { if (o?.method !== 'POST' || !String(u).endsWith('/nodes')) return real(u, o); window.fetch = real; return new Response('{"error":"step_up_required","message":"Confirm"}', { status: 403 }); }; return 1; })()`);
          await press('.modal .btn.primary', '');
          await page.until(`document.querySelectorAll('.modal').length === 2`);
          assert.deepEqual(await page.eval(LOOK), []);
          await page.key(ESCAPE);
          await page.until(`document.querySelectorAll('.modal').length < 2`);
          assert.equal(await page.eval(`document.querySelector('.modal input')?.value`), TYPED, 'Escape closed both');
          assert.deepEqual(await page.eval(LOOK), []);
          await close();
        });
        await check('the emergency stop stays when a dialog is closed twice', async () => {
          await open('hardware', [['main button', 'Add ']]);
          // The answer to "Create key" comes only after the dialog was closed and opened again.
          await page.eval(`(() => { const real = window.fetch; window.fetch = async (u, o) => { if (o?.method !== 'POST' || !String(u).endsWith('/nodes')) return real(u, o); await new Promise((r) => { window.__answer = r; }); return real(u, o); }; window.__real = real; return 1; })()`);
          await page.eval(`(() => { const b = document.querySelector('.modal .btn.primary'); b.click(); b.click(); return 1; })()`);
          await page.until('window.__answer');
          await page.key(ESCAPE);
          await page.until(`!document.querySelector('.modal')`);
          await press('main button', 'Add ');
          await page.until(`document.querySelectorAll('.modal').length === 1`);
          await page.eval('(__answer(), window.fetch = __real, 1)');
          await page.until(`document.querySelectorAll('.modal').length === 2`, 'the key');
          await wait(300);
          assert.equal(await page.eval(`document.querySelectorAll('.modal').length`), 2, 'two presses made two keys');
          assert.deepEqual(await page.eval(LOOK), []);
          await press('.modal button', 'I saved it'); // the only way to close the one with the key
          await page.until(`document.querySelectorAll('.modal').length === 1`);
          assert.deepEqual(await page.eval(LOOK), []);
          await close();
        });
        await check('the emergency stop can be pressed again while the hub does not answer', async () => {
          await open('automation', [['main button', 'Schedule']]);
          await page.eval(`(window.__button = document.querySelector('${STOP}'), 1)`);
          await page.eval(`(() => { window.__real = window.fetch; window.__asked = 0; window.fetch = (u, o) => (String(u).endsWith('/stop') ? (window.__asked++, new Promise(() => {})) : __real(u, o)); return 1; })()`);
          await page.click(STOP);
          await page.until(`document.querySelector('${STOP}').innerText === 'Stopping…'`);
          await close();
          assert.equal(await page.eval(`document.querySelector('${STOP}').innerText`), 'Stopping…');
          await wait(550);
          await page.click(STOP);
          await page.until('__asked === 2');
          await page.until(`document.querySelector('.toasts').innerText.includes('The stop did not get through') && document.querySelector('${STOP}').innerText === 'Emergency stop'`);
          assert.equal(await page.eval(`document.querySelector('${STOP}') === __button`), true, 'it is one button all along: a press is lost if it is replaced before the finger leaves it');
          await page.eval('(window.fetch = __real, 1)');
        });
        await check('leaving the page closes the dialog and leaves one emergency stop', async () => {
          await open('automation', [['main button', 'Schedule']]);
          await page.eval(`(location.hash = '${P}/hardware', 1)`);
          await page.until(`!document.querySelector('.modal') && document.querySelector('.connect')`);
          assert.equal(await page.eval(`document.querySelectorAll('.estop').length === 1 && !!document.querySelector('.estop-place .estop') && !document.querySelector('.has-stop')`), true);
        });
        await check('the line beside the emergency stop follows what the button says', async () => {
          await page.eval(`(location.hash = '${P}/dashboard', scrollTo(0, 0), 1)`);
          await page.until(`document.querySelector('.widget') && document.querySelector('${STOP}')`);
          const tip = `document.querySelector('.tip-box:not(.hidden)')?.innerText ?? ''`, [x, y] = await page.eval(`(() => { const r = document.querySelector('${STOP}').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
          await page.hover(5, 5);
          await page.hover(x, y);
          await page.until(`(${tip}).startsWith('Switches every output')`);
          await page.eval(`(document.querySelector('${STOP}').click(), 1)`); // without moving or pressing the pointer
          await page.until(`document.querySelector('.estop a')`);
          await wait(100);
          assert.ok(!/Switches every output/.test(await page.eval(tip)), 'the line still says what the button did before');
          await page.hover(5, 5);
          await release();
          await page.until(`document.querySelector('${STOP}')`);
        });
        await check('the emergency stop floats again after a dialog on a scrolled page', async () => {
          await page.eval(`(location.hash = '${P}/dashboard', 1)`);
          await page.until(`document.querySelectorAll('.widget .spark-btn').length > 3`);
          await page.eval('(scrollTo(0, document.body.scrollHeight), 1)');
          await page.until(`document.querySelector('.estop.away')`);
          // Not how far it is scrolled: the list of what needs attention can come or go above, and the browser makes up for that.
          const place = () => page.eval(`[...document.querySelectorAll('.widget .spark-btn')].at(-1).getBoundingClientRect().top`), at = await place();
          await page.eval(`([...document.querySelectorAll('.widget .spark-btn')].at(-1).click(), 1)`);
          await page.until(`document.querySelector('.modal')`);
          assert.deepEqual(await page.eval(LOOK), []);
          await close();
          const now = await place();
          assert.ok(Math.abs(now - at) < 3, `the page has moved from ${at} to ${now}`);
          assert.ok(await page.eval(`scrollY > 100 && !!document.querySelector('.estop.away')`));
        });
        await check('no emergency stop in a dialog where the project has no outputs, or no project is open', async () => {
          for (const [hash, sel, text] of [[`#/p/${empty.id}/hardware`, 'main button', 'Add '], ['#/security', 'main button', 'Change password']]) {
            await page.eval(`(location.hash = '${hash}', 1)`);
            await page.until(`location.hash === '${hash}'`);
            await wait(500);
            await press(sel, text);
            await page.until(`document.querySelector('.modal')`);
            assert.equal(await page.eval(`[...document.querySelectorAll('.estop')].filter((e) => e.getClientRects().length).length`), 0);
            await page.key(ESCAPE);
            await page.until(`!document.querySelector('.modal')`);
          }
        });
        await check('a stop pressed in a dialog after the sign-in ran out says that it did not get through', async () => {
          await open('automation', [['main button', 'Schedule']]);
          await page.eval(`(() => { const real = window.fetch; window.fetch = async (u, o) => (String(u).endsWith('/stop') ? new Response('{"error":"unauthenticated","message":"Sign in first."}', { status: 401 }) : real(u, o)); return 1; })()`);
          await page.click(STOP);
          await page.until(`document.querySelector('.toasts').innerText.includes('The stop did not get through') && !document.querySelector('.modal')`);
          assert.equal(await page.eval(`document.querySelectorAll('body > .overlay, [inert] .shell').length`), 0);
        });
      }
      await page.close();
    }
  } finally {
    await hub.destroy();
  }
}
