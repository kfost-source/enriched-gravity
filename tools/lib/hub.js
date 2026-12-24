// SPDX-License-Identifier: AGPL-3.0-or-later
// A throwaway hub for developing and testing: the ordinary server on its own port, with its
// own temporary data folder, an owner and simulated projects. Never touches ./data.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NDM3_START, NDM3_UNLINKED, readNdm3 } from '../../server/machines/ndm3.js';
import { createNdm3 } from '../../server/machines/ndm3-sim.js';
import { STATION } from './designs.js';

export const ROOT = path.resolve(import.meta.dirname, '../..');
/** The name the owner of a test hub signs in with. */
export const OWNER = 'operator';

/** Free now, and below the ports that the system hands out by itself: another program could get one of those
 *  before the hub starts. */
export async function freePort() {
  for (let i = 0; i < 100; i++) {
    const port = crypto.randomInt(11_000, 32_000); // not 10080, which fetch and browsers refuse
    const free = await new Promise((resolve) => {
      const s = net.createServer().on('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error('No free port found.');
}

export function totp(secret, at = Date.now()) {
  let bits = '';
  for (const ch of secret) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0');
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const d = crypto.createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))).update(msg).digest();
  return String((d.readUInt32BE(d[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

/** Every hub and browser that these tools started and that has not ended, for whoever has to give up half way. */
export const running = new Set();

export class Hub {
  /**
   * @param root   folder of the version to run (so an older copy can be measured the same way)
   * @param origin the address people will use, when something sits in front of the hub
   */
  static async create({ root = ROOT, origin } = {}) {
    const hub = new Hub();
    hub.root = root;
    hub.cookies = {};
    hub.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-throwaway-'));
    hub.port = await freePort();
    hub.origin = origin || `http://localhost:${hub.port}`;
    return hub;
  }

  /** Start the server and return the milliseconds until it answered its first request. */
  async start(settings = {}) {
    const t0 = performance.now();
    // The caller's own hub settings and paid AI credentials never reach a throwaway hub.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(EG_|ANTHROPIC_)/i.test(k)));
    this.proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(this.root, 'server/index.js')], {
      env: { ...env, EG_PORT: String(this.port), EG_ORIGIN: this.origin, EG_DATA_DIR: this.dataDir, EG_SCRYPT_N: '16384', ...settings },
      stdio: 'ignore',
      windowsHide: true,
    });
    this.exited = new Promise((r) => this.proc.once('exit', r));
    running.add(this);
    this.exited.then(() => running.delete(this));
    for (;;) {
      if (this.proc.exitCode !== null) throw new Error('The hub stopped while starting.');
      if (performance.now() - t0 > 20_000) throw new Error('The hub did not start.');
      const ok = await new Promise((resolve) => {
        http.get({ host: '127.0.0.1', port: this.port, path: '/', agent: false, headers: { Host: new URL(this.origin).host } }, (r) => { r.resume(); r.on('end', () => resolve(r.statusCode === 200)); })
          .on('error', () => resolve(false)).setTimeout(2000, function () { this.destroy(); });
      });
      if (ok) return performance.now() - t0;
      await new Promise((r) => setTimeout(r, 4));
    }
  }

  /** Memory the server holds right now, in MB. */
  residentMB() {
    const { pid } = this.proc;
    if (process.platform === 'win32') return Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: 'utf8' })) / 1048576;
    return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })) / 1024;
  }

  async stop() {
    if (!this.proc) return;
    this.proc.kill();
    await this.exited;
    this.proc = null;
  }

  async destroy() {
    await this.stop();
    fs.rmSync(this.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  async call(method, url, body) {
    const headers = { Cookie: this.cookieHeader, Origin: this.origin, 'X-EG-Request': 'fetch' };
    if (this.csrf) headers['X-EG-CSRF'] = this.csrf;
    if (method !== 'GET') headers['Content-Type'] = 'application/json';
    headers.Host = new URL(this.origin).host;
    const sent = method === 'GET' ? undefined : JSON.stringify(body ?? {});
    if (sent) headers['Content-Length'] = Buffer.byteLength(sent);
    const { res, text } = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: this.port, method, path: url, headers, agent: false }, (r) => {
        const parts = [];
        r.on('data', (c) => parts.push(c)).on('error', reject).on('end', () => resolve({ res: r, text: Buffer.concat(parts).toString('utf8') }));
      }).on('error', reject);
      req.end(sent);
    });
    for (const c of res.headers['set-cookie'] || []) {
      const [k, v] = c.split(';')[0].split('=');
      if (v) this.cookies[k] = v;
    }
    const data = JSON.parse(text);
    if (res.statusCode >= 300) throw new Error(`${method} ${url}: ${res.statusCode} ${data.message || data.error}`);
    return data;
  }
  get cookieHeader() {
    return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  /** Create the owner and return the signed-in state. */
  async claim() {
    const setupToken = fs.readFileSync(path.join(this.dataDir, 'setup-token.txt'), 'utf8').trim();
    this.password = crypto.randomBytes(18).toString('base64url');
    const r = await this.call('POST', '/api/setup/begin', { setupToken, username: OWNER, password: this.password });
    this.secret = r.totpSecret;
    this.recovery = (await this.call('POST', '/api/setup/complete', { setupToken, code: totp(this.secret), deviceName: 'This computer' })).recoveryCodes;
    this.confirmed = Date.now();
    this.csrf = (await this.call('GET', '/api/state')).csrf;
  }

  /** A new project: with a small design for the checks, or, with `start`, one that ships with the app. */
  async project(name, { tier = 2, description = '', design = STATION, start } = {}) {
    const { project } = await this.call('POST', '/api/projects', { name, tier, description, start });
    return start ? project : (await this.call('PUT', `/api/projects/${project.id}/design`, design)).project;
  }

  /** Switch a project to live hardware and return a pretend controller: `await report({ ph: 6 })`, which gives the hub's reply. */
  async controller(project) {
    await this.call('PATCH', `/api/projects/${project.id}`, { sim: false });
    const { node, key } = await this.call('POST', `/api/projects/${project.id}/nodes`, { name: 'Pretend controller' });
    const send = this.node(node.id, key);
    return (values) => send({ values });
  }

  /** What a controller with this key sends: `await send({ values, found })`, which gives the hub's reply. */
  node(id, key) {
    return async (said) => {
      const body = JSON.stringify(said), ts = Date.now(), nonce = crypto.randomBytes(12).toString('base64url');
      const sig = crypto.createHmac('sha256', key).update(`v1:${id}:${ts}:${nonce}:${crypto.createHash('sha256').update(body).digest('hex')}`).digest('hex');
      const { status, text } = await new Promise((resolve, reject) => {
        http.request({ host: '127.0.0.1', port: this.port, method: 'POST', path: '/api/node/v1/sync', agent: false, headers: { Host: new URL(this.origin).host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-EG-Node': id, 'X-EG-Timestamp': String(ts), 'X-EG-Nonce': nonce, 'X-EG-Signature': sig } }, (r) => { const parts = []; r.on('data', (c) => parts.push(c)).on('error', reject).on('end', () => resolve({ status: r.statusCode, text: Buffer.concat(parts).toString('utf8') })); }).on('error', reject).end(body);
      });
      if (status !== 200) throw new Error(`The pretend controller was refused: ${status}`);
      return JSON.parse(text);
    };
  }

  /** What the owner's authenticator app shows now. */
  code() { return totp(this.secret); }

  /** Answer the hub's "confirm it is you" check with a real authenticator code. */
  async confirm() {
    await this.call('POST', '/api/auth/stepup', { code: totp(this.secret) });
    this.confirmed = Date.now();
  }

  /** Simulated past readings for a project's sensors, ending near their current values. */
  fillHistory(project, { minutes = 30, everySec = 10 } = {}) {
    const db = new DatabaseSync(path.join(this.dataDir, 'enriched-gravity.db'), { timeout: 5000 });
    const add = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
    const end = Date.now() - 1000;
    db.exec('BEGIN');
    if (project.channelDefs[0]?.sim?.model === 'machine') {
      const machine = createNdm3({ unlinked: NDM3_UNLINKED }), last = {};
      for (let ago = Math.min(NDM3_START, minutes * 60); ago > 0; ago -= everySec) {
        machine.step(everySec);
        const now = readNdm3(machine.state());
        for (const c of project.channelDefs) {
          if (now[c.key] === undefined) continue; // no sensor there
          // Like the hub itself: every change of a switch, and one sample of everything else each time.
          if ((c.type === 'boolean' || c.labels) && last[c.key] === now[c.key]) continue;
          add.run(project.id, c.key, end - ago * 1000, now[c.key]);
        }
        Object.assign(last, now);
      }
      db.exec('COMMIT');
      return db.close();
    }
    for (const c of project.channelDefs) {
      if (c.kind !== 'sensor' || c.type !== 'number') continue;
      const now = c.sim?.initial ?? c.sim?.value ?? c.sim?.base ?? (c.min + c.max) / 2, swing = (c.max - c.min) * 0.06;
      for (let ago = minutes * 60; ago > 0; ago -= everySec) {
        const v = now + swing * (Math.sin(ago / 700) + 0.15 * Math.sin(ago / 37));
        add.run(project.id, c.key, end - ago * 1000, Math.round(Math.min(c.max, Math.max(c.min, v)) * 1e4) / 1e4);
      }
    }
    db.exec('COMMIT');
    db.close();
  }
}
