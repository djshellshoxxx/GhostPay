// Test-only oracle for the isolated browser proof qualification, not a payment API.
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const counts = { commitment: 4, withdraw: 9 };
const canonical = (s) => typeof s === 'string' && s.length <= 77 && /^(0|[1-9][0-9]*)$/.test(s) && !/[^0-9]/.test(s) && BigInt(s) < FIELD;

// Exported for testing the oracle itself with synthetic verifier outcomes.
export async function checkBrowserProofAcceptance(fixture, result, verify) {
  const count = Object.hasOwn(counts, fixture.kind) ? counts[fixture.kind] : 0;
  if (!count || fixture.chainId !== 31337 || fixture.label !== 'INSECURE-LOCAL' ||
      fixture.verificationKey?.nPublic !== count || fixture.verificationKey.protocol !== 'groth16' || fixture.verificationKey.curve !== 'bn128') {
    throw new Error('Invalid local proof fixture');
  }
  const expected = fixture.expectedSignals;
  const actual = result?.publicSignals;
  if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== count || actual.length !== count ||
      ![...expected].every(canonical) || ![...actual].every(canonical) || !expected.every((s, i) => s === actual[i])) {
    throw new Error('Browser public signals differ from reviewed fixture');
  }
  if (result.proof === null || typeof result.proof !== 'object' || Array.isArray(result.proof)) throw new Error('Missing browser proof');
  const signals = [...expected];
  const key = structuredClone(fixture.verificationKey);
  const proof = structuredClone(result.proof);
  // Independent input copies prevent verifier-side mutation from corrupting either check.
  const run = (s) => verify(structuredClone(key), [...s], structuredClone(proof));
  if (await run(signals) !== true) throw new Error('Browser proof did not independently verify');
  const changed = [...signals];
  changed[0] = ((BigInt(changed[0]) + 1n) % FIELD).toString();
  if (await run(changed) !== false) throw new Error('Changed-signal negative control did not reject');
}

// The acceptance runner must call this entry, not inject a test verifier.
export async function verifyBrowserProofAcceptance(fixture, result) {
  const { groth16 } = await import('snarkjs');
  await checkBrowserProofAcceptance(fixture, result, (key, signals, proof) => groth16.verify(key, signals, proof));
}
