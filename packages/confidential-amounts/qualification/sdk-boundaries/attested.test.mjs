import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ATTESTED_FUZZ_CASES,
  ATTESTED_FUZZ_SEED,
  assessAttestedCase,
  attestedNegativeFixtures,
  inspectPinnedEncryptOutput,
  makeAttestedFixture,
  runAttestedBoundaryChecks,
} from './attested.mjs';

test('SDK-built node/web/cleartext fixtures pass the route oracle, including multiple signatures and u64 endpoints', () => {
  for (const runtime of ['node', 'web', 'cleartext']) {
    for (const signatures of [1, 2, 4]) {
      for (const value of [0n, 1n, (1n << 64n) - 1n]) {
        const fixture = makeAttestedFixture({ runtime, signatures, value });
        assert.deepEqual(inspectPinnedEncryptOutput(fixture.output, fixture), { valid: true, reason: null });
        assert.equal((fixture.output.inputProof.length - 2) / 2, 2 + 32 + 65 * signatures + (runtime === 'cleartext' ? 33 : 1));
      }
    }
  }
});

test('each named output mutation is independently invalid for both production runtime labels', () => {
  for (const runtime of ['node', 'web']) {
    const fixture = makeAttestedFixture({ runtime });
    const negatives = attestedNegativeFixtures(fixture);
    assert.equal(new Set(negatives.map((item) => item.id)).size, negatives.length);
    for (const item of negatives) {
      assert.equal(inspectPinnedEncryptOutput(item.output, fixture).valid, false, item.id);
    }
  }
});

test('route oracle distinguishes cleartext plaintext suffix, node/web flag, and returned handle binding', () => {
  const cleartext = makeAttestedFixture({ runtime: 'cleartext', value: 7n });
  assert.equal(inspectPinnedEncryptOutput(cleartext.output, { ...cleartext, value: 8n }).valid, false);
  assert.equal(inspectPinnedEncryptOutput(cleartext.output, { ...cleartext, runtime: 'node' }).valid, false);
  const node = makeAttestedFixture();
  assert.equal(inspectPinnedEncryptOutput(node.output, { ...node, runtime: 'cleartext' }).valid, false);
  const upper = { encryptedValues: node.output.encryptedValues.map((handle) => `0x${handle.slice(2).toUpperCase()}`), inputProof: `0x${node.output.inputProof.slice(2).toUpperCase()}` };
  assert.equal(inspectPinnedEncryptOutput(upper, node).valid, true);
});

test('detector marks malformed acceptance, false positive controls, and missed cleanup as failures', () => {
  const base = { id: 'detector', runtime: 'node', category: 'test', closes: 1, encryptCalls: 1, requestCorrect: true, outputPreserved: true, fixedError: true };
  assert.equal(assessAttestedCase({ ...base, expectedAccepted: false, actualAccepted: true }).passed, false);
  assert.equal(assessAttestedCase({ ...base, expectedAccepted: true, actualAccepted: false }).passed, false);
  assert.equal(assessAttestedCase({ ...base, expectedAccepted: false, actualAccepted: false }).passed, true);
  assert.equal(assessAttestedCase({ ...base, expectedAccepted: true, actualAccepted: true }).passed, true);
  assert.equal(assessAttestedCase({ ...base, closes: 0, expectedAccepted: false, actualAccepted: false }).passed, false);
  assert.equal(assessAttestedCase({ ...base, closes: 2, expectedAccepted: false, actualAccepted: false }).passed, false);
  assert.equal(assessAttestedCase({ ...base, requestCorrect: false, expectedAccepted: true, actualAccepted: true }).passed, false);
  assert.equal(assessAttestedCase({ ...base, outputPreserved: false, expectedAccepted: true, actualAccepted: true }).passed, false);
  assert.equal(assessAttestedCase({ ...base, fixedError: false, expectedAccepted: false, actualAccepted: false }).passed, false);
  assert.equal(assessAttestedCase({ ...base, outputPreserved: undefined, expectedAccepted: true, actualAccepted: true }).passed, false);
  assert.equal(assessAttestedCase({ ...base, fixedError: undefined, expectedAccepted: false, actualAccepted: false }).passed, false);
  assert.equal(assessAttestedCase(base).passed, false);
});

test('real GhostPay adapter qualification reports every case without promoting observed gaps to passes', async () => {
  const report = await runAttestedBoundaryChecks();
  assert.ok(report.controls.length > 0);
  assert.ok(report.controls.every((entry) => entry.passed), 'positive/format/error controls must work');
  assert.equal(report.cases.length, 2 * attestedNegativeFixtures(makeAttestedFixture()).length + ATTESTED_FUZZ_CASES);
  assert.equal(report.mutationCampaign.seed, ATTESTED_FUZZ_SEED);
  assert.equal(report.mutationCampaign.cases, ATTESTED_FUZZ_CASES);
  assert.equal(new Set(report.cases.map((entry) => `${entry.runtime}:${entry.id}`)).size, report.cases.length);
  for (const entry of report.cases) {
    assert.equal(entry.expectedAccepted, false);
    assert.equal(entry.oracle.valid, false);
    assert.equal(entry.passed, !entry.actualAccepted && entry.closes === 1 && entry.encryptCalls === 1 && entry.requestCorrect && entry.fixedError === true);
  }
  assert.equal(report.status, [...report.controls, ...report.cases].every((entry) => entry.passed) ? 'passed' : 'blocked');
  assert.doesNotThrow(() => JSON.stringify(report));
  const text = JSON.stringify(report);
  assert.equal(text.includes('synthetic-boundary-error-must-not-escape'), false);
  assert.equal(text.includes('synthetic-key-unused'), false);
  assert.equal(text.includes(makeAttestedFixture().output.inputProof), false);
});
