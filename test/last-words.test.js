// SPDX-License-Identifier: AGPL-3.0-or-later
// A leak that was reported stays an alert, whatever happens to the project meanwhile: a look at Simulation, readings that go to
// another sensor, a clock that is set, a hub that starts again. And no alert stays once the sensor has said that it is dry.
// Cases that went wrong once, and random runs.
//
// The hub's own routes and watcher run in a worker with a clock that the test moves. A worker is one life of the hub: at a restart
// the next one goes on with the same data. The equipment: "drop" calls a web address, and only when it changes. "wet" was found by
// a program at home, which repeats it for an hour and then leaves it out. The box is a controller with sensors of its own.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import crypto from 'node:crypto';
import { HOUR, MINUTE, SECOND, removeDir, tempDir } from './support/hub.js';

const SENSORS = ['cellar', 'kitchen', 'attic'];

if (!isMainThread) await life(workerData);
else {
  const dirs = [];
  after(() => dirs.forEach(removeDir));
  const start = (data) => new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('EG_')));
    const worker = new Worker(new URL(import.meta.url), { workerData: data, env: { ...env, EG_DATA_DIR: data.dir }, execArgv: ['--disable-warning=ExperimentalWarning'] });
    let answer;
    worker.on('message', (m) => { answer = m; });
    worker.on('error', reject);
    worker.on('exit', () => (answer ? resolve(answer) : reject(new Error('the worker said nothing'))));
  });
  /** Runs `steps`, or `count` random ones. Returns what went wrong, with all steps up to there, or null. */
  const run = async (plan) => {
    const dir = tempDir();
    dirs.push(dir);
    let world = { done: [], ...plan };
    do world = await start({ dir, world }); while (!world.wrong && !world.over);
    return world.wrong ? `${world.wrong}\nafter ${JSON.stringify(world.done)}` : null;
  };
  const CASES = {
    'a wet reading of a controller that goes to another sensor while its program leaves it out': [['say', 'wet', 1], ['run', 70], ['pick', 'wet', 'attic'], ['run', 5], ['wet', 'attic'], ['dry', 'kitchen']],
    'a leak that was reported before a look at Simulation': [['say', 'drop', 1], ['run', 5], ['sim', true], ['run', 1], ['sim', false], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0], ['run', 5]],
    'a wet reading that goes to another sensor during Simulation': [['take', 'kitchen'], ['run', 5], ['say', 'drop', 1], ['run', 1], ['sim', true], ['run', 1], ['pick', 'drop', 'kitchen'], ['run', 1], ['sim', false], ['run', 5], ['wet', 'kitchen']],
    'a leak that begins during Simulation, after the clock was set back': [['say', 'drop', 0], ['run', 5], ['sim', true], ['clock', -HOUR], ['run', 1], ['say', 'drop', 1], ['run', 1], ['sim', false], ['run', 5], ['wet', 'cellar']],
    'an old word, once a controller has the sensor, does not come back': [['say', 'drop', 1], ['run', 5], ['take', 'cellar'], ['run', 5], ['sim', true], ['sim', false], ['sim', true], ['restart'], ['sim', false], ['there', 'box', false], ['run', 5], ['dry', 'cellar']],
    'a wet sensor of a controller that is deleted and made again warns until it says that it is dry': [['say', 'wet', 1], ['run', 70], ['delete', 'kitchen'], ['run', 5], ['make', 'kitchen'], ['sim', true], ['sim', false], ['run', 5], ['wet', 'kitchen'], ['say', 'wet', 0], ['run', 5]],
    'a wet sensor that comes back when a change of the design is undone': [['say', 'wet', 1], ['say', 'drop', 1], ['run', 70], ['delete', 'kitchen'], ['run', 1], ['undo'], ['run', 5], ['wet', 'kitchen'], ['delete', 'cellar'], ['undo'], ['run', 5], ['wet', 'cellar'], ['shown', 'cellar'], ['shown', 'kitchen']],
    'an old leak, a controller that is away, and one second of Simulation': [['say', 'wet', 1], ['run', 70], ['there', 'home', false], ['run', 3], ['sim', true], ['seconds', 1], ['sim', false], ['there', 'home', true], ['run', 5], ['wet', 'kitchen']],
    'a sensor that is dry just before a restart, after the clock was set back': [['say', 'drop', 1], ['run', 5], ['wet', 'cellar'], ['clock', -HOUR], ['say', 'drop', 0], ['restart'], ['run', 5], ['dry', 'cellar']],
    'the same for the sensor of a controller': [['say', 'wet', 1], ['run', 5], ['clock', -HOUR], ['say', 'wet', 0], ['seconds', 41], ['restart'], ['there', 'home', false], ['run', 5], ['dry', 'kitchen']],
    'a wet reading that nobody picks any more leaves no alert': [['say', 'drop', 1], ['say', 'wet', 1], ['run', 5], ['pick', 'drop', null], ['pick', 'wet', null], ['restart'], ['run', 5], ['dry', 'cellar'], ['dry', 'kitchen']],
    'nor does equipment that is removed': [['say', 'drop', 1], ['say', 'wet', 1], ['run', 5], ['wet', 'cellar'], ['wet', 'kitchen'], ['remove', 'drop'], ['remove', 'home'], ['run', 5], ['dry', 'cellar'], ['dry', 'kitchen']],
    'an old "dry" on the disk does not end the alert of a leak': [['say', 'drop', 0], ['run', 1], ['disk', false], ['say', 'drop', 1], ['run', 5], ['restart'], ['run', 5], ['wet', 'cellar'], ['sim', true], ['sim', false], ['restart'], ['run', 5], ['wet', 'cellar'], ['say', 'drop', 0], ['run', 5], ['dry', 'cellar']],
    'a word that could not be saved is saved later': [['say', 'drop', 0], ['run', 1], ['disk', false], ['say', 'drop', 1], ['disk', true], ['run', 1], ['restart'], ['sim', true], ['sim', false], ['run', 5]],
    'a number that feeds an on/off sensor is saved at once, too': [['number'], ['say', 'drop', 0], ['say', 'drop', 1], ['restart'], ['run', 5], ['wet', 'cellar']],
    'a leak that was reported just before the clock was set right': [['say', 'drop', 1], ['clock', 27 * HOUR], ['run', 5]],
    'a leak that is older than the last "dry", going by a clock that was set back': [['say', 'wet', 0], ['run', 1], ['clock', -HOUR], ['say', 'wet', 1], ['there', 'home', false], ['run', 58], ['there', 'home', true], ['run', 5], ['wet', 'kitchen']],
    'a leak of unknown age, and a "dry" of unknown age': [['say', 'wet', 1, true], ['run', 5], ['wet', 'kitchen'], ['say', 'wet', 0, true], ['run', 5], ['wet', 'kitchen'], ['sim', true], ['sim', false], ['restart'], ['run', 5], ['wet', 'kitchen'], ['say', 'wet', 0], ['run', 5], ['dry', 'kitchen']],
    'a leak that was known before its controller was away for a moment': [['say', 'wet', 1], ['run', 70], ['there', 'home', false], ['run', 3], ['there', 'home', true], ['sim', true], ['run', 1], ['sim', false], ['run', 5], ['wet', 'kitchen']],
    'a sensor on a link that is deleted and made again': [['say', 'drop', 1], ['run', 5], ['delete', 'cellar'], ['run', 1], ['make', 'cellar'], ['run', 5], ['wet', 'cellar']],
  };
  Object.assign(CASES, {
    'a leak on a link, while a controller repeats an old "dry"': [['aged'], ['take', 'cellar'], ['run', 50], ['say', 'drop', 1], ['run', 5], ['wet', 'cellar'], ['run', 70], ['wet', 'cellar']],
    'a leak at a controller, while a program repeats an old "dry"': [['say', 'wet', 0], ['run', 40], ['box', 'kitchen', 1], ['run', 10], ['wet', 'kitchen'], ['box', 'kitchen', 0], ['run', 5], ['dry', 'kitchen']],
    'a "dry" of unknown age after a leak that a controller reported': [['say', 'wet', 0], ['run', 70], ['box', 'kitchen', 1], ['run', 5], ['there', 'box', false], ['say', 'wet', 0, true], ['run', 5], ['wet', 'kitchen'], ['say', 'wet', 0], ['run', 5], ['dry', 'kitchen']],
    'a sensor that was dry just before an update from a version without numbers': [['say', 'drop', 1], ['run', 5], ['say', 'drop', 0], ['older'], ['restart'], ['run', 5], ['dry', 'cellar']],
    'a leak that was not saved before an update from a version without numbers': [['say', 'drop', 0], ['run', 1], ['older'], ['disk', false], ['say', 'drop', 1], ['run', 5], ['restart'], ['run', 5], ['wet', 'cellar']],
    'a number that becomes an on/off sensor, on': [['number'], ['retype', 'cellar', 'number'], ['say', 'drop', 0], ['seconds', 20], ['say', 'drop', 1], ['retype', 'cellar', 'boolean'], ['restart'], ['run', 5], ['wet', 'cellar']],
    'a number that becomes an on/off sensor, off': [['number'], ['retype', 'cellar', 'number'], ['say', 'drop', 1], ['seconds', 20], ['say', 'drop', 0], ['retype', 'cellar', 'boolean'], ['run', 5], ['restart'], ['run', 5], ['dry', 'cellar']],
    'equipment hears that its word could not be saved, until it is': [['disk', false], ['say', 'drop', 1], ['refused', 1], ['say', 'drop', 1], ['refused', 2], ['disk', true], ['say', 'drop', 1], ['refused', 2], ['restart'], ['run', 5], ['wet', 'cellar']],
    'a controller that is removed takes no alert along that a link brings': [['take', 'cellar'], ['run', 5], ['say', 'drop', 1], ['there', 'box', false], ['run', 5], ['wet', 'cellar'], ['remove', 'box'], ['run', 5], ['wet', 'cellar'], ['once', 'cellar']],
  });
  for (const [name, steps] of Object.entries(CASES)) test(name, async () => assert.equal(await run({ steps }), null));

  test('in random runs, no leak stays without an alert and no dry sensor keeps one', async (t) => {
    const first = Number(process.env.LAST_WORDS_SEED) || 1, seeds = Array.from({ length: Number(process.env.LAST_WORDS_RUNS) || 24 }, (_, i) => first + i);
    const next = async () => { for (let seed; (seed = seeds.shift()) !== undefined;) assert.equal(await run({ seed, count: 45 }), null, `LAST_WORDS_SEED=${seed}`); };
    await Promise.all([next(), next(), next()]);
  });
}

