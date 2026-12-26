// SPDX-License-Identifier: AGPL-3.0-or-later
// Switching a project from Simulation to live hardware.
import { api } from './api.js';
import { h, icon, modal } from './dom.js';

const ask = (list) => new Promise((resolve) => {
  modal({
    title: 'Use live hardware with these changes?',
    body: h('div.col.gap-lg',
      h('div.notice.warn', icon('alert'), h('span', 'These sensors and outputs are not as you set them up. An AI connection changed them while this project was in Simulation, or you went back to an earlier design. From now on they are for real things:')),
      h('ul.muted', { style: { margin: 0, 'padding-left': '18px' } }, list.map((x) => h('li', h('b', x.label), `: ${x.what}`))),
      h('p.muted', 'To put something right, cancel. Then edit or add it on the Dashboard, or go back to an earlier design under Design changes on the Settings tab.')),
    onClose: (r) => resolve(r === true),
    actions: [{ label: 'Cancel' }, { label: 'Use live hardware', kind: 'danger', run: (close) => close(true) }],
  });
});

/** Resolves to false if the owner decides against it. */
export async function goLive(id) {
  const path = `/api/projects/${id}`, { project } = await api.get(path);
  if (project.takenAway?.length && !(await ask(project.takenAway))) return false;
  await api.patch(path, { sim: false, seen: project.takenAwayPrint }); // refused if something else was taken away while the question was open
  return true;
}
