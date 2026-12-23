// SPDX-License-Identifier: AGPL-3.0-or-later
// Ends with 0 when the hub in this container is well. The hub only answers to its own public name.
import http from 'node:http';

const port = Number(process.env.EG_PORT) || 8787;
const { host } = new URL(process.env.EG_ORIGIN || `http://localhost:${port}`);
const end = (code) => process.exit(code);
http.get({ host: '127.0.0.1', port, path: '/api/health', headers: { Host: host }, timeout: 4000 }, (r) => end(r.statusCode === 200 ? 0 : 1))
  .on('timeout', () => end(1))
  .on('error', () => end(1));
