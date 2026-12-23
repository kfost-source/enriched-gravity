// SPDX-License-Identifier: AGPL-3.0-or-later
// The addresses around an AI connection: the one an app returns to, and the hub's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressProblem } from '../server/address.js';
import { Hub, sha256 } from './support/hub.js';

test('a program on this computer may return to another port, and nothing else may differ', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const verifier = 'v'.repeat(64);
  const connect = async (registered, asked) => {
    await owner.call('POST', '/api/ai/pairing', { open: true });
    const { client_id } = (await hub.json('POST', '/oauth/register', { client_name: 'Program', redirect_uris: [registered] })).data;
    const ask = { client_id, redirect_uri: asked, response_type: 'code', code_challenge: sha256(verifier, 'base64url'), code_challenge_method: 'S256' };
    const answer = await owner.call('POST', '/api/oauth/decision', { ...ask, approve: true, grant: ['read'] });
    return { answer, client_id };
  };
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    for (const from of ['', ':33418']) {
      const asked = `http://${host}:41999/callback`;
      const { answer, client_id } = await connect(`http://${host}${from}/callback`, asked);
      assert.equal(answer.status, 200, asked);
      const back = new URL(answer.data.redirect);
      assert.equal(back.origin, `http://${host}:41999`);
      const swap = (redirect_uri) => hub.form('/oauth/token', { grant_type: 'authorization_code', code: back.searchParams.get('code'), client_id, redirect_uri, code_verifier: verifier });
      assert.equal((await swap(asked)).status, 200);
    }
    await hub.advance(11 * 60_000); // registering is limited to 10 in 10 minutes
    await owner.stepUp();
  }
  const local = 'http://localhost:33418/callback';
  const refused = [
    [local, 'http://127.0.0.1:33418/callback'], [local, 'http://localhost:41999/other'], [local, 'http://localhost:41999/callback?x=1'], [local, 'http://localhost:41999/callback#x'],
    [local, 'https://localhost:41999/callback'], [local, 'http://localhost:80@evil.example/callback'], [local, 'http://localhost.evil.example:33418/callback'], [local, 'http://localhost:99999/callback'],
    [local, ['http://localhost:41999/callback']],
    ['https://localhost:33418/callback', 'https://localhost:41999/callback'],
    ['https://hub.example.org/callback', 'https://hub.example.org:8443/callback'],
    ['https://claude.ai/api/mcp/auth_callback', 'https://claude.ai:8443/api/mcp/auth_callback'],
  ];
  for (const [i, [registered, asked]] of refused.entries()) {
    if (i === 6) {
      await hub.advance(11 * 60_000);
      await owner.stepUp();
    }
    const { answer } = await connect(registered, asked);
    assert.deepEqual([answer.status, answer.data.error], [400, 'bad_redirect'], String(asked));
  }
});

test('the hub knows which of its addresses the internet cannot reach', () => {
  const expected = {
    'this-computer': ['http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787', 'https://localhost', 'https://hub.localhost', 'https://127.0.0.2', 'https://[::ffff:127.0.0.1]'],
    private: ['https://192.168.1.20', 'https://10.0.0.5:8443', 'https://172.20.0.1', 'https://100.100.1.1', 'https://169.254.1.1', 'https://[fd00::5]', 'https://[fe80::1]', 'https://[::ffff:192.168.1.20]', 'https://hub', 'https://hub.local', 'https://hub.home.arpa', 'https://hub.lan:8443', 'https://HUB.LAN.', 'https://hub.fritz.box', 'https://hub.corp'],
    port: ['https://hub.example.org:8443', 'https://203.0.113.7:8443'],
    null: ['https://hub.example.org', 'https://hub.example.org:443', 'https://172.32.0.1', 'https://[2001:db8::1]', 'https://local.example.org', 'https://mylan.example.org'],
  };
  for (const [problem, origins] of Object.entries(expected)) for (const origin of origins) assert.equal(String(addressProblem(origin)), problem, origin);
});

test('the connection page is told', async (t) => {
  for (const [EG_ORIGIN, problem] of [[undefined, 'this-computer'], ['https://hub.lan', 'private'], ['https://hub.example.org:8443', 'port'], ['https://hub.example.org', null]]) {
    const { owner } = await Hub.claimed(t, EG_ORIGIN ? { EG_ORIGIN } : {});
    assert.equal((await owner.call('GET', '/api/ai/connections')).data.address, problem);
  }
});
