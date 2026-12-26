// SPDX-License-Identifier: AGPL-3.0-or-later
// AI connection: connect Claude or ChatGPT to this hub (an MCP server), and the
// consent screen they land on when they ask for access.
import { h, clear, icon, skeletonCards, field, toast, modal, confirmDialog, copyText, segmented, ago, dateTime, hubNow, stacked } from '../dom.js';
import { api, session } from '../api.js';

const SCOPE_INFO = {
  read: ['Read', 'See projects, briefs, designs, equipment and readings, the dosing plan and its log, alerts, schedules, rules, limits and the emergency stop. Not where alerts are sent outside the app.'],
  design: ['Design', 'Create projects, replace a project’s twin, channels and build guide with validated data, and suggest schedules and rules, which run only if you check and save them.'],
  control: ['Control', 'Send actuator commands, only in projects where you also switched AI control on.'],
};

function scopePicker(initial, locked = ['read']) {
  const picked = new Set(initial);
  const el = h('div.col', Object.entries(SCOPE_INFO).map(([k, [name, text]]) => h('label.check',
    h('input', { type: 'checkbox', checked: picked.has(k), disabled: locked.includes(k), on: { change: (e) => (e.target.checked ? picked.add(k) : picked.delete(k)) } }),
    h('span', h('b', name), k === 'control' ? h('span.chip.warn', { style: { 'margin-left': '8px' } }, 'Moves real hardware') : null, h('div.small.muted', text)))));
  return { el, get: () => [...picked] };
}

// The two services an owner can connect in one go. Steps follow each service's own
// documentation; the addresses are the pages where a connection is added.
const SERVICES = {
  claude: {
    name: 'Claude', open: 'https://claude.ai/customize/connectors', openLabel: 'Open Claude',
    steps: ['In Claude, choose Add, then Add custom connector.', 'Paste the address, then press Continue and Add.', 'Press Connect. You come back here to approve.'],
  },
  chatgpt: {
    name: 'ChatGPT', open: 'https://chatgpt.com/plugins', openLabel: 'Open ChatGPT',
    steps: ['In ChatGPT on the web, press +, then Add custom MCP server.', 'Name it Enriched Gravity, paste the address as the Server URL and choose OAuth.', 'Accept the notice, press Create as a plugin, then install it. You come back here to approve.'],
    note: 'Check your plan first. OpenAI’s help names ChatGPT Business, where an admin or owner has to add it, Enterprise and Edu. With Pro, ChatGPT can only read. It works in ChatGPT on the web.',
    noteLink: 'https://help.openai.com/en/articles/12584461-developer-mode-apps-and-full-mcp-connectors-in-chatgpt-beta',
  },
};
const FIRST_WORDS = 'Look at my projects in Enriched Gravity and tell me how they are doing.';
const cancelled = (e) => { if (e.code !== 'cancelled') toast(e.message, 'bad'); };

