// SPDX-License-Identifier: AGPL-3.0-or-later
// Put the sensors and outputs of a dashboard in order: groups, places, and what is hidden there. Loaded when first used.
import { h, icon, modal } from '../dom.js';
import { api } from '../api.js';
import { undoToast } from './design-changes.js';

let lists = 0;

/**
 * @param project gives the project as it is known now
 * @param names   its channels with the names that tell them apart
 * @param reload  gets it from the hub again
 * @param done    called after it was saved
 */
export function arrange({ project, names, reload, done }) {
  let { revision } = project(), busy = false;
  const id = `groups-${++lists}`, ticked = new Set(), hidden = new Set(project().hidden), say = h('p.sr-only', { role: 'status' }), err = h('p.error', { role: 'alert' });
  let groups = [];
  for (const c of names()) (groups.find((g) => g.name === c.group) ?? groups[groups.push({ name: c.group, items: [] }) - 1]).items.push(c);
  const list = h('div.arrange'), known = h('datalist', { id });
  const to = h('input.input', { maxlength: 40, autocomplete: 'off', list: id, placeholder: 'New or existing group', 'aria-label': 'Group to move them to' });
  const bulk = (label, run, more) => h('button.btn.sm', { type: 'button', on: { click: () => { err.replaceChildren(); if (ticked.size) run(); else err.textContent = 'Tick at least one first.'; } }, ...more }, label);

  /** One place up or down, with the keyboard where it was. */
  function move(all, i, by, name, what) {
    all.splice(i + by, 0, ...all.splice(i, 1));
    draw();
    const again = [...list.querySelectorAll(`[data-move="${CSS.escape(what)}"]`)], same = again.find((b) => Number(b.dataset.by) === by);
    (same?.disabled ? again.find((b) => !b.disabled) : same)?.focus();
    say.textContent = `${name}: place ${i + by + 1} of ${all.length}`;
  }
  const arrows = (all, i, name, what) => [['up', -1], ['down', 1]].map(([way, by]) => h(`button.btn.sm.ghost.${way}`, { type: 'button', 'data-move': what, 'data-by': by, disabled: !all[i + by], 'aria-label': `Move ${name} ${way}`, on: { click: () => move(all, i, by, name, what) } }, icon('down', 16)));
  function draw() {
    known.replaceChildren(...groups.map((g) => h('option', { value: g.name })));
    list.replaceChildren(...groups.map((g, n) => {
      const name = h('input.input', { maxlength: 40, autocomplete: 'off', value: g.name, 'aria-label': `Name of the group ${g.name}`, on: { input: () => { g.name = name.value; } } });
      return h('section', h('div.arrange-row.head', name, arrows(groups, n, `the group ${g.name}`, `group ${g.items[0].key}`)),
        h('ul', g.items.map((c, i) => h('li.arrange-row', { 'data-key': c.key },
          h('label.check', h('input', { type: 'checkbox', checked: ticked.has(c.key), on: { change: (e) => { if (e.target.checked) ticked.add(c.key); else ticked.delete(c.key); } } }), h('span', c.label), hidden.has(c.key) ? h('span.chip', 'Hidden') : null),
          arrows(g.items, i, c.label, c.key)))));
    }));
  }
  function gather() {
    const name = to.value.trim(), moved = groups.flatMap((g) => g.items.filter((c) => ticked.has(c.key)));
    if (!name) { err.textContent = 'Write the name of a group.'; return to.focus(); }
    for (const g of groups) g.items = g.items.filter((c) => !ticked.has(c.key));
    const there = groups.find((g) => g.name.trim() === name);
    if (there) there.items.push(...moved);
    else groups.unshift({ name, items: moved });
    groups = groups.filter((g) => g.items.length);
    settle(`Moved to ${name}: ${moved.length}`);
    to.value = '';
  }
  const settle = (text) => { ticked.clear(); draw(); say.textContent = text; };
  const hide = (on) => {
    const n = ticked.size;
    for (const key of ticked) if (on) hidden.add(key); else hidden.delete(key);
    settle(`${on ? 'Hidden' : 'Shown'}: ${n}`);
  };
  async function save(close) {
    if (busy) return;
    err.replaceChildren();
    const nameless = groups.findIndex((g) => !g.name.trim());
    if (nameless >= 0) { err.textContent = 'Give each group a name.'; return list.querySelectorAll('.head input')[nameless].focus(); }
    busy = true;
    try {
      const url = `/api/projects/${project().id}/arrange`, was = [...project().hidden];
      const saved = await api.post(url, { revision, order: groups.flatMap((g) => g.items.map((c) => ({ key: c.key, group: g.name.trim() }))), hidden: [...hidden] });
      close();
      // The way back of a design knows nothing of what is hidden, so that goes back in a second step.
      undoToast('Dashboard arranged', saved, async () => {
        try {
          await reload();
          const p = project();
          if (p.hidden.join() !== was.join()) await api.post(url, { revision: p.revision, order: p.channelDefs.map((c) => ({ key: c.key, group: c.group })), hidden: was });
        } catch { /* an output that runs now stays in sight */ }
        done();
      });
      done();
    } catch (e) {
      err.textContent = e.message;
      if (e.code === 'design_changed') await reload().catch(() => {});
    } finally {
      busy = false;
    }
  }
  draw();
  modal({ title: 'Arrange the dashboard', wide: true, body: h('div.col.mt',
    h('p.muted', 'Tick several to group or hide them together. What is hidden goes on recording and still raises alerts. An output shows again whenever it is not sure to be off.'),
    h('div.arrange-bar', to, bulk('Move to group', gather), bulk('Hide', () => hide(true)), bulk('Show', () => hide(false))), known, list, say),
  error: err, actions: [{ label: 'Cancel' }, { label: 'Save', kind: 'primary', run: save }] });
}
