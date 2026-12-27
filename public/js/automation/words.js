// SPDX-License-Identifier: AGPL-3.0-or-later
// Schedules, rules and limits in plain words.
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const dayNames = DAYS;

/** A number sensor that stands for a state shows the name of it. */
export const amount = (c, v) => (c.type !== 'boolean' && c.labels?.[v] ? `“${c.labels[v]}”` : c.type === 'boolean' ? (v ? 'on' : 'off') : `${Number(v.toFixed(c.precision ?? 1))}${c.unit ? ` ${c.unit}` : ''}`);
/** A value that somebody has set, with all its decimals, however few the sensor is shown with. */
export const exact = (c, v) => amount({ ...c, precision: 4 }, v);
/** The state of an on/off sensor in a sentence, by the name the owner gave it. */
export const stateIs = (s, on) => (s.labels?.[on ? 1 : 0] ? `“${s.labels[on ? 1 : 0]}”` : on ? 'on' : 'off');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Schedules follow the clock of the project, which may not be the clock of this device. Returns
 * { name, text(t), long(t) }: the project's times in words, and the name of its zone if the two clocks differ around `times`.
 */
export function projectClock(timeZone, times = [Date.now()]) {
  const make = (kind, zone) => new Intl.DateTimeFormat(undefined, { ...kind, timeZone: zone });
  const short = { weekday: 'short', hour: 'numeric', minute: '2-digit' }, whole = { dateStyle: 'medium', timeStyle: 'short' };
  const here = make(whole), there = make(whole, timeZone), brief = make(short, timeZone);
  return { name: times.some((t) => here.format(t) !== there.format(t)) ? timeZone.replaceAll('_', ' ') : '', text: (t) => brief.format(t), long: (t) => there.format(t) };
}

/** 5400 → "1 h 30 min" */
export function duration(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return plural(s, 'second');
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rest = s % 60;
  return [h && `${h} h`, m && `${m} min`, rest && `${rest} s`].filter(Boolean).join(' ');
}
/** Time left on a timer: 24:09 or 1:05:00 */
export function countdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000)), two = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

function days(list) {
  if (list.length === 7) return 'Every day';
  if (list.join() === '1,2,3,4,5') return 'Monday to Friday';
  if (list.join() === '6,7') return 'Weekends';
  return list.map((d) => DAYS[d - 1]).join(', ');
}

const wall = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
/** "22:00", as it is stored, the way the field for a time shows it here: 22:00 or 10:00 PM */
const atTime = (hhmm) => wall.format(Date.parse(`2000-01-01T${hhmm}Z`));

/** When a program runs, as a sentence. `channel` finds a channel by key, `batches` lists the batches. */
export function describe(p, channel, batches = []) {
  const out = channel(p.output);
  const does = out ? `${out.label} ${out.type === 'boolean' ? amount(out, p.value) : `at ${exact(out, p.value)}`}` : `"${p.output}" (removed)`;
  if (p.type === 'schedule') {
    const when = p.from === p.to ? (p.from === '00:00' ? 'all day' : `from ${atTime(p.from)} for 24 hours`) : `${atTime(p.from)} to ${atTime(p.to)}`;
    return `${does}. ${days(p.days)}, ${when}${p.everySec ? `, ${duration(p.forSec)} every ${duration(p.everySec)}` : ''}.`;
  }
  const s = channel(p.sensor);
  if (!s) return `${does}, but the sensor "${p.sensor}" was removed.`;
  const fits = s.type === 'boolean' ? ['on', 'off'].includes(p.when) : p.target || (Number.isFinite(p.start) && Number.isFinite(p.stop));
  if (!fits) return `${does}, but ${s.label} is another kind of sensor now.`; // changed by a new design
  if (s.type === 'boolean') return `${does} while ${s.label} is ${stateIs(s, p.when === 'on')}.`;
  if (p.target) {
    const b = batches.find((x) => x.id === p.target.batch);
    return `${does} when ${s.label} reaches the ${p.when === 'above' ? 'top' : 'bottom'} of the target range of ${b ? b.name : p.target.batch === 'b_none' ? 'a batch that you still have to choose' : 'a batch that is gone'}, until it is ${exact({ ...s, labels: null }, p.target.band)} ${p.when === 'above' ? 'below' : 'above'} that.`;
  }
  return p.when === 'above'
    ? `${does} when ${s.label} rises to ${exact(s, p.start)}, until it falls to ${exact(s, p.stop)}.`
    : `${does} when ${s.label} falls to ${exact(s, p.start)}, until it rises to ${exact(s, p.stop)}.`;
}

export function describeLock(x, channel) {
  const s = channel(x.sensor);
  if (!s) return `Blocked: the sensor "${x.sensor}" was removed`;
  if (x.block === 'on' || x.block === 'off') return `Not while ${s.label} is ${stateIs(s, x.block === 'on')}`;
  return `Not when ${s.label} is ${x.block === 'below' ? 'at or below' : 'at or above'} ${exact(s, x.at)}, until it is back ${x.block === 'below' ? 'up' : 'down'} to ${exact(s, x.clear)}`;
}

/** The limits of one output as short lines. */
export function describeLimits(L, c, channel) {
  if (!L) return [];
  return [
    L.maxOnSec && `At most ${duration(L.maxOnSec)} of running, then a break of ${duration(Math.max(L.restSec ?? 60, L.minOffSec ?? 0))}`,
    L.maxDailySec && `At most ${duration(L.maxDailySec)} a day`,
    L.minOnSec && `Runs for at least ${duration(L.minOnSec)}`,
    L.minOffSec && `Stays off for at least ${duration(L.minOffSec)}`,
    ...(L.interlocks || []).map((x) => describeLock(x, channel)),
    L.safe !== undefined && `Safe value: ${exact(c, L.safe)}`,
  ].filter(Boolean);
}
