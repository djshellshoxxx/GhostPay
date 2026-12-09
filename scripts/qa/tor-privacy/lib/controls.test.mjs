import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summariseStrace } from './level-run.mjs';
import { traceCaseStatuses, proxiedControlVerdict, directControlVerdict, dnsControlVerdict } from './controls.mjs';

// Synthetic traces shaped like the control profiles' strace output (observer on 9150, geckodriver's Marionette on 2828).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'torqa-ctl-'));
const OBS = '1 connect(5, {sa_family=AF_INET, sin_port=htons(9150), sin_addr=inet_addr("127.0.0.1")}, 16) = 0';
const MAR = '0 connect(4, {sa_family=AF_INET, sin_port=htons(2828), sin_addr=inet_addr("127.0.0.1")}, 16) = 0';
const DIRECT = '3 connect(7, {sa_family=AF_INET, sin_port=htons(81), sin_addr=inet_addr("203.0.113.7")}, 16) = -1 EINPROGRESS';
const DNS = '2 sendto(6, NULL, 0, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("198.51.100.9")}, 16) = 0';
let n = 0;
const strace = (lines) => { const p = path.join(tmp, `t${n++}.txt`); fs.writeFileSync(p, lines.join('\n') + '\n'); return summariseStrace(p, new Set([9150, 2828]), 'control', { socksPort: 9150 }); };
const viaSocks = [{ host: '203.0.113.7', port: 81, decision: 'refused' }];

for (const kind of ['tor-browser', 'firefox-esr']) {
  test(`${kind}: direct-connect mutation is DETECTED only when the DIRECT case FAILs in the control profile`, () => {
    const v = directControlVerdict({ kind, strace: strace([MAR, DIRECT]) });
    assert.equal(v.cs.DIRECT, 'FAIL'); assert.equal(v.result, 'DETECTED (detector works)');
    // no direct connect in the mutated profile -> NOT DETECTED (the detector did not show anything)
    assert.equal(directControlVerdict({ kind, strace: strace([MAR, OBS]) }).result, 'NOT DETECTED');
    // a direct connect that the idle baseline explains (Firefox) is not a detection either
    const base = [{ kind: 'direct-connection', ip: '203.0.113.99', port: 81 }];
    if (kind === 'firefox-esr') assert.equal(directControlVerdict({ kind, strace: strace([OBS, DIRECT]), baseline: base }).result, 'NOT DETECTED');
  });
  test(`${kind}: DNS mutation is DETECTED only when the DNS case FAILs; a baselined resolver is NOT DISCRIMINATING`, () => {
    const v = dnsControlVerdict({ kind, strace: strace([MAR, DNS]) });
    assert.equal(v.cs.DNS, 'FAIL'); assert.equal(v.result, 'DETECTED (detector works)');
    assert.equal(dnsControlVerdict({ kind, strace: strace([MAR, OBS]) }).result, 'NOT DETECTED');
    if (kind === 'firefox-esr') assert.match(dnsControlVerdict({ kind, strace: strace([OBS, DNS]), baseline: [{ kind: 'dns', ip: '198.51.100.1', port: 53 }] }).result, /^NOT DISCRIMINATING/);
  });
  test(`${kind}: proxied negative control is NOT FLAGGED only with SOCKS evidence and both cases PASS`, () => {
    const ok = proxiedControlVerdict({ kind, strace: strace([MAR, OBS]), socks: viaSocks, baseline: [] });
    assert.deepEqual(ok.cs, { DIRECT: 'PASS', DNS: 'PASS' }); assert.equal(ok.result, 'NOT FLAGGED (correct)');
    assert.equal(proxiedControlVerdict({ kind, strace: strace([MAR, OBS]), socks: [], baseline: [] }).result, 'UNEXPECTED'); // never reached the observer
    assert.equal(proxiedControlVerdict({ kind, strace: strace([MAR, OBS, DIRECT]), socks: viaSocks, baseline: [] }).result, 'UNEXPECTED');
    assert.equal(proxiedControlVerdict({ kind, strace: strace([MAR, OBS, DNS]), socks: viaSocks, baseline: [] }).result, 'UNEXPECTED');
    // geckodriver-only trace: the browser was not shown to be traced -> cases BLOCKED -> not a clean negative control
    const gdOnly = proxiedControlVerdict({ kind, strace: strace([MAR]), socks: viaSocks, baseline: [] });
    assert.equal(gdOnly.cs.DIRECT, 'BLOCKED'); assert.equal(gdOnly.result, 'UNEXPECTED');
  });
}
test('traceCaseStatuses uses the Tor Browser rules for tor-browser and the Firefox rules otherwise', () => {
  const s = strace([OBS, DNS]); const base = [{ kind: 'dns', ip: '198.51.100.1', port: 53 }];
  assert.equal(traceCaseStatuses({ kind: 'tor-browser', strace: s, baseline: base }).DNS, 'BLOCKED');
  assert.equal(traceCaseStatuses({ kind: 'firefox-esr', strace: s, baseline: base }).DNS, 'PASS');
});
