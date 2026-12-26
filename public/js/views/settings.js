// SPDX-License-Identifier: AGPL-3.0-or-later
// Settings of the app itself. What belongs to one project is on that project's Settings page.
import { h, icon, segmented } from '../dom.js';
import { session } from '../api.js';
import { MENUS } from '../popup.js';
import { colorChoices } from './colors.js';

/** The notes for one version. On GitHub a heading such as "1.0.0" has the address "#100". */
const notesFor = (version) => `https://github.com/kfost-source/enriched-gravity/blob/main/CHANGELOG.md#${version.replace(/[^\w-]/g, '')}`;

/** Colours and menu. */
function appearanceCard() {
  const menus = h('div.choices', { role: 'group', 'aria-label': 'Menu' }, MENUS.map(([key, ic, label, text]) =>
    h('button.choice', { type: 'button', 'data-menu-mode': key, on: { click: () => window.egMenu.set(key) } }, icon(ic, 30), h('b', label), h('span', text))));
  const colours = segmented([['dark', 'Dark'], ['light', 'Light'], ['auto', 'Same as this device']], window.egTheme.get(), (v) => window.egTheme.set(v));
  const logo = segmented([['shown', 'Shown'], ['hidden', 'Hidden']], window.egLogo.get(), (v) => window.egLogo.set(v));
  logo.setAttribute('aria-label', 'Logo');
  const draw = () => {
    if (!menus.isConnected && menus.dataset.seen) return window.removeEventListener('eg:menu', draw);
    menus.dataset.seen = '1';
    for (const b of menus.children) b.setAttribute('aria-pressed', String(b.dataset.menuMode === window.egMenu.get()));
    logo.set(window.egLogo.get());
  };
  draw();
  window.addEventListener('eg:menu', draw);
  return h('section.card.appearance', h('h2', 'Appearance'), h('p.muted', 'Kept on this device. It applies to the whole app.'),
    h('h3', 'Dark or light'), colours, colorChoices(),
    h('div.menu-choice', h('h3', 'Menu'), menus),
    h('h3', 'Logo'), logo, h('p.muted.small', 'The name “Enriched Gravity” in the menu. Without it, the menu moves into its place.'));
}

export function settingsView(main) {
  const st = session.state;
  main.append(
    h('header.page-head', h('div', h('h1', 'Settings'), h('p', 'How the app looks on this device, and how you are signed in.'))),
    appearanceCard(),
    h('section.card.mt', h('h2', 'This sign-in'),
      h('dl.kv.left.mt', h('dt', 'Signed in as'), h('dd', st.username), h('dt', 'Device'), h('dd', st.device.name),
        h('dt', 'Connection'), h('dd', st.secure ? 'Encrypted (HTTPS)' : 'On this computer (HTTP)')),
      h('p.mt', h('a', { href: '#/security' }, 'Devices and sign-ins are on the Security page')),
      h('p.mt', h('a', { href: '#/online' }, 'Use this hub from a phone or another computer'))),
    h('section.card.mt', h('div.row.between.wrap', h('div.grow', h('h2', 'Backups'), h('p.muted', 'Everything on this hub in one encrypted file, in case the hub or its disk is lost.')), h('a.btn', { href: '#/security/backups' }, icon('save', 15), 'Backup and restore'))),
    h('section.card.mt.about', h('h2', 'About'),
      h('dl.kv.left.mt', h('dt', 'Version'), h('dd', st.version)),
      h('p.mt', h('a.in-text', { href: notesFor(st.version), target: '_blank', rel: 'noopener noreferrer' }, `What changed in version ${st.version}`), ' (opens on GitHub)')));
  return {};
}
