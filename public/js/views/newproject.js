// SPDX-License-Identifier: AGPL-3.0-or-later
// Project creation: pick a scale, describe the idea, set the constraints, and
// shape the brief that your AI agent will design from.
import { h, clear, icon, field, toast, copyText, money, segmented, busy } from '../dom.js';
import { api } from '../api.js';
import { TIERS, METERS, SPARKS, DEFAULT_SETTINGS, composeBrief, settingsForm } from '../catalog.js';

const midBudget = (t) => {
  const m = Math.sqrt(t.low * t.high);
  const mag = 10 ** Math.floor(Math.log10(m));
  return Math.round(m / (mag / 2)) * (mag / 2);
};

export function newProjectView(main) {
  let assistant = { available: false };
  const draft = { name: '', description: '', tier: 2, sparks: [], settings: structuredClone(DEFAULT_SETTINGS) };
  draft.settings.budget = midBudget(TIERS[draft.tier]);
  let budgetTouched = false;
  let briefTouched = false;

  /* ----- brief (live prompt) ----- */
  const brief = h('textarea.input.mono', { rows: 22, spellcheck: 'false', 'aria-label': 'Project brief for your AI', on: { input: () => { briefTouched = true; resetBtn.classList.remove('hidden'); } } });
  const resetBtn = h('button.btn.sm.hidden', { type: 'button', on: { click: () => { briefTouched = false; resetBtn.classList.add('hidden'); sync(); } } }, icon('refresh', 14), 'Regenerate from settings');
  const sync = () => {
    if (!briefTouched) brief.value = composeBrief(draft);
  };

  /* ----- scale ----- */
  const detail = h('div.tier-detail');
  const ticks = h('div.scale-ticks');
  const range = h('input', { type: 'range', min: 1, max: 6, step: 1, value: draft.tier, 'aria-label': 'Project scale', on: { input: (e) => setTier(Number(e.target.value)) } });
  function setTier(n) {
    draft.tier = n;
    range.value = n;
    const t = TIERS[n];
    if (!budgetTouched) {
      draft.settings.budget = midBudget(t);
      forms.refreshBudget();
    }
    clear(ticks).append(...TIERS.slice(1).map((x, i) => h('button', { type: 'button', class: i + 1 === n ? 'on' : '', on: { click: () => setTier(i + 1) } }, x.short)));
    clear(detail).append(
      h('div.col',
        h('span.eyebrow', `Scale ${n} of 6`), h('h2', t.name), h('p.muted', t.blurb),
        h('ul.muted', { style: { margin: '4px 0 0', 'padding-left': '18px' } }, t.includes.map((x) => h('li', x)))),
      h('div.col',
        h('div', h('span.eyebrow', 'Typical hardware cost'), h('div.price', `${money(t.low)} – ${money(t.high)}${n === 6 ? '+' : ''}`),
          h('p.hint', 'A rough guide, not a quote. The software is free; set your own budget below.')),
        h('div.kv', h('dt', 'Build time'), h('dd', t.time), h('dt', 'Live channels'), h('dd', t.channels)),
        h('div.col', { style: { gap: '7px' } }, METERS.map((m, i) => h('div.meter', h('span', m), h('div.progress', h('i', { style: { width: `${(t.meters[i] / 6) * 100}%` } })))))));
    sync();
  }

  /* ----- settings ----- */
  const forms = settingsForm(draft.settings, sync);
  forms.hardware.querySelector('input[type=number]').addEventListener('input', () => (budgetTouched = true));

  /* ----- idea ----- */
  const name = h('input.input', { maxlength: 80, required: true, placeholder: 'e.g. Workshop air control', on: { input: (e) => { draft.name = e.target.value; sync(); } } });
  const vision = h('textarea.input', { rows: 4, maxlength: 600, placeholder: 'What should this system do for you? What would make it feel finished?', on: { input: (e) => { draft.description = e.target.value; sync(); } } });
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
        h('p.hint', 'In-app brainstorming appears here once you set it up on the server (see README → “In-app brainstorming”).'));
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
          log.append(h('button.btn.sm', { type: 'button', on: { click: () => { brief.value = m[1].trim(); briefTouched = true; resetBtn.classList.remove('hidden'); toast('Brief updated from the chat', 'ok'); } } }, icon('check', 14), 'Use this brief'));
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
  const create = h('button.btn.primary', { type: 'button' }, icon('cube', 16), 'Create project');
  create.addEventListener('click', busy(async () => {
    err.textContent = '';
    if (!draft.name.trim()) {
      err.textContent = 'Give the project a name.';
      name.focus();
      return;
    }
    try {
      const { project } = await api.post('/api/projects', { name: draft.name, description: draft.description, tier: draft.tier, settings: draft.settings, brief: brief.value });
      window.dispatchEvent(new Event('eg:projects-changed'));
      toast('Project created with a simulated starter twin', 'ok');
      location.hash = `#/p/${project.id}`;
    } catch (e) {
      err.textContent = e.message;
    }
  }));

  const section = (n, title, sub, ...body) => h('section.card.mt', h('span.eyebrow', `Step ${n}`), h('h2', { style: { 'margin-top': '6px' } }, title), sub ? h('p.muted', { style: { margin: '4px 0 16px' } }, sub) : null, ...body);

  main.append(
    h('header.page-head', h('div', h('span.eyebrow', 'New project'), h('h1', { style: { 'margin-top': '6px' } }, 'What do you want to build?'),
      h('p', 'Set the ambition, describe the idea, and the hub writes a brief for your AI. You start with a simulated twin right away and refine it together.'))),
    h('section.card.scale', h('span.eyebrow', 'Step 1'), h('h2', { style: { margin: '6px 0 18px' } }, 'How big is the idea?'), range, ticks, detail),
    section(2, 'Describe it', null, h('div.col.gap-lg', field('Project name', name), field('Your vision', vision), h('div', h('h3', 'Creative sparks'), h('p.muted.small', { style: { margin: '2px 0 12px' } }, 'Tap anything that excites you. Each one is added to the brief as an idea to explore.'), sparks))),
    section(3, 'Site and system', 'Where it lives and what it runs on.', forms.site),
    section(4, 'Hardware and budget', 'Everything defaults to free, open tools and hardware.', forms.hardware),
    section(5, 'Twin and dashboard', 'How rich the interactive model and controls should be.', forms.twin),
    section(6, 'Principles', 'These go into the brief as requirements.', forms.principles),
    h('div.two.mt',
      h('section.card', h('div.row.between.wrap', h('div', h('span.eyebrow', 'Step 7'), h('h2', { style: { 'margin-top': '6px' } }, 'Brief for your AI')),
        h('div.row', resetBtn, h('button.btn.sm', { type: 'button', on: { click: () => copyText(brief.value, 'Brief copied') } }, icon('copy', 14), 'Copy'))),
        h('p.muted', { style: { margin: '4px 0 12px' } }, 'Written live from your choices. Edit it freely: this is what the AI agent reads.'), brief),
      h('section.card', h('span.eyebrow', 'Think it through'), h('h2', { style: { margin: '6px 0 12px' } }, 'Brainstorm with AI'), thinking)),
    h('div.row.between.wrap.mt-lg', err, h('div.row', h('a.btn.ghost', { href: '#/' }, 'Cancel'), create)));

  setTier(draft.tier);
  return {};
}
