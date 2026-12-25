// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of using the app without a mouse, with large text, with little motion or with a
// screen reader. Part of `npm run check:ui`, and every screen in its list is checked by itself.
// With `--axe FILE` the open source checker axe-core (MPL-2.0, not part of the app) also looks at them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Firefox } from './firefox.js';

const TAB = '\uE004', SHIFT = '\uE008';

/* Runs in the page: what the keyboard reaches, and what a person sees of it. */
const LOOK = `(() => {
  const name = (e) => (e.getAttribute('aria-label') || e.innerText || e.getAttribute('name') || e.type || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
  const say = (e) => e.tagName.toLowerCase() + (e.getAttribute('class') ? '.' + e.getAttribute('class').trim().split(/\\s+/).join('.') : '') + ' "' + name(e) + '"';
  const seen = (e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && e.getClientRects().length > 0;
  const FOCUS = 'a[href], button, input, select, textarea, summary, [tabindex]';
  // How the element itself shows the focus. A ring nobody can see does not count.
  const pen = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (color) => { pen.clearRect(0, 0, 1, 1); pen.fillStyle = color; pen.fillRect(0, 0, 1, 1); return [...pen.getImageData(0, 0, 1, 1).data]; };
  const light = ([r, g, b]) => { const f = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) + 0.05; };
  const plainRing = (e, color) => { // against what is behind it: at least 3 to 1
    let back = e.parentElement;
    while (back.parentElement && rgba(getComputedStyle(back).backgroundColor)[3] < 200) back = back.parentElement;
    const a = light(rgba(color)), b = light(rgba(getComputedStyle(back).backgroundColor));
    return rgba(color)[3] > 200 && Math.max(a, b) / Math.min(a, b) >= 3;
  };
  const ringOf = (e) => { const c = getComputedStyle(e); return (c.outlineStyle === 'none' || !parseFloat(c.outlineWidth) || !plainRing(e, c.outlineColor) ? '' : 'ring') + c.boxShadow + c.borderColor; };
  const drawn = (e) => [...e.querySelectorAll('*')].map((x) => { const c = getComputedStyle(x); return c.stroke + c.fill + c.strokeWidth; }).join();
  const been = new Set(), first = document.createElement('button'), last = document.createElement('button'); // so that Tab does not leave for the address bar
  first.textContent = last.textContent = 'end of the walk';
  first.style.setProperty('position', 'absolute'); last.style.setProperty('position', 'absolute');
  window.__keys = {
    say,
    start: () => { document.body.prepend(first); document.body.append(last); first.focus({ preventScroll: true }); scrollTo(0, 0); been.clear(); return 1; },
    now: () => {
      const e = document.activeElement;
      if (!e || e === document.body || e === first || e === last) return null;
      const again = been.has(e);
      been.add(e);
      // Something has to change with the focus: the element, or what is in it, as in the drawing of a machine.
      const chosen = ringOf(e) + drawn(e);
      e.blur();
      const ring = ringOf(e) + drawn(e) !== chosen;
      e.focus({ focusVisible: true, preventScroll: true });
      const b = e.getBoundingClientRect(), left = Math.max(0, b.left), top = Math.max(0, b.top); // the part of it inside the window
      const at = (x, y) => document.elementFromPoint(left + (Math.min(innerWidth, b.right) - left) * x, top + (Math.min(innerHeight, b.bottom) - top) * y);
      const free = [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5], [0.5, 0.15], [0.5, 0.85]].some(([x, y]) => { const t = at(x, y); return t && (e.contains(t) || t.contains(e) || t.closest('label')?.contains(e)); });
      const over = at(0.5, 0.5);
      return { again, wrong: [...(ring ? [] : ['no visible focus: ' + say(e)]), ...(seen(e) ? [] : ['invisible: ' + say(e)]), ...(free ? [] : [(over ? 'covered by ' + say(over) : 'out of sight') + ': ' + say(e)])] };
    },
    rest: () => {
      const all = [...document.querySelectorAll('body *')].filter((e) => seen(e) && !e.closest('[inert]'));
      return [...all.filter((e) => e.matches(FOCUS) && !e.disabled && e.tabIndex >= 0 && e.type !== 'radio' && e !== first && e !== last && !been.has(e)).map((e) => 'not reached: ' + say(e)),
        ...all.filter((e) => e.matches('a[href], button, input, select, textarea, summary') && !e.disabled && e.tabIndex < 0).map((e) => 'left out of the Tab order: ' + say(e)),
        ...(all.some((e) => e.closest('.estop')) && ![...been].some((e) => e.closest('.estop')) ? ['the emergency stop was not reached'] : []),
        ...all.filter((e) => e.matches('a[href]') && getComputedStyle(e).display === 'inline' && getComputedStyle(e).textDecorationLine === 'none' && [...e.parentElement.childNodes].some((n) => n.nodeType === 3 && /\\w/.test(n.data))).map((e) => 'a link in a sentence, told apart by color alone: ' + say(e)),
        ...all.filter((e) => e.matches('g[data-tag]')).flatMap((e) => [e.dataset.tag, ...[...e.querySelectorAll('text')].flatMap((x) => x.textContent.match(/\\d+([.,]\\d+)?/g) ?? [])].filter((x) => !(e.getAttribute('aria-label') ?? '').includes(x)).map((x) => 'its name leaves out ' + x + ': ' + say(e))),
        // Looks as if it can be pressed, but neither it nor anything around it takes the keyboard.
        ...all.filter((e) => getComputedStyle(e).cursor === 'pointer' && getComputedStyle(e.parentElement).cursor !== 'pointer' && !e.closest(FOCUS + ', label') && !e.querySelector(FOCUS)).map((e) => 'only with a mouse: ' + say(e))];
    },
  };
  return 1; })()`;

