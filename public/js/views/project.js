// SPDX-License-Identifier: AGPL-3.0-or-later
// One project: digital twin, live dashboard, build guide, hardware, Claude, settings.
import { h, clear, icon, field, toast, modal, confirmDialog, copyText, segmented, toggle, ago, fmtValue, money } from '../dom.js';
import { api, session } from '../api.js';
import { Twin3D } from '../twin3d.js';
import { Twin2D } from '../twin2d.js';
import { createWidget } from '../widgets.js';
import { settingsForm } from '../catalog.js';
import { stopButton } from '../automation/stop.js';

const TABS = [
  ['twin', 'cube', 'Twin'],
  ['dashboard', 'gauge', 'Dashboard'],
  ['plants', 'leaf', 'Plants'],
  ['automation', 'bolt', 'Automation'],
  ['guide', 'list', 'Build guide'],
  ['hardware', 'chip', 'Hardware'],
  ['claude', 'spark', 'Claude'],
  ['settings', 'cog', 'Settings'],
];
const KIND_LABEL = { plan: 'Plan', safety: 'Safety', parts: 'Parts', build: 'Build', wiring: 'Wiring', firmware: 'Firmware', connect: 'Connect', test: 'Test' };

export async function projectView(main, id, tab) {
  if (!TABS.some(([t]) => t === tab)) tab = 'twin';
  let project = (await api.get(`/api/projects/${id}`)).project;
  const values = {}, times = {};
  const merge = (obj) => { for (const [k, x] of Object.entries(obj)) { values[k] = x.v; times[k] = x.t; } };
  merge(project.values);
  let ctl = null;
  let lastData = Math.max(0, ...Object.values(times));

  const head = h('header.page-head'), tabsEl = h('nav.tabs', { 'aria-label': 'Project sections' }), body = h('div');
  main.append(head, tabsEl, body);

  const command = (key, value) => api.post(`/api/projects/${id}/commands`, { channel: key, value });
  const reload = async () => {
    const before = project.sim;
    project = (await api.get(`/api/projects/${id}`)).project;
    if (project.sim !== before) {
      // Simulated values must not stay on screen as live readings, or the other way round.
      for (const k of Object.keys(values)) { delete values[k]; delete times[k]; }
      merge(project.values);
      lastData = Math.max(0, ...Object.values(times));
      drawTab();
    }
    drawHead();
  };
  const liveChip = h('span.chip');
  const estop = stopButton(id, () => ctl?.onAutomation?.());
  function drawLive() {
    const fresh = Date.now() - lastData < 15000;
    clear(liveChip).append(h('span.dot', { class: fresh ? 'pulse' : '' }), fresh ? 'Receiving data' : lastData ? `Last data ${ago(lastData)}` : 'No data yet');
    liveChip.className = `chip ${fresh ? 'ok' : 'warn'}`;
  }
  function drawHead() {
    const by = project.designedBy === 'starter' ? 'Starter concept' : project.designedBy?.startsWith('ai:') ? `Designed with ${project.designedBy.slice(3)}` : 'Edited by you';
    clear(head).append(
      h('div', h('a.eyebrow', { href: '#/' }, '← Overview'), h('h1', { style: { 'margin-top': '6px' } }, project.name),
        project.description ? h('p', project.description) : null),
      h('div.row.wrap', h('span.chip', `Scale ${project.tier} · ${project.tierName}`),
        project.sim ? h('span.chip.aqua', h('span.dot'), 'Simulation') : h('span.chip.ok', h('span.dot'), `Live hardware · ${project.nodesOnline}/${project.nodes} online`),
        h('span.chip', by), liveChip, estop.el));
    clear(tabsEl).append(...TABS.map(([t, ic, label]) => h('a', { href: `#/p/${id}/${t}`, class: t === tab ? 'active' : '' }, icon(ic, 16), label)));
    drawLive();
  }
  function drawTab() {
    ctl?.destroy?.();
    clear(body);
    ctl = VIEWS[tab]();
  }

  /* ================= Twin ================= */
  /** Coarse bounding box of a scene (0.25 m steps), used to tell a tweak from a new layout. */
  function extentKey(scene) {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const o of scene?.objects || []) {
      const half = Math.max(o.size[0], o.size[2]) / 2;
      const a = [o.position[0] - half, o.position[1], o.position[2] - half], b = [o.position[0] + half, o.position[1] + o.size[1], o.position[2] + half];
      for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], a[i]); hi[i] = Math.max(hi[i], b[i]); }
    }
    return [...lo, ...hi].map((n) => Math.round(n * 4)).join();
  }
  function twinTab() {
    const host = h('div.twin');
    const selCard = h('section.card.tight'), liveCard = h('section.card.tight');
    let twin = null, mode = null, labels = true, selected = null, selWidgets = [], lastExtent = '';
    const webgl = Twin3D.supported();

    function mount(next) {
      if (mode && (mode === '3d') === (next === '3d')) {
        mode = next;
        if (next !== '3d') twin.setPlane(next);
        return;
      }
      twin?.destroy();
      mode = next;
      twin = next === '3d' ? new Twin3D(host, { onSelect: select }) : new Twin2D(host, { onSelect: select });
      if (next !== '3d') twin.plane = next;
      twin.setScene(project.scene, project.channelDefs);
      lastExtent = extentKey(project.scene);
      twin.setValues(values, Date.now() - lastData < 15000);
      twin.setLabels(labels);
      twin.select(selected);
    }

    function select(oid) {
      selected = oid;
      const o = project.scene.objects.find((x) => x.id === oid);
      selWidgets = [];
      clear(selCard);
      if (!o) {
        selCard.append(h('span.eyebrow', project.scene.title || 'Digital twin'),
          h('p.muted.mt', { style: { 'margin-top': '8px' } }, 'Select any part of the model to see what it is and control it.'),
          project.scene.notes ? h('p.small.faint.mt', { style: { 'margin-top': '8px' } }, project.scene.notes) : null);
        return;
      }
      const keys = [...new Set(Object.values(o.bind || {}))];
      const chans = keys.map((k) => project.channelDefs.find((c) => c.key === k)).filter(Boolean);
      selWidgets = chans.map((c) => createWidget(c, command));
      selWidgets.forEach((w) => values[w.key] !== undefined && w.update(values[w.key], times[w.key]));
      selCard.append(
        h('div.row.between', h('span.eyebrow', o.type.replace('_', ' ')), h('button.btn.sm.ghost', { type: 'button', 'aria-label': 'Clear selection', on: { click: () => { twin.select(null); select(null); } } }, icon('x', 14))),
        h('h2', { style: { 'margin-top': '6px' } }, o.label || o.id),
        o.info ? h('p.muted.mt', { style: { 'margin-top': '6px' } }, o.info) : null,
        h('dl.kv.mt', h('dt', 'Size (W × H × D)'), h('dd', o.size.map((n) => `${+n.toFixed(2)}`).join(' × ') + ' m'), h('dt', 'Position'), h('dd', o.position.map((n) => `${+n.toFixed(2)}`).join(', '))),
        chans.length ? h('div.col.mt', selWidgets.map((w) => w.el)) : h('p.small.faint.mt', 'Not bound to a live channel.'));
    }

    const liveRows = new Map();
    function drawLiveCard() {
      liveRows.clear();
      clear(liveCard).append(h('div.row.between', h('span.eyebrow', 'Live values'), h('a.small', { href: `#/p/${id}/dashboard` }, 'Dashboard →')),
        h('dl.kv.mt', project.channelDefs.slice(0, 10).flatMap((c) => {
          const dd = h('dd', values[c.key] === undefined ? '–' : `${fmtValue(c, values[c.key])} ${c.unit}`);
          liveRows.set(c.key, [c, dd]);
          return [h('dt', c.label), dd];
        })));
    }

    const start = project.scene.view === '2d' || !webgl ? 'front' : '3d';
    const modes = segmented([...(webgl ? [['3d', '3D']] : []), ['front', 'Front'], ['top', 'Top']], start, mount);
    host.append(
      h('div.twin-tools', modes,
        h('button.btn.sm', { type: 'button', on: { click: () => { labels = !labels; twin.setLabels(labels); } } }, icon('eye', 14), 'Labels'),
        h('button.btn.sm', { type: 'button', on: { click: () => twin.resetView() } }, icon('refresh', 14), 'Reset view')),
      h('div.twin-help', webgl ? 'Drag to orbit · Shift-drag to pan · Scroll to zoom · Click a part' : 'WebGL is unavailable here, showing the 2D schematic · Drag to pan · Scroll to zoom'));
    body.append(h('div.two', host, h('aside.col', selCard, liveCard)));
    mount(start);
    select(null);
    drawLiveCard();

    return {
      onValues(v, t) {
        twin.setValues(values, true);
        for (const w of selWidgets) if (v[w.key] !== undefined) w.update(v[w.key], t);
        for (const [k, [c, dd]] of liveRows) if (v[k] !== undefined) dd.textContent = `${fmtValue(c, v[k])} ${c.unit}`;
      },
      onDesign(changed) {
        if (!changed) return;
        // Keep the owner's camera for tweaks; re-frame when the design's overall footprint changed.
        const extent = extentKey(project.scene);
        twin.setScene(project.scene, project.channelDefs, extent === lastExtent);
        lastExtent = extent;
        twin.setValues(values, true);
        select(project.scene.objects.some((o) => o.id === selected) ? selected : null);
        drawLiveCard();
        toast('The twin was updated', 'ok');
      },
      destroy: () => twin?.destroy(),
    };
  }

  /* ================= Dashboard ================= */
  function dashboardTab() {
    const widgets = new Map();
    const groups = new Map();
    for (const c of project.channelDefs) (groups.get(c.group) || groups.set(c.group, []).get(c.group)).push(c);
    if (!project.channelDefs.length) body.append(h('div.card', h('p.muted', 'No channels yet. Ask Claude to define them, or import a design on the Claude tab.')));
    if (!project.sim && !project.nodesOnline) {
      body.append(h('div.notice.warn', icon('alert'), h('div', h('b', 'No live data. '), 'This project is set to live hardware but no node is online. ', h('a', { href: `#/p/${id}/hardware` }, 'Connect a node or switch to simulation →'))));
    }
    for (const [group, chans] of groups) {
      const grid = h('div.widgets');
      for (const c of chans) {
        const w = createWidget(c, command);
        widgets.set(c.key, w);
        if (values[c.key] !== undefined) w.update(values[c.key], times[c.key]);
        grid.append(w.el);
      }
      body.append(h('h2.mt-lg', group), h('div.mt', grid));
    }
    let alive = true;
    (async () => {
      for (const c of project.channelDefs) {
        if (!alive) return;
        if (c.type !== 'number' || c.kind !== 'sensor') continue;
        try {
          const r = await api.get(`/api/projects/${id}/history?channel=${encodeURIComponent(c.key)}&minutes=30`);
          widgets.get(c.key)?.history(r.points);
        } catch {
          /* history is a nicety */
        }
      }
    })();
    const timer = setInterval(() => widgets.forEach((w) => w.tick(Date.now())), 5000);
    return {
      onValues(v, t) {
        for (const [k, val] of Object.entries(v)) widgets.get(k)?.update(val, t);
      },
      onCommand(c) {
        const text = { sent: 'Delivered to the controller…', acked: 'Applied', expired: 'Not delivered: cancelled, or the controller did not check in within 30 s', superseded: '' }[c.status];
        if (text !== undefined) widgets.get(c.channel)?.note(c.by && c.by !== 'owner' && c.status === 'acked' ? `Applied by ${c.by.replace(/^ai:/, '')}` : text);
      },
      destroy() {
        alive = false;
        clearInterval(timer);
      },
    };
  }

  /* ================= Plants (loaded when first opened) ================= */
  function plantsTab() {
    let inner = null, gone = false;
    import('./plants.js').then((m) => (gone ? null : m.plantsTab(body, () => project, values, times)))
      .then((c) => { inner = c; if (gone) c?.destroy?.(); })
      .catch((e) => toast(e.message, 'bad'));
    return { onValues: () => inner?.onValues?.(), destroy() { gone = true; inner?.destroy?.(); } };
  }

  /* ================= Automation (loaded when first opened) ================= */
  function automationTab() {
    let inner = null, gone = false;
    import('./automation.js').then((m) => (gone ? null : m.automationTab(body, () => project, values, estop.refresh)))
      .then((c) => { inner = c; if (gone) c?.destroy?.(); })
      .catch((e) => toast(e.message, 'bad'));
    return { onValues: () => inner?.onValues(), onAutomation: () => inner?.refresh(), onDesign: () => inner?.refresh(), destroy() { gone = true; inner?.destroy(); } };
  }

  /* ================= Build guide ================= */
  function guideTab() {
    const g = project.guide;
    const bar = h('i'), count = h('span.num');
    const refresh = () => {
      const done = g.steps.filter((x) => x.done).length;
      bar.style.setProperty('width', `${g.steps.length ? (done / g.steps.length) * 100 : 0}%`);
      count.textContent = `${done} / ${g.steps.length}`;
    };
    body.append(h('section.card', h('div.row.between.wrap', h('div', h('span.eyebrow', 'Build guide'), h('h2', { style: { 'margin-top': '6px' } }, g.title)), h('div.row', h('span.muted.small', 'Steps done'), count)),
      g.summary ? h('p.muted.mt', g.summary) : null, h('div.progress.mt', bar)));
    g.steps.forEach((st, i) => {
      const row = h('article.card.step.mt', { class: st.done ? 'done' : '' });
      const tick = h('button.tick', { type: 'button', role: 'checkbox', 'aria-checked': String(st.done), 'aria-label': `Mark step ${i + 1} done`, on: { click: async () => {
        try {
          const r = await api.post(`/api/projects/${id}/steps/${st.id}`, { done: !st.done });
          st.done = r.done;
          row.classList.toggle('done', st.done);
          tick.setAttribute('aria-checked', String(st.done));
          refresh();
        } catch (e) {
          toast(e.message, 'bad');
        }
      } } }, icon('check', 16));
      const total = (st.parts || []).reduce((n, p) => n + (p.approxCost || 0), 0);
      row.append(tick, h('div',
        h('div.row.wrap', h('span.eyebrow', `Step ${i + 1}`), h('span.chip', { class: st.kind === 'safety' ? 'warn' : '' }, KIND_LABEL[st.kind] || st.kind)),
        h('h3', { style: { 'margin-top': '6px' } }, st.title),
        st.body ? h('p.body.pre', st.body) : null,
        st.warning ? h('div.notice.warn.mt', icon('alert'), h('span', st.warning)) : null,
        st.parts?.length ? h('div.table-wrap.mt', h('table.table', h('thead', h('tr', h('th', 'Part'), h('th', 'Qty'), h('th', 'Approx. cost'))),
          h('tbody', st.parts.map((p) => h('tr', h('td', p.name, p.note ? h('div.small.faint', p.note) : null), h('td.num', p.qty), h('td.num', p.approxCost !== undefined ? money(p.approxCost, project.settings.currency) : '–'))),
            total ? h('tr', h('td', h('b', 'Estimated total')), h('td'), h('td.num', h('b', money(total, project.settings.currency)))) : null))) : null));
      body.append(row);
    });
    if (!g.steps.length) body.append(h('div.card.mt', h('p.muted', 'No steps yet. Ask Claude to write the build guide for this project.')));
    refresh();
    return { onDesign: drawTab };
  }

  /* ================= Hardware ================= */
  function hardwareTab() {
    const setSource = async (v) => {
      try {
        await api.patch(`/api/projects/${id}`, { sim: v === 'sim' });
        toast(v === 'sim' ? 'Running on the built-in simulation' : 'Listening for live hardware', 'ok');
      } catch (e) {
        toast(e.message, 'bad');
      }
      window.dispatchEvent(new Event('eg:projects-changed'));
    };
    const addNode = () => {
      const name = h('input.input', { maxlength: 60, placeholder: 'e.g. Rack controller (ESP32)' });
      modal({ title: 'Add a hardware node', body: field('Name', name, 'One node per controller board.'), actions: [{ label: 'Cancel' }, { label: 'Create key', kind: 'primary', run: async (close) => {
        try {
          const r = await api.post(`/api/projects/${id}/nodes`, { name: name.value });
          close();
          const env = `EG_URL=${session.state.origin}\nEG_NODE_ID=${r.node.id}\nEG_NODE_KEY=${r.key}\n`;
          modal({ title: 'Node key (shown once)', wide: true, body: h('div.col.gap-lg',
            h('div.notice.warn', icon('key'), h('span', 'Copy this now and put it only on the controller. The hub keeps it encrypted and will not show it again. Never paste it into a chat.')),
            h('div', h('span.eyebrow', 'Save as node.env next to eg_node.py (chmod 600)'), h('pre.codeblock.mt', env)),
            h('button.btn', { type: 'button', on: { click: () => copyText(env, 'Node settings copied') } }, icon('copy', 15), 'Copy settings'),
            h('div', h('span.eyebrow', 'Then, on the controller'), h('pre.codeblock.mt', 'python3 eg_node.py --env node.env --demo   # test the link with simulated readings\npython3 eg_node.py --env node.env          # real sensors: fill in read_sensors()'))),
            actions: [{ label: 'I saved it', kind: 'primary' }] });
          await reload();
          drawTab();
        } catch (e) {
          toast(e.message, 'bad');
        }
      } }] });
    };
    const removeNode = async (n) => {
      if (!(await confirmDialog('Remove this node?', `"${n.name}" will no longer be able to send data or receive commands.`, 'Remove'))) return;
      try {
        await api.del(`/api/nodes/${n.id}`);
        await reload();
        drawTab();
      } catch (e) {
        toast(e.message, 'bad');
      }
    };
    body.append(
      h('div.split',
        h('section.card', h('span.eyebrow', 'Data source'), h('h2', { style: { margin: '6px 0 10px' } }, 'Simulation or live hardware'),
          segmented([['sim', 'Simulation'], ['live', 'Live hardware']], project.sim ? 'sim' : 'live', setSource),
          h('p.muted.mt', project.sim
            ? 'The hub is running the simulation models defined for each channel, so the twin and dashboard behave like the real system before you build it. Commands act on the simulation.'
            : 'The dashboard shows what your controllers report, and commands are queued for them. Simulation is off, so nothing here is made up.'),
          h('p.hint.mt', 'The two never mix: while simulating, readings from nodes are ignored and no commands are sent to hardware.')),
        h('section.card', h('span.eyebrow', 'How nodes connect'), h('h2', { style: { margin: '6px 0 10px' } }, 'Outbound only, signed both ways'),
          h('ul.muted', { style: { margin: 0, 'padding-left': '18px' } },
            h('li', 'Your controller calls the hub over HTTPS every few seconds. Nothing listens on your farm network, so there are no ports to open.'),
            h('li', 'Every request is signed with the node key (HMAC-SHA256) with a timestamp and nonce, so it cannot be forged or replayed.'),
            h('li', 'Commands ride back in the signed reply, are limited to each channel’s range, and expire after 30 seconds if not delivered.'),
            h('li', h('span', 'Reference client: '), h('code', 'hardware/eg_node.py'), h('span', ' (Python standard library only). Protocol: '), h('code', 'hardware/README.md'), '.')))),
      h('section.card.mt',
        h('div.row.between', h('div', h('span.eyebrow', 'Nodes'), h('h2', { style: { 'margin-top': '6px' } }, 'Controllers in this project')), h('button.btn.primary', { type: 'button', on: { click: addNode } }, icon('plus', 16), 'Add node')),
        project.nodeList.length
          ? h('div.table-wrap.mt', h('table.table', h('thead', h('tr', h('th', 'Name'), h('th', 'Status'), h('th', 'Last seen'), h('th', 'Reports'), h('th'))),
            h('tbody', project.nodeList.map((n) => h('tr', h('td', n.name, h('div.small.faint.mono', n.id)),
              h('td', n.online ? h('span.chip.ok', h('span.dot.pulse'), 'Online') : h('span.chip', h('span.dot'), 'Offline')),
              h('td', ago(n.lastSeen)), h('td.small', n.channels.length ? n.channels.join(', ') : '–'),
              h('td', h('button.btn.sm.danger', { type: 'button', on: { click: () => removeNode(n) } }, icon('trash', 14), 'Remove')))))))
          : h('p.muted.mt', 'No nodes yet. Add one when your controller is ready; until then the simulation keeps the twin alive.')));
    return { onDesign: drawTab, onNodes: drawTab };
  }

  /* ================= Claude ================= */
  function claudeTab() {
    const brief = h('textarea.input.mono', { rows: 18, spellcheck: 'false', maxlength: 12000, value: project.brief });
    const prompt = `Use the Enriched Gravity connector. Open my project "${project.name}" (id ${project.id}), read the design guide and my brief, then ask me your questions before you design anything.`;
    const importBox = h('textarea.input.mono', { rows: 10, spellcheck: 'false', placeholder: '{ "channels": [...], "scene": {...}, "guide": {...} }' });
    const importErr = h('p.error', { role: 'alert' });
    const exportJson = () => JSON.stringify({ channels: project.channelDefs, scene: project.scene, guide: project.guide }, null, 2);
    body.append(h('div.split',
      h('section.card', h('div.row.between.wrap', h('div', h('span.eyebrow', 'Brief'), h('h2', { style: { 'margin-top': '6px' } }, 'What Claude reads first')),
        h('div.row', h('button.btn.sm', { type: 'button', on: { click: () => copyText(brief.value, 'Brief copied') } }, icon('copy', 14), 'Copy'),
          h('button.btn.sm.primary', { type: 'button', on: { click: async () => { try { await api.patch(`/api/projects/${id}`, { brief: brief.value }); toast('Brief saved', 'ok'); } catch (e) { toast(e.message, 'bad'); } } } }, 'Save'))),
        h('div.mt', brief)),
      h('div.col.gap-lg',
        h('section.card', h('span.eyebrow', 'With the connector'), h('h2', { style: { margin: '6px 0 10px' } }, 'Design it with Claude'),
          h('ol.muted', { style: { margin: 0, 'padding-left': '18px' } },
            h('li', h('a', { href: '#/ai' }, 'Connect Claude'), ' to this hub (once).'),
            h('li', 'Start a conversation with the prompt below.'),
            h('li', 'Watch the Twin tab: the model, dashboard and build guide update here as Claude works.')),
          h('pre.codeblock.mt', prompt),
          h('button.btn.sm.mt', { type: 'button', on: { click: () => copyText(prompt, 'Prompt copied') } }, icon('copy', 14), 'Copy prompt'),
          h('p.hint.mt', 'Claude can only send validated design data (shapes, channels, steps). It cannot run code here, and it cannot control hardware unless you allow that in Settings.')),
        h('section.card', h('span.eyebrow', 'Without the connector'), h('h2', { style: { margin: '6px 0 10px' } }, 'Import or export a design'),
          h('p.muted', 'Paste JSON that Claude wrote in a normal chat. It passes the same checks as the connector before anything changes.'),
          h('div.mt', importBox), importErr,
          h('div.row.wrap', h('button.btn.primary', { type: 'button', on: { click: async () => {
            importErr.textContent = '';
            let data;
            try {
              data = JSON.parse(importBox.value);
            } catch {
              importErr.textContent = 'That is not valid JSON.';
              return;
            }
            try {
              const r = await api.put(`/api/projects/${id}/design`, { scene: data.scene, channels: data.channels, guide: data.guide });
              importBox.value = '';
              toast(`Updated: ${r.updated.join(', ')}`, 'ok');
              r.warnings.forEach((w) => toast(w, 'bad'));
            } catch (e) {
              importErr.textContent = e.message;
            }
          } } }, 'Validate and apply'),
          h('button.btn', { type: 'button', on: { click: () => copyText(exportJson(), 'Design JSON copied') } }, icon('copy', 15), 'Copy current design'))))));
    return {};
  }

  /* ================= Settings ================= */
  function settingsTab() {
    const draft = structuredClone(project.settings);
    const forms = settingsForm(draft);
    const name = h('input.input', { maxlength: 80, value: project.name });
    const desc = h('textarea.input', { rows: 3, maxlength: 600, value: project.description });
    const save = async () => {
      try {
        await api.patch(`/api/projects/${id}`, { name: name.value, description: desc.value, settings: draft });
        window.dispatchEvent(new Event('eg:projects-changed'));
        toast('Settings saved', 'ok');
      } catch (e) {
        toast(e.message, 'bad');
      }
    };
    const aiSwitch = toggle(project.aiControl, async (on, btn) => {
      try {
        let revision;
        if (on) {
          // Switching this on accepts the current limits, and an agent may have designed them: show them first.
          const { project: fresh } = await api.get(`/api/projects/${id}`);
          revision = fresh.revision;
          const limits = fresh.channelDefs.filter((c) => c.kind === 'actuator').map((c) => `${c.label} (${c.key}): ${c.type === 'boolean' ? 'on/off' : `${c.min} to ${c.max} ${c.unit}`.trim()}`);
          const text = `Agents with the control permission will be able to set: ${limits.join('; ') || 'no outputs yet'}. They cannot change these limits, or add or remove outputs, while AI control is on.`;
          if (!(await confirmDialog('Let AI agents send commands?', text, 'Turn on'))) return;
        }
        await api.patch(`/api/projects/${id}`, { aiControl: on, revision });
        btn.setAttribute('aria-checked', String(on));
        toast(on ? 'AI control enabled for this project' : 'AI control disabled', on ? 'bad' : 'ok');
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    }, 'Allow AI control');
    const remove = async () => {
      if (!(await confirmDialog(`Delete "${project.name}"?`, 'This removes the project, its history and its node keys. It cannot be undone.', 'Delete project'))) return;
      try {
        await api.del(`/api/projects/${id}`);
        window.dispatchEvent(new Event('eg:projects-changed'));
        location.hash = '#/';
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    };
    const card = (title, ...kids) => h('section.card.mt', h('h2', { style: { 'margin-bottom': '14px' } }, title), ...kids);
    body.append(
      h('section.card', h('h2', { style: { 'margin-bottom': '14px' } }, 'Project'), h('div.col.gap-lg', field('Name', name), field('Description', desc))),
      card('Site and system', forms.site), card('Hardware and budget', forms.hardware), card('Twin and dashboard', forms.twin), card('Principles', forms.principles),
      h('div.row.mt', h('button.btn.primary', { type: 'button', on: { click: save } }, 'Save settings')),
      h('section.card.mt-lg', h('div.row.between.top', h('div.grow', h('h2', 'Let AI agents send commands'),
        h('p.muted.mt', { style: { 'margin-top': '6px' } }, 'Off by default. When on, a connection that also holds the “control” permission can set this project’s actuators within their limits. Every command is recorded in the audit log. Turning this on asks for your authenticator code.')), aiSwitch)),
      h('section.card.mt', { style: { 'border-color': 'rgba(255,107,107,0.3)' } }, h('div.row.between.wrap', h('div', h('h2', 'Delete project'), h('p.muted', { style: { 'margin-top': '6px' } }, 'Removes the twin, history and node keys from this hub.')),
        h('button.btn.danger', { type: 'button', on: { click: remove } }, icon('trash', 15), 'Delete'))));
    return {};
  }

  const VIEWS = { twin: twinTab, dashboard: dashboardTab, plants: plantsTab, automation: automationTab, guide: guideTab, hardware: hardwareTab, claude: claudeTab, settings: settingsTab };
  drawHead();
  drawTab();

  /* ----- live stream ----- */
  const es = new EventSource(`/api/projects/${id}/stream`);
  const on = (ev, fn) => es.addEventListener(ev, (e) => { try { fn(JSON.parse(e.data)); } catch (err) { console.error(err); } });
  on('hello', (d) => {
    estop.refresh(); // it may have been pressed while this page was disconnected
    if (d.sim !== project.sim) return reload(); // switched while this page was disconnected
    merge(d.values); lastData = Math.max(lastData, ...Object.values(times));
    drawLive();
  });
  on('telemetry', ({ t, v }) => {
    for (const k of Object.keys(v)) { values[k] = v[k]; times[k] = t; }
    lastData = t;
    ctl?.onValues?.(v, t);
  });
  on('design', async () => { const before = project.revision; await reload(); ctl?.onDesign?.(project.revision !== before); });
  on('nodes', async () => { await reload(); ctl?.onNodes?.(); });
  on('command', (c) => ctl?.onCommand?.(c));
  on('automation', (d) => { estop.set(d.stop); ctl?.onAutomation?.(); });
  const liveTimer = setInterval(drawLive, 4000);

  return {
    destroy() {
      es.close();
      clearInterval(liveTimer);
      ctl?.destroy?.();
    },
  };
}
