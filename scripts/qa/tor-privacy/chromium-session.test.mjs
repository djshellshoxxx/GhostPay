import test from 'node:test';
import assert from 'node:assert/strict';
import { idleVerdict, offOriginVerdict, classifyAll } from './chromium-session.mjs';

test('CH-IDLE: one static app request in the idle window -> FAIL', () => {
  assert.equal(idleVerdict({ staticReqs: [{ url: '/a.js', status: 200 }], pageOff: [] }).status, 'FAIL');
  assert.equal(idleVerdict({ staticReqs: [], pageOff: ['https://x.example/'] }).status, 'FAIL');
  assert.equal(idleVerdict({ staticReqs: [], pageOff: [] }).status, 'PASS');
});

test('CH-NET-OFFORIGIN: observer record evil.example:443 absent from net-log -> non-PASS', () => {
  const originHP = 'localhost:1'; const c = classifyAll([{ host: 'evil.example', port: 443, decision: 'refused' }], { originHP, bgHosts: new Set(), pageHosts: new Set() });
  assert.deepEqual(c.unexplained, ['evil.example:443[refused]']);
  const v = offOriginVerdict({ unexplained: c.unexplained });
  assert.notEqual(v.status, 'PASS'); assert.equal(v.status, 'FAIL');
});

test('CH-NET-OFFORIGIN: clean and net-log-explained background -> PASS; page off-origin -> FAIL', () => {
  const c = classifyAll([{ host: 'localhost', port: 1, decision: 'allow' }, { host: 'bg.example', port: 443, decision: 'refused' }], { originHP: 'localhost:1', bgHosts: new Set(['bg.example:443']), pageHosts: new Set() });
  assert.equal(offOriginVerdict({ unexplained: c.unexplained }).status, 'PASS');
  assert.equal(offOriginVerdict({ pageOffOrigin: ['https://evil.example/x'] }).status, 'FAIL');
  assert.equal(offOriginVerdict({ pageOffOrigin: ['https://rpc.torqa-synthetic.example/'] }).status, 'PASS');
});

test('CH-IDLE: an unexplained or RPC observer record in the idle window -> FAIL; provisional PASS makes no observer claim; no net-log -> BLOCKED', () => {
  const quiet = { staticReqs: [], pageOff: [] };
  assert.equal(idleVerdict(quiet, ['evil.example:443[refused]'], ['evil.example:443[refused]']).status, 'FAIL');
  assert.equal(idleVerdict(quiet, ['rpc.torqa-synthetic.example:443[allow]'], ['rpc.torqa-synthetic.example:443[allow]']).status, 'FAIL');
  const prov = idleVerdict(quiet, ['bg.example:443[refused]']); assert.equal(prov.status, 'PASS'); assert.doesNotMatch(prov.reason, /Chromium-internal/);
  assert.equal(idleVerdict(quiet, ['bg.example:443[refused]'], [], false).status, 'BLOCKED');
  assert.equal(idleVerdict(quiet, ['bg.example:443[refused]'], [], true).status, 'PASS');
});

test('CH-NET-OFFORIGIN: each evidence source alone fails it; no net-log -> BLOCKED, not PASS', () => {
  assert.equal(offOriginVerdict({ appOffOrigin: [{ hostPort: 'evil.example:443' }] }).status, 'FAIL');
  assert.equal(offOriginVerdict({ preConsentAppRpc: ['rpc.torqa-synthetic.example:443[allow]'] }).status, 'FAIL');
  assert.equal(offOriginVerdict({ netlogOk: false }).status, 'BLOCKED');
  assert.equal(offOriginVerdict({ unexplained: ['evil.example:443[refused]'], netlogOk: false }).status, 'FAIL');
});

test('synthetic RPC hosts are matched exactly, not by substring', () => {
  assert.equal(offOriginVerdict({ pageOffOrigin: ['https://torqa-synthetic.attacker.example/x'] }).status, 'FAIL');
  assert.equal(offOriginVerdict({ pageOffOrigin: ['https://evil.example/torqa-synthetic'] }).status, 'FAIL');
  assert.equal(offOriginVerdict({ pageOffOrigin: ['https://rpc2.torqa-synthetic.example/'] }).status, 'PASS');
  const c = classifyAll([{ host: 'torqa-synthetic.attacker.example', port: 443, decision: 'refused' }, { host: 'rpc.torqa-synthetic.example', port: 443, decision: 'allow' }], { originHP: 'localhost:1', bgHosts: new Set(), pageHosts: new Set() });
  assert.deepEqual(c.unexplained, ['torqa-synthetic.attacker.example:443[refused]']); assert.deepEqual(c.rpc, ['rpc.torqa-synthetic.example:443[allow]']);
});
