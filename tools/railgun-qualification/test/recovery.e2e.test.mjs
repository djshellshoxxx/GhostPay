// Storage-loss recovery E2E with the real-SDK restore port (anvil 31337). Gated: REQUIRE_ANVIL=1.
// Without REQUIRE_ANVIL=1 this test is SKIPPED. A skip is not a pass.
// Each runner check becomes one test; each reproduced defect is a `todo` test that fails until the defect is fixed;
// each accepted residual is a `todo` test (documented limitation, not a pass).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEvidenceChild } from '../src/port-testrunner.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED = process.env.REQUIRE_ANVIL === '1';
const OUT = join(ROOT, 'evidence', 'recovery-e2e.json');

if (!REQUIRED) {
  test('RAILGUN recovery E2E through the real-SDK restore port', { skip: 'REQUIRE_ANVIL!=1: local E2E not run (SKIPPED, NOT A PASS)' }, () => {});
} else {
  const run = await runEvidenceChild('src/port-recovery-e2e.mjs', OUT, `node-test-${new Date().toISOString()}`);
  test('recovery-e2e runner exited 0 and wrote fresh evidence', () => {
    assert.ok(run.anvilPresent, run.stderr);
    assert.ok(run.ev, `no fresh evidence written\n${run.stdout.slice(-2000)}\n${run.stderr.slice(-4000)}`);
    assert.equal(run.code, 0, `runner exited ${run.code}\n${run.stderr.slice(-4000)}`);
    assert.equal(run.ev.result, 'PASS');
    assert.equal(run.ev.egress.poiSentinelRequests.length, 0);
  });
  for (const c of run.ev?.checks ?? []) {
    test(`recovery-e2e ${c.id}`, () => assert.ok(c.pass, JSON.stringify(c.detail)));
  }
  for (const d of run.ev?.defects ?? []) {
    test(`recovery-e2e DEFECT ${d.id}`, { todo: `${d.severity}: expected ${d.expected}; actual ${d.actual}` }, () => assert.equal(d.reproduced, false, JSON.stringify(d.detail)));
  }
  // Accepted residuals (documented limitations this local run cannot exercise): reported as todo, never as a pass.
  for (const r of run.ev?.residuals ?? []) {
    test(`recovery-e2e RESIDUAL ${r.id}`, { todo: `${r.severity} accepted residual: ${r.why}` }, () => assert.fail(r.why));
  }
}
