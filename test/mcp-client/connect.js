// SPDX-License-Identifier: AGPL-3.0-or-later
// Connects independent clients to a real hub: the official MCP client libraries (open source), in
// the version most programs use and in the newest one. They find the sign-in, register, renew their
// access and call tools by themselves, so this shows whether the hub follows the standard, and not
// only our own reading of it. Nothing leaves this computer.
//
// `npm test` does not run this, because the app itself has no dependencies. To run it:
//   cd test/mcp-client && npm ci --ignore-scripts && node --test connect.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as v2 from '@modelcontextprotocol/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HOUR, Hub } from '../support/hub.js';

const LIBRARIES = {
  'version 1': { Client, Transport: StreamableHTTPClientTransport },
  'version 2': { Client: v2.Client, Transport: v2.StreamableHTTPClientTransport },
  'version 2, asking for the newest protocol first': { Client: v2.Client, Transport: v2.StreamableHTTPClientTransport, options: { versionNegotiation: { mode: 'auto' } } },
};

/** What a program keeps between its runs. */
class Kept {
  constructor(redirectUrl) {
    this.redirectUrl = redirectUrl;
    this.asked = [];
  }
  get clientMetadata() {
    return { client_name: 'Independent client', redirect_uris: [String(this.redirectUrl)], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }
  state = () => 'a-state';
  clientInformation = () => this.client;
  saveClientInformation = (c) => void (this.client = c);
  tokens = () => this.saved;
  saveTokens = (t) => void (this.saved = t);
  redirectToAuthorization = (url) => void this.asked.push(new URL(url));
  saveCodeVerifier = (v) => void (this.verifier = v);
  codeVerifier = () => this.verifier;
}

for (const [name, { Client: Any, Transport, options }] of Object.entries(LIBRARIES)) {
  const open = async (t, hub, kept) => {
    const client = new Any({ name: 'independent', version: '1.0.0' }, options);
    const transport = new Transport(new URL(`${hub.origin}/mcp`), { authProvider: kept });
    t.after(() => client.close());
    return { client, transport, connect: () => client.connect(transport) };
  };
  /** The owner's side: what the consent page does. Returns what comes back to the program. */
  const approve = async (owner, kept, grant = ['read', 'design']) => {
    const request = Object.fromEntries(kept.asked.at(-1).searchParams);
    const seen = await owner.call('POST', '/api/oauth/inspect', request);
    assert.equal(seen.status, 200, JSON.stringify(seen.data));
    const done = await owner.call('POST', '/api/oauth/decision', { ...request, approve: true, grant });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    return { back: new URL(done.data.redirect).searchParams, requested: seen.data.requested };
  };
  const signIn = async (t, hub, owner, kept, grant) => {
    const first = await open(t, hub, kept);
    await assert.rejects(first.connect(), /[Uu]nauthorized/);
    const { back, requested } = await approve(owner, kept, grant);
    assert.equal(back.get('state'), 'a-state');
    await first.transport.finishAuth(name === 'version 1' ? back.get('code') : back);
    const second = await open(t, hub, kept);
    await second.connect();
    return { client: second.client, requested };
  };
  const text = (r) => r.content[0].text;

  test(`${name}: sign in, use the tools, and stay connected`, async (t) => {
    const { hub, owner } = await Hub.claimed(t);
    const project = await owner.project();
    const kept = new Kept('http://localhost:33418/callback');
    await owner.call('POST', '/api/ai/pairing', { open: true });
    const { client, requested } = await signIn(t, hub, owner, kept);
    assert.deepEqual(requested, ['read', 'design'], 'Control is never asked for');
    t.diagnostic(`protocol ${client.getNegotiatedProtocolVersion?.() ?? 'unknown'}, asked for resource ${kept.asked[0].searchParams.get('resource')}`);

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((x) => x.name).includes('send_command'), false);
    assert.ok(tools.length >= 7 && tools.every((x) => x.title && typeof x.annotations.readOnlyHint === 'boolean'));
    assert.match(text(await client.callTool({ name: 'get_design_guide', arguments: {} })), /channel/);
    assert.equal(JSON.parse(text(await client.callTool({ name: 'list_projects', arguments: {} }))).projects.length, 1);
    const refused = await client.callTool({ name: 'send_command', arguments: { project_id: project.id, channel: 'refill', value: 1 } });
    assert.equal(refused.isError, true);

    const before = kept.saved.access_token;
    await hub.advance(HOUR + 60_000);
    assert.ok(await client.callTool({ name: 'list_projects', arguments: {} }));
    assert.notEqual(kept.saved.access_token, before, 'it has renewed its access by itself');
    await hub.restart();
    const later = await open(t, hub, kept);
    await later.connect();
    assert.ok((await later.client.listTools()).tools.length);
    assert.equal(kept.asked.length, 1, 'the owner was asked only once');
  });

  test(`${name}: a program on this computer may come back on another port`, async (t) => {
    const { hub, owner } = await Hub.claimed(t);
    const kept = new Kept('http://localhost:33418/callback');
    await owner.call('POST', '/api/ai/pairing', { open: true });
    await signIn(t, hub, owner, kept);
    kept.saved = undefined;
    kept.redirectUrl = 'http://localhost:41999/callback';
    await signIn(t, hub, owner, kept);
  });

  test(`${name}: while the pairing window is closed it is told why`, async (t) => {
    const { hub } = await Hub.claimed(t);
    const { connect } = await open(t, hub, new Kept('http://localhost:33418/callback'));
    const error = await connect().then(() => null, (e) => e);
    t.diagnostic(`${error?.name}: ${error?.message}`);
    assert.match(String(error?.message), /pairing window/);
  });
}
