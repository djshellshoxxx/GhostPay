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

import { applyCapabilityRule, caseDns, i2pReasonText } from './i2p-assess.mjs';
test('capability rule: app refusal in a non-secure context -> FAIL/compatibility; harness-blocked stays BLOCKED; secure context untouched', () => {
  const msg = 'Problem: This browser has no Web Crypto support.';
  const cs = [
    { id: 'I2P-BACKUP', status: 'BLOCKED', evidence: { visibleMessages: [msg] }, reason: 'expected UI state not reached' },
    { id: 'I2P-RESTORE', status: 'BLOCKED', evidence: {}, reason: 'no backup file was produced (see I2P-BACKUP)' },
    { id: 'I2P-OFFLINE', status: 'BLOCKED', evidence: {}, reason: 'no backup file from TB-BACKUP' },
    { id: 'I2P-RESTORE-EXTERNAL', status: 'BLOCKED', evidence: { visibleMessages: [msg] }, reason: 'x' },
    { id: 'I2P-NAV', status: 'FAIL', evidence: { views: [{ label: 'Pay', alerts: ['Problem: This browser cannot lock the wallet attempt journal against other tabs. No new wallet request was started.'] }], appSocksViolations: [] }, reason: 'views showed alerts: Pay' },
    { id: 'I2P-WALLET', status: 'BLOCKED', evidence: { visibleMessages: [] }, reason: 'driver error' },
  ];
  const r = Object.fromEntries(applyCapabilityRule(cs, { isSecureContext: false }).map((c) => [c.id, c]));
  for (const id of ['I2P-BACKUP', 'I2P-RESTORE', 'I2P-OFFLINE', 'I2P-RESTORE-EXTERNAL', 'I2P-NAV']) { assert.equal(r[id].status, 'FAIL', id); assert.equal(r[id].class, 'compatibility', id); }
  assert.equal(r['I2P-WALLET'].status, 'BLOCKED');
  assert.equal(r['I2P-BACKUP'].evidence.appRefusalMessage, msg);
  assert.equal(applyCapabilityRule(cs, { isSecureContext: true })[0].status, 'BLOCKED');
});
test('i2pReasonText rewrites TB- ids to I2P-', () => assert.equal(i2pReasonText('no backup file from TB-BACKUP'), 'no backup file from I2P-BACKUP'));
test('I2P-DNS: eepsite host query not in idle baseline -> FAIL browser-level; none -> PASS', () => {
  const host = 'a'.repeat(52) + '.b32.i2p';
  const q = [{ session: 'main', destinationsSeen: 9, dnsQueries: [{ name: host, qtype: 'A', count: 3 }, { name: 'example.org', qtype: 'A', count: 1 }] }];
  const idle = { dnsQueries: [{ name: 'example.org', qtype: 'A', count: 1 }] };
  const r = caseDns(q, idle, host); assert.equal(r.status, 'FAIL'); assert.equal(r.class, 'browser-level'); assert.match(r.reason, /browser-level/);
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 9, dnsQueries: [{ name: 'example.org', qtype: 'A', count: 1 }] }], idle, host).status, 'PASS');
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 9, dnsQueries: [{ name: host, qtype: 'TXT', count: 1 }] }], idle, host).status, 'PASS');
});

