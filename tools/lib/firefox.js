// SPDX-License-Identifier: AGPL-3.0-or-later
// Drives an installed Firefox (open source, MPL-2.0) through WebDriver BiDi, the W3C
// browser-automation protocol, using only Node built-ins. Headless, with a temporary profile.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { running } from './hub.js';

function findFirefox() {
  const list = [
    process.env.FIREFOX,
    'C:/Program Files/Mozilla Firefox/firefox.exe',
    'C:/Program Files (x86)/Mozilla Firefox/firefox.exe',
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    ...String(process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, 'firefox')),
  ];
  const hit = list.find((f) => f && fs.existsSync(f));
  if (!hit) throw new Error('Firefox was not found. Install it, or set FIREFOX to its full path.');
  return hit;
}

const PREFS = {
  'app.update.disabledForTesting': true,
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.page': 0,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.enabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'browser.region.network.url': '',
  'network.captive-portal-service.enabled': false,
  'network.connectivity-service.enabled': false,
  'privacy.reduceTimerPrecision': false, // millisecond timings are the point
  'webgl.force-enabled': true,
};

/** Run a check inside `lastUsed.run(new Set(), check)`: the last one in the set is the open window it used last. */
export const lastUsed = new AsyncLocalStorage();

/** What pages asked of a hub, in every browser started with `watch`: { at, url, status }. The app's own files are left out,
 *  because a hub does not count them. */
export const asked = [];

/** What Firefox says about a file that a page was still loading through the service worker when it was left. */
const CUT_OFF = /^Failed to load \S(http\S+)\S\. A ServiceWorker intercepted the request and encountered an unexpected error/;
/** Does the hub have this file? One that is stopped cannot say, so then the app's own folder counts. */
const isThere = (url) => fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => fs.existsSync(new URL(`../../public${new URL(url).pathname}`, import.meta.url)));

export class Firefox {
  #id = 0;
  #waiting = new Map();
  #asking = {};
  #looked = [];
  events = [];

