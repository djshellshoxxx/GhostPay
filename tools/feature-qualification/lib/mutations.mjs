/** Deliberate, test-process-only defects. Never write these expressions to product source. */
export const MUTATIONS = Object.freeze([
  Object.freeze({ id: 'qr-return-alias', feature: 'invoice-exchange',
    source: 'packages/qr-exchange/src/assembler.ts',
    original: 'payload: this.#done.slice()', replacement: 'payload: this.#done' }),
  Object.freeze({ id: 'zero-router-fee', feature: 'payment-journal',
    source: 'packages/chain-adapters/src/fees.ts',
    original: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS;', replacement: 'return 0n;' }),
  Object.freeze({ id: 'false-scan-completeness', feature: 'wallet-rpc-disclosure',
    source: 'packages/scan-source/src/evidence.ts',
    original: "const intervalCompleteness = 'unverified';", replacement: "const intervalCompleteness = 'verified';" }),
  Object.freeze({ id: 'encrypted-zero-paid', feature: 'confidential-amounts',
    source: 'packages/confidential-amounts/src/payment.ts',
    original: "if (decrypted === 0n) return 'failed_insufficient_balance';", replacement: "if (decrypted === 0n) return 'confirmed';" }),
]);

export const normalizeSource = (code) => code.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
export function applyMutation(id, source) {
  const mutation = MUTATIONS.find((m) => m.id === id);
  if (!mutation) throw new Error('MUTATION_UNKNOWN');
  const code = normalizeSource(source);
  if (code.split(mutation.original).length !== 2) throw new Error('MUTATION_PRECONDITION');
  return code.replace(mutation.original, mutation.replacement);
}

/** JSON reporter strings omit nested property-error causes; fail closed on those ambiguous errors. */
export function countAssertionFailures(report, tag) {
  let count = 0;
  for (const suite of Array.isArray(report?.testResults) ? report.testResults : []) {
    for (const assertion of Array.isArray(suite?.assertionResults) ? suite.assertionResults : []) {
      if (assertion?.status === 'failed' && typeof assertion.fullName === 'string' &&
          assertion.fullName.startsWith(`${tag} `) && Array.isArray(assertion.failureMessages) &&
          assertion.failureMessages.some((message) => typeof message === 'string' && /^AssertionError:/.test(message))) count += 1;
    }
  }
  return count;
}

/** A failing baseline or non-assertion crash is unavailable evidence, not a killed mutant. */
export function assessSensitivity(healthy, mutant, applied) {
  if (healthy.processStatus !== 'passed' || healthy.status !== 'passed' ||
      !Number.isSafeInteger(healthy.assertions) || healthy.assertions < 1) return 'blocked';
  if (!applied) return 'blocked';
  if (mutant.processStatus === 'passed' && mutant.status === 'passed') return 'missed';
  if (mutant.processStatus === 'failed' && mutant.status === 'failed' && mutant.failedAssertions > 0) return 'detected';
  return 'blocked';
}
