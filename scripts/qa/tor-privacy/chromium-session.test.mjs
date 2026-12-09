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
