import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summariseStrace, straceCases, caseIds, BASE_CASES, summarise, socksClassifierOpts, qualifyUnattributed } from './level-run.mjs';
import { since, brief } from './cases.mjs';
import { computeExitCode, controlsExitCode, writeReports } from './report.mjs';
import { classifySocks, appViolation } from './util.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'torqa-lr-'));
const trace = (name, lines) => { const p = path.join(tmp, name); fs.writeFileSync(p, lines.join('\n') + '\n'); return p; };
const OBS = '1 connect(5, {sa_family=AF_INET, sin_port=htons(9150), sin_addr=inet_addr("127.0.0.1")}, 16) = 0';
const DNS = '2 connect(6, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("198.51.100.9")}, 16) = 0';
const DIRECT = '3 connect(7, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("203.0.113.7")}, 16) = 0';
const MARIONETTE = '0 connect(4, {sa_family=AF_INET, sin_port=htons(2828), sin_addr=inet_addr("127.0.0.1")}, 16) = 0'; // geckodriver, not the browser
const sum = (name, lines, label = 'main') => summariseStrace(trace(name, lines), new Set([9150, 2828]), label, { socksPort: 9150 });
const byId = (cs) => Object.fromEntries(cs.map((c) => [c.id, c.status]));

test('TB-DIRECT and TB-DNS are part of the case list for both browsers', () => {
  assert.ok(BASE_CASES.includes('DIRECT') && BASE_CASES.includes('DNS'));
  assert.ok(caseIds('TB').includes('TB-DIRECT') && caseIds('FF').includes('FF-DNS'));
});
test('clean trace -> TB-DIRECT / TB-DNS PASS, exit 0', () => {
  const cs = straceCases({ prefix: 'TB', summaries: [sum('clean', [OBS])], baseline: [] });
  assert.deepEqual(byId(cs), { 'TB-DIRECT': 'PASS', 'TB-DNS': 'PASS' });
  assert.equal(computeExitCode({ levels: [{ cases: cs }] }), 0);
});
test('port-53 connect -> TB-DNS FAIL; non-observer connect -> TB-DIRECT FAIL; exit code non-zero', () => {
  const dns = straceCases({ prefix: 'TB', summaries: [sum('dns', [OBS, DNS])], baseline: [] });
  assert.deepEqual(byId(dns), { 'TB-DIRECT': 'PASS', 'TB-DNS': 'FAIL' });
  assert.equal(computeExitCode({ levels: [{ cases: dns }] }), 1);
  const dir = straceCases({ prefix: 'TB', summaries: [sum('dir', [OBS, DIRECT])], baseline: [] });
  assert.deepEqual(byId(dir), { 'TB-DIRECT': 'FAIL', 'TB-DNS': 'PASS' });
  assert.notEqual(computeExitCode({ levels: [{ cases: dir }] }), 0);
  assert.match(dir[0].reason, /203\.0\.113\.7:443/);
});
test('a finding in a restore session also fails the case', () => {
  const cs = straceCases({ prefix: 'TB', summaries: [sum('m1', [OBS]), sum('m2', [OBS, DIRECT], 'restore')], baseline: [] });
  assert.equal(byId(cs)['TB-DIRECT'], 'FAIL'); assert.equal(cs[0].evidence.findingsNotInIdleBaseline[0].session, 'restore');
});
test('findings present in the idle baseline are not a FAIL (Firefox), but are for Tor Browser with an empty baseline', () => {
  const s = [sum('ffb', [OBS, DIRECT, DNS])];
  const baseline = [{ kind: 'direct-connection', ip: '203.0.113.9', port: 443 }, { kind: 'dns', ip: '198.51.100.9', port: 53 }]; // same /16 + kind + port as the trace
  assert.deepEqual(byId(straceCases({ prefix: 'FF', summaries: s, baseline })), { 'FF-DIRECT': 'PASS', 'FF-DNS': 'PASS' });
  assert.deepEqual(byId(straceCases({ prefix: 'TB', summaries: s, baseline: [] })), { 'TB-DIRECT': 'FAIL', 'TB-DNS': 'FAIL' });
  // a different port is not baselined
  assert.equal(byId(straceCases({ prefix: 'FF', summaries: [sum('ffc', [OBS, '4 connect(7, {sa_family=AF_INET, sin_port=htons(80), sin_addr=inet_addr("203.0.113.7")}, 16) = 0'])], baseline }))['FF-DIRECT'], 'FAIL');
});
test('missing, unreadable or empty strace -> BLOCKED (never PASS, never NOT APPLICABLE)', () => {
  const missing = summariseStrace(path.join(tmp, 'nope.txt'), new Set(), 'main');
  assert.equal(missing.traceStatus, 'missing');
  const cs = straceCases({ prefix: 'TB', summaries: [missing], baseline: [] });
  assert.deepEqual(byId(cs), { 'TB-DIRECT': 'BLOCKED', 'TB-DNS': 'BLOCKED' });
  assert.equal(computeExitCode({ levels: [{ cases: cs }] }), 3);
  const dirAsFile = summariseStrace(tmp, new Set(), 'main'); // a directory: readFileSync throws
  assert.equal(dirAsFile.traceStatus, 'unreadable');
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [dirAsFile], baseline: [] }))['TB-DNS'], 'BLOCKED');
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [sum('empty', [])], baseline: [] }))['TB-DIRECT'], 'BLOCKED'); // zero destinations: trace not effective
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [], baseline: [] }))['TB-DIRECT'], 'BLOCKED');
  // a finding still wins over an unusable second session
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [sum('f', [OBS, DNS]), missing], baseline: [] }))['TB-DNS'], 'FAIL');
});
test('Firefox without an idle baseline is BLOCKED, not PASS', () => {
  assert.equal(byId(straceCases({ prefix: 'FF', summaries: [sum('ffn', [OBS])], baseline: null }))['FF-DIRECT'], 'BLOCKED');
});
test('control profile mutations: CTRL direct-connect / DNS traces evaluate to FAIL, the proxied negative control to PASS', () => {
  // same traces the controls produce: no_proxies_on=203.0.113.7 -> direct connect; dns mutation -> port 53
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [sum('c1', [OBS, DIRECT], 'control-MUTATION-direct')], baseline: [] }))['TB-DIRECT'], 'FAIL');
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [sum('c2', [OBS, DNS], 'control-MUTATION-dns')], baseline: [] }))['TB-DNS'], 'FAIL');
  assert.deepEqual(byId(straceCases({ prefix: 'TB', summaries: [sum('c3', [OBS], 'control-proxied')], baseline: [] })), { 'TB-DIRECT': 'PASS', 'TB-DNS': 'PASS' });
});
test('exit code: FAIL beats BLOCKED, controls are never counted', () => {
  const L = (...st) => ({ cases: st.map((status, i) => ({ id: `TB-X${i}`, status })) });
  assert.equal(computeExitCode({ levels: [L('PASS', 'NOT APPLICABLE'), L('PASS')] }), 0);
  assert.equal(computeExitCode({ levels: [L('PASS', 'BLOCKED')] }), 3);
  assert.equal(computeExitCode({ levels: [L('BLOCKED'), L('FAIL')] }), 1);
  assert.equal(computeExitCode({ levels: [L('PASS')], controls: [{ id: 'CTRL', result: 'FAIL' }] }), 0);
});
test('summarise counts unattributed records and fails them closed', () => {
  const s = summarise([{ class: 'unattributed', host: 'fonts.googleapis.com', port: 443, isolationKey: '', decision: 'refused' }, { class: 'app', host: 'x', port: 80, decision: 'allowed' }], 'x', 80);
  assert.equal(s.counts.unattributed, 1); assert.equal(s.otherIsolationKeyConnections.length, 1);
});
test('summary.md renders the pref-diff table for every level and states the exit code', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'rep-'));
  const lvl = (level, name) => ({ level, prefs: {}, prefsAtStart: {}, restartedToApplyLevel: false, socksSummary: { counts: { app: 0, 'browser-internal': 0, other: 0 }, appConnectionsToAnythingExceptOnionOrigin: [] }, straceFindings: [], cases: [{ id: 'TB-LOAD', status: 'PASS' }], prefDiff: { counts: {}, verdict: 'PASS', table: [{ class: 'automation', name, value: 1, default: 0 }] } });
  writeReports(dir, { runId: 'r', kind: 'tor-browser', origin: 'onion', browser: { name: 'TB' }, artifact: { files: [] }, levels: [lvl('Standard', 'pref.standard.only'), lvl('Safer', 'pref.safer.only')], controls: [] }, ['TB-LOAD']);
  const md = fs.readFileSync(path.join(dir, 'summary.md'), 'utf8');
  assert.match(md, /Remaining differences at start \(Standard\)[\s\S]*pref\.standard\.only/); assert.match(md, /Remaining differences at start \(Safer\)[\s\S]*pref\.safer\.only/);
  assert.match(md, /Exit code for this run: 0/);
});

