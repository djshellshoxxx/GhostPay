import assert from 'node:assert/strict';
import test from 'node:test';
import { runSignatureBoundaryChecks, summarizeSignatureBoundary } from './signatures.mjs';

const report = await runSignatureBoundaryChecks();

test('real local EIP-712 signatures pass the actual SDK verifier including signed variable extraData', () => {
  assert.equal(report.status, 'passed');
  assert.equal(report.controls.length, 3);
  for (const c of report.controls) {
    assert.equal(c.actualAccept, true, c.id);
    assert.equal(c.passed, true, c.id);
    assert.ok(c.signerRecoveries >= 1, c.id);
    assert.equal(c.syntheticRegistryReads, 2, c.id);
  }
});

test('unchanged signatures refuse extraData, handle, access and domain mutations', () => {
  assert.equal(report.cases.length, 14);
  for (const c of report.cases) {
    assert.equal(c.expectedAccept, false, c.id);
    assert.equal(c.actualAccept, false, c.id);
    assert.equal(c.passed, true, c.id);
    assert.equal(typeof c.refusalType, 'string', c.id);
  }
  for (const id of ['appended-zero-byte', 'appended-nonzero-bytes', 'changed-user', 'changed-contract', 'changed-host-chain']) {
    const row = report.cases.find((c) => c.id === id);
    assert.equal(row.refusalType, 'UnknownSignerError', id);
    assert.equal(row.signerRecoveries, 1, id);
  }
});

test('the actual SDK refuses unknown, insufficient and duplicate signers for the expected reasons', () => {
  const expected = {
    'unknown-signer': 'UnknownSignerError',
    'insufficient-signatures': 'ThresholdSignerError',
    'duplicate-signer': 'DuplicateSignerError',
    'missing-access-binding': 'InputProofError',
  };
  for (const [id, errorName] of Object.entries(expected)) {
    assert.equal(report.cases.find((c) => c.id === id).refusalType, errorName, id);
  }
});

test('missing, duplicated, empty and falsely accepted negative evidence cannot produce a passing verdict', () => {
  assert.equal(summarizeSignatureBoundary([], []), 'blocked');
  assert.equal(summarizeSignatureBoundary(report.controls.slice(1), report.cases), 'blocked');
  assert.equal(summarizeSignatureBoundary(report.controls, report.cases.slice(1)), 'blocked');
  const duplicate = structuredClone(report.cases);
  duplicate[1] = duplicate[0];
  assert.equal(summarizeSignatureBoundary(report.controls, duplicate), 'blocked');
  const falseAcceptance = structuredClone(report.cases);
  falseAcceptance[0].actualAccept = true;
  assert.equal(summarizeSignatureBoundary(report.controls, falseAcceptance), 'blocked');
  const falseControl = structuredClone(report.controls);
  falseControl[0].actualAccept = false;
  assert.equal(summarizeSignatureBoundary(falseControl, report.cases), 'blocked');
});

test('signature evidence contains neither raw key/signature bytes nor misleading live-qualification claims', () => {
  const text = JSON.stringify(report);
  assert.doesNotMatch(text, /0x[0-9a-fA-F]{64,}/);
  assert.ok(report.limitations.some((s) => s.includes('in-memory registry')));
  assert.ok(report.limitations.some((s) => s.includes('No live')));
});
