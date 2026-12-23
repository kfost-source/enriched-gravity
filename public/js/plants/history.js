// SPDX-License-Identifier: AGPL-3.0-or-later
// Long-term history of the sensors, and downloads for a spreadsheet.
import { h, clear, field, icon, select } from '../dom.js';
import { createChart } from '../chart.js';

const tz = () => encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
export const exportUrl = (base, what, days = 30, batch = '') => `${base}/export?what=${what}&days=${days}&tz=${tz()}${batch && `&batch=${batch}`}`;

const PERIODS = [['7', '7 days'], ['30', '30 days'], ['90', '3 months'], ['365', '1 year']];
const FILES = { daily: 'Daily summary of every sensor', hourly: 'Hourly summary of every sensor', readings: 'Every single reading', log: 'Grow log' };

export function historyPage({ id, base, home, channels, units }) {
  let channel = (channels.find((c) => c.kind === 'sensor') ?? channels[0])?.key, chart = null, minutes = 30 * 1440;
  const plot = h('div.mt');
  function draw() {
    chart?.destroy();
    chart = createChart(id, channels.find((c) => c.key === channel), { summary: true, units, ranges: PERIODS.map(([days, name]) => [days * 1440, name]), start: minutes, onRange: (m) => { minutes = m; } });
    clear(plot).append(chart.el);
  }

  let what = 'daily', span = '30';
  const link = h('a.btn.primary', { download: '' }, icon('list', 16), 'Download CSV');
  const spanField = h('div', field('Period', select([...PERIODS, ['1825', 'Everything']], span, (v) => { span = v; aim(); })));
  const hint = h('p.small.muted');
  const aim = () => {
    link.href = exportUrl(base, what, span);
    spanField.classList.toggle('hidden', what === 'log');
    hint.textContent = { readings: 'Single readings are kept only as long as "Keep history for" in the project settings says. This file can be large.', log: 'Every entry of every batch, oldest first.' }[what] ?? 'Summaries are kept for five years, longer than single readings.';
  };
  aim();
  if (channels.length) draw();
  return {
    el: h('div', h('a.small', { href: home }, '← All plants'), h('h2.batch-name', { tabindex: -1, style: { 'margin-top': '8px' } }, 'History'),
      channels.length ? h('section.card.mt-lg', field('Sensor', select(channels.map((c) => [c.key, c.label]), channel, (v) => { channel = v; draw(); })), plot) : null,
      h('section.card.mt-lg', h('h2', 'Download for a spreadsheet'), h('div.form-grid.mt', field('What', select(Object.entries(FILES), what, (v) => { what = v; aim(); })), spanField), hint, h('div.mt', link))),
    destroy: () => chart?.destroy(),
  };
}
