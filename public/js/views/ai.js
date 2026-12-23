// SPDX-License-Identifier: AGPL-3.0-or-later
// AI connection: make this hub a connector (MCP server) for Claude, and the
// consent screen a Claude connector lands on when it asks for access.
import { h, clear, icon, skeletonCards, logo, field, toast, modal, confirmDialog, copyText, segmented, ago, dateTime } from '../dom.js';
import { api, session } from '../api.js';

const SCOPE_INFO = {
  read: ['Read', 'See projects, briefs, designs and live readings.'],
  design: ['Design', 'Replace a project’s twin, channels and build guide with validated data.'],
  control: ['Control', 'Send actuator commands, only in projects where you also switched AI control on.'],
};

function scopePicker(initial, locked = ['read']) {
  const picked = new Set(initial);
  const el = h('div.col', Object.entries(SCOPE_INFO).map(([k, [name, text]]) => h('label.check',
    h('input', { type: 'checkbox', checked: picked.has(k), disabled: locked.includes(k), on: { change: (e) => (e.target.checked ? picked.add(k) : picked.delete(k)) } }),
    h('span', h('b', name), k === 'control' ? h('span.chip.warn', { style: { 'margin-left': '8px' } }, 'Moves real hardware') : null, h('div.small.muted', text)))));
  return { el, get: () => [...picked] };
}

