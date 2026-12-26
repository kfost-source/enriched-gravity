// SPDX-License-Identifier: AGPL-3.0-or-later
// The last design changes of a project, with a way back to before each, and "Undo" right after a change by hand.
import { h, ago, confirmDialog, dateTime, modal, toast } from '../dom.js';
import { api } from '../api.js';

const who = (c) => (c.actor === 'owner' ? (c.how === 'design' ? 'You, with an imported design' : 'You') : c.actor.replace(/^ai:/, ''));
const sentence = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Says that a change by hand is saved, and offers to take it back while nothing else has changed.
 * @param saved the answer of the hub @param done called after it was undone, if its tab is still open @param tab where that is
 */
export function undoToast(text, { project, change }, done, tab = 'dashboard') {
  if (!change) return toast(text, 'ok');
  toast(text, 'ok', { label: 'Undo', run: async () => {
    try {
      await api.post(`/api/projects/${project.id}/changes/${change}/back`, { revision: project.revision, aiControl: !!project.aiControl });
      toast('Undone', 'ok');
      if (location.hash === `#/p/${project.id}/${tab}`) done(); // the other pages follow by themselves
    } catch (e) {
      toast(e.code === 'design_changed' ? 'Not undone: the project has changed since. “Design changes” on the Settings tab has the way back.' : `Not undone. ${e.message}`, 'bad');
    }
  } });
}

/** @returns {{refresh}} */
export function changesCard(host, id) {
  const url = `/api/projects/${id}/changes`, box = h('div.mt');
  let shown = '', busy = false;
  host.append(h('section.card.mt', h('h2', 'Design changes'),
    h('p.muted.mt', 'Who changed the sensors, outputs, 3D model or build guide, and a way back. Your last 20 changes are kept, and the last 20 of AI connections. An AI cannot see this list. Readings, limits, schedules and dosing are not part of it, and stay as they are.'), box));

  async function goBack(c) {
    if (busy) return;
    busy = true;
    try {
      const to = await api.get(`${url}/${c.id}`);
      if (to.refused) return void modal({ title: 'This is not possible now', body: h('p.muted.mt', to.refused), actions: [{ label: 'Close', kind: 'primary' }] });
      const say = (label, names) => (names.length ? `${label}: ${names.join(', ')}. ` : '');
      const text = `${say('Comes back', to.added)}${say('Changes', to.changed)}${say('Goes', to.removed)}${to.details?.length ? `In detail: ${to.details.join('. ')}. ` : ''}${to.order ? 'The order of the sensors and outputs changes. ' : ''}${to.scene ? 'The 3D model changes. ' : ''}${to.guide ? 'The build guide changes. ' : ''}`;
      if (!text) return void toast('The design is the same as before this change already.');
      const ai = to.ai.length ? ` AI control is on, so an AI connection with permission may switch these as they were then: ${to.ai.join(', ')}.` : '';
      if (!(await confirmDialog('Go back to before this change?', `${text}Everything after it is undone as well.${ai} You can undo this in the same list.`, 'Go back'))) return;
      const saved = await api.post(`${url}/${c.id}/back`, { revision: to.revision, aiControl: to.aiControl });
      undoToast('The earlier design is back', saved, refresh, 'settings');
      await refresh();
    } catch (e) {
      toast(e.message, 'bad');
    } finally {
      busy = false;
    }
  }

  async function refresh() {
    let changes;
    try {
      ({ changes } = await api.get(url, { background: true }));
    } catch (e) {
      if (!shown) box.replaceChildren(h('p.error', { role: 'alert' }, e.message));
      return;
    }
    if (JSON.stringify(changes) === shown) return;
    shown = JSON.stringify(changes);
    const older = h('li.small.faint', 'Changes from in between or before are no longer kept.');
    box.replaceChildren(changes.length ? h('ul.rows', changes.flatMap((c) => [
      h('li', h('div.grow', h('div', sentence(c.what)), h('div.small.muted', `${who(c)}, `, h('span', { title: dateTime(c.ts), 'data-ago': c.ts }, ago(c.ts)))),
        h('button.btn.sm', { type: 'button', 'aria-label': `Go back to before this: ${c.what}`, on: { click: () => goBack(c) } }, 'Go back to before this')),
      c.gone ? older.cloneNode(true) : null])) : h('p.muted', 'No changes yet.'));
  }
  refresh();
  return { refresh };
}
