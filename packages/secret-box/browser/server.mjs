// Minimal static server for the SecretBox native-browser qualification (package-local, no dependencies).
// `/dist/*` is the compiled package (or SECRETBOX_DIST for mutation controls); everything else is `browser/fixtures`.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(here, 'fixtures');
const dist = resolve(process.env['SECRETBOX_DIST'] ?? join(here, '..', 'dist'));
const port = Number(process.env['SECRETBOX_BROWSER_PORT'] ?? 4791);
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.map': 'application/json' };

function resolveUnder(root, rel) {
  const full = resolve(root, normalize(rel).replace(/^([/\\])+/, ''));
  return full === root || full.startsWith(root + sep) ? full : undefined;
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = decodeURIComponent(url.pathname);
    const file = path.startsWith('/dist/')
      ? resolveUnder(dist, path.slice('/dist/'.length))
      : resolveUnder(fixtures, path === '/' ? 'index.html' : path);
    if (file === undefined) {
      res.writeHead(403).end('forbidden');
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(port, '127.0.0.1', () => {
  process.stdout.write(`secretbox browser fixture server on http://127.0.0.1:${port} (dist=${dist})\n`);
});