test('capability rule never relabels a privacy or functional FAIL, nor a PASS, as compatibility', () => {
  const crypto = 'Problem: This browser has no Web Crypto support.'; const locks = 'Problem: This browser cannot lock the wallet attempt journal against other tabs.';
  const cs = [
    { id: 'I2P-NAV', status: 'FAIL', evidence: { views: [{ label: 'Pay', alerts: [locks] }], appSocksViolations: ['evil.example:443[refused]'] }, reason: 'app connected beyond the onion origin during navigation' },
    { id: 'I2P-LOCK', status: 'FAIL', evidence: { visibleMessages: [crypto] }, reason: 'requests were made after the lock' },
    { id: 'I2P-RESTORE-EXTERNAL', status: 'FAIL', evidence: { visibleMessages: [crypto] }, reason: 'restored identity differs' },
    { id: 'I2P-INVOICE', status: 'PASS', evidence: { visibleMessages: [crypto] }, reason: 'ok' },
  ];
  const r = Object.fromEntries(applyCapabilityRule(cs, { isSecureContext: false }).map((c) => [c.id, c]));
  for (const c of cs) { assert.equal(r[c.id].status, c.status, c.id); assert.equal(r[c.id].class, undefined, c.id); assert.equal(r[c.id].reason, c.reason, c.id); }
  // alert-only reason but violation evidence present: never relabelled
  assert.equal(applyCapabilityRule([{ id: 'I2P-NAV', status: 'FAIL', evidence: { views: [{ label: 'Pay', alerts: [locks] }], appSocksViolations: ['evil.example:443[refused]'] }, reason: 'views showed alerts: Pay' }], { isSecureContext: false })[0].class, undefined);
  // NAV with one refusal alert and one other alert: the other alert is not a capability refusal, so no relabel
  const mixed = [{ id: 'I2P-NAV', status: 'FAIL', evidence: { views: [{ label: 'Pay', alerts: [locks] }, { label: 'Sweep', alerts: ['Problem: RPC answered garbage'] }], appSocksViolations: [] }, reason: 'views showed alerts: Pay, Sweep' }];
  assert.equal(applyCapabilityRule(mixed, { isSecureContext: false })[0].class, undefined);
  // the original status and reason stay in the evidence when a case is relabelled
  const nav = applyCapabilityRule([{ id: 'I2P-NAV', status: 'FAIL', evidence: { views: [{ label: 'Pay', alerts: [locks] }], appSocksViolations: [] }, reason: 'views showed alerts: Pay' }], { isSecureContext: false })[0];
  assert.equal(nav.class, 'compatibility'); assert.equal(nav.evidence.reasonBeforeCapabilityRule, 'views showed alerts: Pay'); assert.match(nav.reason, /\[was FAIL: views showed alerts: Pay\]/);
});
test('capability rule: RESTORE/OFFLINE waiting for a backup follow I2P-BACKUP only (dependsOn), never their own page messages', () => {
  const crypto = 'Problem: This browser has no Web Crypto support.';
  const off = { id: 'I2P-OFFLINE', status: 'BLOCKED', evidence: { visibleMessages: [crypto] }, reason: 'no backup file from TB-BACKUP' };
  const refused = Object.fromEntries(applyCapabilityRule([{ id: 'I2P-BACKUP', status: 'BLOCKED', evidence: { visibleMessages: [crypto] }, reason: 'no new download appeared' }, off], { isSecureContext: false }).map((c) => [c.id, c]));
  assert.equal(refused['I2P-OFFLINE'].status, 'FAIL'); assert.equal(refused['I2P-OFFLINE'].dependsOn, 'I2P-BACKUP');
  const harness = Object.fromEntries(applyCapabilityRule([{ id: 'I2P-BACKUP', status: 'BLOCKED', evidence: { visibleMessages: [] }, reason: 'driver error' }, off], { isSecureContext: false }).map((c) => [c.id, c]));
  assert.equal(harness['I2P-OFFLINE'].status, 'BLOCKED'); assert.equal(harness['I2P-BACKUP'].status, 'BLOCKED');
});
test('I2P-DNS needs positive evidence for PASS; idle-baseline host queries are not counted; search-suffixed names count', () => {
  const host = 'b'.repeat(52) + '.b32.i2p'; const other = [{ name: 'example.org', qtype: 'A', count: 2 }];
  assert.equal(caseDns([], { dnsQueries: [] }, host).status, 'BLOCKED');
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 0, dnsQueries: [] }], { dnsQueries: [] }, host).status, 'BLOCKED');
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 5, dnsQueries: [] }], { dnsQueries: [] }, host).status, 'BLOCKED');
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 5, dnsQueries: other }, { session: 'restore', destinationsSeen: 0, dnsQueries: [] }], { dnsQueries: [] }, host).status, 'BLOCKED');
  const p = caseDns([{ session: 'main', destinationsSeen: 5, dnsQueries: other }], { dnsQueries: [] }, host); assert.equal(p.status, 'PASS'); assert.match(p.reason, /among 2 DNS queries/);
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 5, dnsQueries: [...other, { name: host, qtype: 'HTTPS', count: 1 }] }], { dnsQueries: [{ name: host, qtype: 'HTTPS', count: 1 }] }, host).status, 'PASS');
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 5, dnsQueries: [...other, { name: host, qtype: 'A', count: 1 }] }], { dnsQueries: [{ name: host, qtype: 'HTTPS', count: 1 }] }, host).status, 'FAIL');
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 5, dnsQueries: [{ name: `${host}.corp.example`, qtype: 'A', count: 1 }] }], { dnsQueries: [] }, host).status, 'FAIL');
  assert.equal(caseDns([{ session: 'main', destinationsSeen: 5, dnsQueries: [{ name: `x${host}`, qtype: 'A', count: 1 }] }], { dnsQueries: [] }, host).status, 'PASS');
});
