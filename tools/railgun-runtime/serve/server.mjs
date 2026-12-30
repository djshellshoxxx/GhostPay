// Loopback server for local use and CI: the web build, the runtime, the local config and a read-only RPC path.
//
//   node serve/server.mjs --web <dist> --runtime <dist> --rpc <anvil url> --config <file> [--headers none|hosting] [--port <n>]
//
// It binds 127.0.0.1 and refuses other Host values, so another web page cannot use it through DNS rebinding.
import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

/** Same text as the meta tag of src/index.html. */
export const RUNTIME_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'";
export const RPC_METHODS = Object.freeze(['eth_chainId', 'net_version', 'eth_blockNumber', 'eth_call', 'eth_getLogs', 'eth_getBlockByNumber', 'eth_gasPrice', 'eth_maxPriorityFeePerGas',
  'eth_feeHistory', 'eth_estimateGas', 'eth_getCode', 'eth_getStorageAt', 'eth_getBalance', 'eth_getTransactionByHash', 'eth_getTransactionReceipt']);
const RUNTIME_PREFIX = '/railgun-runtime/';
const CONFIG_PATH = '/railgun-local.json';
const MAX_BODY = 1024 * 1024;
const MAX_BATCH = 100;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };

class HttpError extends Error {
  constructor(status) { super(String(status)); this.status = status; }
}
const refuse = (status) => { throw new HttpError(status); };

/** Reads a Cloudflare Pages `_headers` file: path lines, then indented `Name: value` lines. */
export function parseHeaders(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) { rules.push({ path: line.trim(), headers: {} }); continue; }
    const m = /^\s+([A-Za-z0-9-]+):\s*(.+?)\s*$/.exec(line);
    if (m === null || rules.length === 0) throw new Error(`bad header line: ${line.trim()}`);
    rules.at(-1).headers[m[1].toLowerCase()] = m[2];
  }
  return rules;
}
const headersFor = (rules, path) => Object.assign({}, ...rules.filter((r) => (r.path.endsWith('*') ? path.startsWith(r.path.slice(0, -1)) : r.path === path)).map((r) => r.headers));

function loopbackRpc(value) {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (url === null || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username !== '' || url.password !== '') {
    throw new Error('the RPC url must be a loopback http url');
  }
  return url.href;
}

/** Reads a file below `root`. A path that leaves it, also through a link, does not exist. */
async function readBelow(root, path) {
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p.startsWith('.') || p.startsWith('_') || /[\\\0]/.test(p))) refuse(404);
  const base = await realpath(root);
  const file = await realpath(join(base, ...parts)).catch(() => refuse(404));
  if (!file.startsWith(base + sep) || !(await stat(file)).isFile()) refuse(404);
  return readFile(file);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size <= MAX_BODY) chunks.push(c);
    else if (size > 16 * MAX_BODY) refuse(413);
  }
  if (size > MAX_BODY) refuse(413);
  return Buffer.concat(chunks).toString('utf8');
}

/** Returns the calls to forward. Only these four fields are kept. */
function checkRpc(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    refuse(400);
  }
  const calls = Array.isArray(body) ? body : [body];
  if (calls.length === 0 || calls.length > MAX_BATCH) refuse(400);
  const out = calls.map((c) => {
    if (typeof c !== 'object' || c === null || Array.isArray(c) || c.jsonrpc !== '2.0' || typeof c.method !== 'string' || !['string', 'number'].includes(typeof c.id) || (c.params !== undefined && !Array.isArray(c.params))) refuse(400);
    return { jsonrpc: '2.0', id: c.id, method: c.method, params: c.params ?? [] };
  });
  if (out.some((c) => !RPC_METHODS.includes(c.method))) refuse(403);
  return Array.isArray(body) ? out : out[0];
}

/**
 * @param {{web: string, runtime: string, rpc: string, config: string, headers?: 'none'|'hosting', port?: number}} o
 * @returns {Promise<{url: string, port: number, address: string, close: () => Promise<void>}>}
 */
export async function startServer({ web, runtime, rpc, config, headers = 'none', port = 0 }) {
  const rpcUrl = loopbackRpc(rpc);
  if (!['none', 'hosting'].includes(headers)) throw new Error('headers must be none or hosting');
  const rules = headers === 'hosting' ? parseHeaders(readFileSync(join(web, '_headers'), 'utf8')) : [];
  const policy = (path) => {
    const h = headersFor(rules, path);
    if (headers === 'hosting' && path.startsWith(RUNTIME_PREFIX)) {
      h['content-security-policy'] = `${RUNTIME_CSP}; frame-ancestors 'self'`;
      delete h['x-frame-options'];
    }
    return h;
  };

  const forward = async (req) => {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) refuse(415);
    const call = checkRpc(await readBody(req));
    const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call), redirect: 'error' }).catch(() => refuse(502));
    if (!r.ok) refuse(502);
    return Buffer.from(await r.arrayBuffer());
  };
  const file = (path) => {
    if (path === CONFIG_PATH) return readFile(config).catch(() => refuse(404));
    if (path.startsWith(RUNTIME_PREFIX)) return readBelow(runtime, path.slice(RUNTIME_PREFIX.length));
    return readBelow(web, path === '/' ? 'index.html' : path.slice(1));
  };

  const server = createServer(async (req, res) => {
    let path = '/';
    try {
      const { port: bound } = server.address();
      const own = [`127.0.0.1:${bound}`, `localhost:${bound}`];
      if (!own.includes(req.headers.host)) refuse(403);
      try {
        path = decodeURIComponent(req.url.split(/[?#]/)[0]);
      } catch {
        refuse(400);
      }
      if (path === '/rpc') {
        if (req.method !== 'POST') refuse(405);
        const { origin } = req.headers;
        if ((origin !== undefined && !own.some((h) => origin === `http://${h}`)) || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) refuse(403);
        const answer = await forward(req); // before any header is sent, so that a refusal keeps its status
        res.writeHead(200, { ...policy(path), 'content-type': 'application/json', 'cache-control': 'no-store' }).end(answer);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') refuse(405);
      const body = await file(path);
      const type = TYPES[path === '/' ? '.html' : extname(path)] ?? 'application/octet-stream';
      res.writeHead(200, { 'cache-control': 'no-store', ...policy(path), 'content-type': type, 'content-length': body.length }).end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(e instanceof HttpError ? e.status : 500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('refused\n');
    }
  });
  await new Promise((ok, no) => { server.once('error', no); server.listen(port, '127.0.0.1', ok); });
  const at = server.address();
  return {
    url: `http://127.0.0.1:${at.port}`, port: at.port, address: at.address,
    close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); }),
  };
}

const USAGE = 'usage: node serve/server.mjs --web <dist> --runtime <dist> --rpc <anvil url> --config <file> [--headers none|hosting] [--port <n>]';
if (process.argv[1] === import.meta.filename) {
  try {
    const text = { type: 'string' };
    const { values: v } = parseArgs({ options: { web: text, runtime: text, rpc: text, config: text, headers: text, port: text } });
    if ([v.web, v.runtime, v.rpc, v.config].includes(undefined) || !/^\d{1,5}$/.test(v.port ?? '4310')) throw new Error('missing or bad option');
    const s = await startServer({ ...v, web: resolve(v.web), runtime: resolve(v.runtime), config: resolve(v.config), port: Number(v.port ?? 4310) });
    console.log(`listening on ${s.url} (headers: ${v.headers ?? 'none'})`);
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => void s.close().then(() => process.exit(0)));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(1);
  }
}
