import os from 'node:os'; import fs from 'node:fs';
// Only the calendar can be moved. The stopwatch goes on as it does on a real computer.
const real = Date.now; let offset = Number(process.env.SOAK_OFFSET) || 0;
const RealDate = Date;
Date.now = () => real() + offset;
globalThis.Date = new Proxy(RealDate, { construct: (T, a) => (a.length ? new T(...a) : new T(real() + offset)) });
let slept = 0; const uptime = os.uptime; os.uptime = () => uptime() + slept;
// The pretend tank says what its pumps really gave, apart from what the hub counts, and its probes can fail.
let fault = {};
const { Tank } = await import(process.env.SOAK_TANK), step = Tank.prototype.step, read = Tank.prototype.read, live = new WeakSet();
Tank.prototype.step = function (ms, on, mixing) {
  const real_ = performance.now(), passed = Math.min(ms, real_ - (this.last_ ?? real_ - ms)); this.last_ = real_; // the simulation makes one step of 5 s when the date is moved
  const doing = step.call(this, ms, on, mixing);
  if ('level' in on) { live.add(this); for (const [k, v] of Object.entries(doing)) if (v) fs.appendFileSync(process.env.SOAK_PUMPS, JSON.stringify({ t: real() / 1000, pump: k, ms: passed, ml: passed / 1000 * this.pumps[k].mlPerSec, mixing }) + '\n'); }
  return doing;
};
Tank.prototype.read = function () { const r = read.call(this); if (!live.has(this)) return r; return fault.silent ? { ...r, [fault.silent]: undefined } : fault.wild ? { ...r, ...fault.wild } : r; };
process.on('message', (m) => { if (m.fault) { fault = m.fault; return; } if (m.sleep) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, m.pause); slept += m.sleep / 1000; offset += m.sleep; return process.send({ offset }); } if (m.signal) return process.emit(m.signal, m.signal); offset = m.offset; process.send({ offset }); });
process.on('disconnect', () => process.exit());
