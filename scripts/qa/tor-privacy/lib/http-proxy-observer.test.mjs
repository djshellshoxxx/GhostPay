import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { parseAuthority, parseProxyTarget, startHttpProxyObserver } from './http-proxy-observer.mjs';

test('parseAuthority: host:port, IPv6, rejects junk', () => {
  assert.deepEqual(parseAuthority('Example.ORG:443'), { host: 'example.org', port: 443 });
  assert.deepEqual(parseAuthority('[::1]:8080'), { host: '::1', port: 8080 });
  for (const bad of ['example.org', 'a:0', 'a:65536', 'a b:80', 'u@h:80', '', undefined, 'h:80/x']) assert.equal(parseAuthority(bad), null, String(bad));
});
test('parseProxyTarget: absolute-form only; flags origin-form, userinfo, other schemes', () => {
  assert.deepEqual(parseProxyTarget('http://A.b32.i2p/x?y=1'), { form: 'absolute', scheme: 'http', host: 'a.b32.i2p', port: 80, path: '/x?y=1' });
  assert.equal(parseProxyTarget('http://h:8080').port, 8080);
  assert.equal(parseProxyTarget('/just/a/path').form, 'not-absolute');
  assert.equal(parseProxyTarget('http://u:p@h/').form, 'userinfo');
  assert.equal(parseProxyTarget('https://h/').port, 443);
  assert.equal(parseProxyTarget('http://[').form, 'unparseable');
});

async function origin() {
  const seen = [];
  const s = http.createServer((req, res) => { seen.push({ method: req.method, url: req.url, host: req.headers.host, hasProxyHdr: 'proxy-connection' in req.headers }); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('hello ' + req.url); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { port: s.address().port, seen, close: () => new Promise((r) => { s.closeAllConnections?.(); s.close(r); }) };
}
const viaProxy = (proxyPort, url, method = 'GET') => new Promise((res, rej) => {
  const r = http.request({ host: '127.0.0.1', port: proxyPort, method, path: url, headers: { host: url.startsWith('/') ? 'proxy' : new URL(url).host, 'proxy-connection': 'keep-alive' }, agent: false }, (m) => { let b = ''; m.on('data', (d) => { b += d; }); m.on('end', () => res({ status: m.statusCode, body: b })); });
  r.on('error', rej); r.end();
});

test('absolute-form GET is routed to the allowlisted target with origin-form path and the I2P Host, others refused 403', async () => {
  const o = await origin(); const host = 'aaaa.b32.i2p';
  const p = await startHttpProxyObserver({ allow: { [`${host}:80`]: { host: '127.0.0.1', port: o.port } } });
  try {
    const ok = await viaProxy(p.port, `http://${host}/a/b?c=1`);
    assert.equal(ok.status, 200); assert.equal(ok.body, 'hello /a/b?c=1');
    assert.deepEqual(o.seen[0], { method: 'GET', url: '/a/b?c=1', host, hasProxyHdr: false });
    const no = await viaProxy(p.port, 'http://other.example/x'); assert.equal(no.status, 403);
    const https = await viaProxy(p.port, `https://${host}/`); assert.equal(https.status, 403, 'https absolute-form is never routed');
    const wrongPort = await viaProxy(p.port, `http://${host}:81/`); assert.equal(wrongPort.status, 403);
    assert.equal(o.seen.length, 1);
    assert.deepEqual(p.records.map((r) => [r.method, r.host, r.port, r.decision, r.status]), [['GET', host, 80, 'routed', 200], ['GET', 'other.example', 80, 'refused', 403], ['GET', host, 443, 'refused', 403], ['GET', host, 81, 'refused', 403]]);
  } finally { await p.close(); await o.close(); }
});
test('origin-form request to the proxy itself is malformed (400) and recorded', async () => {
  const p = await startHttpProxyObserver({});
  try {
    const r = await viaProxy(p.port, '/direct'); assert.equal(r.status, 400);
    assert.equal(p.records[0].decision, 'malformed');
  } finally { await p.close(); }
});
const connect = (port, target, extra = '') => new Promise((res, rej) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${extra}`));
  let b = ''; s.on('data', (d) => { b += d; if (/\r\n\r\n/.test(b)) { res({ head: b.split('\r\n')[0], sock: s, rest: b }); } }); s.on('error', rej); s.on('close', () => res({ head: b.split('\r\n')[0], sock: null, rest: b }));
});
test('CONNECT: allowlisted tunnels bytes both ways, others get 403, bad authority 400; all recorded', async () => {
  const echo = net.createServer((c) => c.on('data', (d) => c.write(Buffer.concat([Buffer.from('echo:'), d])))); await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const p = await startHttpProxyObserver({ allow: { 'x.b32.i2p:443': { host: '127.0.0.1', port: echo.address().port } } });
  try {
    const ok = await connect(p.port, 'x.b32.i2p:443'); assert.match(ok.head, /^HTTP\/1\.1 200/);
    const got = await new Promise((res) => { ok.sock.once('data', (d) => res(d.toString())); ok.sock.write('ping'); }); assert.equal(got, 'echo:ping'); ok.sock.destroy();
    const no = await connect(p.port, 'evil.example:443'); assert.match(no.head, /^HTTP\/1\.1 403/);
    const bad = await connect(p.port, 'nonsense'); assert.match(bad.head, /^HTTP\/1\.1 400/);
    assert.deepEqual(p.records.map((r) => [r.method, r.host, r.port, r.decision]), [['CONNECT', 'x.b32.i2p', 443, 'routed'], ['CONNECT', 'evil.example', 443, 'refused'], ['CONNECT', '', 0, 'malformed']]);
  } finally { await p.close(); await new Promise((r) => echo.close(r)); }
});
test('setAllow({}) refuses at once; records are bounded', async () => {
  const o = await origin(); const p = await startHttpProxyObserver({ allow: { 'h.i2p:80': { host: '127.0.0.1', port: o.port } }, maxRecords: 2 });
  try {
    assert.equal((await viaProxy(p.port, 'http://h.i2p/')).status, 200);
    p.setAllow({}); p.severRouted();
    assert.equal((await viaProxy(p.port, 'http://h.i2p/')).status, 403);
    assert.equal((await viaProxy(p.port, 'http://h.i2p/')).status, 403);
    assert.equal(p.records.length, 2); assert.equal(p.dropped, 1);
    assert.throws(() => p.setAllow({ 'bad entry': { port: 1 } }), /bad allow entry/);
  } finally { await p.close(); await o.close(); }
});
