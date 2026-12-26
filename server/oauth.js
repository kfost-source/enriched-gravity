// SPDX-License-Identifier: AGPL-3.0-or-later
// How AI agents get access: scoped bearer tokens for the MCP endpoint.
//  - Static tokens the owner creates (command-line agents, the local stdio bridge).
//  - OAuth 2.1 (authorization code + PKCE, public clients, dynamic registration)
//    for Claude, ChatGPT and other MCP clients. Registration is closed unless the
//    owner opens a short pairing window, every grant needs the owner's explicit
//    consent, and every grant is bound to this hub's own MCP address (RFC 8707).
import crypto from 'node:crypto';
import { addressProblem } from './address.js';
import { cfg } from './config.js';
import { col, audit, transaction } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { dateOf, lived, mayClean } from './lived.js';
import { AGENTS, agentForRedirects, appLabel, connectionLabel, isAgent, plainName } from './agents.js';

const now = S.now; // for dates to show. Whatever expires goes by lived()
export const SCOPES = ['read', 'design', 'control'];
/**
 * What "Read" covers has grown: since version 2 also alerts, schedules, limits and the emergency stop. A connection has
 * the version (`reads`) that its owner agreed to. The text is in public/js/views/ai.js.
 */
export const READS = 2;
export const readsAll = (token) => token.reads === READS;
const ACCESS_MS = 3_600_000;
const REFRESH_MS = 60 * 86_400_000;
const RETRY_MS = 60_000; // how long a lost answer to a renewal can be asked for again
const MCP_URL = `${cfg.origin}/mcp`;
const MAX_WAITING = 25; // apps that registered but never connected
const FORGET_UNUSED_MS = 86_400_000; // registered, never connected
const FORGET_ENDED_MS = 90 * 86_400_000; // connected once, since revoked or expired

let pairingUntil = 0;
let pairingAgent = null; // the service the open window is for; null accepts any app
const pairingOpen = () => pairingUntil > lived();
const reviewed = new Set(); // ids of unconnected apps the owner has opened the consent screen for
const codes = new Map(); // sha256(code) -> grant, single use, 60 s

/** RFC 8707: a client that names a resource must name this hub's MCP endpoint. */
const forThisHub = (resource) => resource === undefined || resource === MCP_URL || resource === `${MCP_URL}/`;
const agentOf = (client) => agentForRedirects(client.redirectUris);
const connected = (clientId) => !!col.tokens.find((x) => x.clientId === clientId && x.resource === MCP_URL && x.refreshExpires > lived());

/** Ends one connection: its tokens, and any approval its app has not used yet. */
function endConnection(token) {
  col.tokens.del(token.id);
  for (const [k, g] of codes) if (g.clientId === token.clientId) codes.delete(k);
  const client = col.oauthClients.get(token.clientId);
  if (client && !connected(client.id)) {
    col.oauthClients.update(client.id, { ended: now() });
  }
}

/** Registration is anonymous, so a flood of it must not bury the rest of the audit trail. */
function auditRegistration(action, detail, ip) {
  if (S.rateLimit('dcr-audit', 30, 600_000)) audit('anonymous', action, detail, ip);
  else if (S.rateLimit('dcr-audit-flood', 1, 600_000)) audit('system', 'oauth_registration_flood', 'more than 30 attempts in 10 minutes; the rest are not listed', ip);
}

const cleanScopes = (list) => SCOPES.filter((s) => (Array.isArray(list) ? list : String(list || '').split(/[\s,]+/)).includes(s));

