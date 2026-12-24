import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { resolveSafe, startStaticServer, syntheticRpc } from './lib/static-server.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torqa-static-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'torqa-outside-'));
fs.writeFileSync(path.join(root, 'index.html'), '<p>hi</p>'); fs.mkdirSync(path.join(root, 'assets')); fs.writeFileSync(path.join(root, 'assets', 'a.js'), 'x=1');
fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET'); fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));

test('resolveSafe confines to root: traversal, encoded traversal, NUL, backslash, symlink escape', () => {
  assert.ok(resolveSafe(root, '/index.html')); assert.ok(resolveSafe(root, '/')); assert.ok(resolveSafe(root, '/assets/a.js?x=1#f'));
  for (const bad of ['/../secret.txt', '/assets/../../x', '/%2e%2e/%2e%2e/etc/passwd', '/..%2fx', '/a\0b', '/assets\\..\\x', '/link.txt', '/missing', 'no-slash', '/%zz']) assert.equal(resolveSafe(root, bad), null, bad);
});
test('server: GitHub-Pages-like (no security headers), records requests, refuses writes and raw traversal', async () => {
  const s = await startStaticServer({ root, rpcPath: '/rpc' });
  try {
    const base = `http://127.0.0.1:${s.port}`;
    const r = await new Promise((res) => http.get(`${base}/index.html`, { headers: { host: 'x.onion:80' } }, (m) => { let b = ''; m.on('data', (d) => { b += d; }); m.on('end', () => res({ status: m.statusCode, headers: { get: (k) => m.headers[k] ?? null }, text: async () => b })); }));
    assert.equal(r.status, 200); assert.equal(await r.text(), '<p>hi</p>');
    for (const h of ['content-security-policy', 'x-frame-options', 'referrer-policy', 'strict-transport-security']) assert.equal(r.headers.get(h), null);
    assert.equal((await fetch(`${base}/missing`)).status, 404);
    assert.equal((await fetch(`${base}/index.html`, { method: 'POST', body: 'x' })).status, 405);
    // raw socket so the client cannot normalise the path
    const raw = await new Promise((res) => { const c = net.connect(s.port, '127.0.0.1', () => c.write('GET /../secret.txt HTTP/1.0\r\n\r\n')); let b = ''; c.on('data', (d) => { b += d; }); c.on('close', () => res(b)); });
    assert.match(raw, /^HTTP\/1\.\d 404/); assert.ok(!raw.includes('SECRET'));
    const rec = s.requests.find((q) => q.path === '/index.html'); assert.equal(rec.host, 'x.onion:80'); assert.equal(rec.status, 200);
    assert.ok(s.requests.some((q) => q.path === '/../secret.txt' && q.status === 404));
  } finally { await s.close(); }
});
test('synthetic RPC answers deterministically and only on the configured path', async () => {
  const s = await startStaticServer({ root, rpcPath: '/rpc' });
  try {
    const post = (body) => fetch(`http://127.0.0.1:${s.port}/rpc`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
    assert.deepEqual(await post({ jsonrpc: '2.0', id: 7, method: 'eth_chainId' }), { jsonrpc: '2.0', id: 7, result: '0x14a34' });
    assert.equal((await post({ id: 1, method: 'eth_sendRawTransaction' })).error.code, -32601);
    assert.equal((await fetch(`http://127.0.0.1:${s.port}/rpc`)).status, 405);
    assert.equal((await fetch(`http://127.0.0.1:${s.port}/other`, { method: 'POST', body: '{}' })).status, 405);
  } finally { await s.close(); }
  assert.equal(syntheticRpc(null).error.code, -32601);
});
test('server refuses a non-directory root', async () => { await assert.rejects(startStaticServer({ root: path.join(root, 'index.html') })); });