  /** `watch` writes requests to a hub down in `asked`. It costs time, so nothing that measures should use it. */
  static async launch(prefs = {}, { watch = false } = {}) {
    const f = new Firefox();
    f.profile = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-firefox-'));
    fs.writeFileSync(path.join(f.profile, 'user.js'), Object.entries({ ...PREFS, ...prefs }).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'));
    f.proc = spawn(findFirefox(), ['--headless', '--no-remote', '--profile', f.profile, '--remote-debugging-port', '0'], {
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, MOZ_LAUNCHER_PROCESS: '0', MOZ_CRASHREPORTER_DISABLE: '1' },
    });
    f.exited = new Promise((r) => f.proc.once('exit', r));
    running.add(f);
    f.exited.then(() => running.delete(f));
    const info = path.join(f.profile, 'WebDriverBiDiServer.json');
    let port;
    for (let i = 0; i < 300 && !port; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        port = JSON.parse(fs.readFileSync(info, 'utf8')).ws_port;
      } catch {
        /* not written yet */
      }
    }
    if (!port) {
      f.proc.kill();
      throw new Error('Firefox started but did not open its automation port.');
    }
    f.ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
    await new Promise((resolve, reject) => { f.ws.onopen = resolve; f.ws.onerror = () => reject(new Error('Could not connect to Firefox.')); });
    f.ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.type === 'event') return m.method.startsWith('network.') ? f.#ask(m) : f.#note(m);
      const w = f.#waiting.get(m.id);
      f.#waiting.delete(m.id);
      if (m.type === 'error') w?.reject(new Error(`${w.method}: ${m.error}: ${m.message}`));
      else w?.resolve(m.result);
    };
    f.ws.onclose = () => {
      f.gone = true;
      for (const w of f.#waiting.values()) w.reject(new Error(`${w.method}: Firefox has ended.`));
      f.#waiting.clear();
    };
    const s = await f.send('session.new', { capabilities: {} });
    f.version = `${s.capabilities.browserName} ${s.capabilities.browserVersion}`;
    await f.send('session.subscribe', { events: ['log.entryAdded', ...(watch ? ['network.beforeRequestSent', 'network.responseStarted'] : [])] });
    f.#keepInSight();
    return f;
  }

  /**
   * An extension that comes with other programs on the computer, such as a virus scanner, may open a tab
   * of its own soon after the start, and on a busy computer much later. In one of our windows it would
   * hide the page under test, which then stops drawing. So such tabs are closed. Our own pages never have
   * the default user context. This only reaches the browser started here, over its own connection.
   */
  async #keepInSight() {
    for (; !this.gone; await new Promise((r) => setTimeout(r, 500).unref())) {
      try {
        const { contexts } = await this.send('browsingContext.getTree', { maxDepth: 0 });
        const ours = new Set(contexts.filter((c) => c.userContext !== 'default').map((c) => c.clientWindow));
        for (const c of contexts) if (c.userContext === 'default' && ours.has(c.clientWindow)) await this.send('browsingContext.close', { context: c.context });
      } catch {
        /* the tab is gone already, or the browser has ended */
      }
    }
  }

  /** Keeps what the browser console says. */
  #note(m) {
    this.events.push(m);
    const url = CUT_OFF.exec(m.params.text)?.[1];
    // The same words stand for a file that is missing. So it is no error only if the hub gives that file out.
    if (url) this.#looked.push(isThere(url).then((there) => { m.cutOff = there; }));
  }
  /** The errors in the browser console, without files that were only cut off because their page was left. */
  async errors(events = this.events) {
    await Promise.all(this.#looked);
    return events.filter((e) => e.params.level === 'error' && !e.cutOff).map((e) => e.params.text);
  }

  #ask({ method, params: { request, response } }) {
    if (!/^http:\/\/localhost:\d+\/api\//.test(request.url)) return;
    if (method === 'network.beforeRequestSent') asked.push(this.#asking[request.request] = { at: Date.now(), url: request.url, status: 0 });
    else if (this.#asking[request.request]) this.#asking[request.request].status = response.status;
  }

  send(method, params = {}) {
    const id = ++this.#id, used = lastUsed.getStore(), context = params.context ?? params.target?.context;
    if (used && context) {
      used.delete(context);
      if (method !== 'browsingContext.close') used.add(context);
    }
    if (this.gone) return Promise.reject(new Error(`${method}: Firefox has ended.`));
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** A fresh, isolated window: no cache or cookies shared with earlier ones, and never a hidden tab.
   *  Only with `beside`, another page, does it share that one's. */
  async page({ width = 1280, height = 800, cookies = {}, preload, dpr, beside } = {}) {
    const { userContext } = beside ?? await this.send('browser.createUserContext');
    const { context } = await this.send('browsingContext.create', { type: 'window', userContext });
    const page = new Page(this, context, userContext);
    await page.resize(width, height, dpr);
    for (const [name, value] of Object.entries(cookies)) {
      await this.send('storage.setCookie', {
        cookie: { name, value: { type: 'string', value }, domain: 'localhost', path: '/', httpOnly: true, sameSite: 'strict' },
        partition: { type: 'storageKey', userContext },
      });
    }
    if (preload) await this.send('script.addPreloadScript', { functionDeclaration: String(preload), contexts: [context] });
    return page;
  }

  /** Saves pictures of the given window, or of every one opened with `page()`. For finding out why something failed. */
  async pictures(folder, name, context) {
    fs.mkdirSync(folder, { recursive: true });
    const all = context ? [context] : (await this.send('browsingContext.getTree', { maxDepth: 0 })).contexts.filter((c) => c.userContext !== 'default').map((c) => c.context);
    for (const [i, c] of all.entries()) {
      const file = `${name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80)}${all.length > 1 ? `-${i + 1}` : ''}.png`;
      // A window may be closed in the meantime. The others still count.
      await new Page(this, c).screenshot(path.join(folder, file)).catch((e) => { if (context) throw e; });
    }
  }

  async close() {
    this.send('browser.close').catch(() => {}); // may never be answered
    const done = await Promise.race([this.exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 8000))]);
    if (!done) { this.proc.kill(); await this.exited; }
    fs.rmSync(this.profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  }
}

function plain(v) {
  if (v.type === 'array') return v.value.map(plain);
  if (v.type === 'object') return Object.fromEntries(v.value.map(([k, x]) => [k, plain(x)]));
  if (v.type === 'null' || v.type === 'undefined') return null;
  return v.value;
}

export class Page {
  constructor(browser, context, userContext) {
    Object.assign(this, { browser, context, userContext });
  }
  resize(width, height, dpr) {
    return this.browser.send('browsingContext.setViewport', { context: this.context, viewport: { width, height }, ...(dpr ? { devicePixelRatio: dpr } : {}) });
  }
  goto(url, wait = 'complete') {
    return this.browser.send('browsingContext.navigate', { context: this.context, url, wait });
  }
  reload(ignoreCache = false) {
    return this.browser.send('browsingContext.reload', { context: this.context, wait: 'complete', ...(ignoreCache ? { ignoreCache } : {}) });
  }
  async eval(expression) {
    const r = await this.browser.send('script.evaluate', { expression, target: { context: this.context }, awaitPromise: true, userActivation: true });
    if (r.type === 'exception') throw new Error(`In page: ${r.exceptionDetails.text}`);
    return plain(r.result);
  }
  /** Waits long, because GitHub's machines stand still for several seconds at times. What has to be quick says so itself. */
  async until(expression, what = expression, ms = 30_000) {
    const end = Date.now() + ms;
    for (;;) {
      if (await this.eval(`!!(${expression})`).catch(() => false)) return;
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  /** A real mouse (or finger) press in the middle of the element. */
  async click(selector, pointerType = 'mouse') {
    const p = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = e.getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
    if (!p) throw new Error(`Nothing matches ${selector}`);
    return this.press(p[0], p[1], pointerType);
  }
  press(x, y, pointerType = 'mouse') {
    return this.browser.send('input.performActions', { context: this.context, actions: [{ type: 'pointer', id: `p-${pointerType}`, parameters: { pointerType }, actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  }
  hover(x, y) {
    return this.browser.send('input.performActions', { context: this.context, actions: [{ type: 'pointer', id: 'p-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x, y }] }] });
  }
  /** Press a key, with another one held down if wanted. */
  key(value, held) {
    const keys = held ? [held, value] : [value];
    return this.browser.send('input.performActions', { context: this.context, actions: [{ type: 'key', id: 'k', actions: [...keys.map((k) => ({ type: 'keyDown', value: k })), ...keys.reverse().map((k) => ({ type: 'keyUp', value: k }))] }] });
  }
  async screenshot(file, full = false) {
    const r = await this.browser.send('browsingContext.captureScreenshot', { context: this.context, origin: full ? 'document' : 'viewport' });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  }
  async close() {
    await this.browser.send('browsingContext.close', { context: this.context });
    await this.browser.send('browser.removeUserContext', { userContext: this.userContext }).catch(() => {});
  }
}
