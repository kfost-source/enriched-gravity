// SPDX-License-Identifier: AGPL-3.0-or-later
// A real hub in its own process, on a free port, with its own temporary data folder and a
// clock the test controls. Settings of a hub on this computer are never passed on.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TANK } from '../../tools/lib/designs.js';
import { freePort } from '../../tools/lib/ports.js';

export { freePort };
export const ROOT = path.resolve(import.meta.dirname, '../..');
export const PASSWORD = 'correct horse battery staple 42';
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const sha256 = (s, encoding = 'hex') => crypto.createHash('sha256').update(s).digest(encoding);
export const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest('hex');

export const cleanEnv = (extra = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(EG_|ANTHROPIC_|NODE_)/i.test(k))),
  ...extra,
});
export const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'eg-test-'));
/** Windows can hold a folder for a moment after its last program has ended, and Node.js 22 does not try again then. */
export function removeDir(dir) {
  for (const start = performance.now(); ;) {
    try {
      return fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch (e) {
      if (performance.now() - start > 10_000 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

export function totp(secretB32, at) {
  let bits = '';
  for (const ch of secretB32) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const d = crypto.createHmac('sha1', key).update(msg).digest();
  return String((d.readUInt32BE(d[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

const steps = new WeakMap();
/** Do this when test `t` ends, and before what was set up earlier. Unlike with `t.after`, a step that fails, as deleting
 *  a folder can on Windows, does not skip the others. A program that is never ended would keep the whole run waiting. */
export function atEnd(t, step) {
  if (!steps.has(t)) {
    const all = [];
    steps.set(t, all);
    t.after(async () => {
      const errors = [];
      while (all.length) {
        try {
          await all.pop()();
        } catch (e) {
          errors.push(e);
        }
      }
      if (errors.length) throw errors[0];
    });
  }
  steps.get(t).push(step);
}
/** End this program at once when test `t` ends. */
export function endWith(t, program) {
  atEnd(t, () => end(program, 'SIGKILL'));
  return program;
}

async function end(program, signal) {
  if (program?.exitCode !== null || program.signalCode !== null) return;
  const gone = once(program, 'exit');
  program.kill(signal);
  await gone;
}

export class Hub {
  /** Start a hub that is stopped, and its data deleted, when test `t` ends. */
  static async start(t, env = {}) {
    const hub = new Hub();
    hub.env = env;
    hub.offset = 0;
    hub.date = 0; // how far only the date is ahead
    atEnd(t, async () => {
      await hub.stop();
      removeDir(hub.dataDir);
    });
    for (let tries = 1; ; tries++) {
      hub.dataDir = tempDir();
      hub.port = await freePort();
      hub.origin = env.EG_ORIGIN || `http://localhost:${hub.port}`;
      try {
        await hub.boot();
        return hub;
      } catch (e) {
        // Another test file, running at the same time, can pick the same port just before this hub takes it.
        if (tries === 3 || !/Port \d+ is already in use/.test(hub.log)) throw e;
        await hub.stop();
        removeDir(hub.dataDir);
      }
    }
  }

  /** A hub with an owner, and that owner's signed-in browser. */
  static async claimed(t, env) {
    const hub = await Hub.start(t, env);
    const owner = await hub.claim();
    return { hub, owner };
  }

  async boot() {
    const clock = pathToFileURL(path.join(import.meta.dirname, 'clock.js')).href;
    this.log = ''; // `program` is the folder of another version, see test/real/update.js
    this.proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', clock, ...(this.env.TEST_COMMITS ? ['--import', new URL('commits.js', import.meta.url).href] : []), path.join(this.program || ROOT, 'server/index.js')], {
      env: cleanEnv({ EG_PORT: String(this.port), EG_DATA_DIR: this.dataDir, EG_SCRYPT_N: '16384', TEST_CLOCK_OFFSET: String(this.offset), TEST_DATE_OFFSET: String(this.date || 0), ...this.env }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    this.proc.stdout.on('data', (c) => (this.log += c));
    this.proc.stderr.on('data', (c) => (this.log += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (this.proc.exitCode !== null) throw new Error(`the hub stopped while starting:\n${this.log}`);
      if (/listening on/.test(this.log) && (await this.request('GET', '/').then((r) => r.status === 200, () => false))) break;
      if (Date.now() > deadline) throw new Error(`the hub did not start:\n${this.log}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async stop(signal) {
    await end(this.proc, signal);
  }

  /** End the hub at once, as a power cut does, and start it again. Its stopwatch starts at zero, and the date goes on.
   * @param jump how much earlier or later the date is afterwards, on a computer without a battery for its clock */
  async cutOff(jump = 0) {
    await this.stop('SIGKILL');
    this.date += this.offset + jump;
    this.offset = 0;
    await this.boot();
  }

  /** Ask the hub to stop, as a service manager does. Resolves to its exit code. */
  async stopCleanly(signal = 'SIGTERM') {
    const gone = once(this.proc, 'close');
    this.proc.send({ signal });
    return (await gone)[0];
  }

  /** Stop and start again on the same data, keeping the clock where it was. */
  async restart(whileStopped) {
    await this.stop();
    await whileStopped?.();
    await this.boot();
  }

  now() {
    return Date.now() + this.offset + (this.date || 0);
  }
  /** A time zone where it is about noon for the hub, for a test that counts "today" and must not meet midnight. */
  noonZone() {
    const ahead = 12 - new Date(this.now()).getUTCHours();
    return `Etc/GMT${ahead > 0 ? '-' : '+'}${Math.abs(ahead)}`; // the signs of these names are the other way round
  }
  async advance(ms) {
    this.offset += ms;
    const done = once(this.proc, 'message');
    this.proc.send({ advance: ms });
    await done;
  }

  /** The hub's computer sleeps, on a system whose stopwatch stands still meanwhile. */
  async sleep(ms) {
    this.offset += ms;
    const done = once(this.proc, 'message');
    this.proc.send({ sleep: ms });
    await done;
  }

  /** Somebody changes the date and time of the hub's computer. */
  async setClock(ms) {
    this.offset += ms;
    const done = once(this.proc, 'message');
    this.proc.send({ setClock: ms });
    await done;
  }

  /** Let seconds pass one by one: the hub does all that it does in each of them. */
  async live(seconds) {
    this.offset += seconds * 1000;
    const done = once(this.proc, 'message');
    this.proc.send({ seconds });
    await done;
  }

  /** The authenticator's next code. Each code works once, so time moves on first. */
  async code() {
    await this.advance(30 * SECOND);
    return totp(this.secret, this.now());
  }

  request(method, url, { headers = {}, body } = {}) {
    if (body !== undefined) headers = { 'Content-Length': Buffer.byteLength(body), ...headers }; // Node adds none to a DELETE
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: this.port, method, path: url, agent: false, headers: { Host: new URL(this.origin).host, ...headers } }, (res) => {
        const parts = [];
        res.on('data', (c) => parts.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, data });
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  json(method, url, body, headers = {}) {
    return this.request(method, url, { headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  }

  form(url, params) {
    return this.request('POST', url, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
  }

  mcp(token, method, params, id = 1) {
    return this.json('POST', '/mcp', { jsonrpc: '2.0', id, method, params }, token ? { Authorization: `Bearer ${token}` } : {});
  }

  /** Call an agent tool; resolves to { isError, text }. */
  async tool(token, name, args = {}) {
    const { result } = (await this.mcp(token, 'tools/call', { name, arguments: args })).data;
    return { isError: result.isError, text: result.content[0].text };
  }

  /** Replaces the channels as an agent does: it reads the project first, and sends the revision it read. */
  async setChannels(token, id, channels) {
    const { revision } = JSON.parse((await this.tool(token, 'get_project', { project_id: id })).text);
    return this.tool(token, 'set_channels', { project_id: id, revision, channels });
  }

  setupToken() {
    return fs.readFileSync(path.join(this.dataDir, 'setup-token.txt'), 'utf8').trim();
  }

  async claim() {
    const owner = new Browser(this);
    const setupToken = this.setupToken();
    const begin = await owner.call('POST', '/api/setup/begin', { setupToken, username: 'operator', password: PASSWORD });
    this.secret = begin.data.totpSecret;
    const done = await owner.call('POST', '/api/setup/complete', { setupToken, code: totp(this.secret, this.now()), deviceName: 'First device' });
    if (done.status !== 200) throw new Error(`setup failed: ${done.text}`);
    this.recovery = done.data.recoveryCodes;
    await owner.refresh();
    return owner;
  }
}

/** A request whose body is finished later, by calling the result's `end`. */
export function begin(hub, url, headers, body, first = 1) {
  const req = http.request({ host: '127.0.0.1', port: hub.port, method: 'POST', path: url, agent: false, headers: { Host: new URL(hub.origin).host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers } });
  const status = new Promise((resolve, reject) => req.on('response', (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  req.write(body.slice(0, first));
  return { req, status, end: () => (req.end(body.slice(first)), status) };
}

/** A minimal browser: keeps cookies, sends Origin and the anti-CSRF headers. */
export class Browser {
  jar = {};
  csrf = null;
  constructor(hub) {
    this.hub = hub;
  }
  get cookie() {
    return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  /** `headers` override the usual ones; undefined leaves a header out. */
  async call(method, url, body, headers = {}) {
    const all = { Cookie: this.cookie };
    if (method !== 'GET') Object.assign(all, { 'Content-Type': 'application/json', Origin: this.hub.origin, 'X-EG-Request': 'fetch' });
    if (method !== 'GET' && this.csrf) all['X-EG-CSRF'] = this.csrf;
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) delete all[k];
      else all[k] = v;
    }
    const res = await this.hub.request(method, url, { headers: all, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers['set-cookie'] || []) {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
      const [k, v] = [pair.slice(0, i), pair.slice(i + 1)];
      if (v) this.jar[k] = v;
      else delete this.jar[k];
    }
    return res;
  }
  async refresh() {
    const { data } = await this.call('GET', '/api/state');
    this.csrf = data.csrf || null;
    return data;
  }
  signIn(code, extra = {}) {
    return this.call('POST', '/api/auth/login', { username: 'operator', password: PASSWORD, code, ...extra });
  }
  async stepUp() {
    return this.call('POST', '/api/auth/stepup', { code: await this.hub.code() });
  }
  /** The time of a press as the page tells it, by the hub's clock, and surely after all that the hub has done until now. */
  async pressTime(id) {
    const clock = async () => (await this.call('GET', `/api/projects/${id}`)).data.clock, before = await clock();
    for (;;) {
      const t = await clock();
      if (!(t <= before)) return t;
    }
  }
  /** A new project with a small tank in it: new projects start empty. */
  async project(extra = {}) {
    const { id } = (await this.call('POST', '/api/projects', { name: 'Tank', tier: 1, ...extra })).data.project;
    return (await this.call('PUT', `/api/projects/${id}/design`, TANK)).data.project;
  }
  async token(scopes, extra = {}) {
    return (await this.call('POST', '/api/ai/tokens', { name: 'Agent', scopes, ...extra })).data;
  }
  /** Read a project's live event stream. */
  listen(t, id) {
    return new Promise((resolve, reject) => {
      const all = [];
      let text = '';
      const req = http.get({ host: '127.0.0.1', port: this.hub.port, path: `/api/projects/${id}/stream`, agent: false, headers: { Host: new URL(this.hub.origin).host, Cookie: this.cookie } }, (res) => {
        const stream = { all, res, closed: false };
        stream.until = async (check) => {
          for (let i = 0; i < 200; i++) {
            const found = check();
            if (found) return found;
            await new Promise((r) => setTimeout(r, 25));
          }
          throw new Error(`not seen on the live stream: ${JSON.stringify(all)}`);
        };
        res.on('error', () => {});
        res.on('close', () => (stream.closed = true));
        res.on('data', (c) => {
          text += c;
          for (let i; (i = text.indexOf('\n\n')) >= 0; text = text.slice(i + 2)) {
            const [, event, data] = /event: (.*)\ndata: (.*)/.exec(text.slice(0, i)) || [];
            if (event) all.push({ event, data: JSON.parse(data) });
          }
        });
        resolve(stream);
      });
      req.on('error', reject);
      atEnd(t, () => req.destroy());
    });
  }
}

/**
 * Remove a controller whose outputs may still run. The hub allows that only once the controller has gone quiet,
 * so its time moves on for that if it has to.
 */
export async function removeNode(hub, owner, id) {
  const running = async () => (await owner.call('GET', `/api/nodes/${id}/running`)).data.outputs;
  if ((await running()).some((o) => o.reachable)) await hub.advance(21_000);
  const r = await owner.call('DELETE', `/api/nodes/${id}`, { accepted: (await running()).map((o) => o.key) });
  assert.equal(r.status, 200, r.text);
  return r;
}

/** A controller that speaks the signed protocol of hardware/README.md. */
export class NodeClient {
  constructor(hub, { node, key }) {
    Object.assign(this, { hub, id: node.id, key });
  }
  static async add(hub, owner, projectId, name = 'Controller') {
    return new NodeClient(hub, (await owner.call('POST', `/api/projects/${projectId}/nodes`, { name })).data);
  }
  /** `sent` replaces the body after signing, as someone on the wire could. */
  async sync(payload, { nonce = crypto.randomBytes(12).toString('base64url'), ts = this.hub.now(), key = this.key, id = this.id, sent } = {}) {
    const body = JSON.stringify(payload);
    const res = await this.hub.request('POST', '/api/node/v1/sync', {
      headers: { 'Content-Type': 'application/json', 'X-EG-Node': id, 'X-EG-Timestamp': String(ts), 'X-EG-Nonce': nonce, 'X-EG-Signature': hmac(key, `v1:${id}:${ts}:${nonce}:${sha256(body)}`) },
      body: sent ?? body,
    });
    return { ...res, signed: res.headers['x-eg-signature'] === hmac(key, `v1:reply:${nonce}:${sha256(res.text)}`) };
  }
}