export async function aiView(main) {
  const wrap = h('div', h('div.col.gap-lg', skeletonCards(3)));
  main.append(
    h('header.page-head', h('div', h('span.eyebrow', 'AI connection'), h('h1', { style: { 'margin-top': '6px' } }, 'Connect your AI'),
      h('p', 'Use the Claude or ChatGPT account you already have. It can read your briefs, model your systems as live digital twins and write your build guides. Both get the same tools and the same limits.'))),
    wrap);
  let which = 'code';
  let moreOpen = null;
  let tokenOpen = false;
  let timer = null;
  let gone = false;

  async function draw() {
    const [c, assistant] = await Promise.all([api.get('/api/ai/connections'), api.get('/api/ai/assistant')]);
    if (gone) return;
    clearInterval(timer);
    const open = c.pairingUntil > hubNow();
    const onlyHere = c.address === 'this-computer';
    const inside = onlyHere || c.address === 'private';
    const copyRow = (text) => h('div.row.top', h('pre.codeblock.grow', text), h('button.btn.sm', { type: 'button', 'aria-label': 'Copy', on: { click: () => copyText(text) } }, icon('copy', 14)));
    const left = h('span.num');

    const pair = (agent) => async () => {
      try {
        await api.post('/api/ai/pairing', { open: true, agent });
        if (agent) await copyText(c.mcpUrl, 'Address copied');
        await draw();
      } catch (e) {
        cancelled(e);
      }
    };
    const stop = async () => {
      try {
        await api.post('/api/ai/pairing', { open: false });
        await draw();
      } catch (e) {
        cancelled(e);
      }
    };

    /* While a window is open: count down, and notice the new connection without a reload. */
    if (open) {
      const known = new Set(c.tokens.map((t) => t.id));
      const tick = () => { const s = Math.max(0, Math.round((c.pairingUntil - hubNow()) / 1000)); left.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
      let n = 0;
      tick();
      timer = setInterval(async () => {
        tick();
        if (++n % 3 || document.querySelector('.overlay')) return;
        const next = await api.get('/api/ai/connections', { background: true }).catch(() => null);
        if (gone || !next) return;
        const added = next.tokens.find((t) => !known.has(t.id));
        if (added) toast(`${added.label} is connected`, 'ok');
        if (added || !next.pairingUntil) {
          clearInterval(timer);
          draw().catch(cancelled);
        }
      }, 1000);
    }

    const list = (items) => h('ol.muted', { style: { margin: 0, 'padding-left': '18px' } }, items.map((t) => h('li', t)));

    /* ----- Claude and ChatGPT ----- */
    const service = (id) => {
      const v = SERVICES[id];
      const mine = c.tokens.filter((t) => t.agent === id);
      const waiting = open && c.pairingAgent === id;
      const steps = list(v.steps);
      const port = id === 'claude' && c.address === 'port';
      return h('section.card', h('div.row.between', h('h2', v.name), mine.length ? h('span.chip.ok', icon('check', 13), 'Connected') : waiting ? h('span.chip.aqua', 'Waiting') : null),
        h('div.col.gap-lg.mt', waiting
          ? [steps, copyRow(c.mcpUrl),
            h('div.row.wrap', h('a.btn.primary', { href: v.open, target: '_blank', rel: 'noopener noreferrer' }, icon('arrow', 15), v.openLabel), h('button.btn', { type: 'button', on: { click: stop } }, 'Cancel')),
            h('p.hint', `Waiting for ${v.name}. This page updates by itself. Time left: `, left)]
          : [port ? h('div.notice.warn', icon('alert'), h('span', `Claude only connects to the standard HTTPS port, 443. This hub’s address has another one: ${new URL(c.mcpUrl).host}.`)) : null,
            h('p.muted', mine.length ? `${v.name} can reach this hub. Its permissions are listed below.` : `Three short steps in ${v.name}, then one approval here.`),
            mine.length ? h('div', h('p.muted', `Now start a chat in ${v.name}, switch Enriched Gravity on for it, and say for example:`), h('div.mt', copyRow(FIRST_WORDS))) : null,
            mine.length ? h('p.hint', `If ${v.name} says that it has lost the connection, sign in again there first. Connecting again makes a new connection. You are asked whether it replaces the old one.`) : null,
            v.note ? h('p.hint', v.note, ' ', h('a.in-text', { href: v.noteLink, target: '_blank', rel: 'noopener noreferrer' }, 'OpenAI’s page about it')) : null,
            h('div.row.wrap', h('button.btn', { type: 'button', class: mine.length ? '' : 'primary', disabled: inside || port, on: { click: pair(id) } }, icon('spark', 15), mine.length ? `Connect ${v.name} again` : `Connect ${v.name}`)),
            inside ? h('p.hint', 'Possible once this hub has a public HTTPS address. ', h('a.in-text', { href: '#/online/anywhere' }, 'How to go online')) : null]));
    };
    const reach = inside ? h('div.notice.warn', { style: { 'margin-bottom': '16px' } }, icon('alert'), h('span', onlyHere
      ? 'For AI apps, this hub is only at the address of its own computer (localhost). Programs there, such as Claude Code, can connect right now. Claude and ChatGPT on the web connect from the internet, so they need a public HTTPS address first.'
      : `This hub’s address (${new URL(c.mcpUrl).host}) only works inside your own network. Claude Code can connect from there. Claude and ChatGPT on the web connect from the internet, so they need a public HTTPS address first.`)) : null;

    /* ----- everything else ----- */
    const guide = h('div.mt-lg');
    const pairingWindow = () => (open && !c.pairingAgent
      ? h('div.notice.ok', icon('lock'), h('div.grow', h('b', 'Pairing window open '), left, h('div.small.muted', 'Any app can register now. You still approve the connection yourself.')), h('button.btn.sm', { type: 'button', on: { click: stop } }, 'Close'))
      : h('div', h('button.btn', { type: 'button', on: { click: pair() } }, icon('lock', 15), 'Open a pairing window')));
    const add = `claude mcp add --transport http --scope user enriched-gravity "${c.mcpUrl}"`;
    const panels = {
      code: () => h('div.col.gap-lg',
        list(['Open a pairing window with the button below.', 'Run this command in a terminal. It is the same on Windows, Mac and Linux.', 'Start Claude Code, type /mcp, choose enriched-gravity and sign in. You come back here to approve.']),
        pairingWindow(),
        copyRow(add),
        h('details', { open: tokenOpen, on: { toggle: (e) => { tokenOpen = e.target.open; } } }, h('summary', 'Use an access token instead'), h('div.col.gap-lg.mt',
          h('p.muted', 'For a computer without a browser. Create an access token on this page, then run the two commands for your system, one at a time. The first one waits for you to paste the token, so it stays out of the list of past commands. Claude Code keeps it in its own settings file.'),
          h('b', 'Mac and Linux'), copyRow('read -rs EG_TOKEN'), copyRow(`${add} --header "Authorization: Bearer $EG_TOKEN"`),
          h('b', 'Windows (PowerShell)'), copyRow('$EG_TOKEN = Read-Host "Token"'), copyRow(`${add} --header "Authorization: Bearer $EG_TOKEN"`)))),
      desktop: () => h('div.col.gap-lg',
        h('p.muted', 'For Claude Desktop on the same machine or network, use the bundled bridge: a tiny local program (Node standard library only) that relays MCP over stdio to this hub with an access token. Add to claude_desktop_config.json:'),
        copyRow(JSON.stringify({ mcpServers: { 'enriched-gravity': { command: 'node', args: ['/path/to/enriched-gravity/tools/mcp-bridge.js'], env: { EG_URL: session.state.origin, EG_TOKEN: 'paste-token-here' } } } }, null, 2)),
        h('p.hint', 'The bridge refuses plain HTTP except to localhost.')),
      other: () => h('div.col.gap-lg',
        h('p.muted', 'Any app that speaks the Model Context Protocol can connect, with an access token or by signing in. To let one sign in, open a pairing window and give it this address:'),
        copyRow(c.mcpUrl),
        pairingWindow()),
    };
    const tabs = segmented([['code', 'Claude Code'], ['desktop', 'Claude Desktop bridge'], ['other', 'Another app']], which, (v) => { which = v; clear(guide).append(panels[v]()); });
    guide.append(panels[which]());
    const more = h('details.card.mt', { open: moreOpen ?? inside, on: { toggle: (e) => { moreOpen = e.target.open; } } }, h('summary', h('b', inside ? 'Connect right now: Claude Code and other programs' : 'Other ways to connect')), h('div.mt', tabs), guide);

    /* ----- connections ----- */
    const create = () => {
      const name = h('input.input', { maxlength: 60, placeholder: 'e.g. Claude Code on my laptop' });
      const agent = h('select.input', [['', 'Something else'], ['claude', 'Claude'], ['chatgpt', 'ChatGPT']].map(([v, l]) => h('option', { value: v }, l)));
      const scopes = scopePicker(['read', 'design']);
      const days = h('select.input', [['90', '90 days'], ['30', '30 days'], ['365', '1 year'], ['0', 'No expiry']].map(([v, l]) => h('option', { value: v }, l)));
      modal({ title: 'Create access token', body: h('div.col.gap-lg', field('Name', name), field('Which AI will use it?', agent, 'Only a label, for the audit trail.'), h('div', h('span.eyebrow', 'Permissions'), h('div.mt', scopes.el)), field('Expires after', days)),
        actions: [{ label: 'Cancel' }, { label: 'Create token', kind: 'primary', run: async (close) => {
          try {
            const r = await api.post('/api/ai/tokens', { name: name.value, agent: agent.value || undefined, scopes: scopes.get(), days: Number(days.value) });
            close();
            modal({ title: 'Access token (shown once)', keep: true, body: h('div.col.gap-lg', h('div.secret', r.token),
              h('button.btn', { type: 'button', on: { click: () => copyText(r.token, 'Token copied') } }, icon('copy', 15), 'Copy token'),
              h('p.hint', 'Only a hash is stored here. Treat it like a password: anyone holding it has the permissions you just chose.')), actions: [{ label: 'Done', kind: 'primary' }] });
            draw();
          } catch (e) {
            if (e.code !== 'cancelled') toast(e.message, 'bad');
          }
        } }] });
    };
    const change = async (t, body, said) => {
      try {
        await api.patch(`/api/ai/tokens/${t.id}`, body);
        toast(said, 'ok');
        await draw();
      } catch (e) {
        cancelled(e);
      }
    };
    const less = (t) => {
      const scopes = scopePicker(t.scopes, ['read', ...Object.keys(SCOPE_INFO).filter((k) => !t.scopes.includes(k))]);
      modal({ title: `Permissions of “${t.label}”`, body: h('div.col.gap-lg', scopes.el, h('p.hint', 'You can take permissions away here, and that counts at once. To give more, connect the app again.')),
        actions: [{ label: 'Cancel' }, { label: 'Save', kind: 'primary', run: async (close) => { close(); if (scopes.get().length < t.scopes.length) await change(t, { scopes: scopes.get() }, 'Permissions changed'); } }] });
    };
    /* "Read" covers more than it did when these were approved. */
    const older = c.tokens.filter((t) => !t.readsAll);
    const agree = older.length ? h('section.card', { style: { 'margin-bottom': '16px' } }, h('h2', '“Read” now covers more'),
      h('p.muted.mt', 'It now says: ', h('b', SCOPE_INFO.read[1]), ' New are alerts, schedules, rules, limits and the emergency stop, and only for looking. The connections below were approved before that, so these stay closed to them until you allow it.'),
      h('ul.rows', older.map((t) => h('li', h('div.grow', h('b', t.label)), h('button.btn.sm', { type: 'button', 'aria-label': `Allow ${t.label} to read this as well`, on: { click: () => change(t, { reads: c.reads }, 'Allowed') } }, 'Allow'))))) : null;
    const revoke = async (t) => {
      if (!(await confirmDialog(`Revoke “${t.label}”?`, 'It loses access immediately.', 'Revoke'))) return;
      try {
        await api.del(`/api/ai/tokens/${t.id}`);
        draw();
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    };
    const connections = h('section.card.mt',
      h('div.row.between.wrap', h('div', h('span.eyebrow', 'Connections'), h('h2', { style: { 'margin-top': '6px' } }, 'What can reach this hub')),
        h('button.btn', { type: 'button', on: { click: create } }, icon('key', 15), 'Create access token')),
      c.tokens.length
        ? h('div.table-wrap.mt', stacked(h('table.table', h('thead', h('tr', h('th', 'Name'), h('th', 'Type'), h('th', 'Permissions'), h('th', 'Last used'), h('th', 'Expires'), h('th', h('span.sr-only', 'Actions')))),
          h('tbody', c.tokens.map((t) => h('tr', h('td', h('b', t.label)), h('td', t.kind === 'oauth' ? 'Signed in' : 'Access token'),
            h('td', h('div.row.wrap', t.scopes.map((sc) => h('span.chip', { class: sc === 'control' ? 'warn' : sc === 'design' ? 'aqua' : '' }, SCOPE_INFO[sc][0])))),
            h('td', ago(t.lastUsed)), h('td', t.expires ? dateTime(t.expires) : 'Never'),
            h('td', h('div.row.wrap', t.scopes.length > 1 ? h('button.btn.sm', { type: 'button', on: { click: () => less(t) } }, 'Permissions') : null, h('button.btn.sm.danger', { type: 'button', on: { click: () => revoke(t) } }, 'Revoke')))))))))
        : h('p.muted.mt', 'Nothing is connected. This hub is not reachable by any AI agent.'));

    const rules = h('section.card.mt', h('span.eyebrow', 'Guard rails'), h('h2', { style: { margin: '6px 0 12px' } }, 'What a connected agent can and cannot do'),
      h('div.split',
        h('ul.muted', { style: { margin: 0, 'padding-left': '18px' } },
          h('li', 'Send designs as declarative data: shapes, channels, steps. The hub draws them with its own renderer.'),
          h('li', 'Every design is validated field by field; anything unknown is rejected.'),
          h('li', 'Every call is recorded in the Security audit trail under the connection’s name.')),
        h('ul.muted', { style: { margin: 0, 'padding-left': '18px' } },
          h('li', 'It cannot run code, load remote content or insert markup here.'),
          h('li', 'It cannot see passwords, authenticator secrets, device tokens or the keys of controllers.'),
          h('li', 'It cannot move hardware unless it holds Control and you enabled AI control on that project, and then only within each channel’s limits.'))));

    const brainstorm = h('section.card.mt', h('div.row.between.wrap.top', h('div.grow', h('span.eyebrow', 'Optional'), h('h2', { style: { 'margin-top': '6px' } }, 'In-app brainstorming'),
      h('p.muted', { style: { 'margin-top': '6px', 'max-width': '64em' } }, assistant.available
        ? `On: the brainstorm panel on the New project page calls ${assistant.providers.map((p) => `${p.name} (${p.model})`).join(' or ')} from this server, using credentials that live only on the server.`
        : 'Off. To chat with Claude or ChatGPT while drafting a project, set one up on the server (README → “In-app brainstorming”). This uses a paid API account, separate from your Claude or ChatGPT subscription. The hub never stores an API key and never asks for one in the browser.')),
      h('span.chip', { class: assistant.available ? 'ok' : '' }, assistant.available ? 'On' : 'Off')));

    clear(wrap).append(...[reach, agree, h('div.split', service('claude'), service('chatgpt')), inside ? more : null, connections, inside ? null : more, rules, brainstorm].filter(Boolean));
  }

  await draw();
  return { destroy: () => { gone = true; clearInterval(timer); } };
}

const TITLE = { style: { 'margin-top': '6px', 'font-size': '18px' } }; // in a small card
/** Shown at /oauth/authorize when Claude, ChatGPT or another app asks for access. */
export async function consentView() {
  const q = Object.fromEntries(new URLSearchParams(location.search));
  const card = h('div.card', { style: { width: 'min(560px, 100%)' } });
  const page = h('main.overlay', { style: { position: 'static', 'min-height': '100vh', background: 'none' } }, card);
  const head = h('div.brand', { style: { 'margin-bottom': '18px' } }, 'Enriched Gravity');
  let info;
  try {
    info = await api.post('/api/oauth/inspect', q);
  } catch (e) {
    card.append(head, h('h1', TITLE, 'This connection request is not valid'), h('p.muted.mt', e.message), h('a.btn.mt', { href: '/' }, 'Go to my dashboard'));
    return page;
  }
  const scopes = scopePicker(info.requested.length ? info.requested.filter((x) => x !== 'control').concat('read') : ['read', 'design']);
  // An app makes a new connection each time, and the old one would stay valid.
  const replaces = new Set(info.earlier.map((t) => t.id));
  const earlier = info.earlier.map((t) => h('label.check', h('input', { type: 'checkbox', checked: true, on: { change: (e) => (e.target.checked ? replaces.add(t.id) : replaces.delete(t.id)) } }),
    h('span', h('b', `End the earlier connection “${t.label}”`), h('div.small.muted', `Last used ${ago(t.lastUsed)}. Leave it if somebody else’s account uses it.`))));
  const err = h('p.error', { role: 'alert' });
  const decide = (approve) => async () => {
    err.textContent = '';
    try {
      const r = await api.post('/api/oauth/decision', { ...q, approve, grant: scopes.get(), replaces: [...replaces] });
      location.assign(r.redirect);
    } catch (e) {
      if (e.code !== 'cancelled') err.textContent = e.message;
    }
  };
  card.append(head,
    h('span.eyebrow', 'Connection request'),
    h('h1', TITLE, info.client.agent ? `Allow ${info.client.name} to connect?` : 'Allow another app to connect?'),
    h('p.muted.mt', 'It will return to ', h('b.mono', info.client.redirectHost), `. Signed in as ${session.state.username}.`),
    info.client.agent
      ? h('div.notice.mt', icon('shield'), h('span', `This goes to ${info.client.name}. Only approve if you started it from your own ${info.client.name} account just now. You can revoke it any time under AI connection.`))
      : h('div.notice.warn.mt', icon('alert'), h('span', `It calls itself “${info.client.name}”, but it is not Claude or ChatGPT on the web. Only approve if you started this yourself, just now, from a program you trust.`)),
    h('div.mt-lg', h('span.eyebrow', 'It may'), h('div.mt', scopes.el)),
    ...(earlier.length ? [h('div.mt-lg', h('span.eyebrow', 'Connected before'), h('div.col.mt', earlier))] : []),
    err,
    h('div.row.between.mt-lg', h('button.btn', { type: 'button', on: { click: decide(false) } }, 'Deny'), h('button.btn.primary', { type: 'button', on: { click: decide(true) } }, icon('check', 16), 'Approve connection')));
  return page;
}
