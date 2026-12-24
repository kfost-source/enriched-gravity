// SPDX-License-Identifier: AGPL-3.0-or-later
// Project creation: a name is enough. What else is said here, folded away until it is wanted, goes into the
// brief that your AI agent designs from.
import { h, clear, icon, field, toast, copyText, money, segmented } from '../dom.js';
import { api } from '../api.js';
import { TIERS, METERS, SPARKS, DEFAULT_SETTINGS, composeBrief, settingsForm } from '../catalog.js';

const midBudget = (t) => {
  const m = Math.sqrt(t.low * t.high);
  const mag = 10 ** Math.floor(Math.log10(m));
  return Math.round(m / (mag / 2)) * (mag / 2);
};

export function newProjectView(main) {
  let assistant = { available: false };
  const draft = { name: '', description: '', tier: 2, sparks: [], settings: structuredClone(DEFAULT_SETTINGS), said: new Set() };
  let briefTouched = false;

  const marks = []; // [element, text()]: what each folded part holds so far

  /* ----- brief (live prompt) ----- */
  const brief = h('textarea.input.mono', { rows: 22, spellcheck: 'false', 'aria-label': 'Project brief for your AI', on: { input: () => { briefTouched = true; resetBtn.classList.remove('hidden'); sync(); } } });
  const resetBtn = h('button.btn.sm.hidden', { type: 'button', on: { click: () => { briefTouched = false; resetBtn.classList.add('hidden'); sync(); } } }, icon('refresh', 14), 'Write it again from my choices');
  const sync = () => {
    if (!briefTouched) brief.value = composeBrief(draft);
    for (const [el, text] of marks) el.textContent = text();
  };

  /* ----- scale ----- */
  const detail = h('div.tier-detail');
  const ticks = h('div.scale-ticks');
  const range = h('input', { type: 'range', min: 1, max: 6, step: 1, value: draft.tier, 'aria-label': 'Project scale', 'aria-valuetext': 'Not decided', on: { input: (e) => setTier(Number(e.target.value)) } });
  const drawTicks = (n) => clear(ticks).append(...TIERS.slice(1).map((x, i) => h('button', { type: 'button', class: i + 1 === n ? 'on' : '', on: { click: () => setTier(i + 1) } }, x.short)));
  drawTicks(0);
  function setTier(n) {
    draft.tier = n;
    draft.said.add('tier');
    range.value = n;
    const t = TIERS[n];
    range.setAttribute('aria-valuetext', t.name);
    if (!draft.said.has('budget')) draft.settings.budget = midBudget(t);
    drawTicks(n);
    clear(detail).append(
      h('div.col',
        h('span.eyebrow', `Scale ${n} of 6`), h('h2', t.name), h('p.muted', t.blurb),
        h('ul.muted', { style: { margin: '4px 0 0', 'padding-left': '18px' } }, t.includes.map((x) => h('li', x)))),
      h('div.col',
        h('div', h('span.eyebrow', 'Typical hardware cost'), h('div.price', `${money(t.low)} – ${money(t.high)}${n === 6 ? '+' : ''}`),
          h('p.hint', 'A rough guide, not a quote. The software is free; say what you want to spend under “Hardware and budget”.')),
        h('dl.kv', { style: { margin: 0 } }, h('dt', 'Build time'), h('dd', t.time), h('dt', 'Live channels'), h('dd', t.channels)),
        h('div.col', { style: { gap: '7px' } }, METERS.map((m, i) => h('div.meter', h('span', m), h('div.progress', h('i', { style: { width: `${(t.meters[i] / 6) * 100}%` } })))))));
    sync();
  }

  /* ----- settings ----- */
  const forms = settingsForm(draft.settings, sync, draft.said);

  /* ----- idea ----- */
  const name = h('input.input', { maxlength: 80, required: true, placeholder: 'e.g. Workshop air control', on: { input: (e) => { draft.name = e.target.value; sync(); } } });
  const vision = h('textarea.input', { rows: 3, maxlength: 600, placeholder: 'e.g. Keep the air dry, and tell me when the filter is due.', on: { input: (e) => { draft.description = e.target.value; sync(); } } });
  const sparks = h('div.col.gap-lg', SPARKS.map(([group, ideas]) => h('div.col', h('span.eyebrow', group), h('div.sparks', ideas.map((idea) =>
    h('button.spark', { type: 'button', 'aria-pressed': 'false', on: { click: (e) => {
      const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
      e.currentTarget.setAttribute('aria-pressed', String(on));
      draft.sparks = on ? [...draft.sparks, idea] : draft.sparks.filter((x) => x !== idea);
      sync();
    } } }, idea))))));

  /* ----- brainstorm with Claude or ChatGPT (optional, server-side) ----- */
  function brainstorm() {
    if (!assistant.available) {
      return h('div.col',
        h('p.muted', 'Two ways to think this through with Claude or ChatGPT, at no extra cost:'),
        h('div.notice', icon('spark'), h('div', h('b', 'Use your own AI app. '), 'Connect it on the AI connection page, create the project, then tell it: “Open my newest Enriched Gravity project and help me design it.” It reads this brief directly.')),
        h('div.notice', icon('copy'), h('div', h('b', 'Or copy the brief '), 'into any Claude or ChatGPT conversation and paste its answer back later.')),
        h('p.hint', 'You can also chat right here once that is set up on the server (see README → “In-app brainstorming”).'));
    }
    let who = assistant.providers[0];
    let history = [];
    const log = h('div.chat', { 'aria-live': 'polite' });
    const box = h('textarea.input', { rows: 2, maxlength: 4000, 'aria-label': 'Message', placeholder: 'Ask anything: “Is a complete machine realistic for a first build?”' });
    const send = h('button.btn.primary', { type: 'button' }, 'Send');
    const say = (role, text) => {
      const el = h(`div.msg.${role}`, text);
      log.append(el);
      log.scrollTop = log.scrollHeight;
      return el;
    };
    const ask = async (text) => {
      if (!text.trim() || send.disabled) return;
      const chat = history; // switching service replaces it; a late answer then has nowhere to go
      chat.push({ role: 'user', content: text.trim() });
      say('user', text.trim());
      box.value = '';
      send.disabled = true;
      const waiting = say('assistant', 'Thinking…');
      try {
        const r = await api.post('/api/ai/brainstorm', { provider: who.id, messages: chat, draft: composeBrief(draft) });
        chat.push({ role: 'assistant', content: r.reply });
        waiting.textContent = r.reply;
        const m = /(?:^|\n)BRIEF:\s*\n([\s\S]+)$/.exec(r.reply);
        if (m && chat === history) {
          log.append(h('button.btn.sm', { type: 'button', on: { click: () => { brief.value = m[1].trim(); briefTouched = true; resetBtn.classList.remove('hidden'); sync(); toast('Brief updated from the chat', 'ok'); } } }, icon('check', 14), 'Use this brief'));
        }
      } catch (e) {
        chat.pop();
        waiting.textContent = e.message;
        waiting.classList.add('muted');
      }
      send.disabled = false;
      log.scrollTop = log.scrollHeight;
    };
    send.addEventListener('click', () => ask(box.value));
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(box.value); } });
    const about = h('p.muted.small');
    const describe = () => { about.textContent = `Your server sends this chat to ${who.name} (${who.model}). Usage is billed to your ${who.account} account.`; };
    describe();
    // Switching starts a new chat, so what was said to one service is never passed to the other.
    const pick = assistant.providers.length > 1
      ? segmented(assistant.providers.map((p) => [p.id, p.name]), who.id, (v) => {
        if (v === who.id) return;
        who = assistant.providers.find((p) => p.id === v);
        history = [];
        clear(log);
        describe();
      })
      : null;
    const starters = ['Help me pick the right scale for a first build', 'What would you add that I have not thought of?', 'Write the brief from what we have so far'];
    return h('div.col',
      pick,
      about,
      log,
      h('div.sparks', starters.map((t) => h('button.spark', { type: 'button', on: { click: () => ask(t) } }, t))),
      h('div.row.top', h('div.grow', box), send));
  }

  const thinking = h('div', brainstorm());
  api.get('/api/ai/assistant').then((a) => { if (a.available) { assistant = a; clear(thinking).append(brainstorm()); } }).catch(() => {});

  /* ----- create ----- */
  const err = h('p.error', { role: 'alert' });
  let creating = false;
  const create = async (tab) => {
    if (creating) return;
    err.textContent = '';
    if (!draft.name.trim()) {
      err.textContent = 'Give the project a name.';
      name.focus();
      return;
    }
    creating = true;
    for (const b of buttons) b.disabled = true;
    try {
      const { project } = await api.post('/api/projects', { name: draft.name, description: draft.description, tier: draft.tier, settings: draft.settings, brief: brief.value });
      window.dispatchEvent(new Event('eg:projects-changed'));
      toast('Project created', 'ok');
      location.hash = `#/p/${project.id}/${tab}`;
    } catch (e) {
      err.textContent = e.message;
      creating = false;
      for (const b of buttons) b.disabled = false;
    }
  };
  const buttons = [
    h('button.btn', { type: 'button', on: { click: () => create('hardware') } }, icon('chip', 16), h('span', 'Create and connect', h('span.wide-only', ' equipment'))),
    h('button.btn.primary', { type: 'button', on: { click: () => create('dashboard') } }, icon('plus', 16), 'Create project')];
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); create('dashboard'); } });

  const chosen = (...keys) => { const n = keys.filter((k) => draft.said.has(k)).length; return n ? `${n} chosen` : ''; };
  const part = (title, about, text, ...body) => {
    const mark = h('span.small.muted');
    marks.push([mark, text]);
    return h('details.card.part', h('summary', icon('down', 16), h('h3', title), mark), h('div.part-body', about ? h('p.muted', about) : null, body));
  };

  main.append(
    h('header.page-head', h('div', h('span.crumb', 'New project'), h('h1', 'What is it called?'),
      h('p', 'A name is all it needs. Everything else can wait and be changed later.'))),
    h('section.card', h('div.col.gap-lg', field('Name', name), field('What should it do for you? (optional)', vision))),
    h('h2.mt-lg', 'For your AI'),
    h('p.muted.parts-about', 'Only if you want an AI to design the system. What you say here goes into the brief that it reads. It will ask you about the rest.'),
    h('div.parts',
      part('How big is the idea?', 'Tap a size. It gives your AI a feeling for the effort.', () => (draft.said.has('tier') ? TIERS[draft.tier].name : ''), h('div.scale', range, ticks, detail)),
      part('Ideas to explore', 'Tap anything that excites you.', () => (draft.sparks.length ? `${draft.sparks.length} chosen` : ''), sparks),
      part('Site and system', 'Where it lives and what it runs on.', () => chosen('environment', 'power', 'water'), forms.site),
      part('Hardware and budget', 'Free, open tools and hardware come first.', () => chosen('controller', 'connectivity', 'skill', 'units', 'budget'), forms.hardware),
      part('Twin and dashboard', 'How rich the interactive model and controls should be.', () => chosen('viz', 'vizDetail', 'dashboard', 'automation'), forms.twin),
      part('Principles', 'Your AI keeps to these. Untick what does not fit.', () => (draft.said.has('principles') ? 'Your choice' : 'Suggested by the app'), forms.principles),
      part('Read or change the brief', 'Written from what you say here. You can edit it freely.', () => (briefTouched ? 'Edited by you' : ''),
        h('div.row', h('button.btn.sm', { type: 'button', on: { click: () => copyText(brief.value, 'Brief copied') } }, icon('copy', 14), 'Copy'), resetBtn), brief),
      part('Think it through with an AI', null, () => '', thinking)),
    h('div.create-bar', err, h('a.btn.ghost', { href: '#/' }, 'Cancel'), buttons));

  sync();
  name.focus({ preventScroll: true });
  return {};
}
