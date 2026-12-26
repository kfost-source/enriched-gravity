// SPDX-License-Identifier: AGPL-3.0-or-later
// Screen checks: the AI connection page after something is connected, and what an app is asked for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { axeCheck } from './access-check.js';
import { openDatabase } from './database.js';
import { Hub } from './hub.js';

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

/** Signs an app in as Claude does, without a browser: returns the request that the approval page gets. */
async function request(hub) {
  await hub.call('POST', '/api/ai/pairing', { open: true, agent: 'claude' });
  const client = await fetch(`${hub.origin}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE] }) }).then((r) => r.json());
  return { client_id: client.client_id, redirect_uri: CLAUDE, response_type: 'code', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', scope: 'read design', state: 's', resource: `${hub.origin}/mcp` };
}

export async function aiChecks(fx, check, shots, axe) {
  await Promise.all([['desktop', 1366, 900], ['phone', 390, 844]].map(async ([size, width, height]) => {
    const hub = await Hub.create(), source = axe && fs.readFileSync(axe, 'utf8');
    try {
      await hub.start();
      await hub.claim();
      for (const [name, scopes] of [['Laptop', ['read', 'design', 'control']], ['Shed tablet', ['read']]]) await hub.call('POST', '/api/ai/tokens', { name, agent: 'claude', scopes, days: 90 });
      // As approved with an earlier version.
      await hub.stop();
      const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
      db.exec("UPDATE docs SET data = json_remove(data, '$.reads') WHERE col = 'tokens'");
      db.close();
      await hub.start();
      const page = await fx.page({ width, height, cookies: hub.cookies }), tokens = async () => (await hub.call('GET', '/api/ai/connections')).tokens;
      const press = (selector, text) => page.eval(`([...document.querySelectorAll(${JSON.stringify(selector)})].find((b) => b.innerText.includes(${JSON.stringify(text)}) || (b.getAttribute('aria-label') || '').includes(${JSON.stringify(text)})).click(), 1)`);
      const look = async (name) => {
        assert.ok(await page.eval('document.documentElement.scrollWidth <= innerWidth'), `${name} scrolls sideways`);
        if (shots) await page.screenshot(path.join(shots, `${size}-ai-${name}.png`));
        if (source) await axeCheck(page, source);
      };

      await check(`${size}: a connection from before gets the new reading rights with one press, and not without`, async () => {
        await page.goto(`${hub.origin}/#/ai`);
        await page.until(`document.querySelectorAll('main .rows button').length === 2`);
        assert.match(await page.eval(`document.querySelector('main .rows').closest('.card').innerText`), /alerts, schedules, rules, limits and the emergency stop[^]*Shed tablet[^]*Laptop/);
        await look('agree');
        assert.deepEqual((await tokens()).map((t) => t.readsAll), [false, false]);
        await press('main .rows button', 'Shed tablet');
        await page.until(`document.querySelectorAll('main .rows button').length === 1`);
        assert.deepEqual((await tokens()).filter((t) => t.readsAll).map((t) => t.name), ['Shed tablet']);
        await press('main .rows button', 'Laptop');
        await page.until(`!document.querySelector('main .rows button')`);
      });
      await check(`${size}: after connecting, the page says what to do next, and a permission can be taken away`, async () => {
        assert.match(await page.eval(`document.querySelector('main .split .card').innerText`), /start a chat in Claude[^]*Look at my projects/);
        await press('main .table button', 'Permissions');
        await page.until(`document.querySelectorAll('.modal input[type=checkbox]').length === 3`);
        await look('permissions');
        await page.eval(`(document.querySelectorAll('.modal input[type=checkbox]')[2].click(), 1)`);
        await press('.modal .actions button', 'Save');
        await page.until(`!document.querySelector('.modal')`);
        await page.until(`![...document.querySelectorAll('main .table .chip')].some((c) => c.innerText.includes('Control'))`);
        assert.deepEqual((await tokens()).find((t) => t.name === 'Laptop').scopes, ['read', 'design']);
      });
      await check(`${size}: a suggested schedule is marked, shown as plain text, checked and saved, and another is dismissed with one press`, async () => {
        const project = await hub.project('Workshop'), { token } = await hub.call('POST', '/api/ai/tokens', { name: 'Helper', agent: 'claude', scopes: ['read', 'design'], days: 1 });
        const output = project.channelDefs.find((c) => c.kind === 'actuator' && c.type === 'boolean');
        const suggest = async (name, to) => {
          const args = { project_id: project.id, name, reason: '<b>Saves</b> power at night.', type: 'schedule', output: output.key, value: 1, from: '07:00', to };
          const r = await fetch(`${hub.origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_automation', arguments: args } }) }).then((x) => x.json());
          assert.equal(r.result.isError, false, r.result.content[0].text);
        };
        const text = `document.querySelector('main').innerText`, saved = () => hub.call('GET', `/api/projects/${project.id}/automation`);
        await suggest('Run in the morning', '09:00');
        await page.goto(`${hub.origin}/#/p/${project.id}/automation`);
        await page.until(`${text}.includes('Run in the morning')`);
        assert.match(await page.eval(text), /None of them runs[^]*From Claude: Helper[^]*7:00[^]*<b>Saves<\/b> power/);
        await suggest('Run in the evening', '20:00'); // appears by itself
        await page.until(`${text}.includes('Run in the evening')`);
        await look('suggestions');
        await press('main button', 'Check Run in the morning');
        await page.until(`document.querySelector('.modal')`);
        assert.match(await page.eval(`document.querySelector('.modal').innerText`), /Check this schedule[^]*Suggested by Claude: Helper/);
        await hub.call('PUT', `/api/projects/${project.id}/design`, { channels: project.channelDefs.map((c) => (c.key === output.key ? { ...c, label: 'Another pump' } : c)) }); // while it is open
        await press('.modal .actions button', 'Save');
        await page.until(`document.querySelector('.modal').innerText.includes('changed while this was open')`);
        await press('.modal .actions button', 'Cancel');
        await page.until(`!document.querySelector('.modal')`);
        await page.until(`${text}.includes('was changed since') && !document.querySelector('main [aria-label="Check Run in the morning"]')`);
        await suggest('Run in the morning', '09:30'); // the same connection corrects it
        await page.until(`!!document.querySelector('main [aria-label="Check Run in the morning"]')`);
        await press('main button', 'Check Run in the morning');
        await page.until(`document.querySelector('.modal')`);
        const { revision } = (await hub.call('GET', `/api/projects/${project.id}`)).project;
        await hub.call('PUT', `/api/projects/${project.id}/design`, { guide: { summary: 'New', steps: [{ id: 'a', title: 'A' }] } }); // that does not stop it
        assert.notEqual((await hub.call('GET', `/api/projects/${project.id}`)).project.revision, revision);
        await look('suggestion-open');
        await press('.modal .actions button', 'Save');
        await page.until(`!document.querySelector('.modal')`);
        await page.until(`!!document.querySelector('main [aria-label="Edit Run in the morning"]')`);
        await press('main button', 'Dismiss Run in the evening');
        await page.until(`!${text}.includes('Run in the evening')`);
        const { proposals, doc, enabled } = await saved();
        assert.deepEqual([proposals, doc.programs.map((p) => p.name), enabled], [[], ['Run in the morning'], false]);
      });
      await check(`${size}: a page that asks for access says so before the sign-in, too`, async () => {
        const url = `${hub.origin}/oauth/authorize?${new URLSearchParams(await request(hub))}`;
        await page.goto(url);
        await page.until(`document.querySelector('.overlay .card h1')`);
        assert.match(await page.eval(`document.querySelector('.overlay .card').innerText`), /Allow Claude to connect\?[^]*alerts, schedules/);
        assert.doesNotMatch(await page.eval(`document.querySelector('.overlay .card').innerText`), /null|undefined/);
        await look('approve');
        await page.close();
        const stranger = await fx.page({ width, height });
        await stranger.goto(url);
        await stranger.until(`document.querySelector('.gate-panel form')`);
        assert.match(await stranger.eval(`document.querySelector('.gate-panel').innerText`), /An app wants to connect to this hub/);
        if (shots) await stranger.screenshot(path.join(shots, `${size}-ai-sign-in.png`));
        await stranger.close();
      });
    } finally {
      await hub.destroy();
    }
  }));
}
