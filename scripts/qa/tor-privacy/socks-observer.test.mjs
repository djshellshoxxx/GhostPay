import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { createSocksParser, startSocksObserver, MAX_PREREQUEST_BYTES } from './lib/socks-observer.mjs';

const domainReq = (host, port) => Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), Buffer.from(host), Buffer.from([port >> 8, port & 255])]);
const auth = (u, p = 'x') => Buffer.concat([Buffer.from([1, u.length]), Buffer.from(u), Buffer.from([p.length]), Buffer.from(p)]);

test('parser: user/pass handshake delivered one byte at a time yields the isolation key and request', () => {
  const p = createSocksParser();
  const head = Buffer.concat([Buffer.from([5, 2, 0, 2]), auth('site.onion:0'), domainReq('a.onion', 80).subarray(0, -1)]);
  let req; const replies = [];
  for (const b of head) { const o = p.push(Buffer.from([b])); replies.push(...o.replies); assert.equal(o.request, undefined); assert.equal(o.error, undefined); }
  const o = p.push(Buffer.concat([domainReq('a.onion', 80).subarray(-1), Buffer.from('GET /')])); req = o.request;
  assert.deepEqual(replies.map((r) => [...r]), [[5, 2], [1, 0]]);
  assert.equal(req.host, 'a.onion'); assert.equal(req.port, 80); assert.equal(req.isolationKey, 'site.onion:0'); assert.equal(req.rest.toString(), 'GET /');
});
test('parser: no-auth method with IPv4 and IPv6 address types', () => {
  let p = createSocksParser(); p.push(Buffer.from([5, 1, 0]));
  let o = p.push(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0x1f, 0x90]));
  assert.equal(o.request.host, '127.0.0.1'); assert.equal(o.request.port, 8080); assert.equal(o.request.isolationKey, '');
  p = createSocksParser(); p.push(Buffer.from([5, 1, 0]));
  const v6 = Buffer.concat([Buffer.from([5, 1, 0, 4]), Buffer.from([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2]), Buffer.from([1, 0xbb])]);
  o = p.push(v6); assert.equal(o.request.host, '1:0:0:0:0:0:0:2'); assert.equal(o.request.port, 443);
});
test('parser: no acceptable method, bad version, bad ATYP, unsupported command, oversize', () => {
  assert.equal(createSocksParser().push(Buffer.from([5, 1, 9])).error, 'no-acceptable-method');
  assert.equal(createSocksParser().push(Buffer.from([4, 1, 0])).error, 'bad-version');
  let p = createSocksParser(); p.push(Buffer.from([5, 1, 0]));
  assert.equal(p.push(Buffer.from([5, 1, 0, 9, 0, 0])).error, 'bad-atyp');
  p = createSocksParser(); p.push(Buffer.from([5, 1, 0]));
  const o = p.push(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0])); assert.equal(o.error, 'unsupported-command'); assert.deepEqual([...o.replies.at(-1)], [5, 7, 0, 1, 0, 0, 0, 0, 0, 0]);
  p = createSocksParser(); assert.equal(p.push(Buffer.alloc(MAX_PREREQUEST_BYTES + 1, 5)).error, 'oversize');
  assert.equal(p.push(Buffer.from([5])).close, true);
});
test('parser: fragmented domain request waits for the full frame', () => {
  const p = createSocksParser(); p.push(Buffer.from([5, 1, 0]));
  const r = domainReq('example.org', 443);
  assert.equal(p.push(r.subarray(0, 6)).request, undefined);
  assert.equal(p.push(r.subarray(6, r.length - 1)).request, undefined);
  assert.equal(p.push(r.subarray(r.length - 1)).request.host, 'example.org');
});

async function socksConnect(port, user, host, targetPort, send) {
  const c = net.connect(port, '127.0.0.1'); const chunks = [];
  c.on('data', (d) => chunks.push(d)); c.on('error', () => {});
  await new Promise((r) => c.once('connect', r));
  c.write(Buffer.from([5, 1, 2])); c.write(auth(user)); c.write(domainReq(host, targetPort));
  if (send) c.write(send);
  await new Promise((r) => { c.on('close', r); setTimeout(() => { c.destroy(); r(); }, 1500); });
  return Buffer.concat(chunks);
}
test('observer: routes the allowlisted host, refuses everything else with 0x02, records both with isolation keys', async () => {
  const web = http.createServer((q, r) => r.end('hello')); await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const so = await startSocksObserver({ allow: { 'a.onion:80': { port: web.address().port } } });
  try {
    const ok = await socksConnect(so.port, 'a.onion:0', 'a.onion', 80, 'GET / HTTP/1.0\r\nHost: a.onion\r\n\r\n');
    assert.match(ok.toString('latin1'), /hello/);
    const no = await socksConnect(so.port, '--unknown--:0', 'evil.example', 443);
    assert.deepEqual([...no.subarray(4, 14)], [5, 2, 0, 1, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(so.records.map((r) => [r.host, r.port, r.isolationKey, r.decision]), [['a.onion', 80, 'a.onion:0', 'routed'], ['evil.example', 443, '--unknown--:0', 'refused']]);
    so.setAllow({}); so.severRouted();
    await socksConnect(so.port, 'a.onion:0', 'a.onion', 80);
    assert.equal(so.records.at(-1).decision, 'refused');
  } finally { await so.close(); web.close(); }
});
test('observer: record count is bounded and malformed handshakes are recorded', async () => {
  const so = await startSocksObserver({ maxRecords: 2 });
  try {
    for (let i = 0; i < 4; i++) await socksConnect(so.port, 'k', `h${i}.example`, 443);
    assert.equal(so.records.length, 2); assert.equal(so.dropped, 2);
    const c = net.connect(so.port, '127.0.0.1'); c.on('error', () => {}); c.write(Buffer.alloc(MAX_PREREQUEST_BYTES + 10, 7)); await new Promise((r) => setTimeout(r, 200)); c.destroy();
  } finally { await so.close(); }
  const so2 = await startSocksObserver({});
  try { const c = net.connect(so2.port, '127.0.0.1'); c.on('error', () => {}); c.write(Buffer.alloc(MAX_PREREQUEST_BYTES + 10, 7)); await new Promise((r) => setTimeout(r, 300)); c.destroy(); assert.equal(so2.records[0].decision, 'malformed'); assert.equal(so2.records[0].note, 'oversize'); } finally { await so2.close(); }
});
test('observer: rejects malformed allowlist entries', async () => {
  await assert.rejects(startSocksObserver({ allow: { 'nocolon': { port: 1 } } }), /bad allow entry/);
});
