#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// stdio <-> HTTPS bridge for MCP clients that launch local servers (for example
// Claude Desktop). Relays each JSON-RPC message to your hub's /mcp endpoint with
// an access token. Node standard library only.
//
//   EG_URL=https://farm.example.org EG_TOKEN=eg_... node tools/mcp-bridge.js
import readline from 'node:readline';

const base = String(process.env.EG_URL || '').replace(/\/+$/, '');
const token = process.env.EG_TOKEN;
let target;
try {
  target = new URL(`${base}/mcp`);
} catch {
  fail('Set EG_URL to the address of your Enriched Gravity hub.');
}
const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
if (target.protocol !== 'https:' && !local) fail('EG_URL must be https:// (plain http is accepted for localhost only).');
if (!token) fail('Set EG_TOKEN to an access token created on the hub\'s AI connection page.');

function fail(msg) {
  process.stderr.write(`[enriched-gravity bridge] ${msg}\n`);
  process.exit(1);
}
const reply = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

async function relay(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const id = Array.isArray(msg) ? null : msg.id;
  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(msg),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status === 202) return;
    const text = await res.text();
    if (res.ok) return process.stdout.write(text.replace(/\n/g, ' ') + '\n');
    if (id !== undefined && id !== null) {
      const hint = res.status === 401 ? 'The hub rejected the access token (revoked or expired).' : `The hub answered HTTP ${res.status}.`;
      reply({ jsonrpc: '2.0', id, error: { code: -32000, message: hint } });
    }
  } catch (e) {
    if (id !== undefined && id !== null) reply({ jsonrpc: '2.0', id, error: { code: -32000, message: `Cannot reach the hub: ${e.message}` } });
  }
}

// One message at a time keeps replies in order.
let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  queue = queue.then(() => relay(line));
});