/** Resolve the bearer token on a request, or throw the 401 that tells MCP clients where to authorise. */
export function authenticateBearer(ctx) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(String(ctx.req.headers.authorization || ''));
  const deny = () => {
    const e = new HttpError(401, 'unauthorized', 'A valid access token is required.');
    // Suggests the everyday permissions only. Control is never asked for on the owner's behalf.
    const error = ctx.req.headers.authorization ? 'error="invalid_token", ' : '';
    e.headers = { 'WWW-Authenticate': `Bearer ${error}resource_metadata="${cfg.origin}/.well-known/oauth-protected-resource/mcp", scope="read design"` };
    return e;
  };
  if (!m) throw deny();
  if (!S.rateLimit(`bearer:${S.placeOf(ctx.ip)}`, 600, 60_000)) throw new HttpError(429, 'rate_limited');
  const h = S.sha256(m[1]);
  const t = col.tokens.find((x) => x.hash === h);
  // Sign-in tokens are only good for the address they were granted for (it changes with EG_ORIGIN).
  if (!t || (t.expires && t.expires < lived()) || (t.kind === 'oauth' && t.resource !== MCP_URL)) {
    if (!S.rateLimit(`bearer-fail:${S.placeOf(ctx.ip)}`, 20, 15 * 60_000)) throw new HttpError(429, 'rate_limited');
    throw deny();
  }
  // The app has the newest tokens, so the ones before them can never be needed again.
  if (t.retryHash || Math.abs(now() - (t.lastUsed || 0)) > 60_000) {
    delete t.retryHash;
    t.lastUsed = now();
    col.tokens.put(t.id, t);
  }
  return t;
}

function validRedirect(u) {
  if (typeof u !== 'string' || u.length > 400) return false;
  try {
    const url = new URL(u);
    if (url.hash || url.username || url.password) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The return address must be one the app registered. A program on the owner's own computer gets
 * another free port each time it runs, so there, and only there, the port may differ (RFC 8252, 7.3).
 */
const LOOPBACK_PORT = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])):\d{1,5}(?=[/?]|$)/;
const withoutPort = (u) => u.replace(LOOPBACK_PORT, '$1');
const registeredRedirect = (client, uri) => validRedirect(uri) && client.redirectUris.some((r) => r === uri || withoutPort(r) === withoutPort(uri));

function checkRequest(q) {
  const client = col.oauthClients.get(S.plain(q.client_id));
  if (!client) throw new HttpError(400, 'unknown_client', 'This app is not registered here, or no longer. Remove Enriched Gravity from that app first. Then open AI connection here, press the Connect button for your AI and follow its steps again.');
  // Registering is not enough: anything not connected right now needs an open window for its
  // service, whether it is new, was revoked or ran out. (Ended registrations are kept because
  // ChatGPT registers only once per plugin.)
  if (!connected(client.id) && !(pairingOpen() && (!pairingAgent || pairingAgent === agentOf(client)))) {
    throw new HttpError(400, 'pairing_required', 'The pairing window for this app is closed. In Enriched Gravity, open AI connection, press the Connect button for your AI, then connect again from there.');
  }
  if (!registeredRedirect(client, q.redirect_uri)) throw new HttpError(400, 'bad_redirect', 'The return address does not match the one this app registered.');
  if (q.response_type !== 'code') throw new HttpError(400, 'unsupported_response_type');
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(S.plain(q.code_challenge))) {
    throw new HttpError(400, 'pkce_required', 'This app did not send a valid PKCE challenge.');
  }
  if (!forThisHub(q.resource)) throw new HttpError(400, 'invalid_target', 'This app asked for access to a different address, not this hub.');
  if (q.state !== undefined && (typeof q.state !== 'string' || q.state.length > 512)) throw new HttpError(400, 'bad_state');
  return client;
}

// A refresh token is egrt_ + a part that stays the same for the whole connection + a part that
// changes on every use. Whoever sends the right first part with anything but the newest second
// part is holding a spent token, however old, so only two hashes are needed to notice.
const familyOf = (refresh) => /^egrt_([A-Za-z0-9_-]{22})[A-Za-z0-9_-]{43}$/.exec(refresh)?.[1];

/**
 * Issues the next pair of tokens, in place of the ones before. `previous` is the refresh token just
 * used, if any. Its answer can get lost on the way, so it is remembered as the one that may be sent
 * once more, unless this already is that second time.
 */
