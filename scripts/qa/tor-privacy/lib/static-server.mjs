// Read-only static file server for a built artifact directory, mimicking GitHub Pages: it adds NO security headers.
// Records every request {seq, tMs, method, host, path, status}. Optionally answers a deterministic synthetic JSON-RPC
// endpoint (positive control only). Path traversal safe: decoded, normalised, symlink-resolved and confined to root.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.wasm': 'application/wasm', '.map': 'application/json' };

/** Resolves a request URL path to a file inside root, or null (traversal, NUL, backslash, outside root, not a file). */
export function resolveSafe(root, urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath.split('?')[0].split('#')[0]); } catch { return null; }
  if (p.includes('\0') || p.includes('\\') || !p.startsWith('/')) return null;
  if (p.split('/').some((s) => s === '..')) return null;
  if (p.endsWith('/')) p += 'index.html';
  const rootReal = fs.realpathSync(root);
  const full = path.join(rootReal, path.normalize(p));
  if (full !== rootReal && !full.startsWith(rootReal + path.sep)) return null;
  let real; try { real = fs.realpathSync(full); } catch { return null; }
  if (!real.startsWith(rootReal + path.sep)) return null;
  return fs.statSync(real).isFile() ? real : null;
}

/** Deterministic synthetic JSON-RPC answers (no real chain). */
export function syntheticRpc(req) {
  const results = { eth_chainId: '0x14a34', net_version: '84532', eth_blockNumber: '0x10', web3_clientVersion: 'ghostpay-torqa-synthetic/1', eth_gasPrice: '0x3b9aca00', eth_syncing: false, net_listening: true };
  const id = req?.id ?? null;
  if (req && req.method in results) return { jsonrpc: '2.0', id, result: results[req.method] };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'synthetic: method not found' } };
}

/** Strips a GitHub-Pages style project mount ('/GhostPay') from a URL; returns {redirect} for the bare mount, {url} inside it, or null outside. */
export function stripMount(mount, url) {
  if (!mount) return { url };
  const pathname = url.split('?')[0];
  if (pathname === mount) return { redirect: `${mount}/` };
  if (!pathname.startsWith(`${mount}/`)) return null;
  return { url: url.slice(mount.length) };
}

/**
 * opts.tls {key, cert}: serve HTTPS (test CA issued leaf; see tls-fixture.mjs). opts.mountPath: serve the artifact under a
 * sub-path like GitHub Pages project sites ('/GhostPay'); nothing outside it exists. No extra headers are ever added.
 */
export async function startStaticServer({ root, port = 0, rpcPath = null, maxRecords = 5000, tls = null, mountPath = null } = {}) {
  if (!root || !fs.statSync(root).isDirectory()) throw new Error('artifact root is not a directory');
  const requests = []; let seq = 0; const t0 = Date.now();
  const handler = (req, res) => {
    const rec = { seq: seq++, tMs: Date.now() - t0, method: req.method, host: req.headers.host ?? '', path: req.url ?? '', status: 0 };
    if (requests.length < maxRecords) requests.push(rec);
    const done = (status, body, headers = {}) => { rec.status = status; res.writeHead(status, headers); res.end(req.method === 'HEAD' ? undefined : body); };
    const pathname = (req.url ?? '').split('?')[0];
    if (rpcPath && pathname === rpcPath) {
      if (req.method !== 'POST') return done(405, 'POST only', { allow: 'POST' });
      const chunks = []; let n = 0;
      req.on('data', (d) => { n += d.length; if (n < 65536) chunks.push(d); });
      req.on('end', () => {
        let out; try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); out = Array.isArray(j) ? j.map(syntheticRpc) : syntheticRpc(j); } catch { out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }; }
        done(200, JSON.stringify(out), { 'content-type': 'application/json' });
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return done(405, 'method not allowed', { allow: 'GET, HEAD' });
    const m = stripMount(mountPath, req.url ?? '/');
    if (!m) return done(404, 'not found', { 'content-type': 'text/plain' });
    if (m.redirect) return done(301, '', { location: m.redirect });
    const file = resolveSafe(root, m.url);
    if (!file) return done(404, 'not found', { 'content-type': 'text/plain' });
    done(200, fs.readFileSync(file), { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
  };
  const server = tls ? https.createServer({ key: tls.key, cert: tls.cert }, handler) : http.createServer(handler);
  await new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', res); });
  return { port: server.address().port, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
