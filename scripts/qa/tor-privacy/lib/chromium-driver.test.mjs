import test from 'node:test';
import assert from 'node:assert/strict';
import { median, percentile, summarize, slope, classifyObserverRecords, parseNetLogRequests, classifyNetLog, hostPort, parsePs, descendantsOf, straceWrapperScript, offOriginRequests, BG_NETWORK_ARGS } from './chromium-driver.mjs';
import { parseStrace, classifyDestinations } from './strace-parser.mjs';

test('median/percentile/summarize handle empty, odd, even and non-finite input', () => {
  assert.equal(median([]), null); assert.equal(median([3, 1, 2]), 2); assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10); assert.equal(percentile([5], 50), 5); assert.equal(percentile([], 95), null);
  assert.deepEqual(summarize([]), { n: 0 });
  const s = summarize([3, NaN, 1, 2, undefined]); assert.equal(s.n, 3); assert.equal(s.min, 1); assert.equal(s.max, 3); assert.equal(s.first, 3); assert.equal(s.last, 2);
});
test('slope: linear series, flat series and too few points', () => {
  assert.equal(slope([1, 2]), null); assert.equal(slope([5, 5, 5, 5]), 0);
  assert.ok(Math.abs(slope([10, 20, 30, 40]) - 10) < 1e-9); assert.ok(Math.abs(slope([40, 30, 20]) + 10) < 1e-9);
});
test('classifyObserverRecords splits origin, consent hosts and everything else (fail closed)', () => {
  const recs = [{ host: 'localhost', port: 8080 }, { host: 'LOCALHOST', port: 8080 }, { host: 'rpc.x.example', port: 443 }, { host: 'localhost', port: 9 }, { host: 'accounts.google.com', port: 443 }];
  const c = classifyObserverRecords(recs, { origin: 'localhost:8080', consentHosts: ['rpc.x.example'] });
  assert.equal(c.origin.length, 2); assert.equal(c.consent.length, 1); assert.deepEqual(c.other.map((r) => r.host), ['localhost', 'accounts.google.com']);
});
test('hostPort derives default ports and rejects garbage', () => {
  assert.equal(hostPort('https://Example.com/a?b'), 'example.com:443'); assert.equal(hostPort('http://localhost:8080/x'), 'localhost:8080'); assert.equal(hostPort('wss://h/'), 'h:443'); assert.equal(hostPort('not a url'), null); assert.equal(hostPort('data:text/plain,x'), null);
});
const netlog = (events) => ({ constants: { logEventTypes: { URL_REQUEST_START_JOB: 7, OTHER: 8 }, logSourceType: { URL_REQUEST: 1 } }, events });
test('parseNetLogRequests keeps START_JOB only and maps initiator ("not an origin" = browser-initiated)', () => {
  const nl = netlog([
    { type: 7, source: { type: 1 }, params: { url: 'http://localhost:8080/a.js', method: 'GET', initiator: 'http://localhost:8080' } },
    { type: 7, source: { type: 1 }, params: { url: 'https://redirector.gvt1.com/x', method: 'GET', initiator: 'not an origin' } },
    { type: 7, source: { type: 1 }, params: { url: 'https://accounts.google.com/', method: 'GET' } },
    { type: 8, source: { type: 1 }, params: { url: 'https://ignored.example/' } }, { type: 7, params: {} }, { type: 7, params: { url: 'chrome://x' } },
  ]);
  const reqs = parseNetLogRequests(nl); assert.equal(reqs.length, 4);
  assert.equal(reqs[0].initiator, 'http://localhost:8080'); assert.equal(reqs[1].initiator, null); assert.equal(reqs[2].initiator, null); assert.equal(reqs[0].sourceType, 'URL_REQUEST');
  const c = classifyNetLog(reqs); assert.equal(c.page.length, 1); assert.deepEqual(c.browserInternal.map((r) => r.hostPort), ['redirector.gvt1.com:443', 'accounts.google.com:443']);
  assert.equal(c.browserInternal.some((r) => r.url.startsWith('chrome:')), false); // non-network schemes dropped
  assert.deepEqual(parseNetLogRequests(null), []);
});
test('classifyNetLog strips query strings from reported URLs', () => {
  const c = classifyNetLog([{ url: 'https://h.example/p?secret=1#f', initiator: null, sourceType: 'URL_REQUEST' }]); assert.equal(c.browserInternal[0].url, 'https://h.example/p');
});
test('parsePs filters by marker and parses numeric columns', () => {
  const t = '  100     1   50  2048 /opt/pw/chrome --type=renderer\n  101   100    5   100 sleep 1\n garbage\n  102   100    7  4096 /opt/pw/chrome --type=gpu --x';
  const p = parsePs(t, 'pw/chrome'); assert.deepEqual(p.map((x) => x.pid), [100, 102]); assert.equal(p[0].rssKb, 2048); assert.equal(parsePs(t, '').length, 3);
});
test('descendantsOf picks marker matches and their whole subtree, not unrelated browsers', () => {
  const ps = [{ pid: 1, ppid: 0, args: 'init' }, { pid: 10, ppid: 1, args: 'chrome --log-net-log=/run/a/netlog.json' }, { pid: 11, ppid: 10, args: 'chrome --type=zygote' }, { pid: 12, ppid: 11, args: 'chrome --type=renderer' },
    { pid: 20, ppid: 1, args: 'chrome --log-net-log=/run/b/netlog.json' }, { pid: 21, ppid: 20, args: 'chrome --type=gpu' }, { pid: 30, ppid: 1, args: 'geckodriver --port 4444 --binary x' }];
  assert.deepEqual(descendantsOf(ps, ['/run/a/']).map((p) => p.pid), [10, 11, 12]);
  assert.deepEqual(descendantsOf(ps, ['/run/a/', '--port 4444 ']).map((p) => p.pid), [10, 11, 12, 30]);
  assert.deepEqual(descendantsOf(ps, ['/nope']), []);
});
test('straceWrapperScript traces only network syscalls with no payload and quotes the executable', () => {
  const s = straceWrapperScript("/opt/it's/chrome");
  assert.match(s, /-e trace=connect,sendto,sendmsg,sendmmsg/); assert.match(s, /-s 0/); assert.match(s, /-f /); assert.match(s, /'\/opt\/it'\\''s\/chrome' "\$@"/); assert.match(s, /\$TORQA_STRACE_OUT/);
});
test('offOriginRequests keeps data/blob/about and same-origin, flags the rest', () => {
  assert.deepEqual(offOriginRequests(['http://localhost:1/a', 'data:x', 'blob:http://localhost:1/u', 'about:blank', 'https://evil.example/', 'http://localhost:1.evil/'], 'http://localhost:1/'), ['https://evil.example/', 'http://localhost:1.evil/']);
});
test('BG_NETWORK_ARGS only lists switches that disable background networking features', () => {
  assert.ok(BG_NETWORK_ARGS.includes('--disable-background-networking')); assert.ok(BG_NETWORK_ARGS.every((a) => a.startsWith('--'))); assert.ok(!BG_NETWORK_ARGS.some((a) => /proxy|no-sandbox|ignore-cert/.test(a)));
});
test('strace classification sees a Chromium-style direct connect and DNS, ignores observer loopback', () => {
  const t = [
    '12 connect(31, {sa_family=AF_INET, sin_port=htons(40000), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (x)',
    '12 connect(32, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("142.250.1.1")}, 16) = -1 ENETUNREACH (x)',
    '13 sendto(5, "", 0, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("10.0.0.2")}, 16) = 28',
    '14 connect(9, {sa_family=AF_INET, sin_port=htons(41111), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
  ].join('\n');
  const r = classifyDestinations(parseStrace(t), new Set([40000]));
  assert.equal(r.allowed, 1); assert.deepEqual(r.findings.map((f) => f.kind).sort(), ['direct-connection', 'dns', 'loopback-unlisted']);
});

import { EventEmitter } from 'node:events';
import { trackRequests } from './chromium-driver.mjs';
test('trackRequests records timestamped start/failed events with the attempt time and app-origin flag', async () => {
  const ctx = new EventEmitter(); const t = trackRequests(ctx, 'http://localhost:1/');
  const req = (u, err) => ({ url: () => u, failure: () => (err ? { errorText: err } : null) });
  const a = req('http://localhost:1/app.js?x=1', 'net::ERR_INTERNET_DISCONNECTED'); const b = req('https://evil.example/p?q', 'net::ERR_FAILED'); const c = req('data:,x');
  ctx.emit('request', a); ctx.emit('request', b); ctx.emit('request', c);
  const starts = t.events.filter((e) => e.kind === 'start'); assert.equal(starts.length, 3); assert.deepEqual(starts.map((e) => e.appOrigin), [true, false, true]);
  await new Promise((r) => setTimeout(r, 15)); // failures happen later than the attempts
  ctx.emit('requestfailed', a); ctx.emit('requestfailed', b); ctx.emit('requestfailed', b); ctx.emit('requestfinished', c);
  const failed = t.events.filter((e) => e.kind === 'failed'); assert.equal(failed.length, 2);
  assert.equal(failed[0].startTs, starts[0].ts); assert.equal(failed[1].startTs, starts[1].ts); assert.ok(failed[0].ts > failed[0].startTs); assert.equal(failed[1].appOrigin, false); assert.equal(failed[1].url, 'https://evil.example/p');
  assert.deepEqual(t.offOrigin, ['https://evil.example/p']); assert.equal(t.failed, 2); assert.equal(t.finished, 1); assert.equal(t.pending(), 0);
});
