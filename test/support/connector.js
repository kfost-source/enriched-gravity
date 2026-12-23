// SPDX-License-Identifier: AGPL-3.0-or-later
// The connector side of the sign-in for AI apps (OAuth with PKCE).
import { sha256 } from './hub.js';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const verifier = 'v'.repeat(64);

/** Register an app the way Claude does, and the steps to connect it. */
export async function connect(hub, owner) {
  const register = (uris = [CALLBACK]) => hub.json('POST', '/oauth/register', { client_name: 'Claude', redirect_uris: uris });
  await owner.call('POST', '/api/ai/pairing', { open: true });
  const { client_id } = (await register()).data;
  const ask = { client_id, redirect_uri: CALLBACK, response_type: 'code', code_challenge: sha256(verifier, 'base64url'), code_challenge_method: 'S256' };
  const decide = (extra) => owner.call('POST', '/api/oauth/decision', { ...ask, approve: true, grant: ['read'], ...extra });
  const code = async (extra) => new URL((await decide(extra)).data.redirect).searchParams.get('code');
  const exchange = (c, extra) => hub.form('/oauth/token', { grant_type: 'authorization_code', code: c, client_id, redirect_uri: CALLBACK, code_verifier: verifier, ...extra });
  const refresh = (refresh_token, extra) => hub.form('/oauth/token', { grant_type: 'refresh_token', refresh_token, ...extra });
  return { register, client_id, ask, decide, code, exchange, refresh };
}
