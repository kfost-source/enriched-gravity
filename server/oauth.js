// SPDX-License-Identifier: AGPL-3.0-or-later
// How AI agents get access: scoped bearer tokens for the MCP endpoint.
//  - Static tokens the owner creates (Claude Code, the local stdio bridge).
//  - OAuth 2.1 (authorization code + PKCE, public clients, dynamic registration)
//    for Claude connectors. Registration is closed unless the owner opens a
//    short pairing window, and every grant needs the owner's explicit consent.
import crypto from 'node:crypto';
import { cfg } from './config.js';
import { col, audit, transaction } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';

const now = S.now;
export const SCOPES = ['read', 'design', 'control'];
const ACCESS_MS = 3_600_000;
const REFRESH_MS = 60 * 86_400_000;
const MCP_URL = `${cfg.origin}/mcp`;

let pairingUntil = 0;
const codes = new Map(); // sha256(code) -> grant, single use, 60 s

const cleanScopes = (list) => SCOPES.filter((s) => (Array.isArray(list) ? list : String(list || '').split(/[\s,]+/)).includes(s));

/** Resolve the bearer token on a request, or throw the 401 that tells MCP clients where to authorise. */
export function authenticateBearer(ctx) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(String(ctx.req.headers.authorization || ''));
  const deny = () => {
    const e = new HttpError(401, 'unauthorized', 'A valid access token is required.');
    e.headers = { 'WWW-Authenticate': `Bearer resource_metadata="${cfg.origin}/.well-known/oauth-protected-resource"` };
    return e;
  };
  if (!m) throw deny();
  if (!S.rateLimit(`bearer:${ctx.ip}`, 600, 60_000)) throw new HttpError(429, 'rate_limited');
  const h = S.sha256(m[1]);
  const t = col.tokens.find((x) => x.hash === h);
  if (!t || (t.expires && t.expires < now())) {
    if (!S.rateLimit(`bearer-fail:${ctx.ip}`, 20, 15 * 60_000)) throw new HttpError(429, 'rate_limited');
    throw deny();
  }
  if (now() - (t.lastUsed || 0) > 60_000) {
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

function checkRequest(q) {
  const client = col.oauthClients.get(String(q.client_id || ''));
  if (!client) throw new HttpError(400, 'unknown_client', 'This app is not registered here. Open a pairing window on the AI connection page and connect again.');
  if (!client.redirectUris.includes(q.redirect_uri)) throw new HttpError(400, 'bad_redirect', 'The return address does not match the one this app registered.');
  if (q.response_type !== 'code') throw new HttpError(400, 'unsupported_response_type');
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(q.code_challenge || ''))) {
    throw new HttpError(400, 'pkce_required', 'This app did not send a valid PKCE challenge.');
  }
  if (q.state !== undefined && (typeof q.state !== 'string' || q.state.length > 512)) throw new HttpError(400, 'bad_state');
  return client;
}

function issue(token) {
  const access = `egat_${S.rid(32)}`;
  const refresh = `egrt_${S.rid(32)}`;
  col.tokens.put(token.id, {
    ...token,
    prevRefreshHash: token.refreshHash || null,
    hash: S.sha256(access),
    refreshHash: S.sha256(refresh),
    expires: now() + ACCESS_MS,
    refreshExpires: now() + REFRESH_MS,
  });
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: token.scopes.join(' ') };
}

const tokenError = (error, description, status = 400) => ({ __status: status, body: { error, error_description: description } });

