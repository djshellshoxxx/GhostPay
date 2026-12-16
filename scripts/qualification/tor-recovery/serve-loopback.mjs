#!/usr/bin/env node
// Serves ONE file (the offline reader) on 127.0.0.1 so the same HTML can be launched over http:// as well as file://
// in the native Tor Browser run. It binds loopback only, answers only GET/HEAD for /reader.html, refuses a Host header
// that is not loopback (DNS rebinding), and sends no-store. It is a launch aid, never part of recovery.
//   node scripts/qualification/tor-recovery/serve-loopback.mjs <reader.html> [--port N]
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/;

/** @returns {Promise<{host: '127.0.0.1', address: string, port: number, url: string, close: () => Promise<void>}>} `address` is the socket's real bound address */
export async function startLoopbackServer({ file, port = 0 }) {
  const body = readFileSync(file);
  const server = createServer((req, res) => {
    if (!LOOPBACK_HOST.test(req.headers.host ?? '')) {
      res.writeHead(421).end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    if (req.url !== '/reader.html') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const { address, port: bound } = server.address();
  return {
    host: '127.0.0.1',
    address,
    port: bound,
    url: `http://127.0.0.1:${bound}/reader.html`,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const portAt = args.indexOf('--port');
  const port = portAt === -1 ? 0 : Number(args[portAt + 1]);
  const file = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');
  if (file === undefined || !Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write('usage: node serve-loopback.mjs <reader.html> [--port N]\n');
    process.exit(2);
  }
  const server = await startLoopbackServer({ file, port });
  process.stdout.write(`${server.url}\n`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close().then(() => process.exit(0)));
}
