import test from 'node:test';
import assert from 'node:assert/strict';
import { syntheticB32I2pHost, isValidB32I2pHost, classifyProxyRecord, summariseProxy, interpretSecureContext, proxyPlumbingPrefs } from './i2p-assess.mjs';

test('synthetic b32.i2p host: 52 base32 chars, deterministic, valid; near-misses are not', () => {
  const h = syntheticB32I2pHost();
  assert.match(h, /^[a-z2-7]{52}\.b32\.i2p$/); assert.equal(h, syntheticB32I2pHost()); assert.notEqual(h, syntheticB32I2pHost('other'));
  assert.ok(isValidB32I2pHost(h));
  const label = h.split('.')[0];
  for (const bad of [`${label.slice(1)}.b32.i2p`, `${label}a.b32.i2p`, `${label.slice(0, 51)}b.b32.i2p`, `${label.toUpperCase()}.b32.i2p`, `${label.slice(0, 51)}1.b32.i2p`, `${label}.i2p`, `${label}.onion`, '']) assert.equal(isValidB32I2pHost(bad), false, bad);
});
test('classifyProxyRecord / summariseProxy: app, browser-internal, other fail closed; https-first probes to the app host are flagged', () => {
  const host = syntheticB32I2pHost();
  const recs = [
    { method: 'GET', scheme: 'http', host, port: 80, decision: 'routed' },
    { method: 'CONNECT', scheme: '', host, port: 443, decision: 'refused' },
    { method: 'CONNECT', scheme: '', host: 'firefox.settings.services.mozilla.com', port: 443, decision: 'refused' },
    { method: 'GET', scheme: 'http', host: 'tracker.example', port: 80, decision: 'refused' },
  ];
  assert.deepEqual(recs.map((r) => classifyProxyRecord(r, host)), ['app', 'app', 'browser-internal', 'other']);
  const s = summariseProxy(recs, host);
  assert.deepEqual(s.counts, { app: 2, 'browser-internal': 1, other: 1 });
  assert.deepEqual(s.appRecordsNotHttpOrigin80, [`CONNECT ${host}:443 [refused]`]);
  assert.deepEqual(s.otherDestinations, ['GET http://tracker.example:80 [refused]']);
  assert.deepEqual(s.browserInternalDestinations, ['firefox.settings.services.mozilla.com:443 [refused]']);
});
test('interpretSecureContext', () => {
  assert.equal(interpretSecureContext(undefined).secure, null);
  assert.deepEqual(interpretSecureContext({ isSecureContext: false, subtleType: 'undefined', clipboardType: 'undefined', mediaDevicesType: 'undefined' }), { secure: false, subtleExposed: false, clipboardExposed: false, mediaDevicesExposed: false, consistent: true });
  assert.equal(interpretSecureContext({ isSecureContext: true, subtleType: 'object', clipboardType: 'object', mediaDevicesType: 'object' }).consistent, true);
});
test('plumbing prefs touch only proxy routing and quiet-background prefs; no securecontext, https-only or fingerprinting pref, no direct failover', () => {
  const p = proxyPlumbingPrefs(4444);
  assert.equal(p['network.proxy.type'], 1); assert.equal(p['network.proxy.http_port'], 4444); assert.equal(p['network.proxy.ssl_port'], 4444); assert.equal(p['network.proxy.failover_direct'], false);
  for (const k of Object.keys(p)) assert.doesNotMatch(k, /securecontext|https_only|https_first|resistFingerprinting|javascript|security\./);
});
test('extra app hosts (the synthetic RPC probe host) count as app attempts; Firefox backup settings host is browser-internal', async () => {
  const { FIREFOX_INTERNAL_HOSTS } = await import('./i2p-assess.mjs');
  const host = syntheticB32I2pHost();
  const rpc = { method: 'CONNECT', scheme: '', host: 'rpc.torqa-synthetic.example', port: 443, decision: 'refused' };
  assert.equal(classifyProxyRecord(rpc, host), 'other'); assert.equal(classifyProxyRecord(rpc, host, ['rpc.torqa-synthetic.example']), 'app');
  assert.deepEqual(summariseProxy([rpc], host, ['rpc.torqa-synthetic.example']).appRecordsNotHttpOrigin80, ['CONNECT rpc.torqa-synthetic.example:443 [refused]']);
  assert.ok(FIREFOX_INTERNAL_HOSTS.test('firefox-settings.mozilla-backup.org')); assert.ok(!FIREFOX_INTERNAL_HOSTS.test('evilmozilla.org.example.com'));
});
test('DNS query extraction from strace payloads: names and types decoded, non-DNS and sun_path ignored, payloads redacted', async () => {
  const { decodeStraceString, parseDnsQuery, extractDnsQueries, redactStracePayloads } = await import('./i2p-assess.mjs');
  // id 0x1234, flags 0x0100, qd 1, then 3www7example3com0, type A (1) class IN (1)
  const a = 'sendto(55, "\\x12\\x34\\1\\0\\0\\1\\0\\0\\0\\0\\0\\0\\3www\\7example\\3com\\0\\0\\1\\0\\1", 29, MSG_NOSIGNAL, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("203.0.113.53")}, 16) = 29';
  const host = syntheticB32I2pHost(); const label = host.split('.')[0];
  const enc = (n) => n.split('.').map((l) => `\\${l.length.toString(8).padStart(3, "0")}${l}`).join('') + '\\0';
  const b = `1234 sendto(56, "\\x56\\x78\\1\\0\\0\\1\\0\\0\\0\\0\\0\\0${enc(host)}\\0\\x41\\0\\1", 70, 0, NULL, 0) = 70`; // type 0x41 = 65 HTTPS
  const ipc = 'sendmsg(9, {msg_name={sa_family=AF_UNIX, sun_path="/run/x"}, msg_iov=[{iov_base="hello world payload", iov_len=19}]}, 0) = 19';
  assert.deepEqual([...decodeStraceString('a\\tb\\x41\\101\\\\')], [97, 9, 98, 65, 65, 92]);
  assert.equal(parseDnsQuery(Uint8Array.from([1, 2, 3])), null);
  const q = extractDnsQueries([a, b, ipc].join('\n'));
  assert.deepEqual(q.map((x) => `${x.name}|${x.qtype}`), [`${host}|HTTPS`, 'www.example.com|A']);
  const red = redactStracePayloads([a, b, ipc].join('\n'));
  assert.ok(!red.includes('example') && !red.includes(label) && !red.includes('hello world'));
  assert.ok(red.includes('sun_path="/run/x"') && red.includes('sin_port=htons(53)'));
});
