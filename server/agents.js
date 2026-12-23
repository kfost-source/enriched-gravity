// SPDX-License-Identifier: AGPL-3.0-or-later
// Which AI service is behind a connection.
//
// An app's own name proves nothing: anything may register as "ChatGPT". What does
// identify a hosted service is the address the authorization code is sent back to,
// so only an exact match with a callback the service documents earns its label.
//   Claude:  https://claude.com/docs/connectors/building/authentication
//   ChatGPT: https://developers.openai.com/plugins/build/auth
export const AGENTS = {
  claude: { name: 'Claude', callbacks: [/^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/] },
  chatgpt: {
    name: 'ChatGPT',
    callbacks: [/^https:\/\/chatgpt\.com\/connector_platform_oauth_redirect$/, /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/],
  },
};
export const isAgent = (id) => typeof id === 'string' && Object.hasOwn(AGENTS, id);

/** 'claude', 'chatgpt', or null when any of the addresses belongs to neither or they are mixed. */
export function agentForRedirects(uris) {
  if (!Array.isArray(uris) || !uris.length) return null;
  for (const [id, a] of Object.entries(AGENTS)) {
    if (uris.every((u) => typeof u === 'string' && a.callbacks.some((rx) => rx.test(u)))) return id;
  }
  return null;
}

/** A name an app chose for itself, without anything that could dress up the text around it. */
export const plainName = (name) => String(name).replace(/["\u201c\u201d\u2190-\u21ff\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/ {2,}/g, ' ').trim() || 'Unnamed app';

/** What a registered app is called wherever its own word is not enough. */
export function appLabel(client) {
  const agent = agentForRedirects(client.redirectUris);
  return agent ? AGENTS[agent].name : `Other app: ${plainName(client.name)}`;
}

/**
 * The name used for a connection in the audit trail and on designs.
 * Sign-ins with a recognised callback carry the service's name; any other sign-in
 * says "Other app" first, so a self-chosen name cannot pass for one of them.
 * Access tokens are named by the owner.
 */
export function connectionLabel(token) {
  const agent = isAgent(token.agent) ? AGENTS[token.agent].name : null;
  if (token.kind === 'oauth') return agent ? token.name : `Other app: ${token.name}`;
  if (!agent || token.name.toLowerCase().includes(agent.toLowerCase())) return token.name;
  return `${agent}: ${token.name}`;
}