function issue(token, previous = '', again = false) {
  const family = familyOf(previous) || S.rid(16);
  const access = `egat_${S.rid(32)}`;
  const refresh = `egrt_${family}${S.rid(32)}`;
  const { prevRefreshHash, retryHash, renewed, ...rest } = token;
  const next = { ...rest, familyHash: S.sha256(family), hash: S.sha256(access), refreshHash: S.sha256(refresh), expires: lived() + ACCESS_MS, refreshExpires: lived() + REFRESH_MS };
  if (familyOf(previous) && !again) Object.assign(next, { retryHash: S.sha256(previous), renewed: lived() });
  // Tokens from version 0.1.0 have no shared part: remember the ones still known.
  if (previous && !familyOf(previous)) next.spentRefreshHashes = [prevRefreshHash, token.refreshHash].filter(Boolean);
  col.tokens.put(token.id, next);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: token.scopes.join(' ') };
}

const tokenError = (error, description, status = 400) => ({ __status: status, body: { error, error_description: description } });

setInterval(() => {
  const t = lived();
  for (const [k, g] of codes) if (g.exp < t) codes.delete(k);
  for (const x of col.tokens.all()) {
    if (x.kind === 'oauth') {
      if (x.refreshExpires < t) endConnection(x);
    } else if (x.expires && x.expires < t) col.tokens.del(x.id);
  }
  // Apps that never completed a sign-in are forgotten after a day, ended connections after 90.
  const today = now();
  if (mayClean()) for (const c of col.oauthClients.all()) {
    const stale = c.granted ? today - (c.ended || today) > FORGET_ENDED_MS : today - c.created > FORGET_UNUSED_MS;
    if (stale && !connected(c.id)) {
      col.oauthClients.del(c.id);
      reviewed.delete(c.id);
    }
  }
}, 60_000).unref();

/** "ChatGPT", then "ChatGPT 2" when a second one is connected at the same time. */
function connectionName(client, except = []) {
  const base = agentOf(client) ? AGENTS[agentOf(client)].name : plainName(client.name);
  const taken = new Set(col.tokens.all().filter((t) => !except.includes(t)).map(connectionLabel));
  let name = base;
  for (let n = 2; taken.has(connectionLabel({ kind: 'oauth', agent: agentOf(client), name })); n++) name = `${base} ${n}`;
  return name;
}

// Connections made by version 0.1.0 have no address, service or label yet.
for (const t of col.tokens.all()) {
  const client = t.kind === 'oauth' && t.resource === undefined && col.oauthClients.get(t.clientId);
  if (!client) continue;
  client.granted ??= t.created;
  col.oauthClients.put(client.id, client);
  t.name = connectionName(client, [t]);
  t.agent = agentOf(client);
  t.resource = MCP_URL;
  col.tokens.put(t.id, t);
}