/* What axe-core finds and the app keeps. */
const KEPT = [
  // The visible text of a part in the drawing is its tag and its reading, with the name in between.
  // The walk with the keyboard compares the two by itself.
  // Each part is in both drawings, wide and narrow, so axe-core adds the drawing and one more attribute to its tag.
  /^label-content-name-mismatch \([a-z]+\): (\S+ > )*(g|\.device)\[data-tag="[^"]*"\](\[(aria-label|role)="[^"]*"\])?$/,
];

const tidy = (wrong) => { if (wrong.length) assert.fail([...new Set(wrong)].join('\n')); };

/** What axe-core finds wrong on this page. `source` is the text of axe.min.js. */
export async function axeCheck(page, source) {
  await page.eval(`window.axe || (() => { ${source}; })(); 1`);
  // While a message is still fading in, its words are fainter than they stay.
  await page.eval(`Promise.allSettled(document.getAnimations().filter((a) => a.playState === 'running' && a.effect.getComputedTiming().endTime < Infinity).map((a) => a.finished)).then(() => 1)`);
  const wrong = await page.eval(`axe.run(document, { resultTypes: ['violations'], runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] }).then((r) => r.violations.flatMap((v) => v.nodes.map((n) => { const c = n.any[0]?.data; return v.id + ' (' + v.impact + '): ' + n.target.join(' ') + (v.id === 'color-contrast' ? ' ' + c?.fgColor + ' on ' + c?.bgColor + ' = ' + c?.contrastRatio : ''); })))`);
  tidy(wrong.filter((x) => !KEPT.some((k) => k.test(x))));
}

/** `furnished` gives a hub with projects in it, and the screens to look at. One hub answers a limited number of requests
 *  a minute to one sign-in, and these checks open every screen many times, so they share several hubs. */
export async function accessChecks({ fx, furnished, check, axe }) {
  const places = await Promise.allSettled(Array.from({ length: 4 }, furnished));
  try {
    for (const p of places) if (p.status === 'rejected') throw p.reason;
    await checksOn(places.map((p) => p.value), { fx, check, axe });
  } finally {
    await Promise.all(places.map((p) => p.value?.hub.destroy()));
  }
}