export async function aiView(main) {
  const wrap = h('div', h('div.col.gap-lg', skeletonCards(3)));
  main.append(
    h('header.page-head', h('div', h('span.eyebrow', 'AI connection'), h('h1', { style: { 'margin-top': '6px' } }, 'Use this hub as a connector for Claude'),
      h('p', 'Enriched Gravity speaks the Model Context Protocol (MCP). Connect your own Claude and it can read your briefs, model your systems as live digital twins and write your build guides. The hub is free; you only pay for the AI you choose to connect.'))),
    wrap);
  let which = 'claude';
  let pairTimer = null;

  async function draw() {
    const [c, assistant] = await Promise.all([api.get('/api/ai/connections'), api.get('/api/ai/assistant')]);
    clearInterval(pairTimer);

    /* ----- how to connect ----- */
    const guide = h('div');
    const copyRow = (text) => h('div.row.top', h('pre.codeblock.grow', text), h('button.btn.sm', { type: 'button', 'aria-label': 'Copy', on: { click: () => copyText(text) } }, icon('copy', 14)));
    const pairing = () => {
      const left = h('span.num');
      const open = c.pairingUntil > Date.now();
      const tick = () => { const sLeft = Math.max(0, Math.round((c.pairingUntil - Date.now()) / 1000)); left.textContent = `${Math.floor(sLeft / 60)}:${String(sLeft % 60).padStart(2, '0')}`; if (!sLeft && open) draw(); };
      if (open) { tick(); pairTimer = setInterval(tick, 1000); }
      return open
        ? h('div.notice.ok', icon('lock'), h('div.grow', h('b', 'Pairing window open '), left, h('div.small.muted', 'New apps can register now. You will still approve the connection yourself.')),
          h('button.btn.sm', { type: 'button', on: { click: async () => { await api.post('/api/ai/pairing', { open: false }); draw(); } } }, 'Close'))
        : h('button.btn.primary', { type: 'button', on: { click: async () => { try { await api.post('/api/ai/pairing', { open: true }); draw(); } catch (e) { if (e.code !== 'cancelled') toast(e.message, 'bad'); } } } }, icon('lock', 15), 'Open a 10-minute pairing window');
    };
    const reach = c.reachable ? null : h('div.notice.warn', icon('alert'), h('span', 'This instance is running on localhost, which Claude’s servers cannot reach. Connectors in the Claude apps need the hub on a public HTTPS address (see README → “Going online”). Claude Code and the local bridge on this same machine work now.'));
    const panels = {
      claude: () => h('div.col.gap-lg', reach,
        h('ol.muted', { style: { margin: 0, 'padding-left': '18px' } },
          h('li', 'Open a pairing window below.'),
          h('li', 'In Claude, go to Settings → Connectors → Add custom connector and paste the address below.'),
          h('li', 'Claude sends you back here to sign in and choose what it may do. Approve, and it is connected.')),
        copyRow(c.mcpUrl), pairing(),
        h('p.hint', 'Sign-in uses OAuth 2.1 with PKCE. Claude never sees your password or authenticator code, and you can revoke it below at any time.')),
      duet: () => h('div.col.gap-lg', reach,
        h('p.muted', 'Claude Duet uses the connectors on your Claude account. Add Enriched Gravity as a custom connector in Claude (the “Claude apps” tab here) and Duet can use it too: check in on a reservoir, summarise yesterday’s energy use, or draft the next build step.'),
        h('div.notice', icon('shield'), h('span', 'Duet works in the background. Give its connection Read (and Design if you want), and leave Control off unless you have a specific, supervised use for it.')),
        copyRow(c.mcpUrl), pairing()),
      code: () => h('div.col.gap-lg',
        h('p.muted', 'Create an access token below, then register the hub with Claude Code. The token goes in an environment variable so it never lands in your shell history.'),
        copyRow(`export EG_TOKEN='paste-token-here'\nclaude mcp add --transport http enriched-gravity ${c.mcpUrl} --header "Authorization: Bearer $EG_TOKEN"`),
        h('p.hint', 'Claude Code can also sign in with the same OAuth flow as the Claude apps: open a pairing window, add the server without the header, then run /mcp.')),
      desktop: () => h('div.col.gap-lg',
        h('p.muted', 'For Claude Desktop on the same machine or network, use the bundled bridge: a tiny local program (Node standard library only) that relays MCP over stdio to this hub with an access token. Add to claude_desktop_config.json:'),
        copyRow(JSON.stringify({ mcpServers: { 'enriched-gravity': { command: 'node', args: ['/path/to/enriched-gravity/tools/mcp-bridge.js'], env: { EG_URL: session.state.origin, EG_TOKEN: 'paste-token-here' } } } }, null, 2)),
        h('p.hint', 'The bridge refuses plain HTTP except to localhost.')),
    };
    const tabs = segmented([['claude', 'Claude apps'], ['duet', 'Claude Duet'], ['code', 'Claude Code'], ['desktop', 'Desktop bridge']], which, (v) => { which = v; clearInterval(pairTimer); clear(guide).append(panels[v]()); });
    guide.append(panels[which]());

    /* ----- connections ----- */
    const create = () => {
      const name = h('input.input', { maxlength: 60, placeholder: 'e.g. Claude Code on my laptop' });
      const scopes = scopePicker(['read', 'design']);
      const days = h('select.input', [['90', '90 days'], ['30', '30 days'], ['365', '1 year'], ['0', 'No expiry']].map(([v, l]) => h('option', { value: v }, l)));
      modal({ title: 'Create access token', body: h('div.col.gap-lg', field('Name', name), h('div', h('span.eyebrow', 'Permissions'), h('div.mt', scopes.el)), field('Expires after', days)),
        actions: [{ label: 'Cancel' }, { label: 'Create token', kind: 'primary', run: async (close) => {
          try {
            const r = await api.post('/api/ai/tokens', { name: name.value, scopes: scopes.get(), days: Number(days.value) });
            close();
            modal({ title: 'Access token (shown once)', body: h('div.col.gap-lg', h('div.secret', r.token),
              h('button.btn', { type: 'button', on: { click: () => copyText(r.token, 'Token copied') } }, icon('copy', 15), 'Copy token'),
              h('p.hint', 'Only a hash is stored here. Treat it like a password: anyone holding it has the permissions you just chose.')), actions: [{ label: 'Done', kind: 'primary' }] });
            draw();
          } catch (e) {
            if (e.code !== 'cancelled') toast(e.message, 'bad');
          }
        } }] });
    };
    const revoke = async (t) => {
      if (!(await confirmDialog(`Revoke “${t.name}”?`, 'It loses access immediately.', 'Revoke'))) return;
      try {
        await api.del(`/api/ai/tokens/${t.id}`);
        draw();
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    };
    const list = h('section.card.mt',
      h('div.row.between.wrap', h('div', h('span.eyebrow', 'Connections'), h('h2', { style: { 'margin-top': '6px' } }, 'What can reach this hub')),
        h('button.btn', { type: 'button', on: { click: create } }, icon('key', 15), 'Create access token')),
      c.tokens.length
        ? h('div.table-wrap.mt', h('table.table', h('thead', h('tr', h('th', 'Name'), h('th', 'Type'), h('th', 'Permissions'), h('th', 'Last used'), h('th', 'Expires'), h('th'))),
          h('tbody', c.tokens.map((t) => h('tr', h('td', h('b', t.name)), h('td', t.kind === 'oauth' ? 'Connector (OAuth)' : 'Access token'),
            h('td', h('div.row.wrap', t.scopes.map((sc) => h('span.chip', { class: sc === 'control' ? 'warn' : sc === 'design' ? 'aqua' : '' }, SCOPE_INFO[sc][0])))),
            h('td', ago(t.lastUsed)), h('td', t.expires ? dateTime(t.expires) : 'Never'),
            h('td', h('button.btn.sm.danger', { type: 'button', on: { click: () => revoke(t) } }, 'Revoke')))))))
        : h('p.muted.mt', 'Nothing is connected. This hub is not reachable by any AI agent.'));

    const rules = h('section.card.mt', h('span.eyebrow', 'Guard rails'), h('h2', { style: { margin: '6px 0 12px' } }, 'What a connected agent can and cannot do'),
      h('div.split',
        h('ul.muted', { style: { margin: 0, 'padding-left': '18px' } },
          h('li', 'Send designs as declarative data: shapes, channels, steps. The hub draws them with its own renderer.'),
          h('li', 'Every design is validated field by field; anything unknown is rejected.'),
          h('li', 'Every call is recorded in the Security audit trail under the connection’s name.')),
        h('ul.muted', { style: { margin: 0, 'padding-left': '18px' } },
          h('li', 'It cannot run code, load remote content or insert markup here.'),
          h('li', 'It cannot see passwords, authenticator secrets, device tokens or node keys.'),
          h('li', 'It cannot move hardware unless it holds Control and you enabled AI control on that project, and then only within each channel’s limits.'))));

    const brainstorm = h('section.card.mt', h('div.row.between.wrap.top', h('div.grow', h('span.eyebrow', 'Optional'), h('h2', { style: { 'margin-top': '6px' } }, 'In-app brainstorming'),
      h('p.muted', { style: { 'margin-top': '6px', 'max-width': '64em' } }, assistant.available
        ? `Enabled: the “Brainstorm with Claude” panel on the New project page calls ${assistant.model} from this server, using credentials that live only in the server’s environment.`
        : 'Off. To chat with Claude while drafting a project, install the official SDK on the server (npm install @anthropic-ai/sdk) and give the server credentials. The hub never stores an API key and never asks for one in the browser.')),
      h('span.chip', { class: assistant.available ? 'ok' : '' }, assistant.available ? 'Enabled' : 'Not installed')));

    clear(wrap).append(h('section.card', h('div.row.between.wrap', h('div', h('span.eyebrow', 'Connect'), h('h2', { style: { 'margin-top': '6px' } }, 'Choose your Claude')), tabs), h('div.mt-lg', guide)), list, rules, brainstorm);
  }

  await draw();
  return { destroy: () => clearInterval(pairTimer) };
}

/** Shown at /oauth/authorize when a Claude connector asks for access. */
export async function consentView() {
  const q = Object.fromEntries(new URLSearchParams(location.search));
  const card = h('div.card', { style: { width: 'min(560px, 100%)' } });
  const page = h('div.overlay', { style: { position: 'static', 'min-height': '100vh', background: 'none' } }, card);
  const head = h('div.brand', { style: { 'margin-bottom': '18px' } }, logo(), h('span', 'Enriched Gravity'));
  let info;
  try {
    info = await api.post('/api/oauth/inspect', q);
  } catch (e) {
    card.append(head, h('h2', 'This connection request is not valid'), h('p.muted.mt', e.message), h('a.btn.mt', { href: '/' }, 'Go to my dashboard'));
    return page;
  }
  const scopes = scopePicker(info.requested.length ? info.requested.filter((x) => x !== 'control').concat('read') : ['read', 'design']);
  const err = h('p.error', { role: 'alert' });
  const decide = (approve) => async () => {
    err.textContent = '';
    try {
      const r = await api.post('/api/oauth/decision', { ...q, approve, grant: scopes.get() });
      location.assign(r.redirect);
    } catch (e) {
      if (e.code !== 'cancelled') err.textContent = e.message;
    }
  };
  card.append(head,
    h('span.eyebrow', 'Connection request'),
    h('h2', { style: { 'margin-top': '6px' } }, `Allow “${info.client.name}” to connect?`),
    h('p.muted.mt', 'It will return to ', h('b.mono', info.client.redirectHost), `. Signed in as ${session.state.username}.`),
    h('div.notice.mt', icon('shield'), h('span', 'Only approve if you started this from your own Claude just now. You can revoke it any time under AI connection.')),
    h('div.mt-lg', h('span.eyebrow', 'It may'), h('div.mt', scopes.el)),
    err,
    h('div.row.between.mt-lg', h('button.btn', { type: 'button', on: { click: decide(false) } }, 'Deny'), h('button.btn.primary', { type: 'button', on: { click: decide(true) } }, icon('check', 16), 'Approve connection')));
  return page;
}
