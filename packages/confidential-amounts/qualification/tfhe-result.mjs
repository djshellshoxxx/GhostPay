// Acceptance policy for this local representative workload only, not live protocol qualification.
const REQUIRED_CHECKS = Object.freeze([
  'wrongUser',
  'wrongContract',
  'wrongChain',
  'tamperedProof',
  'truncated',
  'wrongPublicKey',
  'kindIsUint64',
]);

export function assertTfheQualification(result, { browserRequired = false } = {}) {
  if (!Number.isSafeInteger(result?.runs) || result.runs < 1) {
    throw new Error('TFHE qualification requires at least one completed Node round');
  }
  if (result.nodeVerifiedAndDecrypted !== true) {
    throw new Error('TFHE Node verification and decryption did not pass');
  }
  for (const name of REQUIRED_CHECKS) {
    if (result.negative?.[name] !== true) {
      throw new Error(`TFHE required check did not pass: ${name}`);
    }
  }
  // Retain the runner's original policy for any additional checks introduced later.
  for (const [name, passed] of Object.entries(result.negative)) {
    if (passed !== true) throw new Error(`TFHE check did not pass: ${name}`);
  }
  if (browserRequired || result.browser !== undefined) {
    if (result.browser?.nodeVerifiedAndDecrypted !== true) {
      throw new Error('TFHE browser verification and decryption did not pass');
    }
  }
}
