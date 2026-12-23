// SPDX-License-Identifier: AGPL-3.0-or-later
// The emergency stop button at the top of every project page.
import { h, clear, icon, toast } from '../dom.js';
import { api } from '../api.js';

document.head.append(h('link', { rel: 'stylesheet', href: '/css/automation.css' }));

export function stopButton(id, onChange) {
  const el = h('span.estop');
  let stopped = null, asked = 0;
  function draw() {
    clear(el).append(stopped
      ? h('a.btn.sm.danger', { href: `#/p/${id}/automation`, 'data-tip': 'The emergency stop is on. Open Automation to release it.' }, icon('alert', 14), 'Stopped: release')
      : h('button.btn.sm.danger', { type: 'button', 'data-tip': 'Switches every output of this project to its safe value now', on: { click: stop } }, icon('alert', 14), 'Emergency stop'));
  }
  async function stop(e) {
    const b = e.currentTarget;
    b.disabled = true;
    try {
      const late = new Promise((_, no) => setTimeout(() => no(new Error('The hub did not answer in time.')), 10_000));
      const a = await Promise.race([api.post(`/api/projects/${id}/stop`), late]);
      asked++;
      stopped = a.stop;
      toast(`Emergency stop: every output was told to go to its safe value.${a.unsaved ? ' It could not be saved, so do not restart the hub now.' : ''}`, 'bad');
      draw();
      onChange?.();
    } catch (err) {
      b.disabled = false;
      toast(`The stop did not get through: ${err.message} Switch the power off by hand.`, 'bad');
    }
  }
  /** Ask the hub, for example when another browser pressed or released it. */
  async function refresh() {
    const mine = ++asked;
    const a = await api.get(`/api/projects/${id}/automation`, { background: true }).catch(() => null);
    if (!a || mine !== asked || a.stop === stopped) return;
    stopped = a.stop;
    draw();
  }
  /** The hub said so by itself. */
  function set(value) {
    if (typeof value !== 'boolean') return refresh();
    asked++; // an answer that is still on its way is older
    if (value === stopped) return;
    stopped = value;
    draw();
  }
  draw(); // usable at once, whatever the hub answers later
  refresh();
  return { el, refresh, set };
}
