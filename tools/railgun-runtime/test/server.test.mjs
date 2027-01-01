// RT-V01: loopback server. Node only, with a fake RPC node.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { RPC_METHODS, RUNTIME_CSP, parseHeaders, startServer } from '../serve/server.mjs';

let dir;
let node;
let nodeUrl;
const seen = [];
const HEADERS = `# comment
/*
  Content-Security-Policy: default-src 'self'; frame-ancestors 'none'
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff

/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rg-server-'));
  for (const d of ['web/assets', 'runtime/artifacts/01x02', 'bare']) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, 'web/index.html'), '<!doctype html>app');
  writeFileSync(join(dir, 'bare/index.html'), '<!doctype html>app');
  writeFileSync(join(dir, 'web/_headers'), HEADERS);
  writeFileSync(join(dir, 'web/assets/a.js'), '1');
  writeFileSync(join(dir, 'web/.secret'), 'no');
  writeFileSync(join(dir, 'runtime/index.html'), '<!doctype html>runtime');
  writeFileSync(join(dir, 'runtime/artifacts/01x02/wasm'), 'w');
  writeFileSync(join(dir, 'railgun-local.json'), '{"format":"x"}');
  writeFileSync(join(dir, 'outside.txt'), 'outside');
  symlinkSync(join(dir, 'outside.txt'), join(dir, 'web/link.txt'));
  node = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const j = JSON.parse(body);
      seen.push({ j, headers: req.headers });
      const one = (c) => ({ jsonrpc: '2.0', id: c.id, result: '0x7a69' });
      res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
    });
  });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  nodeUrl = `http://127.0.0.1:${node.address().port}`;
});
after(() => { node.close(); rmSync(dir, { recursive: true, force: true }); });