async function checksOn([desktop, small, resized, checked], { fx, check, axe }) {
  const source = axe ? fs.readFileSync(axe, 'utf8') : null;
  /** A window with the app in it. Without `screen` it is the sign-in page. */
  const start = async ({ place: { hub }, browser = fx, theme = 'dark', menu = 'full', width = 1280, height = 800 }, screen) => {
    const page = await browser.page({ width, height, cookies: screen ? hub.cookies : {}, preload: `() => { try { localStorage.setItem('eg-theme', '${theme}'); localStorage.setItem('eg-menu', '${menu}'); } catch {} }` });
    await page.goto(`${hub.origin}/${screen?.[1] ?? ''}`);
    await page.until(screen ? `document.querySelector('.side')` : `document.querySelector('.gate-panel input')`);
    await page.eval(LOOK);
    if (screen) await ready(page, screen);
    return page;
  };
  const ready = (page, [name, , selector]) => page.until(`document.querySelector(${JSON.stringify(selector)}) && !document.querySelector('.skeleton')`, `${name} to load`);
  const key = (page, value) => fx.send('input.performActions', { context: page.context, actions: [{ type: 'key', id: 'k', actions: [{ type: 'keyDown', value }, { type: 'keyUp', value }] }] });
  const tab = (page, back) => fx.send('input.performActions', { context: page.context, actions: [{ type: 'key', id: 'k', actions: [...(back ? [{ type: 'keyDown', value: SHIFT }] : []), { type: 'keyDown', value: TAB }, { type: 'keyUp', value: TAB }, ...(back ? [{ type: 'keyUp', value: SHIFT }] : [])] }] });

  /** Go through everything with Tab, and back up again with Shift + Tab. */
  // The emergency stop finds its place when the page has scrolled, which the browser tells before the next picture.
  const NOW = 'new Promise((done) => requestAnimationFrame(() => done(__keys.now())))';
  async function walk(page) {
    await fx.send('browsingContext.activate', { context: page.context }); // focus is drawn only in the active window
    assert.ok(await page.eval('document.hasFocus()'), 'another window is active');
    await page.eval('__keys.start()');
    const wrong = [];
    let steps = 0;
    for (let i = 0; i < 300; i++) {
      await tab(page);
      const now = await page.eval(NOW);
      if (now?.again || (!now && steps)) break; // around once, or past the last one
      if (!now) continue;
      steps++;
      wrong.push(...now.wrong);
    }
    wrong.push(...await page.eval('__keys.rest()'));
    for (let i = 0; i < steps; i++) {
      await tab(page, true);
      wrong.push(...((await page.eval(NOW))?.wrong ?? []).map((x) => `on the way back, ${x}`));
    }
    assert.ok(steps, 'nothing can be reached');
    tidy(wrong);
  }
  // One after the other, because only one window is active at a time.
  const keyboard = (name, options, screen, more) => check(`keyboard, ${name}`, async () => {
    const page = await start(options, screen);
    await more?.(page);
    await walk(page);
    await page.close();
  });
  const phone = { width: 390, height: 844 };
  for (const [size, options] of [['desktop', { place: desktop }], ['phone', { ...phone, place: small }]]) {
    for (const screen of options.place.screens) await keyboard(`${size}: ${screen[0]}`, options, screen);
    await keyboard(`${size}: sign-in`, options);
  }
  const place = desktop, dashboard = place.screens.find(([name]) => name === 'dashboard');
  await keyboard('icons only', { place, menu: 'icons' }, dashboard);
  await keyboard('tabs on top', { place, menu: 'tabs' }, dashboard);
  await keyboard('a dialog keeps the keyboard', { place }, dashboard, async (page) => {
    await page.click('.spark-btn');
    await page.until(`document.querySelector('.modal .chart .line')?.getAttribute('d')`);
  });

  for (const menu of ['full', 'icons', 'tabs']) {
    await check(`keyboard, the first Tab offers to skip the menu (${menu})`, async () => {
      const page = await start({ place, menu }, dashboard);
      await fx.send('browsingContext.activate', { context: page.context });
      const at = () => page.eval(`(() => { const e = document.activeElement, r = e.getBoundingClientRect(); return [e.textContent, !!e.closest('main'), e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))]; })()`);
      assert.equal(await page.eval(`document.querySelector('.skip').checkVisibility() && getComputedStyle(document.querySelector('.skip')).clipPath`), 'inset(50%)', 'visible without the keyboard');
      await tab(page);
      assert.deepEqual(await at(), ['Skip to the page', false, true]);
      await key(page, '\uE007');
      await tab(page);
      assert.equal((await at())[1], true, 'the next stop is not in the page');
      await page.close();
    });
  }

  /** The other checks use one window for all screens, as a person does. */
  const visit = async (what, options, look) => {
    let page = null;
    for (const screen of [...options.place.screens, null]) {
      await check(`${what}: ${screen?.[0] ?? 'sign-in'}`, async () => {
        if (!screen && page) {
          const old = page;
          page = null;
          await old.close();
        }
        if (!page) {
          page = await start(options, screen);
          // A browser of its own can stop drawing in a window that is not in front.
          if (options.browser) await options.browser.send('browsingContext.activate', { context: page.context });
        }
        else {
          await page.eval(`location.hash = ${JSON.stringify(screen[1])}`);
          await ready(page, screen);
        }
        await look(page, screen);
      });
    }
    await page?.close().catch(() => {});
  };

  /** A window of 1280 pixels at 200 % and at 400 % shows this much. */
  const large = (percent, options) => visit(`text at ${percent} %`, options, async (page) => tidy(await page.eval(`(() => {
    const out = [], wide = document.documentElement.scrollWidth - innerWidth;
    if (wide > 0) out.push('scrolls sideways by ' + wide + ' px: ' + [...document.querySelectorAll('#app *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1 && !e.parentElement.closest('.table-wrap, .mimic-wrap')).slice(0, 5).map(__keys.say).join(', '));
    const cuts = (v) => v === 'hidden' || v === 'clip';
    for (const e of document.querySelectorAll('body *')) { // text that reaches out of something that cuts it off
      if (!(e instanceof HTMLElement) || !e.checkVisibility() || e.closest('.sr-only, .twin-labels') || ![...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) continue;
      const text = document.createRange();
      text.selectNodeContents(e);
      const t = text.getBoundingClientRect();
      let x = t.width > 1, y = t.height > 1;
      for (let a = e; a && a !== document.body && (x || y); a = a.parentElement) {
        const c = getComputedStyle(a), r = a.getBoundingClientRect();
        if ((x && cuts(c.overflowX) && (t.right > r.right + 1 || t.left < r.left - 1)) || (y && cuts(c.overflowY) && (t.bottom > r.bottom + 2 || t.top < r.top - 2))) { out.push('cut off: ' + __keys.say(e)); break; }
        x &&= c.overflowX === 'visible';
        y &&= c.overflowY === 'visible';
      }
    }
    return out; })()`)));

  /** With "reduce motion" nothing on a page moves, and every page has a name of its own. */
  const calm = async () => {
    const browser = await Firefox.launch({ 'ui.prefersReducedMotion': 1 }, { watch: true }), titles = [];
    try {
      await visit('little motion', { place: resized, browser }, async (page, screen) => {
        assert.ok(await page.eval(`matchMedia('(prefers-reduced-motion: reduce)').matches`));
        tidy(await page.eval(`document.getAnimations().map((a) => 'moves: ' + __keys.say(a.effect.target))`));
        if (screen) titles.push(await page.eval('document.title'));
      });
      await check('every page names the window', () => assert.equal(new Set(titles).size, resized.screens.length, titles.join('\n')));
    } finally {
      await browser.close();
    }
  };

  const checker = (size, theme, options) => visit(`axe, ${size}, ${theme}`, { ...options, place: checked, theme }, (page) => axeCheck(page, source));

  const runs = await Promise.allSettled([ // so that none is left behind when another one stops
    large(200, { place: resized, width: 640, height: 400 }), large(400, { place: resized, width: 320, height: 256 }), calm(),
    ...(source ? [['desktop', {}], ['phone', phone]].flatMap(([size, options]) => ['dark', 'light'].map((theme) => checker(size, theme, options))) : []),
  ]);
  for (const r of runs) if (r.status === 'rejected') throw r.reason;
}
