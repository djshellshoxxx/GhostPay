// Minimal static server for the SecretBox native-browser qualification (package-local, no dependencies).
// `/dist/*` is the compiled package (or SECRETBOX_DIST for mutation controls); everything else is `browser/fixtures`.
import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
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
    // Resolve symlinks and re-check containment, so a link inside fixtures/dist cannot escape its root.
    const real = await realpath(file);
    const root = path.startsWith('/dist/') ? await realpath(dist) : await realpath(fixtures);
    if (real !== root && !real.startsWith(root + sep)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    const body = await readFile(real);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch (e) {
    const missing = e && typeof e === 'object' && (e.code === 'ENOENT' || e.code === 'EISDIR' || e.code === 'ENOTDIR');
    res.writeHead(missing ? 404 : 500).end(missing ? 'not found' : 'server error');
  }
}).listen(port, '127.0.0.1', () => {
  process.stdout.write(`secretbox browser fixture server on http://127.0.0.1:${port} (dist=${dist})\n`);
});
