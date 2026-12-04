// Tests acceptance of reported outcomes, not cryptography. The actual workload supplies real crypto evidence.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { assertTfheQualification } from './tfhe-result.mjs';

const passing = () => ({
  runs: 1,
  nodeVerifiedAndDecrypted: true,
  negative: {
    wrongUser: true,
    wrongContract: true,
    wrongChain: true,
    tamperedProof: true,
    truncated: true,
    wrongPublicKey: true,
    kindIsUint64: true,
  },
});

test('accepts the completed Node workload and a requested passing browser workload', () => {
  assert.doesNotThrow(() => assertTfheQualification(passing()));
  assert.doesNotThrow(() => assertTfheQualification({
    ...passing(), browser: { nodeVerifiedAndDecrypted: true },
  }, { browserRequired: true }));
});

test('rejects missing or skipped Node success', () => {
  for (const runs of [undefined, 0, -1, 1.5, NaN]) {
    assert.throws(() => assertTfheQualification({ ...passing(), runs }), /completed Node round/);
  }
  for (const verdict of [undefined, false, 'true']) {
    assert.throws(() => assertTfheQualification({
      ...passing(), nodeVerifiedAndDecrypted: verdict,
    }), /Node verification and decryption/);
  }
});

test('each required check must be present and exactly true', () => {
  for (const name of Object.keys(passing().negative)) {
    for (const verdict of [undefined, false, 'true']) {
      const result = passing();
      result.negative[name] = verdict;
      assert.throws(() => assertTfheQualification(result), /required check did not pass/);
    }
  }
  assert.throws(() => assertTfheQualification({ ...passing(), negative: undefined }), /required check/);
  assert.throws(() => assertTfheQualification({
    ...passing(), negative: { ...passing().negative, addedRegression: false },
  }), /addedRegression/);
});

test('a requested browser cannot be absent or report a failed/omitted verdict', () => {
  for (const browser of [undefined, {}, { nodeVerifiedAndDecrypted: false }, { nodeVerifiedAndDecrypted: 'true' }]) {
    assert.throws(() => assertTfheQualification({ ...passing(), browser }, { browserRequired: true }), /browser verification/);
  }
  assert.throws(() => assertTfheQualification({
    ...passing(), browser: { nodeVerifiedAndDecrypted: false },
  }), /browser verification/);
});

test('failed browser result exits nonzero at the same final acceptance boundary used by the runner', () => {
  const moduleUrl = new URL('./tfhe-result.mjs', import.meta.url).href;
  const script = `import { assertTfheQualification } from ${JSON.stringify(moduleUrl)};
assertTfheQualification(JSON.parse(process.argv[1]), { browserRequired: true });`;
  const failed = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({
    ...passing(), browser: { nodeVerifiedAndDecrypted: false },
  })], { encoding: 'utf8', timeout: 5000 });
  assert.equal(failed.error, undefined);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /TFHE browser verification and decryption did not pass/);

  const passed = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({
    ...passing(), browser: { nodeVerifiedAndDecrypted: true },
  })], { encoding: 'utf8', timeout: 5000 });
  assert.equal(passed.error, undefined);
  assert.equal(passed.status, 0);
});
