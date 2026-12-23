// SPDX-License-Identifier: AGPL-3.0-or-later
// The Nutrient Dosing Machine (github.com/kfost-source/nutrient-dosing-machine, read at 3.11.0): what
// its state means, and the only two requests the app may pass on. See docs/machine.md.
// The machine decides and doses by itself. Nothing here can confirm an alarm or clear a lockout.

const ZONES = 8;
const MAX_AGE_MS = 10_000;
const RECIPE_ALARM = 'A recipe or limit has changed by itself';
const CRITICAL = 3;
const NO_KIT = 'Zone link lost'; // always there for a zone without a sensor kit, and holds nothing back
// The machine keeps a batch back, without a word, when it would pass the zone's daily amount by more than
// 6 L. Its smallest batch has 12 L, and the amount it reports is rounded. It makes a larger one smaller.
const ROOM_L = 7;
const BATCH = ['FILL', 'SRC_CHECK', 'TITRATE', 'ACID', 'AIR', 'DOSE_A', 'MIX_A', 'DOSE_B', 'MIX_B', 'DOSE_C', 'MIX_C', 'TRIM_EC', 'VERIFY', 'DELIVER'];
// Each request keeps the machine's screen unlocked for another 10 minutes. This much apart, requests
// alone can never keep it open.
const APART_MS = 610_000;
// Some messages, such as low stock, only come up when the machine has waited for a moment.
const QUIET_MS = 60_000;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => (typeof v === 'string' ? v.replace(/[^\x20-\x7e]/g, ' ').slice(0, max) : '');
const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The machine's state in the app's own words, or null if it is not one. Unknown fields are left out. */
export function readMachine(raw) {
  if (!isObject(raw) || typeof raw.state !== 'string' || !/^[A-Z_]{2,12}$/.test(raw.state) || !Array.isArray(raw.zones) || raw.zones.length !== ZONES || !raw.zones.every(isObject) || !Array.isArray(raw.alarms) || !raw.alarms.every(isObject)) return null;
  const zones = raw.zones.map((z, i) => ({
    zone: i + 1, on: z.on === 1, kit: z.link !== 0, blocked: z.blocked !== 0,
    strength: number(z.ec), most: number(z.max), tankEc: z.link === 1 ? number(z.now) : null, levelPct: z.link === 1 ? number(z.pct) : null, todayL: number(z.today), mostPerDayL: number(z.cap),
  }));
  return {
    state: raw.state, zone: Number.isInteger(raw.zone) && raw.zone >= 0 && raw.zone < ZONES ? raw.zone + 1 : null, zones,
    alarms: raw.alarms.slice(0, 60).map((a) => ({ level: [1, 2, 3].includes(a.level) ? a.level : CRITICAL, title: text(a.title, 80), cause: text(a.cause, 200), fix: text(a.fix, 200) })),
    ageMs: number(raw.age) === null ? null : raw.age * 1000, unlocked: raw.locked === false, simulated: raw.sim === true, calibratedDaysAgo: number(raw.caldays), testedDaysAgo: number(raw.safedays),
  };
}

/** What the machine calls strength: the EC on top of the source water, in mS/cm with two decimals. */
export function strengthFor(targetEc, sourceEc) {
  return Math.round((targetEc - sourceEc) * 100) / 100;
}

/**
 * The line to send for something the owner asked for, or why not.
 * @param wish { what: 'strength', zone: 1 to 8, value } or { what: 'send', zone, hasRoom: true } once the owner has said that the tank has room for a batch
 * @param age ms since `machine` was read from the screen computer
 * @param sinceLast ms since the last request that was sent; Infinity: never
 * @param idle ms for which it has been seen waiting
 * @returns {{ line: string } | { refused: string }}
 */
export function requestFor(machine, wish, { age, sinceLast, idle = 0, stop = false }) {
  const refused = (why) => ({ refused: why });
  if (stop) return refused('The emergency stop of the app is on.');
  if (!machine || !(age >= 0 && machine.ageMs >= 0 && machine.ageMs !== null && age + machine.ageMs <= MAX_AGE_MS)) return refused('The machine has not reported lately.');
  if (!Number.isInteger(wish?.zone) || wish.zone < 1 || wish.zone > ZONES) return refused('The machine has zones 1 to 8.');
  if (machine.alarms.some((a) => a.level === CRITICAL)) return refused('The machine has a critical alarm. Go and look at it.');
  if (machine.alarms.some((a) => a.title === RECIPE_ALARM)) return refused('A recipe of the machine has changed by itself. Check it at the machine.');
  if (machine.state !== 'IDLE') return refused('The machine is busy. Wait until it is done.');
  if (!machine.unlocked) return refused('The screen of the machine is locked. Someone has to unlock it there first.');
  if (!(sinceLast >= APART_MS)) return refused('Wait 10 minutes after the last request, so that requests do not keep the screen of the machine unlocked.');
  const c = machine.zones[wish.zone - 1];
  if (wish.what === 'strength') {
    const most = Math.min(c.most ?? 0, 3.99);
    if (typeof wish.value !== 'number' || !(wish.value >= 0.5 && wish.value <= most)) return refused(`The strength of this zone must be from 0.5 to ${most}.`);
    return { line: `ec ${c.zone} ${wish.value.toFixed(2)}` };
  }
  if (wish.what === 'send') {
    // The machine remembers this request. Anything that holds batches back would let it come much later, unexpected.
    const other = machine.alarms.find((a) => a.title !== NO_KIT);
    if (other) return refused(`The machine has a message: ${other.title || 'an alarm'}. Deal with it there first.`);
    if (!(idle >= QUIET_MS)) return refused('The machine has only just begun to wait. Give it a minute.');
    if (c.todayL === null || !(c.todayL <= c.mostPerDayL - ROOM_L)) return refused('This zone has had almost all of its amount for today.');
    if (!c.on) return refused('This zone is switched off at the machine.');
    if (c.blocked) return refused('The machine has blocked this zone because of an alarm. Go and look at it.');
    if (c.kit) return refused('This zone has a sensor kit, so the machine decides by itself when it needs a batch.');
    // It reports a zone without a kit and a kit that does not answer in the same way.
    if (wish.hasRoom !== true) return refused('The machine cannot see how full the tank of this zone is. Look at it, and confirm that a whole batch fits.');
    return { line: `sendnow ${c.zone}` };
  }
  return refused('The app cannot ask the machine for that.');
}

/** The machine may refuse without a word, so a request is done only once its state shows it. */
export function isDone(machine, wish) {
  if (!machine) return false;
  if (wish.what === 'strength') return Math.abs(machine.zones[wish.zone - 1].strength - wish.value) < 0.006;
  return wish.what === 'send' && machine.zone === wish.zone && BATCH.includes(machine.state);
}
