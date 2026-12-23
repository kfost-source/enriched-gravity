// SPDX-License-Identifier: AGPL-3.0-or-later
// The emergency stop button at the top of the pages of every project with outputs. It stays in sight when the page is scrolled.
import { h, clear, icon, toast } from '../dom.js';
import { api } from '../api.js';

document.head.append(h('link', { rel: 'stylesheet', href: '/css/automation.css' }));

export function stopButton(id, onChange) {
  const button = h('span.estop'), el = h('span.estop-place', button);
  /** Once its place at the top is out of sight, it floats in the corner. */
  function follow() {
    const look = getComputedStyle(document.documentElement), top = parseFloat(look.getPropertyValue('--bar')) + parseFloat(look.getPropertyValue('--strip')) || 0;
    const place = el.getBoundingClientRect(), away = place.height > 0 && place.top < top;
    if (away === button.classList.contains('away')) return;
    el.style.setProperty('min-width', away ? `${place.width}px` : '');
    el.style.setProperty('min-height', away ? `${place.height}px` : '');
    button.classList.toggle('away', away);
  }
  addEventListener('scroll', follow, { passive: true });
  addEventListener('resize', follow);
  let stopped = null, asked = 0;
  function draw() {
    clear(button).append(stopped
      ? h('a.btn.sm.danger', { href: `#/p/${id}/automation`, 'data-tip': 'The emergency stop is on. Open Automation to release it.' }, icon('alert', 14), 'Stopped: release')
      : h('button.btn.sm.danger', { type: 'button', 'data-tip': 'Switches every output of this project to its safe value now', on: { click: stop, pointerdown: down, pointerup: up, contextmenu: (e) => e.preventDefault() } }, icon('alert', 14), 'Emergency stop'));
  }
  // A phone may send no click after a long press, so there the button acts when the finger leaves it.
  let since = 0;
  function down(e) { since = e.pointerType === 'touch' ? e.timeStamp : 0; }
  function up(e) {
    const r = e.currentTarget.getBoundingClientRect(), inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (since && e.timeStamp - since > 400 && inside) stop(e);
    since = 0;
  }
  async function stop(e) {
    const b = e.currentTarget;
    if (b.disabled) return; // the click that follows a long press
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
  return { el, refresh, set, follow, destroy() { removeEventListener('scroll', follow); removeEventListener('resize', follow); } };
}
