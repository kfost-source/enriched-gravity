// SPDX-License-Identifier: AGPL-3.0-or-later
// Long-term history of the sensors, and downloads for a spreadsheet.
import { h, clear, field, icon, select, segmented } from '../dom.js';
import { api } from '../api.js';
import { trendChart } from './trend.js';
import { day } from './units.js';

const tz = () => encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
export const exportUrl = (base, what, days = 30, batch = '') => `${base}/export?what=${what}&days=${days}&tz=${tz()}${batch && `&batch=${batch}`}`;

const PERIODS = [['7', '7 days'], ['30', '30 days'], ['90', '3 months'], ['365', '1 year']];
const FILES = { daily: 'Daily summary of every sensor', hourly: 'Hourly summary of every sensor', readings: 'Every single reading', log: 'Grow log' };

export function historyPage({ base, home, channels }) {
  let channel = (channels.find((c) => c.kind === 'sensor') ?? channels[0])?.key, days = '30', chart = null, asked = 0;
  const plot = h('div.mt', { 'aria-live': 'polite' });

  async function load() {
    const mine = ++asked, c = channels.find((x) => x.key === channel);
    const by = Number(days) <= 7 ? 'hour' : 'day';
    let points;
    try {
      ({ points } = await api.get(`${base}/summary?channel=${encodeURIComponent(channel)}&days=${days}&by=${by}&tz=${tz()}`));
    } catch (e) {
      if (mine === asked) clear(plot).append(h('p.error', e.message));
      return;
    }
    if (mine !== asked) return;
    chart?.destroy();
    chart = null;
    if (!points.length) return clear(plot).append(h('p.muted', 'Nothing was recorded in this time.'));
    // An on/off channel is averaged into the share of time it was on.
    const onOff = c.type === 'boolean', unit = onOff ? '% of the time' : c.unit;
    const show = (v) => (onOff ? v * 100 : v);
    const format = (v) => [v.toLocaleString(undefined, { maximumFractionDigits: onOff ? 1 : 2 }), unit].filter(Boolean).join(' ');
    const when = (t) => (by === 'day' ? day(t) : new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
    const time = points.reduce((n, p) => n + p[4], 0); // each point counts for the time it covers
    const stats = [[onOff ? 'On' : 'Average', format(show(points.reduce((n, p) => n + p[1] * p[4], 0) / time))], ...(onOff ? [] : [['Lowest', format(Math.min(...points.map((p) => p[2])))], ['Highest', format(Math.max(...points.map((p) => p[3])))]])];
    if (points.length > 1) {
      chart = trendChart({
        title: onOff ? `${c.label}, share of each ${by} it was on` : `${c.label}, average per ${by}, with lowest and highest shaded`, points: points.map((p) => [p[0], show(p[1])]), range: null, format, when, tall: true,
        spread: onOff ? null : points.map((p) => [p[2], p[3]]), gap: by === 'day' ? 1.6 * 86_400_000 : 1.6 * 3_600_000, label: `${c.label}: ${stats.map((s) => s.join(' ')).join(', ')}. The same numbers are in the table below.`,
      });
    }
    clear(plot).append(
      h('dl.history-stats', stats.map(([k, v]) => h('div', h('dt', k), h('dd.num', v)))),
      chart?.el ?? '',
      h('details.mt', h('summary', 'Show as a table'), h('div.table-wrap.history-table', h('table.table',
        h('thead', h('tr', [by === 'day' ? 'Day' : 'Hour starting', ...(onOff ? ['On'] : ['Average', 'Lowest', 'Highest'])].map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', [...points].reverse().map((p) => h('tr', h('td', when(p[0])), (onOff ? [p[1]] : p.slice(1, 4)).map((v) => h('td.num', format(show(v)))))))))));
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
  load();
  return {
    el: h('div', h('a.small', { href: home }, '← All plants'), h('h2.batch-name', { tabindex: -1, style: { 'margin-top': '8px' } }, 'History'),
      channels.length ? h('section.card.mt-lg', h('div.row.wrap.top', h('div.grow', field('Sensor', select(channels.map((c) => [c.key, c.label]), channel, (v) => { channel = v; load(); }))), h('div.seg-wrap', segmented(PERIODS, days, (v) => { days = v; load(); }))), plot) : null,
      h('section.card.mt-lg', h('h2', 'Download for a spreadsheet'), h('div.form-grid.mt', field('What', select(Object.entries(FILES), what, (v) => { what = v; aim(); })), spanField), hint, h('div.mt', link))),
    destroy: () => { asked = -1; chart?.destroy(); },
  };
}
