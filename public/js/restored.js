// SPDX-License-Identifier: AGPL-3.0-or-later
// A restore ends in a restart and a new sign-in, so nobody is left to say how it went. This browser
// remembers which backup was chosen (only its time), and tells the owner after signing in again.
import { h, dateTime, modal } from './dom.js';
import { api, session } from './api.js';

const KEY = 'eg-restore', DAY = 86_400_000;

/** `created`: the time of the backup that is ready to be restored, or null when none is. */
export function noteRestore(created) {
  try {
    if (created) localStorage.setItem(KEY, JSON.stringify({ created, noted: Date.now() }));
    else localStorage.removeItem(KEY);
  } catch { /* then nothing is said about it later */ }
}

export function chosenRestore() {
  try {
    const { created, noted } = JSON.parse(localStorage.getItem(KEY)) ?? {};
    return Number.isFinite(created) && Date.now() - noted < DAY ? created : null;
  } catch {
    return null;
  }
}

/** After signing in with a recovery code: how many are left, and what can be done now without the authenticator app. */
export function tellRecovery(r) {
  if (r?.method !== 'recovery' || !session.state?.authenticated) return;
  const left = r.recoveryLeft, few = left < 3;
  modal({ title: 'You used a recovery code', body: h('div.col',
    h('p', left ? `It is used up now. ${left} ${left === 1 ? 'is' : 'are'} left.` : 'It was the last one. Without new ones, only your authenticator app lets you in.'),
    h('p.muted', `For the next ${session.state.stepUpMinutes ?? 10} minutes you are not asked for an authenticator code, so you can make ten new recovery codes on the Security page. The old ones stop working then.`),
    h('p.muted', left ? 'Is your phone lost, or do you have a new one? Replace the authenticator there, too. That takes one more recovery code.' : 'Do that now. Then replace the authenticator there, if you don’t have the old one any more: that takes one of the new codes.')),
  actions: [{ label: 'Later' }, { label: 'Open Security', kind: few ? 'primary' : '', run: (close) => { close(); location.hash = '#/security'; } }] });
}

/** After signing in: say that the backup is back, if the hub's own log says so. */
export async function tellRestored() {
  const created = chosenRestore();
  if (!created) return;
  const { audit } = await api.get('/api/security', { background: true });
  if (!audit.some((a) => a.action === 'backup_restored' && a.detail.includes(new Date(created).toISOString()))) return; // still waiting for the restart
  noteRestore(null);
  modal({ title: 'Your backup is back in place', body: h('div.col',
    h('p', `The hub now has the data of ${dateTime(created)}.`),
    h('ul.muted', { style: { margin: 0, 'padding-left': '18px' } },
      h('li', 'Automation is off. Check your limits, run a preview and switch it on yourself.'),
      h('li', 'AI agents have to be connected again.'),
      h('li', 'The data from before is kept in a before-restore folder in the data folder.'))),
  actions: [{ label: 'OK', kind: 'primary' }] });
}