test('positive trace evidence: a trace with only geckodriver/Marionette loopback connects (no SOCKS connect) is BLOCKED, not PASS', () => {
  const s = sum('gd-only', [MARIONETTE, MARIONETTE]);
  assert.equal(s.destinationsSeen, 2); assert.equal(s.browserSocksConnects, 0);
  assert.deepEqual(byId(straceCases({ prefix: 'TB', summaries: [s], baseline: [] })), { 'TB-DIRECT': 'BLOCKED', 'TB-DNS': 'BLOCKED' });
  assert.match(straceCases({ prefix: 'TB', summaries: [s], baseline: [] })[0].reason, /SOCKS observer port 9150/);
  // the SOCKS port unknown (legacy caller): cannot show the browser was traced
  const legacy = summariseStrace(trace('legacy', [OBS]), new Set([9150]), 'main');
  assert.equal(legacy.browserSocksConnects, null);
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [legacy], baseline: [] }))['TB-DIRECT'], 'BLOCKED');
  // one traced session among two untraced ones still blocks
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [sum('ok1', [OBS]), sum('gd2', [MARIONETTE], 'restore')], baseline: [] }))['TB-DNS'], 'BLOCKED');
  // a finding still wins
  assert.equal(byId(straceCases({ prefix: 'TB', summaries: [sum('gd3', [MARIONETTE, DNS])], baseline: [] }))['TB-DNS'], 'FAIL');
});
test('a loopback connect to an unlisted port is a TB-DIRECT FAIL (not DNS)', () => {
  const cs = straceCases({ prefix: 'TB', summaries: [sum('lo', [OBS, '5 connect(9, {sa_family=AF_INET, sin_port=htons(8118), sin_addr=inet_addr("127.0.0.1")}, 16) = 0'])], baseline: [] });
  assert.deepEqual(byId(cs), { 'TB-DIRECT': 'FAIL', 'TB-DNS': 'PASS' });
  assert.equal(cs[0].evidence.findingsNotInIdleBaseline[0].kind, 'loopback-unlisted');
});
test('Tor Browser: a finding explained only by a non-empty Tor Browser idle baseline is BLOCKED (never PASS); Firefox subtracts it', () => {
  const s = [sum('tbb', [OBS, DNS, DIRECT])];
  const baseline = [{ kind: 'dns', ip: '198.51.100.1', port: 53 }, { kind: 'direct-connection', ip: '203.0.113.1', port: 443 }];
  const tb = straceCases({ prefix: 'TB', summaries: s, baseline });
  assert.deepEqual(byId(tb), { 'TB-DIRECT': 'BLOCKED', 'TB-DNS': 'BLOCKED' });
  assert.match(tb[1].reason, /Tor Browser idle baseline/);
  assert.deepEqual(byId(straceCases({ prefix: 'FF', summaries: s, baseline })), { 'FF-DIRECT': 'PASS', 'FF-DNS': 'PASS' });
  // a non-empty Tor Browser baseline with a clean session trace is still a PASS for that session
  assert.deepEqual(byId(straceCases({ prefix: 'TB', summaries: [sum('tbc', [OBS])], baseline })), { 'TB-DIRECT': 'PASS', 'TB-DNS': 'PASS' });
});
test('level classifier options: Tor Browser by isolation key; Firefox by exact idle-baseline host:port only (QA-EVID-05 wiring)', () => {
  assert.deepEqual(socksClassifierOpts({ tor: true, appHosts: ['a.onion'] }), {});
  const ff = socksClassifierOpts({ tor: false, appHosts: ['localhost', 'rpc.example'], idleBaseline: { socksDestinations: ['push.services.mozilla.com:443'] } });
  assert.equal(ff.internalHostPattern, undefined);
  const rec = (host, port = 443) => ({ isolationKey: '', host, port });
  assert.equal(classifySocks(rec('fonts.googleapis.com'), ['localhost'], ff), 'unattributed');
  assert.equal(appViolation(rec('fonts.googleapis.com'), 'localhost', 4000, ff), true);
  assert.equal(classifySocks(rec('push.services.mozilla.com'), ['localhost'], ff), 'browser-internal');
  assert.equal(classifySocks(rec('evil.mozilla.org'), ['localhost'], ff), 'unattributed');
  assert.equal(classifySocks(rec('rpc.example'), ['localhost'], ff), 'app');
  assert.equal(classifySocks(rec('push.services.mozilla.com'), ['localhost'], socksClassifierOpts({ tor: false, appHosts: ['localhost'] })), 'unattributed'); // no baseline
});
test('exit code: NOT RUN or a missing expected case is not 0; a controls-only run exits by the controls', () => {
  assert.equal(computeExitCode({ levels: [{ cases: [{ id: 'TB-A', status: 'PASS' }, { id: 'TB-B', status: 'NOT RUN' }] }] }), 3);
  assert.equal(computeExitCode({ levels: [{ cases: [{ id: 'TB-A', status: 'PASS' }] }] }, ['TB-A', 'TB-DNS']), 3);
  assert.equal(computeExitCode({ levels: [{ cases: [{ id: 'TB-A', status: 'PASS' }, { id: 'TB-DNS', status: 'PASS' }] }] }, ['TB-A', 'TB-DNS']), 0);
  const ok = [{ result: 'DETECTOR WORKS' }, { result: 'NOT FLAGGED (correct)' }, { result: 'INEFFECTIVE: Tor Browser forced ...' }, { result: 'DETECTED (detector works)' }];
  assert.equal(computeExitCode({ levels: [], controls: ok }), 0);
  assert.equal(computeExitCode({ levels: [], controls: [...ok, { result: 'NOT DETECTED' }] }), 1);
  assert.equal(controlsExitCode([...ok, { result: 'UNEXPECTED' }]), 1);
  assert.equal(controlsExitCode([...ok, { result: 'DETECTOR NOT PROVEN' }]), 1);
  assert.equal(controlsExitCode([...ok, { result: 'BLOCKED' }]), 3);
  assert.equal(controlsExitCode([...ok, { result: 'NOT DISCRIMINATING: ...' }]), 3);
  assert.equal(computeExitCode({ levels: [], controls: [] }), 3); // nothing ran: never 0
});
test('Firefox: an unattributed record stays a violation (fail closed) but is labelled, and the FAIL reason does not claim an app connection', () => {
  const ctx = { so: { records: [{ seq: 1, isolationKey: '', host: 'aus5.mozilla.org', port: 443, decision: 'refused' }, { seq: 2, isolationKey: '', host: 'localhost', port: 4000, decision: 'allowed' }] }, st: { requests: [] }, onion: 'localhost', appPort: 4000, appKeys: ['localhost'], cls: socksClassifierOpts({ tor: false, appHosts: ['localhost'], idleBaseline: { socksDestinations: [] } }) };
  const d = since(ctx, { so: 0, st: 0 });
  assert.equal(d.appViolations.length, 1); assert.equal(brief(d.appViolations[0]), 'aus5.mozilla.org:443[refused][unattributed]');
  const r = qualifyUnattributed({ status: 'FAIL', evidence: { appSocksViolations: d.appViolations.map(brief) }, reason: 'app connected beyond the onion origin during navigation' });
  assert.equal(r.status, 'FAIL'); assert.match(r.reason, /1 unattributed SOCKS connection\(s\).*not proof that the app connected/);
  assert.equal(qualifyUnattributed({ status: 'FAIL', evidence: { appSocksViolations: ['x.example:443[refused]'] }, reason: 'r' }).reason, 'r'); // attributed: unchanged
  assert.equal(qualifyUnattributed({ status: 'PASS', evidence: { a: '[unattributed]' }, reason: 'r' }).reason, 'r');
});
