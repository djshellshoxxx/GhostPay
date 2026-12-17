import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestPki, describeCert, pemToDerBase64, leafExt, startTlsRpcServer, PAGES_HOST, RPC_HOST } from './lib/tls-fixture.mjs';
import { startStaticServer, stripMount } from './lib/static-server.mjs';

const get = (port, host, p, ca, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = https.request({ host: '127.0.0.1', port, path: p, method, ca, servername: host, headers: { host, ...headers } }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c).toString() })); });
  r.on('error', reject); if (body) r.write(body); r.end();
});

test('createTestPki issues SAN-only serverAuth leaves from a throw-away CA and removes its temp dir', () => {
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('torqa-pki-')));
  const pki = createTestPki();
  assert.match(pki.caPem, /BEGIN CERTIFICATE/); assert.equal(pki.caDerBase64, pemToDerBase64(pki.caPem)); assert.doesNotMatch(pki.caDerBase64, /[\s-]/);
  assert.ok(pki.leaves[PAGES_HOST].key.includes('PRIVATE KEY'));
  const d = describeCert(pki.leaves[PAGES_HOST].cert).join('\n');
  assert.match(d, /DNS:djshellshoxxx\.github\.io/); assert.match(d, /CA:FALSE/); assert.match(d, /TLS Web Server Authentication/); assert.match(d, /SYNTHETIC test CA/);
  assert.equal(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('torqa-pki-') && !before.has(f)).length, 0, 'CA key directory must be gone');
  assert.ok(!pki.caPem.includes('PRIVATE'));
});
test('createTestPki rejects hostile host names (no openssl option / config injection)', () => {
  for (const h of ['a b', 'x\nsubjectAltName=DNS:evil', '-x509', 'a/../b', '']) assert.throws(() => createTestPki([h]), /bad host name/);
  assert.match(leafExt('a.example'), /subjectAltName=DNS:a\.example/);
});
test('the HTTPS static server serves under /GhostPay/ only, adds no extra headers and chains to the test CA only', async () => {
  const pki = createTestPki(); const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torqa-t-')); fs.writeFileSync(path.join(root, 'index.html'), '<p>hi</p>');
  const st = await startStaticServer({ root, tls: pki.leaves[PAGES_HOST], mountPath: '/GhostPay' });
  try {
    const ok = await get(st.port, PAGES_HOST, '/GhostPay/', pki.caPem); assert.equal(ok.status, 200); assert.equal(ok.body, '<p>hi</p>');
    for (const h of Object.keys(ok.headers)) assert.doesNotMatch(h, /security|policy|frame|referrer|permissions|cors|access-control/i);
    assert.equal((await get(st.port, PAGES_HOST, '/GhostPay', pki.caPem)).status, 301);
    assert.equal((await get(st.port, PAGES_HOST, '/', pki.caPem)).status, 404);
    assert.equal((await get(st.port, PAGES_HOST, '/index.html', pki.caPem)).status, 404);
    await assert.rejects(get(st.port, PAGES_HOST, '/GhostPay/', createTestPki().caPem), /self.signed|unable to verify|certificate/i);
    await assert.rejects(get(st.port, 'other.example', '/GhostPay/', pki.caPem), /altname|Hostname|certificate/i);
  } finally { await st.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
test('stripMount handles the bare mount, inside and outside', () => {
  assert.deepEqual(stripMount('/GhostPay', '/GhostPay'), { redirect: '/GhostPay/' });
  assert.deepEqual(stripMount('/GhostPay', '/GhostPay/a.js?x=1'), { url: '/a.js?x=1' });
  assert.equal(stripMount('/GhostPay', '/GhostPayX/a'), null); assert.equal(stripMount('/GhostPay', '/other'), null);
  assert.deepEqual(stripMount(null, '/a'), { url: '/a' });
});
test('synthetic TLS JSON-RPC answers deterministically, with CORS only for the app origin, and records requests', async () => {
  const pki = createTestPki(); const origin = `https://${PAGES_HOST}`;
  const rpc = await startTlsRpcServer({ tls: pki.leaves[RPC_HOST], allowOrigin: origin });
  try {
    const pre = await get(rpc.port, RPC_HOST, '/', pki.caPem, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    assert.equal(pre.status, 204); assert.equal(pre.headers['access-control-allow-origin'], origin);
    const call = (m, o = origin) => get(rpc.port, RPC_HOST, '/', pki.caPem, { method: 'POST', headers: { origin: o, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: m, params: [] }) });
    const a = await call('eth_chainId'); assert.deepEqual(JSON.parse(a.body), { jsonrpc: '2.0', id: 7, result: '0x14a34' }); assert.equal(a.headers['access-control-allow-origin'], origin);
    assert.equal(JSON.parse((await call('net_version')).body).result, '84532');
    assert.ok(JSON.parse((await call('eth_blockNumber')).body).result.startsWith('0x'));
    assert.equal(JSON.parse((await call('eth_nope')).body).error.code, -32601);
    assert.equal((await call('eth_chainId', 'https://evil.example')).headers['access-control-allow-origin'], undefined);
    assert.deepEqual(rpc.requests.filter((r) => r.rpcMethod).map((r) => r.rpcMethod), ['eth_chainId', 'net_version', 'eth_blockNumber', 'eth_nope', 'eth_chainId']);
    assert.equal((await get(rpc.port, RPC_HOST, '/', pki.caPem)).status, 405);
  } finally { await rpc.close(); }
});
