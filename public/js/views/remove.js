// SPDX-License-Identifier: AGPL-3.0-or-later
// Removing a controller, or a project with its controllers. Afterwards the hub cannot switch their
// outputs any more, so what may still run comes first.
import { api } from '../api.js';
import { h, modal } from '../dom.js';

/**
 * @param path '/api/projects/…' or '/api/nodes/…'
 * @param act  what to do in the end, with the keys of the outputs that may stay on: removing it, unless it is given
 * @param later what happens to those outputs afterwards
 * @param off  switches the output with this key off, as on the dashboard. None in Simulation: the hub is doing it already
 * @returns whether it was removed
 */
export async function removeWithOutputs({ path, title, text, label, off, act = (accepted) => api.del(path, { accepted }), later = 'Afterwards the hub can’t switch them off, so look at the equipment itself.', kind = 'danger' }) {
  let { outputs } = await api.get(`${path}/running`);
  return new Promise((resolve) => {
    let open = true, shown;
    const pressed = new Map(); // key -> when, for a minute: after that, or if it runs again, it can be pressed again
    const place = h('div.col', { 'aria-live': 'polite' }), err = h('p.error', { role: 'alert' });
    const tick = h('input', { type: 'checkbox', on: { change: () => settle() } });
    const names = (list) => list.map((o) => o.label).join(', ');
    const first = () => outputs.filter((o) => o.reachable), unsure = () => outputs.filter((o) => !o.reachable);
    const untold = () => first().filter((o) => off && !(Date.now() - pressed.get(o.key) < 60_000));
    const settle = () => (button.disabled = first().length > 0 || (unsure().length > 0 && !tick.checked));
    const switchOff = () => {
      err.textContent = '';
      // Each with the time of this press.
      const all = untold().map(({ key }) => {
        pressed.set(key, Date.now());
        return off(key).catch((e) => { pressed.delete(key); err.textContent = e.message; });
      });
      draw();
      Promise.all(all).then(look);
    };
    function draw() {
      for (const key of [...pressed.keys()]) if (!first().some((o) => o.key === key)) pressed.delete(key);
      const now = JSON.stringify([outputs, untold()]);
      if (now === shown) return;
      if (shown && JSON.stringify(unsure()) !== JSON.stringify(JSON.parse(shown)[0].filter((o) => !o.reachable))) tick.checked = false; // it was for others
      shown = now;
      place.replaceChildren(...[
        first().length ? h('div.notice.warn', h('div.col', h('p', h('b', 'Not confirmed as off: '), names(first()), '.'),
          h('p', untold().length ? 'Switch them off first.' : 'The hub has told the controller to switch them off, and waits for its answer. This can take a minute.'),
          untold().length ? h('div', h('button.btn.sm', { type: 'button', on: { click: switchOff } }, 'Switch off now')) : null)) : null,
        unsure().length ? h('div.notice.bad', h('div.col', h('p', h('b', 'May still be on: '), names(unsure()), '.'),
          h('p', 'Their controller doesn’t answer or doesn’t confirm that they are off. ', later),
          h('label.check', tick, h('span', 'I know that they may still be on')))) : null,
      ].filter(Boolean));
      settle();
    }
    const look = async () => {
      try {
        const answer = await api.get(`${path}/running`, { background: true });
        if (open) ({ outputs } = answer);
      } catch (e) {
        if (e.status === 404 && open) return dialog.close(true); // removed in another window meanwhile
        /* otherwise the next look may work */
      }
      if (open) draw();
    };
    const remove = async (close) => {
      err.textContent = '';
      button.disabled = true;
      try {
        await act(unsure().map((o) => o.key));
        close(true);
      } catch (e) {
        if (e.code !== 'cancelled') err.textContent = e.message;
        if (/^outputs_/.test(e.code)) await look();
        settle();
      }
    };
    const dialog = modal({
      title, body: h('div.col.gap-lg', h('p.muted', text), place), error: err,
      actions: [{ label: 'Cancel' }, { label, kind, run: remove }],
      onClose: (r) => { open = false; clearInterval(timer); resolve(r === true); },
    });
    const button = dialog.card.querySelector('.actions button:last-child');
    const timer = setInterval(() => look(), 2000);
    draw();
  });
}
