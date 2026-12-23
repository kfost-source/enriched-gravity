// SPDX-License-Identifier: AGPL-3.0-or-later
// The 3D view when the browser refuses it for a moment or takes it away.
import assert from 'node:assert/strict';

const VIEW = '.twin canvas[tabindex]', NAMES = '.twin-label.placed';
const PLACES = `Object.fromEntries([...document.querySelectorAll('${NAMES}')].map((n) => [n.firstChild.textContent, n.style.transform]))`;

/** `machine` is a project with a detailed model. `check(name, fn)` runs and reports one check. */
export async function twinChecks(fx, hub, machine, check) {
  const open = async (preload) => {
    const page = await fx.page({ cookies: hub.cookies, preload });
    await page.goto(`${hub.origin}/#/p/${machine.id}`);
    return page;
  };
  /** Where each name is now, which tells from where the model is seen. */
  const places = (page) => page.eval(PLACES);
  /**
   * The model is seen from the same side as `before`, or from another one. Only names shown both times
   * count: the readings beside them change, and a name that would then cover another one is hidden.
   * A name on the axis the model turns around stays where it is, so not all have to move.
   */
  const seen = (page, before, same, what) => page.until(`(() => { const was = ${JSON.stringify(before)}, now = ${PLACES}, both = Object.keys(was).filter((k) => now[k]);
    const moved = both.filter((k) => was[k] !== now[k]).length;
    return both.length >= 4 && ${same ? 'moved === 0' : 'moved >= 3'}; })()`, what);
  const turn = async (page) => {
    const before = await places(page);
    await page.eval(`(document.querySelector('${VIEW}').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })), 1)`);
    await seen(page, before, false, 'the model to turn');
  };
  /** The first `n` tries to start a 3D view fail. */
  const refuse = (n) => `() => { const real = HTMLCanvasElement.prototype.getContext; window.__refused = 0;
    HTMLCanvasElement.prototype.getContext = function (kind, ...more) { if (kind === 'webgl' && this.tabIndex === 0 && __refused < ${n}) { __refused++; return null; } return real.call(this, kind, ...more); }; }`;

  await check('3D view: starts although the browser refused it at first', async () => {
    const page = await open(refuse(2));
    await page.until(`document.querySelector('${NAMES}')`, 'the names on the model');
    assert.equal(await page.eval('__refused'), 2);
    assert.equal(await page.eval(`document.querySelectorAll('.toast').length`), 0, 'it complained');
    await page.close();
  });
  await check('3D view: the drawing is shown when the browser keeps refusing', async () => {
    const page = await open(refuse(1e9));
    await page.until(`document.querySelector('.twin svg.plan') && document.querySelector('.twin [data-v="front"]').getAttribute('aria-pressed') === 'true'`, 'the drawing');
    assert.match(await page.eval(`document.querySelector('.toast').innerText`), /could not start/);
    await page.close();
  });
  await check('3D view: comes back from the same side after the browser took it away', async () => {
    const page = await open();
    await page.until(`document.querySelector('${NAMES}')`, 'the names on the model');
    await turn(page);
    const before = await places(page);
    await page.eval(`(() => { const c = document.querySelector('${VIEW}'); c.id = 'old'; c.getContext('webgl').getExtension('WEBGL_lose_context').loseContext(); return 1; })()`);
    await page.until(`!document.querySelector('#old') && document.querySelector('${VIEW}')`, 'a new view');
    await seen(page, before, true, 'the same side');
    await turn(page);
    await page.close();
  });
}
