// SPDX-License-Identifier: AGPL-3.0-or-later
// The two things an owner can ask the Nutrient Dosing Machine for, on its control screen: another EC goal
// for a zone, and a batch for a zone whose tank it cannot see. The machine may refuse; the hub says why.
import { h, clear, field, icon, modal, toast } from './dom.js';
import { api } from './api.js';

const SAID = {
  waiting: ['Asked. The machine has not begun yet.', 'hot'], done: ['Done: the machine shows it.', 'ok'],
  refused: ['The machine refused.', 'warn'], 'not seen': ['Asked, but the machine has not shown it. Look at the machine: it may still come.', 'warn'],
};

const said = (last) => (last.status === 'done' && last.what === 'send' ? ['The machine has begun with it.', 'ok'] : SAID[last.status]);

export function machineRequests(id, getProject) {
  const path = `/api/projects/${id}/machine`, zones = new Map(), status = h('div', { role: 'status' });
  let m = null, asked = 0, shown = 0; // which question the answer on the page belongs to
  const nameOf = (z) => `zone ${z.zone}${z.name ? `, ${z.name}` : ''}`;

  function draw() {
    const on = getProject().sim ? m : null, last = on?.last;
    clear(status);
    if (m && !m.linked) status.append(h('p.small.faint', 'Requests to the machine work in Simulation only, for now.'));
    if (last) {
      const [text, kind] = said(last);
      status.append(h('p.small', h('span.chip', { class: kind }, last.what === 'send' ? `Batch for zone ${last.zone}` : `EC goal ${last.value.toFixed(2)} for zone ${last.zone}`), ' ', text));
    }
    // What holds back every request is said once, not at every zone.
    const common = on?.linked && on.zones.filter((z) => z.on).every((z, _, all) => z.goalRefused === all[0].goalRefused) ? on.zones.find((z) => z.on)?.goalRefused : null;
    if (common) status.append(h('p.small.faint', `No requests now: ${common}`));
    for (const [n, el] of zones) {
      clear(el);
      const z = on?.linked && on.zones[n - 1];
      if (!z?.on) continue;
      const button = (label, refused, run) => h('button.btn.sm', { type: 'button', disabled: !!refused, title: refused || '', on: { click: run } }, label);
      const why = [z.goalRefused, z.kit ? null : z.sendRefused].find((x) => x && x !== common);
      if (!common) el.append(h('div.row.wrap', button('Change goal', z.goalRefused, () => changeGoal(z)), z.kit ? null : button('Send a batch', z.sendRefused, () => sendBatch(z))));
      const says = why || (z.kit ? '' : 'No sensor in this tank.');
      if (says) el.append(h('span.small.faint', says)); // gray buttons would add nothing to what is said at the top
    }
  }
  /** An answer that was overtaken by a newer one is not shown. */
  function show(mine, next) {
    if (mine < shown) return;
    shown = mine;
    if (JSON.stringify(next) === JSON.stringify(m)) return;
    m = next;
    draw();
  }
  async function refresh() {
    const mine = ++asked, next = await api.get(path, { background: true }).catch(() => null);
    if (next) show(mine, next);
  }
  const ask = async (wish, close) => {
    const mine = ++asked, answer = await api.post(`${path}/request`, wish);
    close(true);
    show(mine, answer);
    toast(said(answer.last)[0], answer.last.status === 'refused' ? 'bad' : 'ok');
  };

  function changeGoal(z) {
    const input = h('input.input', { type: 'number', min: 0.5, max: z.most, step: 0.01, value: z.strength });
    modal({
      title: `EC goal for ${nameOf(z)}`,
      body: h('div', h('p.muted', 'The machine counts this on top of the EC of your source water: with water of 0.4 and a target of 1.8, enter 1.4.'),
        field('Goal above source, mS/cm', input, `From 0.5 to ${z.most}. The machine checks it again.`)),
      actions: [{ label: 'Cancel' }, { label: 'Ask the machine', kind: 'primary', run: (close) => {
        const value = Math.round(Number(input.value) * 100) / 100;
        if (!input.value || !(value >= 0.5 && value <= z.most)) return toast(`Enter a number from 0.5 to ${z.most}.`, 'bad');
        return ask({ what: 'strength', zone: z.zone, value }, close).catch((e) => toast(e.message, 'bad'));
      } }],
    });
  }
  function sendBatch(z) {
    const room = h('input', { type: 'checkbox' });
    modal({
      title: `Send a batch to ${nameOf(z)}`,
      body: h('div', h('p.muted', 'The machine cannot see how full this tank is, and it sends up to 24 litres. It also does so by itself, every 12 hours at the earliest. A request cannot be taken back.'),
        h('label.check', room, h('span', 'I looked at the tank just now, and a whole batch fits.')),
        h('p.small.faint', icon('alert', 14), ' This app cannot stop the machine. Use its red button.')),
      actions: [{ label: 'Cancel' }, { label: 'Ask the machine', kind: 'primary', run: (close) => {
        if (!room.checked) return toast('Look at the tank first, then tick the box.', 'bad');
        return ask({ what: 'send', zone: z.zone, hasRoom: true }, close).catch((e) => toast(e.message, 'bad'));
      } }],
    });
  }
  refresh();
  return { status, refresh, hasNoKit: (n) => m?.zones?.[n - 1]?.kit === false, zone: (n) => zones.get(n) || (zones.set(n, h('div.zone-ask')), zones.get(n)) };
}