setInterval(() => {
  const t = now();
  for (const [k, g] of codes) if (g.exp < t) codes.delete(k);
  for (const x of col.tokens.all()) {
    if (x.kind === 'oauth' ? x.refreshExpires < t : x.expires && x.expires < t) col.tokens.del(x.id);
  }
  // Registered apps that never completed a grant are forgotten after a day.
  for (const c of col.oauthClients.all()) {
    if (t - c.created > 86_400_000 && !col.tokens.find((x) => x.clientId === c.id)) col.oauthClients.del(c.id);
  }
}, 60_000).unref();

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
  }));

  /* ----- dynamic client registration (RFC 7591): only inside a pairing window ----- */
  route('POST', '/oauth/register', { auth: 'open' }, (ctx) => {
    if (!S.rateLimit(`dcr:${ctx.ip}`, 10, 600_000)) throw new HttpError(429, 'rate_limited');
    if (pairingUntil < now()) {
      return tokenError('access_denied', 'Registration is closed. The owner must open a pairing window in Enriched Gravity (AI connection page) first.', 403);
    }
    const uris = ctx.body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(validRedirect)) {
      return tokenError('invalid_redirect_uri', 'redirect_uris must be 1-5 https (or loopback http) URLs.');
    }
    if (col.oauthClients.all().length >= 25) return tokenError('access_denied', 'Too many registered apps.', 403);
    const client = { id: `egc_${S.rid(12)}`, name: S.cleanText(ctx.body.client_name, 80, 'Unnamed app'), redirectUris: uris, created: now(), ip: ctx.ip };
    col.oauthClients.put(client.id, client);
    audit('anonymous', 'oauth_client_registered', `"${client.name}" → ${new URL(uris[0]).host}`, ctx.ip);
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
  route('POST', '/api/oauth/inspect', { auth: 'session' }, (ctx) => {
    const client = checkRequest(ctx.body);
    return {
      client: { name: client.name, redirectHost: new URL(ctx.body.redirect_uri).host, registered: client.created },
      requested: cleanScopes(ctx.body.scope),
    };
  });

  route('POST', '/api/oauth/decision', { auth: 'sudo' }, (ctx) => {
    const q = ctx.body;
    const client = checkRequest(q);
    const back = new URL(q.redirect_uri);
    if (q.state) back.searchParams.set('state', q.state);
    if (q.approve !== true) {
      back.searchParams.set('error', 'access_denied');
      audit('owner', 'oauth_denied', `"${client.name}"`, ctx.ip);
      return { redirect: back.toString() };
    }
    const scopes = cleanScopes(q.grant);
    if (!scopes.includes('read')) throw new HttpError(400, 'bad_scopes', 'A connection needs at least the read permission.');
    const code = S.rid(32);
    codes.set(S.sha256(code), { clientId: client.id, redirectUri: q.redirect_uri, challenge: q.code_challenge, scopes, exp: now() + 60_000 });
    back.searchParams.set('code', code);
    audit('owner', 'oauth_approved', `"${client.name}" granted: ${scopes.join(', ')}`, ctx.ip);
    return { redirect: back.toString() };
  });

  /* ----- token endpoint ----- */
  route('POST', '/oauth/token', { auth: 'open', form: true }, (ctx) => {
    if (!S.rateLimit(`token:${ctx.ip}`, 60, 600_000)) throw new HttpError(429, 'rate_limited');
    const b = ctx.body;
    const headers = { __headers: { Pragma: 'no-cache' } };
    if (b.grant_type === 'authorization_code') {
      const key = S.sha256(String(b.code || ''));
      const g = codes.get(key);
      codes.delete(key); // single use, whatever happens next
      if (!g || g.exp < now()) return tokenError('invalid_grant', 'The authorization code is invalid or has expired.');
      if (g.clientId !== b.client_id || g.redirectUri !== b.redirect_uri) return tokenError('invalid_grant', 'client_id or redirect_uri does not match.');
      const verifier = String(b.code_verifier || '');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !S.safeEqual(crypto.createHash('sha256').update(verifier).digest('base64url'), g.challenge)) {
        return tokenError('invalid_grant', 'PKCE verification failed.');
      }
      const client = col.oauthClients.get(g.clientId);
      if (!client) return tokenError('invalid_client', 'Unknown client.', 401);
      const token = { id: `t_${S.rid(9)}`, kind: 'oauth', name: client.name, clientId: client.id, scopes: g.scopes, created: now(), lastUsed: 0 };
      return { ...headers, ...issue(token) };
    }
    if (b.grant_type === 'refresh_token') {
      const h = S.sha256(String(b.refresh_token || ''));
      const reused = col.tokens.find((x) => x.kind === 'oauth' && x.prevRefreshHash === h);
      if (reused) {
        // A rotated refresh token came back: assume it leaked and end the whole grant.
        col.tokens.del(reused.id);
        audit('system', 'oauth_refresh_reuse', `"${reused.name}" revoked`, ctx.ip);
        return tokenError('invalid_grant', 'Refresh token reuse detected. Connect again.');
      }
      const token = col.tokens.find((x) => x.kind === 'oauth' && x.refreshHash === h);
      if (!token || token.refreshExpires < now() || (b.client_id && b.client_id !== token.clientId)) return tokenError('invalid_grant', 'The refresh token is invalid or has expired.');
      return { ...headers, ...issue(token) };
    }
    return tokenError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  });

  /* ----- owner's view of connections ----- */
  route('GET', '/api/ai/connections', { auth: 'session' }, () => ({
    mcpUrl: MCP_URL,
    reachable: !cfg.loopback,
    pairingUntil: pairingUntil > now() ? pairingUntil : 0,
    scopes: SCOPES,
    tokens: col.tokens
      .all()
      .sort((a, b) => b.created - a.created)
      .map((t) => ({ id: t.id, name: t.name, kind: t.kind, scopes: t.scopes, created: t.created, lastUsed: t.lastUsed || null, expires: t.kind === 'oauth' ? t.refreshExpires : t.expires || null })),
  }));

  route('POST', '/api/ai/pairing', { auth: 'sudo' }, (ctx) => {
    pairingUntil = ctx.body.open === false ? 0 : now() + 10 * 60_000;
    audit('owner', 'pairing_window', pairingUntil ? 'opened for 10 minutes' : 'closed', ctx.ip);
    return { pairingUntil };
  });

  route('POST', '/api/ai/tokens', { auth: 'sudo' }, (ctx) => {
    if (col.tokens.all().length >= 30) throw new HttpError(400, 'too_many_tokens', 'Remove an old connection first.');
    const scopes = cleanScopes(ctx.body.scopes);
    if (!scopes.includes('read')) throw new HttpError(400, 'bad_scopes', 'A connection needs at least the read permission.');
    const days = Number(ctx.body.days);
    const secret = `eg_${S.rid(32)}`;
    const t = {
      id: `t_${S.rid(9)}`,
      kind: 'static',
      name: S.cleanText(ctx.body.name, 60, 'Claude'),
      scopes,
      hash: S.sha256(secret),
      created: now(),
      lastUsed: 0,
      expires: Number.isFinite(days) && days > 0 ? now() + Math.min(days, 365) * 86_400_000 : null,
    };
    transaction(() => {
      col.tokens.put(t.id, t);
      audit('owner', 'token_created', `"${t.name}": ${scopes.join(', ')}`, ctx.ip);
    });
    return { id: t.id, token: secret }; // shown once; only its hash is kept
  });

  route('DELETE', '/api/ai/tokens/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const t = col.tokens.get(ctx.params.id);
    if (!t) throw new HttpError(404, 'not_found');
    transaction(() => {
      col.tokens.del(t.id);
      if (t.clientId && !col.tokens.find((x) => x.clientId === t.clientId)) col.oauthClients.del(t.clientId);
      audit('owner', 'token_revoked', `"${t.name}"`, ctx.ip);
    });
    return { ok: true };
  });
}
