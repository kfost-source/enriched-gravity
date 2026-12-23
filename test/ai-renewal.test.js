// SPDX-License-Identifier: AGPL-3.0-or-later
// A connected app renews its access every hour. When the hub's answer gets lost on the way, the app
// asks again with a token it has already used. That is allowed once, and within narrow limits.
// Anything else looks like a stolen token and ends the connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, HOUR, SECOND } from './support/hub.js';
import { connect } from './support/connector.js';

/** A connected app that has just renewed its access: `old` is spent, `lost` never arrived. */
async function renewed(t, grant = ['read', 'design']) {
  const { hub, owner } = await Hub.claimed(t);
  const app = await connect(hub, owner);
  const old = (await app.exchange(await app.code({ grant }))).data;
  const renew = (token, extra) => app.refresh(token.refresh_token, { client_id: app.client_id, ...extra });
  await hub.advance(HOUR + SECOND);
  const lost = (await renew(old)).data;
  assert.ok(lost.access_token);
  const works = async (token) => (await hub.mcp(token.access_token, 'ping')).status === 200;
  const connected = async () => (await owner.call('GET', '/api/ai/connections')).data.tokens.length;
  const audited = async (what) => (await owner.call('GET', '/api/security')).data.audit.filter((e) => e.action === what).length;
  return { hub, owner, app, old, lost, renew, works, connected, audited };
}

test('a renewal whose answer was lost can be asked for once more', async (t) => {
  const { hub, old, lost, renew, works, connected, audited } = await renewed(t);
  await hub.advance(55 * SECOND);
  await hub.restart();
  const again = await renew(old);
  assert.equal(again.status, 200);
  assert.equal(again.data.scope, 'read design', 'with the same permissions');
  assert.notEqual(again.data.access_token, lost.access_token);
  assert.equal(await works(lost), false, 'the pair nobody used has stopped working');
  assert.equal(await works(again.data), true);
  assert.equal(await connected(), 1);
  assert.deepEqual([await audited('oauth_refresh_retry'), await audited('oauth_refresh_reuse')], [1, 0]);

  // The next renewal is an ordinary one, and its answer may get lost too.
  await hub.advance(HOUR + SECOND);
  assert.equal((await renew(again.data)).status, 200);
  assert.equal((await renew(again.data)).status, 200);
  assert.equal(await connected(), 1);
});

const TOO_FAR = {
  'a second time': async ({ old, renew }) => {
    assert.equal((await renew(old)).status, 200);
    return renew(old);
  },
  'after a minute': async ({ hub, old, renew }) => {
    await hub.advance(61 * SECOND);
    return renew(old);
  },
  'after the new access was used': async ({ old, lost, renew, works }) => {
    assert.equal(await works(lost), true);
    return renew(old);
  },
  'after the new access was used, also right after the old one was': async ({ hub, lost, renew, works }) => {
    assert.equal(await works(lost), true);
    const next = (await renew(lost)).data;
    assert.equal(await works(next), true);
    await hub.advance(SECOND);
    return renew(lost);
  },
  'after the clock was set back': async ({ hub, old, renew }) => {
    await hub.setClock(-600 * SECOND);
    await hub.advance(61 * SECOND); // more than the minute allowed, although the date says less
    return renew(old);
  },
  'after the new access was renewed in turn': async ({ old, lost, renew }) => {
    assert.equal((await renew(lost)).status, 200);
    return renew(old);
  },
  'by another app': ({ old, renew }) => renew(old, { client_id: 'egc_other' }),
  'without saying which app': ({ old, app }) => app.refresh(old.refresh_token),
  'for another address': ({ old, renew }) => renew(old, { resource: 'https://other.example.org/mcp' }),
  'with the pair that was replaced': async ({ old, lost, renew }) => {
    assert.equal((await renew(old)).status, 200);
    return renew(lost);
  },
};
for (const [how, attempt] of Object.entries(TOO_FAR)) {
  test(`a spent token ends the connection when it is used ${how}`, async (t) => {
    const all = await renewed(t);
    const answer = await attempt(all);
    assert.equal(answer.status, 400);
    assert.equal(answer.data.error, 'invalid_grant');
    assert.equal(await all.connected(), 0);
    assert.equal(await all.works(all.lost), false);
    assert.equal(await all.audited('oauth_refresh_reuse'), 1);
  });
}

test('renewals at the same moment never leave two working pairs', async (t) => {
  const { hub, renew, works, connected, lost } = await renewed(t);
  assert.equal(await works(lost), true);
  await hub.advance(HOUR + SECOND);
  const two = await Promise.all([renew(lost), renew(lost)]);
  assert.deepEqual(two.map((r) => r.status), [200, 200]);
  const working = [];
  for (const r of two) if (await works(r.data)) working.push(r.data);
  assert.equal(working.length, 1);
  assert.equal(await connected(), 1);

  await hub.advance(HOUR + SECOND);
  const three = await Promise.all([1, 2, 3].map(() => renew(working[0])));
  assert.deepEqual(three.map((r) => r.status).sort(), [200, 200, 400]);
  for (const r of three.filter((x) => x.status === 200)) assert.equal(await works(r.data), false);
  assert.equal(await connected(), 0, 'a third use is one too many');
});