async function life({ world: w }) {
  w.clock ??= Date.now();
  w.up ??= 1000;
  let up = 1000; // the time that nobody can set: it begins anew with the hub, and w.up goes on
  Date.now = () => w.clock;
  performance.now = () => up;
  const { col, db } = await import('../server/store.js');
  const S = await import('../server/security.js');
  const telemetry = await import('../server/telemetry.js');
  const { watch, startAlerts } = await import('../server/alerts.js');
  const { registerLinks, saveAgain } = await import('../server/links.js');
  const { applyDesign } = await import('../server/projects.js');
  const { registerDesignBack } = await import('../server/design-back.js');
  const routes = {};
  const route = (method, path, options, fn) => { routes[`${method} ${path}`] = fn; };
  registerLinks(route);
  telemetry.registerTelemetry(route);
  registerDesignBack(route);

  const channel = (key) => ({ key, label: key, kind: 'sensor', type: 'boolean', warnHigh: 0.5 });
  if (!w.words) {
    // `words` has, for each sensor, the last word that the hub got from each source: { v, at: when it was measured, on a clock that
    // nobody can set, or null if nobody knows, before: the state before a word of unknown age, life: in which life of the hub }.
    // `picked` is the sensor that a reading goes to.
    Object.assign(w, { words: { cellar: {}, kitchen: {}, attic: {} }, last: {}, picked: { drop: 'cellar', wet: 'kitchen' }, box: { attic: { v: 0, age: 0 } }, program: null, lives: 0, there: { home: true, box: true }, sim: false, secret: 'x'.repeat(40), key: 'k'.repeat(43), offset: 0 });
    col.projects.put('p', { id: 'p', name: 'House', channels: [], scene: { objects: [], links: [] }, guide: { steps: [] }, revision: 1, sim: { enabled: false }, sourceLog: [] });
    applyDesign(col.projects.get('p'), { channels: SENSORS.map(channel) }, 'owner');
    for (const id of ['home', 'box']) col.nodes.put(id, { id, projectId: 'p', name: id, key: S.seal(w.key, `node:${id}`), created: w.clock, lastSeen: null, channels: [] });
    col.links.put('drop', { id: 'drop', projectId: 'p', name: 'Drop', hash: S.sha256(w.secret), created: w.clock, lastSeen: null, fields: [{ name: 'drop', type: 'boolean', channel: 'cellar' }] });
    sync('home', { found: [{ name: 'wet', type: 'boolean' }] });
    pick('wet', 'kitchen');
  }
  w.lives++;
  w.born = w.up;
  telemetry.startTelemetry();
  startAlerts();

  const p = col.projects.get('p');
  function sync(id, body) {
    const raw = Buffer.from(JSON.stringify({ values: {}, ...body })), nonce = crypto.randomBytes(9).toString('hex');
    const headers = { 'x-eg-node': id, 'x-eg-timestamp': String(w.clock), 'x-eg-nonce': nonce, 'x-eg-signature': S.hmacHex(w.key, `v1:${id}:${w.clock}:${nonce}:${S.sha256(raw)}`) };
    let status;
    routes['POST /api/node/v1/sync']({ raw, req: { headers }, res: { writeHead: (x) => { status = x; }, setHeader() {}, end() {} } });
    assert.equal(status, 200);
  }
  function pick(name, to) {
    const id = name === 'drop' ? 'drop' : col.links.find((l) => l.node === 'home').id;
    routes['POST /api/links/:id/fields']({ params: { id }, body: to ? { add: [{ name, to }] } : { remove: [name] }, ip: 'test' });
  }
  /** @param age in seconds, null if nobody knows */
  function heard(source, sensor, v, age) {
    const of = source === 'box' ? `box ${sensor}` : source, was = w.last[of], at = age === null ? null : w.up - age * SECOND;
    const all = [was, ...(sensor ? Object.values(w.words[sensor]) : [])].filter(Boolean).sort((a, b) => b.came - a.came)[0]; // what was known of the sensor
    const before = age === null ? (all && all.v !== v ? all.v : all?.before) : undefined;
    w.last[of] = { v, at, before, life: w.lives, came: w.up };
    if (at !== null && was?.at === at && was.v === v) w.last[of] = { ...was, life: w.lives }; // the same word again
    if (age === null && was && was.v === v) w.last[of] = { ...was, vague: true };
    if (sensor) w.words[sensor][source] = w.last[of];
  }
  const exists = (key) => p.channels.some((c) => c.key === key);
  const alerts = () => new Set(db.prepare("SELECT subject FROM alerts WHERE project = 'p' AND kind = 'high' AND simulated = 0 AND cleared IS NULL").all().map((a) => a.subject));

  const said = (x) => (x.doubtful ? [!!x.v, null] : x.age ? [!!x.v, x.age] : !!x.v);
  function second(i) {
    w.clock += SECOND;
    up += SECOND;
    w.up += SECOND;
    if (i % 40 === (w.late ? 20 : 0)) {
      if (w.there.home) {
        const { program: x } = w, told = exists(w.picked.wet) && x && x.age < 3600;
        sync('home', { readings: told ? { wet: said(x) } : {} });
        if (told) heard('wet', w.picked.wet, x.v, x.doubtful ? null : x.age);
      }
    }
    if (i % 40 === (w.late ? 0 : w.done.length % 2 && 20)) {
      if (w.there.box) {
        const there = Object.entries(w.box).filter(([k]) => exists(k));
        sync('box', { values: Object.fromEntries(there.map(([k, x]) => [k, said(x)])) });
        for (const [k, x] of there) heard('box', k, x.v, x.age);
      }
    }
    for (const x of Object.values(w.box)) if (w.aged) x.age++; // otherwise it measures anew each time
    if (w.program) w.program.age++;
    watch();
    saveAgain();
  }
  /** After five minutes, every alert that is due has come, and what is over has ended. */
  function check() {
    if (w.sim) return;
    const on = alerts();
    for (const s of SENSORS.filter(exists)) {
      const words = Object.entries(w.words[s]).map(([source, x]) => ({ source, ...x }));
      const known = words.filter((x) => x.at !== null).sort((x, y) => y.at - x.at), [newest, second] = known;
      const maybe = words.filter((x) => x.at === null && (!newest || x.came > newest.came)); // of unknown age, after all others
      const say = `going by ${JSON.stringify(words)}`;
      if (words.some((x) => x.source === 'box') && !w.there.box) continue; // it is offline, which is an alert of its own
      if (maybe.some((x) => x.v || x.before) || (newest?.v && !maybe.length)) assert.ok(on.has(s), `${s} may be wet and has no alert, ${say}`);
      // Of two sources, nobody can always tell which was the later one. But they have not contradicted each other since the hub started, or one is clearly later.
      else if (!words.some((x) => x.v || x.before) || (newest && !newest.v && !words.some((x) => x.at === null || x.vague) && (!second || (second.life === newest.life && newest.life === w.lives && newest.at - second.at > 5 * SECOND && newest.at > w.born + 5 * SECOND)))) assert.ok(!on.has(s), `${s} is dry and has an alert, ${say}`);
    }
  }
  const STEPS = {
    run(minutes) { for (let i = 0; i < minutes * 60; i++) second(i); if (minutes >= 5) check(); },
    seconds(n) { for (let i = 0; i < n; i++) second(i); },
    say(name, v, doubtful) {
      if (name === 'wet') return void (w.program = { v, age: 0, doubtful });
      try {
        routes['POST /api/in/:secret']({ params: { secret: w.secret }, raw: Buffer.from(JSON.stringify({ drop: w.number ? v : !!v })), query: new URLSearchParams() });
      } catch (e) {
        if (e.code !== 'not_saved') throw e; // on a full disk
        w.refused = (w.refused ?? 0) + 1;
      }
      heard('drop', w.picked.drop, v, 0);
    },
    box(s, v) { w.box[s] = { v, age: 0 }; },
    /** A new controller, or a new sensor at the one there is, takes the place of what brought it. */
    take(s) { w.box[s] ??= { v: 0, age: 0 }; second(0); },
    pick(name, s) {
      pick(name, s);
      const same = s && w.picked[name] === s && !w.words[s].box;
      for (const k of SENSORS) delete w.words[k][name];
      for (const k of Object.keys(w.picked)) if (s && w.picked[k] === s) w.picked[k] = null;
      w.picked[name] = s;
      if (!s) return;
      if (!same) w.words[s] = {};
      if (w.last[name]) w.words[s][name] = w.last[name];
      delete w.box[s];
    },
    sim(on) {
      w.sim = on;
      w.clock += 10;
      col.projects.update('p', { sim: { enabled: on }, sourceLog: [...p.sourceLog, [w.clock, on]] });
      telemetry.switchSource(p);
    },
    clock(ms) { w.clock += ms; w.offset += ms; },
    there(id, is) { w.there[id] = is; },
    delete(s) { applyDesign(p, { channels: p.channels.filter((c) => c.key !== s) }, 'owner'); },
    make(s) { applyDesign(p, { channels: [...p.channels, channel(s)] }, 'owner'); },
    refused(n) { assert.equal(w.refused, n); },
    once(s) { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE subject = ? AND kind = 'high'").get(s).n, 1); },
    /** What a link said is saved as a version did that kept only the value and its time. */
    older() { col.links.update('drop', { fields: col.links.get('drop').fields.map(({ alert, unsure, past, ...f }) => f) }); },
    retype(s, type) { applyDesign(p, { channels: p.channels.map((c) => (c.key === s ? (type === 'number' ? { key: s, label: s, kind: 'sensor', type, unit: '', min: 0, max: 5 } : channel(s)) : c)) }, 'owner'); },
    undo() {
      const [last] = db.prepare('SELECT id FROM design_changes ORDER BY id DESC LIMIT 1').all();
      routes['POST /api/projects/:id/changes/:change/back']({ params: { id: 'p', change: String(last.id) }, body: { revision: p.revision }, ip: 'test' });
    },
    remove(id) {
      if (id === 'box') return void routes['DELETE /api/nodes/:id']({ params: { id }, ip: 'test' });
      if (id === 'home') { routes['DELETE /api/nodes/:id']({ params: { id }, ip: 'test' }); w.there.home = false; } else routes['DELETE /api/links/:id']({ params: { id }, ip: 'test' });
      const name = id === 'home' ? 'wet' : id;
      delete w.words[w.picked[name]][name];
      w.picked[name] = null;
    },
    shown(s) { assert.equal(telemetry.latest('p')[s]?.v, 1); },
    wet(s) { assert.ok(alerts().has(s), `the alert of ${s} is gone`); },
    /** Whether links can be saved. */
    /** The box repeats what it measured once, with its age. */
    aged() { w.aged = true; },
    /** The box speaks first. */
    late() { w.late = true; },
    disk(works) { if (works) delete col.links.put; else col.links.put = () => { throw new Error('disk is full'); }; },
    number() { w.number = true; col.links.update('drop', { fields: [{ name: 'drop', type: 'number', channel: 'cellar' }] }); },
    dry(s) { assert.ok(!alerts().has(s), `${s} has an alert`); },
  };

  /** Numbers that are the same for the same seed. */
  const random = () => { w.seed = (w.seed * 48271 + 11) % 2147483647; return w.seed / 2147483647; };
  const one = (list) => list[Math.floor(random() * list.length)];
  function any() {
    if (!w.done.length && random() < 0.5) return [one(['aged', 'late'])];
    if (w.done.length === 1 && random() < 0.5) return ['late'];
    if (w.done.at(-1)?.[0] !== 'run' && random() < 0.5) return ['run', one([1, 5, 5, 6, 12, 70])];
    const gone = SENSORS.find((s) => !exists(s));
    const steps = [
      ...Array(3).fill(() => ['say', 'drop', one([0, 1, 1])]), ...Array(3).fill(() => ['say', 'wet', one([0, 1, 1])]), () => ['say', 'wet', one([0, 1]), true], () => ['seconds', one([1, 3, 11, 45])],
      ...Array(4).fill(() => ['sim', !w.sim]), ...Array(2).fill(() => ['restart']),
      () => ['pick', one(['drop', 'wet']), one([...SENSORS, ...SENSORS, null].filter((s) => s === null || exists(s)))],
      () => ['pick', one(['drop', 'wet']), one(SENSORS.filter(exists))],
      () => ['clock', one([-1500, -4000, 1500, 9000, ...(w.offset > -HOUR ? [-HOUR] : []), ...(w.offset < HOUR ? [HOUR, 20 * MINUTE] : [])])],
      () => (w.sim ? null : ['take', one(SENSORS.filter(exists))]),
      () => (Object.keys(w.box).length ? ['box', one(Object.keys(w.box)), one([0, 1])] : null),
      () => ['there', one(['home', 'box']), random() < 0.6],
      () => (gone ? ['make', gone] : ['delete', one(SENSORS)]),
    ];
    const step = one(steps)();
    // What the program at home cannot hear while it is off is not part of this.
    return step && !(step[1] === 'wet' && step[0] === 'say' && !w.there.home) ? step : any();
  }

  let step;
  try {
    while (!w.over) {
      step = w.steps ? w.steps[w.done.length] : w.done.length < w.count ? any() : w.done.length === w.count ? ['sim', false] : w.done.length === w.count + 1 ? ['run', 5] : undefined;
      if (!step) { w.over = true; break; }
      w.done.push(step);
      if (step[0] === 'restart') break;
      STEPS[step[0]](...step.slice(1));
    }
  } catch (e) {
    w.wrong = `${e.message}${e.code === 'ERR_ASSERTION' ? '' : `\n${e.stack}`}`;
  }
  db.close();
  parentPort.postMessage(w);
  setImmediate(() => process.exit());
}