export function registerOAuth(route) {
  /* ----- discovery (RFC 9728, RFC 8414) ----- */
  const resource = () => ({ resource: MCP_URL, authorization_servers: [cfg.origin], scopes_supported: SCOPES, bearer_methods_supported: ['header'], resource_name: 'Enriched Gravity' });
  route('GET', '/.well-known/oauth-protected-resource', { auth: 'open' }, resource);
  route('GET', '/.well-known/oauth-protected-resource/mcp', { auth: 'open' }, resource);
  route('GET', '/.well-known/oauth-authorization-server', { auth: 'open' }, () => ({
    issuer: cfg.origin,
    authorization_endpoint: `${cfg.origin}/oauth/authorize`,
    token_endpoint: `${cfg.origin}/oauth/token`,
    registration_endpoint: `${cfg.origin}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true, // RFC 9207
  }));

  /* ----- dynamic client registration (RFC 7591): only inside a pairing window ----- */
  route('POST', '/oauth/register', { auth: 'open' }, (ctx) => {
    if (!S.rateLimit(`dcr:${S.placeOf(ctx.ip)}`, 10, 600_000)) throw new HttpError(429, 'rate_limited');
    if (!pairingOpen()) {
      return tokenError('access_denied', 'Registration is closed. The owner must open a pairing window in Enriched Gravity (AI connection page) first.', 403);
    }
    const uris = ctx.body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(validRedirect)) {
      return tokenError('invalid_redirect_uri', 'redirect_uris must be 1-5 https (or loopback http) URLs.');
    }
    const agent = agentForRedirects(uris);
    if (pairingAgent && agent !== pairingAgent) {
      auditRegistration('oauth_client_refused', `${new URL(uris[0]).host}: the window is open for ${AGENTS[pairingAgent].name} only`, ctx.ip);
      return tokenError('access_denied', 'The pairing window is not open for this app.', 403);
    }
    // Strangers can register while a window is open, so they can only push out the
    // oldest app that never connected, and never one the owner is looking at.
    const waiting = col.oauthClients.all().filter((c) => !c.granted && !reviewed.has(c.id)).sort((a, b) => a.created - b.created);
    for (const c of waiting.slice(0, Math.max(0, waiting.length - MAX_WAITING + 1))) col.oauthClients.del(c.id);
    const client = { id: `egc_${S.rid(12)}`, name: S.cleanText(ctx.body.client_name, 80, 'Unnamed app'), redirectUris: uris, created: now(), ip: ctx.ip };
    col.oauthClients.put(client.id, client);
    auditRegistration('oauth_client_registered', `${new URL(uris[0]).host}: ${appLabel(client)}`, ctx.ip);
    return {
      __status: 201,
      body: {
        client_id: client.id,
        client_id_issued_at: Math.floor(client.created / 1000),
        client_name: client.name,
        redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
    };
  });

  /* ----- consent (the /oauth/authorize page is the app itself, signed in) ----- */
  /** Connections of the same service from before. An app that is not known by its address has none: its name proves nothing. */
  const earlier = (client) => (agentOf(client) ? col.tokens.all().filter((t) => t.kind === 'oauth' && t.agent === agentOf(client)) : []);

  route('POST', '/api/oauth/inspect', { auth: 'session' }, (ctx) => {
    const client = checkRequest(ctx.body);
    if (!client.granted) reviewed.add(client.id);
    return {
      client: { name: agentOf(client) ? AGENTS[agentOf(client)].name : plainName(client.name), agent: agentOf(client), redirectHost: new URL(ctx.body.redirect_uri).host, registered: client.created },
      requested: cleanScopes(ctx.body.scope),
      earlier: earlier(client).map((t) => ({ id: t.id, label: connectionLabel(t), created: t.created, lastUsed: t.lastUsed || null })),
    };
  });

  route('POST', '/api/oauth/decision', { auth: 'sudo' }, (ctx) => {
    const q = ctx.body;
    const client = checkRequest(q);
    const back = new URL(q.redirect_uri);
    back.searchParams.set('iss', cfg.origin); // on approval and denial alike
    if (q.state) back.searchParams.set('state', q.state);
    if (q.approve !== true) {
      back.searchParams.set('error', 'access_denied');
      audit('owner', 'oauth_denied', `${back.host}: ${appLabel(client)}`, ctx.ip);
      return { redirect: back.toString() };
    }
    const scopes = cleanScopes(q.grant);
    if (!scopes.includes('read')) throw new HttpError(400, 'bad_scopes', 'A connection needs at least the read permission.');
    // Only what the owner was shown, and only connections of the same service.
    const asked = Array.isArray(q.replaces) ? q.replaces : [], replaces = earlier(client).map((t) => t.id).filter((id) => asked.includes(id));
    const code = S.rid(32);
    codes.set(S.sha256(code), { clientId: client.id, resource: MCP_URL, redirectUri: q.redirect_uri, challenge: q.code_challenge, scopes, replaces, exp: lived() + 60_000 });
    back.searchParams.set('code', code);
    audit('owner', 'oauth_approved', `${back.host}: granted ${scopes.join(', ')} to ${appLabel(client)}`, ctx.ip);
    return { redirect: back.toString() };
  });

  /* ----- token endpoint ----- */
  route('POST', '/oauth/token', { auth: 'open', form: true }, (ctx) => {
    if (!S.rateLimit(`token:${S.placeOf(ctx.ip)}`, 60, 600_000)) throw new HttpError(429, 'rate_limited');
    const b = ctx.body;
    const headers = { __headers: { Pragma: 'no-cache' } };
    if (b.grant_type === 'authorization_code') {
      const key = S.sha256(S.plain(b.code));
      const g = codes.get(key);
      codes.delete(key); // single use, whatever happens next
      if (!g || g.exp < lived()) return tokenError('invalid_grant', 'The authorization code is invalid or has expired.');
      if (g.clientId !== b.client_id || g.redirectUri !== b.redirect_uri) return tokenError('invalid_grant', 'client_id or redirect_uri does not match.');
      const verifier = S.plain(b.code_verifier);
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !S.safeEqual(crypto.createHash('sha256').update(verifier).digest('base64url'), g.challenge)) {
        return tokenError('invalid_grant', 'PKCE verification failed.');
      }
      if (!forThisHub(b.resource)) return tokenError('invalid_target', 'The resource is not this hub.');
      const client = col.oauthClients.get(g.clientId);
      if (!client) return tokenError('invalid_client', 'Unknown client.', 401);
      const before = g.replaces.map((id) => col.tokens.get(id)).filter(Boolean);
      const token = { id: `t_${S.rid(9)}`, kind: 'oauth', name: connectionName(client, before), agent: agentOf(client), clientId: client.id, resource: g.resource, scopes: g.scopes, reads: READS, created: now(), lastUsed: 0 };
      const pair = transaction(() => {
        for (const t of before) {
          endConnection(t);
          audit('owner', 'token_revoked', `"${connectionLabel(t)}", replaced by a new connection`, ctx.ip);
        }
        col.oauthClients.update(client.id, { granted: now(), ended: undefined });
        audit(`ai:${connectionLabel(token)}`, 'oauth_connected', `granted: ${token.scopes.join(', ')}`, ctx.ip);
        return issue(token);
      });
      reviewed.delete(client.id);
      pairingUntil = 0; // paired: no other app can register or ask for approval through this window
      return { ...headers, ...pair };
    }
    if (b.grant_type === 'refresh_token') {
      const sent = S.plain(b.refresh_token);
      const h = S.sha256(sent);
      const family = familyOf(sent) && S.sha256(familyOf(sent));
      const reused = col.tokens.find((x) => x.kind === 'oauth' && x.refreshHash !== h && ((family && x.familyHash === family) || x.prevRefreshHash === h || x.spentRefreshHashes?.includes(h)));
      // The answer to the last renewal may have been lost. The same app may ask once more, shortly
      // after, while nobody has used what it was sent. That unused pair stops working.
      if (reused && reused.retryHash === h && lived() - reused.renewed < RETRY_MS && b.client_id === reused.clientId && reused.resource === MCP_URL && forThisHub(b.resource)) {
        return { ...headers, ...transaction(() => {
          audit(`ai:${connectionLabel(reused)}`, 'oauth_refresh_retry', 'asked again for a renewal it had not used', ctx.ip);
          return issue(reused, sent, true);
        }) };
      }
      if (reused) {
        // A rotated refresh token came back: assume it leaked and end the whole grant.
        transaction(() => {
          endConnection(reused);
          audit('system', 'oauth_refresh_reuse', `"${connectionLabel(reused)}" revoked`, ctx.ip);
        });
        return tokenError('invalid_grant', 'Refresh token reuse detected. Connect again.');
      }
      const token = col.tokens.find((x) => x.kind === 'oauth' && x.refreshHash === h);
      if (!token || token.refreshExpires < lived() || (b.client_id && b.client_id !== token.clientId)) return tokenError('invalid_grant', 'The refresh token is invalid or has expired.');
      if (!forThisHub(b.resource) || token.resource !== MCP_URL) return tokenError('invalid_target', 'The resource is not this hub.');
      return { ...headers, ...issue(token, sent) };
    }
    return tokenError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  });

  /* ----- owner's view of connections ----- */
  route('GET', '/api/ai/connections', { auth: 'session' }, () => ({
    mcpUrl: MCP_URL,
    address: addressProblem(cfg.origin),
    pairingUntil: pairingOpen() ? dateOf(pairingUntil) : 0,
    pairingAgent: pairingOpen() ? pairingAgent : null,
    scopes: SCOPES,
    reads: READS,
    tokens: col.tokens
      .all()
      .sort((a, b) => b.created - a.created)
      .map((t) => ({ id: t.id, name: t.name, label: connectionLabel(t), agent: t.agent || null, kind: t.kind, scopes: t.scopes, readsAll: readsAll(t), created: t.created, lastUsed: t.lastUsed || null, expires: t.kind === 'oauth' ? dateOf(t.refreshExpires) : t.expires ? dateOf(t.expires) : null })),
  }));

  route('POST', '/api/ai/pairing', { auth: 'sudo' }, (ctx) => {
    if (ctx.body.agent !== undefined && !isAgent(ctx.body.agent)) throw new HttpError(400, 'bad_agent', 'Unknown AI service.');
    pairingUntil = ctx.body.open === false ? 0 : lived() + 10 * 60_000;
    pairingAgent = pairingUntil && ctx.body.agent !== undefined ? ctx.body.agent : null;
    audit('owner', 'pairing_window', pairingUntil ? `opened for 10 minutes, for ${pairingAgent ? AGENTS[pairingAgent].name : 'any app'}` : 'closed', ctx.ip);
    return { pairingUntil: pairingUntil && dateOf(pairingUntil), pairingAgent };
  });

  route('POST', '/api/ai/tokens', { auth: 'sudo' }, (ctx) => {
    if (col.tokens.all().length >= 30) throw new HttpError(400, 'too_many_tokens', 'Remove an old connection first.');
    const scopes = cleanScopes(ctx.body.scopes);
    if (!scopes.includes('read')) throw new HttpError(400, 'bad_scopes', 'A connection needs at least the read permission.');
    const days = Number(S.plain(ctx.body.days));
    const secret = `eg_${S.rid(32)}`;
    const t = {
      id: `t_${S.rid(9)}`,
      kind: 'static',
      name: S.cleanText(ctx.body.name, 60, 'AI agent'),
      agent: isAgent(ctx.body.agent) ? ctx.body.agent : null,
      scopes,
      reads: READS,
      hash: S.sha256(secret),
      created: now(),
      lastUsed: 0,
      expires: Number.isFinite(days) && days > 0 ? lived() + Math.min(days, 365) * 86_400_000 : null,
    };
    transaction(() => {
      col.tokens.put(t.id, t);
      audit('owner', 'token_created', `"${connectionLabel(t)}": ${scopes.join(', ')}`, ctx.ip);
    });
    return { id: t.id, token: secret }; // shown once; only its hash is kept
  });

  /** The owner agrees that this connection reads all that "Read" covers now, or takes permissions away. More permissions need a new connection. */
  route('PATCH', '/api/ai/tokens/:id', { auth: 'sudo' }, (ctx) => {
    const t = col.tokens.get(ctx.params.id), b = ctx.body, next = {}, said = [];
    if (!t) throw new HttpError(404, 'not_found');
    if (b.reads !== undefined) {
      if (b.reads !== READS) throw new HttpError(409, 'reads_changed', 'What “Read” covers has changed since. Reload the page and look at it again.');
      if (!readsAll(t)) said.push('may read alerts, schedules, limits and the emergency stop as well');
      next.reads = READS;
    }
    if (b.scopes !== undefined) {
      const scopes = cleanScopes(b.scopes);
      if (!scopes.includes('read')) throw new HttpError(400, 'bad_scopes', 'A connection needs at least the read permission.');
      if (scopes.some((s) => !t.scopes.includes(s))) throw new HttpError(400, 'bad_scopes', 'A permission can only be taken away here. To add one, connect the app again.');
      const gone = t.scopes.filter((s) => !scopes.includes(s));
      if (gone.length) said.push(`no longer has ${gone.join(', ')}`);
      next.scopes = scopes;
    }
    transaction(() => {
      col.tokens.update(t.id, next);
      if (said.length) audit('owner', 'token_changed', `"${connectionLabel(t)}" ${said.join(' and ')}`, ctx.ip);
    });
    return { ok: true };
  });

  route('DELETE', '/api/ai/tokens/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const t = col.tokens.get(ctx.params.id);
    if (!t) throw new HttpError(404, 'not_found');
    transaction(() => {
      endConnection(t);
      audit('owner', 'token_revoked', `"${connectionLabel(t)}"`, ctx.ip);
    });
    return { ok: true };
  });
}