const options = (over = {}) => ({ web: join(dir, 'web'), runtime: join(dir, 'runtime'), rpc: nodeUrl, config: join(dir, 'railgun-local.json'), ...over });
async function withServer(over, run) {
  const s = await startServer(options(over));
  try { await run(s); } finally { await s.close(); }
}
/** Raw request, so that Host and the path are sent as given. */
const raw = (s, { path = '/', method = 'GET', headers = {}, body = '' } = {}) => new Promise((resolve, reject) => {
  const r = request({ host: '127.0.0.1', port: s.port, path, method, headers, setHost: headers.host === undefined }, (res) => {
    let text = '';
    res.on('data', (d) => { text += d; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  r.on('error', reject);
  r.end(body);
});
const rpc = (s, body, over = {}) => raw(s, { path: '/rpc', method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body), ...over });
const one = (method, id = 1) => ({ jsonrpc: '2.0', id, method, params: [] });

test('RT-V01 server: listens on 127.0.0.1 only', () => withServer({}, async (s) => {
  assert.equal(s.address, '127.0.0.1');
  assert.equal(s.url, `http://127.0.0.1:${s.port}`);
}));

test('RT-V01 server: refuses a Host that is not the bound address or localhost', () => withServer({}, async (s) => {
  for (const host of [`127.0.0.1:${s.port}`, `localhost:${s.port}`]) assert.equal((await raw(s, { headers: { host } })).status, 200, host);
  for (const host of ['example.com', `example.com:${s.port}`, `127.0.0.1.example.com:${s.port}`, '127.0.0.1', `127.0.0.1:${s.port + 1}`, `localhost:${s.port}@example.com`, `0.0.0.0:${s.port}`, '']) {
    assert.equal((await raw(s, { headers: { host } })).status, 403, host);
    assert.equal((await rpc(s, one('eth_chainId'), { headers: { host, 'content-type': 'application/json' } })).status, 403, host);
  }
}));

test('RT-V01 server: refuses an RPC url that is not loopback', async () => {
  for (const url of ['http://example.com:8545', 'https://127.0.0.1:8545', 'http://10.0.0.1:8545', 'http://127.0.0.1.example.com:1', 'http://user:pw@127.0.0.1:8545', 'file:///x', 'x', undefined]) {
    await assert.rejects(startServer(options({ rpc: url })), /loopback/, String(url));
  }
});

test('RT-V01 server: forwards only the listed read methods, single or in a batch', () => withServer({}, async (s) => {
  assert.deepEqual([...RPC_METHODS].sort(), ['eth_blockNumber', 'eth_call', 'eth_chainId', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice', 'eth_getBalance', 'eth_getBlockByNumber', 'eth_getCode',
    'eth_getLogs', 'eth_getStorageAt', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_maxPriorityFeePerGas', 'net_version']);
  assert.equal(JSON.parse((await rpc(s, one('eth_chainId'))).text).result, '0x7a69');
  const batch = await rpc(s, [one('eth_chainId', 1), one('eth_blockNumber', 2)]);
  assert.equal(JSON.parse(batch.text).length, 2);
  const n = seen.length;
  for (const m of ['eth_sendTransaction', 'eth_sendRawTransaction', 'eth_accounts', 'eth_sign', 'personal_sign', 'anvil_setBalance', 'evm_mine', 'debug_traceTransaction', 'ETH_CHAINID', 'constructor']) {
    assert.equal((await rpc(s, one(m))).status, 403, m);
    assert.equal((await rpc(s, [one('eth_chainId'), one(m, 2)])).status, 403, m);
  }
  assert.equal(seen.length, n, 'a refused call must not reach the node');
}));

test('RT-V01 server: refuses malformed, empty, oversize and duplicate-key bodies', () => withServer({}, async (s) => {
  const n = seen.length;
  for (const body of ['', 'x', '1', '[]', 'null', '{}', '[1]', '[[]]', JSON.stringify({ method: 'eth_chainId' }), JSON.stringify({ ...one('eth_chainId'), jsonrpc: '1.0' }), JSON.stringify(Array(101).fill(one('eth_chainId')))]) {
    assert.equal((await rpc(s, body)).status, 400, body.slice(0, 40));
  }
  assert.equal((await rpc(s, one('eth_chainId'), { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await rpc(s, JSON.stringify({ ...one('eth_call'), params: ['x'.repeat(5_000_000)] }))).status, 413);
  assert.equal(seen.length, n);
  assert.equal((await rpc(s, Array.from({ length: 100 }, (_, i) => one('eth_chainId', i)))).status, 200);
  // The checked object is forwarded, not the text, so a second "method" key cannot slip through.
  await rpc(s, '{"jsonrpc":"2.0","id":1,"method":"eth_sendTransaction","method":"eth_chainId","params":[]}');
  assert.deepEqual(seen.at(-1).j, one('eth_chainId'));
}));

test('RT-V01 server: a request from another web page is refused', () => withServer({}, async (s) => {
  const h = { 'content-type': 'application/json' };
  for (const origin of ['https://example.com', 'null', `http://127.0.0.1:${s.port + 1}`]) assert.equal((await rpc(s, one('eth_chainId'), { headers: { ...h, origin } })).status, 403, origin);
  assert.equal((await rpc(s, one('eth_chainId'), { headers: { ...h, 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await rpc(s, one('eth_chainId'), { headers: { ...h, origin: s.url } })).status, 200);
  const r = await raw(s, { path: '/rpc', method: 'OPTIONS', headers: { origin: 'https://example.com' } });
  assert.equal(r.status, 405);
  assert.equal(r.headers['access-control-allow-origin'], undefined);
}));

test('RT-V01 server: browser headers are not passed to the node', () => withServer({}, async (s) => {
  await rpc(s, one('eth_chainId'), { headers: { 'content-type': 'application/json', cookie: 'a=b', authorization: 'x', 'user-agent': 'browser' } });
  for (const k of ['cookie', 'authorization', 'origin', 'referer']) assert.equal(seen.at(-1).headers[k], undefined, k);
  assert.notEqual(seen.at(-1).headers['user-agent'], 'browser');
}));

test('RT-V01 server: serves the three trees and nothing else', () => withServer({}, async (s) => {
  assert.equal((await raw(s, { path: '/' })).text, '<!doctype html>app');
  assert.equal((await raw(s, { path: '/railgun-runtime/index.html' })).text, '<!doctype html>runtime');
  assert.equal((await raw(s, { path: '/railgun-runtime/artifacts/01x02/wasm' })).headers['content-type'], 'application/octet-stream');
  assert.equal((await raw(s, { path: '/railgun-local.json' })).headers['content-type'], 'application/json');
  assert.equal((await raw(s, { path: '/assets/a.js' })).headers['content-type'], 'text/javascript');
  for (const path of ['/nope', '/../outside.txt', '/%2e%2e/outside.txt', '/..%2foutside.txt', '/assets/..%5c..%5coutside.txt', '/link.txt', '/_headers', '/.secret', '/railgun-runtime/../../outside.txt', '/railgun-runtime/%2e%2e/web/index.html', '/%00', '/%', '//example.com/']) {
    assert.ok([400, 404].includes((await raw(s, { path })).status), path);
  }
  assert.equal((await raw(s, { path: '/', method: 'POST' })).status, 405);
  assert.equal((await raw(s, { path: '/rpc' })).status, 405);
}));

test('RT-V01 server: header mode none sends no CSP, like a plain static host', () => withServer({ headers: 'none' }, async (s) => {
  for (const path of ['/', '/railgun-runtime/index.html']) {
    const { headers } = await raw(s, { path });
    assert.equal(headers['content-security-policy'], undefined);
    assert.equal(headers['x-frame-options'], undefined);
  }
}));

test('RT-V01 server: header mode hosting sends the app policy, and the runtime policy only below /railgun-runtime/', () => withServer({ headers: 'hosting' }, async (s) => {
  const app = (await raw(s, { path: '/' })).headers;
  assert.equal(app['content-security-policy'], "default-src 'self'; frame-ancestors 'none'");
  assert.equal(app['x-frame-options'], 'DENY');
  const asset = (await raw(s, { path: '/assets/a.js' })).headers;
  assert.equal(asset['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(asset['x-frame-options'], 'DENY');
  const rt = (await raw(s, { path: '/railgun-runtime/index.html' })).headers;
  assert.equal(rt['content-security-policy'], `${RUNTIME_CSP}; frame-ancestors 'self'`);
  assert.equal(rt['x-frame-options'], undefined);
  assert.equal(rt['x-content-type-options'], 'nosniff');
}));

test('RT-V01 server: header mode hosting without a _headers file fails', async () => {
  await assert.rejects(startServer(options({ web: join(dir, 'bare'), headers: 'hosting' })), /_headers/);
  await assert.rejects(startServer(options({ headers: 'other' })), /headers/);
});

test('RT-V01 server: parses the committed _headers file of the web app', async () => {
  const { readFileSync } = await import('node:fs');
  const rules = parseHeaders(readFileSync(new URL('../../../apps/web/public/_headers', import.meta.url), 'utf8'));
  const all = rules.find((r) => r.path === '/*').headers;
  assert.match(all['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(all['x-frame-options'], 'DENY');
  assert.throws(() => parseHeaders('  X: y\n'), /header line/);
  assert.throws(() => parseHeaders('/*\n  broken\n'), /header line/);
});

test('RT-V01 server: a dead RPC node gives 502 without its address', async () => {
  await withServer({ rpc: 'http://127.0.0.1:9' }, async (s) => {
    const r = await rpc(s, one('eth_chainId'));
    assert.equal(r.status, 502);
    assert.equal(r.text.includes('127.0.0.1:9'), false);
  });
});

test('RT-V01 server: the command needs its options and refuses unknown ones', () => {
  const run = (...args) => spawnSync(process.execPath, [new URL('../serve/server.mjs', import.meta.url).pathname, ...args], { encoding: 'utf8', timeout: 10_000 });
  for (const args of [[], ['--web', dir], ['--port', 'x'], ['--host', '0.0.0.0']]) {
    const r = run(...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, /usage/i);
  }
});
