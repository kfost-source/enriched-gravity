// SPDX-License-Identifier: AGPL-3.0-or-later
// Same-origin API client: CSRF headers on every call, and a transparent
// "confirm with your authenticator" prompt when an action needs it.
import { h, modal, setHubTime } from './dom.js';

export const session = { state: null };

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
for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, () => (touched = true), { capture: true, passive: true });

async function request(method, path, body, background) {
  const headers = { 'X-EG-Request': 'fetch' };
  const passive = background && !touched;
  if (passive) headers['X-EG-Background'] = '1';
  touched = false;
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  if (session.state?.csrf) headers['X-EG-CSRF'] = session.state.csrf;
  let res;
  try {
    // Without a limit, a dead connection can leave a press waiting for minutes and then deliver it.
    const signal = /\/commands$|^\/api\/state$/.test(path) ? AbortSignal.timeout(10_000) : undefined;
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
  if (!res.ok) throw new ApiError(res.status, data?.error, data?.message);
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
  if (who && who === session.state?.csrf && !/\/(history|summary)\?/.test(p)) seen.set(p, data);
  return data;
};
api.post = (p, b) => api('POST', p, b);
api.patch = (p, b) => api('PATCH', p, b);
api.put = (p, b) => api('PUT', p, b);
api.del = (p) => api('DELETE', p);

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
      body: h('div.col', h('p.muted', 'This action changes who or what can reach your systems. Enter the current code from your authenticator app.'), input, err),
      onClose: (r) => resolve(r === true),
      actions: [{ label: 'Cancel' }, { label: 'Confirm', kind: 'primary', run: submit }],
    });
    input.addEventListener('keydown', (e) => e.key === 'Enter' && submit(m.close));
  });
}
