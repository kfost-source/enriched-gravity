// SPDX-License-Identifier: AGPL-3.0-or-later
// A relay that holds every reply back by `delay` ms, to imitate a slower connection.
// Live streams are delayed once, at the start.
import http from 'node:http';

export async function slowLink(frontPort, hubPort, delay) {
  const server = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port: hubPort, method: req.method, path: req.url, headers: req.headers }, (r) => {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(r.statusCode, r.headers);
        r.on('error', () => res.destroy());
        r.pipe(res);
      }, delay);
    });
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(frontPort, '127.0.0.1', resolve));
  return () => { server.closeAllConnections(); server.close(); };
}
