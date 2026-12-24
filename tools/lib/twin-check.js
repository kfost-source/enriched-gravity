// SPDX-License-Identifier: AGPL-3.0-or-later
// The 3D view when the browser refuses it for a moment or takes it away, and when nobody sees it.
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
  for (const [what, hide, show] of [
    ['it is out of sight', `document.querySelector('.twin').style.setProperty('transform', 'translateX(-10000px)')`, `document.querySelector('.twin').style.removeProperty('transform')`],
    // The browser is told what a tab in the background sees; it can't put a tab there itself.
    ['its tab is hidden', `Object.defineProperty(document, 'hidden', { value: true, configurable: true }), document.dispatchEvent(new Event('visibilitychange'))`, `delete document.hidden, document.dispatchEvent(new Event('visibilitychange'))`],
  ]) await check(`3D view: draws nothing while ${what}, and goes on when it is back`, async () => {
    const page = await open(`() => { const P = WebGLRenderingContext.prototype, real = P.drawElements; window.__drawn = 0;
      P.drawElements = function (...a) { __drawn++; return real.apply(this, a); }; }`);
    await page.until(`document.querySelector('${NAMES}')`, 'the names on the model');
    await page.eval(`(${hide}, 1)`);
    let drawn = 1;
    for (let i = 0; drawn && i < 10; i++) {
      const before = await page.eval('__drawn');
      await new Promise((r) => setTimeout(r, 2500)); // new values come every second or two
      drawn = await page.eval('__drawn') - before;
    }
    assert.equal(drawn, 0, 'it never stops drawing');
    await page.eval(`(window.__drawn = 0, ${show}, 1)`);
    await page.until('__drawn > 0', 'the next picture');
    await page.close();
  });
  await check('3D view: what is drawn over a kept picture is right after a new size, a turn and a moved part', async () => {
    const page = await open();
    await page.until(`document.querySelector('${NAMES}')`, 'the names on the model');
    const wrong = await page.eval(`(async () => {
      const { Twin3D } = await import('/js/twin3d.js');
      const { project } = await (await fetch('/api/projects/${machine.id}')).json();
      const values = Object.fromEntries(project.channelDefs.map((c) => [c.key, c.type === 'boolean' ? true : c.max])); // everything flows
      const moved = structuredClone(project.scene);
      moved.objects.find((o) => o.props?.part === 'front_door').position[2] += 0.5;
      await Promise.all([450, 600].map((weight) => document.fonts.load(weight + " 20px 'DM Sans'")));
      /** A view that only draws when it is told to, always with the same version of the model. */
      const view = async (scene) => {
        const host = document.createElement('div');
        document.body.append(host);
        const size = (w, h) => { host.style.cssText = 'position:absolute;top:0;left:0;width:' + w + 'px;height:' + h + 'px'; twin.resize(); };
        const twin = new Twin3D(host, {});
        size(480, 360);
        const show = (next, keep) => { twin.setScene(next, project.channelDefs, keep); twin.setValues(values, true); };
        show(scene);
        const have = twin.versions.get('ndm-v3');
        twin.getModel('ndm-v3', 'light'); // a quick device may start with the fine one
        while (!have.light || !twin.paint) await new Promise((r) => setTimeout(r, 50));
        twin.gone = true;
        twin.newValues = true;
        twin.paint(1e9); // the machine's own screen, at the same moment in every view
        const whole = () => { twin.models.set('ndm-v3', have.light); twin.draw(1, true); };
        const over = () => {
          if (!twin.overlay(2)) throw new Error('no picture was kept');
          const { gl } = twin, seen = new Uint8Array(480 * 360 * 4);
          gl.readPixels(0, 0, 480, 360, gl.RGBA, gl.UNSIGNED_BYTE, seen);
          return seen;
        };
        return { size, show, whole, over, turn: (by) => { twin.cam.az += by; }, end: () => { twin.destroy(); host.remove(); } };
      };
      const differ = (a, b) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 24) n++; return n; };
      const fresh = await view(project.scene), used = await view(project.scene), after = await view(moved);
      fresh.whole(); after.whole(); used.whole();
      const right = fresh.over(), rightMoved = after.over(), same = differ(used.over(), right);
      used.size(300, 200); used.whole();
      used.size(480, 360); used.whole();
      const resized = differ(used.over(), right);
      used.turn(1); used.whole(); used.over();
      used.turn(-1); used.whole();
      const turned = differ(used.over(), right);
      used.show(moved, true); used.whole();
      const moved2 = differ(used.over(), rightMoved);
      // How much of the picture changes when a part is only 2 mm away from where it belongs.
      const near = structuredClone(project.scene);
      near.objects.find((o) => o.props?.part === 'front_door').position[2] += 0.002;
      used.show(near, true); used.whole();
      const result = { same, resized, turned, moved: moved2, matters: differ(right, rightMoved) > 100 && differ(used.over(), right) > 100 };
      for (const v of [fresh, used, after]) v.end();
      return result;
    })()`);
    // Pixels that differ. A graphics card may round a single one of the 172,800 in another way; a wrong picture differs in hundreds.
    const { matters, ...pixels } = wrong;
    assert.ok(matters && Object.values(pixels).every((n) => n <= 3), JSON.stringify(wrong));
    await page.close();
  });
}
