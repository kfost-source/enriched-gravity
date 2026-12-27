// SPDX-License-Identifier: AGPL-3.0-or-later
// Same-origin API client: CSRF headers on every call, and a transparent
// "confirm with your authenticator" prompt when an action needs it.
import { h, modal, setHubTime } from './dom.js';

export const session = { state: null };
let answered = 0;
/** When the hub last answered this page. */
export const answeredAt = () => answered;
let lost = false;
/** Whether the last word from the hub is that there was none. 'eg:link' tells when this changes. */
export const hubLost = () => lost;
function setLost(now) {
  if (now === lost) return;
  lost = now;
  window.dispatchEvent(new Event('eg:link'));
}

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code || `Request failed (${status})`);
    this.status = status;
    this.code = code;
  }
}

// The hub signs an unattended page out. Refreshes the page makes by itself say so, unless
// someone has touched it since the last request, so only a person keeps the sign-in alive.
let touched = false;
// After the page opened itself again (the hub came back, or the app was updated), nothing counts as
// use until someone touches it.
let unattended = sessionStorage.getItem('eg-unattended') === '1';
sessionStorage.removeItem('eg-unattended');
export const setUnattended = () => (unattended = true);
for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, () => (touched = true), { capture: true, passive: true });

async function request(...call) {
  const from = Date.now();
  try {
    const data = await send(...call);
    setLost(false);
    return data;
  } catch (e) {
    // Any answer is a sign of life. A request that was lost with an old connection says nothing about a newer one.
    if (e.code !== 'offline') setLost(false);
    else if (answered <= from) setLost(true);
    throw e;
  }
}

async function send(method, path, body, background) {
  const headers = { 'X-EG-Request': 'fetch' };
  if (touched) unattended = false;
  const passive = (background || unattended) && !touched;
  if (passive) headers['X-EG-Background'] = '1';
  touched = false;
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  if (session.state?.csrf) headers['X-EG-CSRF'] = session.state.csrf;
  let res;
  try {
    // A connection can die without a word. Reads, commands and a page that waits for approval must not wait for it for ever.
    const signal = method === 'GET' || path.endsWith('/commands') || path === '/api/auth/continue' ? AbortSignal.timeout(path === '/api/state' || method !== 'GET' ? 10_000 : 20_000) : undefined;
    res = await fetch(path, { signal, method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}), credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  } catch {
    throw new ApiError(0, 'offline', 'Cannot reach the hub.');
  }
  setHubTime(Date.parse(res.headers.get('date')));
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  // Something in front of the hub answered in its place.
  if (!data?.error && [502, 503, 504].includes(res.status)) throw new ApiError(0, 'offline', 'Cannot reach the hub.');
  if (data !== null) answered = Date.now();
  if (!res.ok) throw Object.assign(new ApiError(res.status, data?.error, data?.message), { addresses: data?.addresses });
  if (data === null) throw new ApiError(0, 'offline', 'The answer from the hub was cut short.');
  if (!passive) window.dispatchEvent(new Event('eg:used'));
  return data;
}

export async function api(method, path, body, background) {
  try {
    return await request(method, path, body, background);
  } catch (e) {
    if (e.code === 'step_up_required') {
      if (await stepUp()) return request(method, path, body);
      throw new ApiError(403, 'cancelled', 'Cancelled.');
    }
    if (e.status === 401 && e.code === 'unauthenticated' && session.state?.authenticated) {
      window.dispatchEvent(new Event('eg:signed-out'));
    }
    throw e;
  }
}
// The last answer to each read, kept in memory only so a screen can open at once and then refresh.
// It is emptied when the owner signs out and is never written to the device.
const seen = new Map();
export const remembered = (path) => seen.get(path);
export const forgetAll = () => seen.clear();
api.get = async (p, { background = false } = {}) => {
  const who = session.state?.csrf;
  const data = await api('GET', p, undefined, background);
  if (who && who === session.state?.csrf && !/\/(history|summary|marks|log)\?/.test(p)) seen.set(p, data);
  return data;
};
api.post = (p, b) => api('POST', p, b);
api.patch = (p, b) => api('PATCH', p, b);
api.put = (p, b) => api('PUT', p, b);
api.del = (p, b) => api('DELETE', p, b);

/** Ask for a fresh authenticator code before a sensitive action. Resolves true once confirmed. */
function stepUp() {
  return new Promise((resolve) => {
    const input = h('input.input.code', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: '000000', 'aria-label': 'Authenticator code' });
    const err = h('p.error');
    const submit = async (close) => {
      err.textContent = '';
      try {
        await request('POST', '/api/auth/stepup', { code: input.value.trim() });
        close(true);
      } catch (e) {
        err.textContent = e.message;
        input.select();
      }
    };
    const m = modal({
      title: 'Confirm it is you',
      body: h('div.col', h('p.muted', 'This action changes who or what can reach your systems. Enter the current code from your authenticator app.'), input,
        h('p.hint', `No authenticator app at hand? Sign out and sign in again with one of your recovery codes. For ${session.state?.stepUpMinutes ?? 10} minutes after that, this question doesn’t come.`)),
      error: err,
      onClose: (r) => resolve(r === true),
      actions: [{ label: 'Cancel' }, { label: 'Confirm', kind: 'primary', run: submit }],
    });
    input.addEventListener('keydown', (e) => e.key === 'Enter' && submit(m.close));
  });
}
