// R3 regression tests for the third pass (GP-RAILGUN-01, AB2-R3-02): evidence for giving up a spend whose notes are used up.
import { describe, expect, it } from 'vitest';
import { SettlementError, transition, validateAbandonEvidence, type LifecycleRecord, type PossiblyPaidAbandonEvidence } from './index.js';

const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return e instanceof SettlementError ? e.code : `non-settlement:${String(e)}`;
  }
  return 'NO_ERROR';
};

describe('AB2-R3-02: a spend whose notes an unattributable final transaction spent', () => {
  const SPENT: PossiblyPaidAbandonEvidence = Object.freeze({
    chainId: 31337, operation: 'private-transfer', submittedAtBlock: 102, checkedAtBlock: 103, minConfirmations: 3, receiptFound: 'spender-unattributed',
    spentAtBlock: 101, nullifiersUnspent: false, possiblyPaid: true, userAcknowledged: true,
  });
  const submitted: LifecycleRecord = Object.freeze({ intentDigest: 'sha256:' + '1'.repeat(64), state: 'submitted', everSubmitted: true });

  it('AB2-R3-02: it can be abandoned at the depth of that transaction, the evidence says that it may be paid, and it stays watched', () => {
    expect(validateAbandonEvidence({ ...SPENT, note: 'dropped' })).toEqual(SPENT);
    expect(Object.isFrozen(validateAbandonEvidence({ ...SPENT }))).toBe(true);
    const next = transition(submitted, 'abandoned', { reconciled: true, abandonEvidence: SPENT });
    expect(next).toMatchObject({ state: 'abandoned', everSubmitted: true });
    expect(transition(next, 'included', { reconciled: true }).state).toBe('included');
    expect(validateAbandonEvidence({ ...SPENT, chainId: 11155111, minConfirmations: 12, checkedAtBlock: 112 }).chainId).toBe(11155111);
  });

  it('AB2-R3-02: every other shape is refused', () => {
    const cases: readonly [Record<string, unknown>, string][] = [
      [{ operation: 'deposit' }, 'RECONCILIATION_REQUIRED'], [{ operation: 'deposit', nullifiersUnspent: null }, 'RECONCILIATION_REQUIRED'],
      [{ spentAtBlock: 102 }, 'RECONCILIATION_REQUIRED'], [{ spentAtBlock: 104 }, 'RECONCILIATION_REQUIRED'], [{ spentAtBlock: undefined }, 'INVALID_INPUT'], [{ spentAtBlock: '101' }, 'INVALID_INPUT'],
      [{ nullifiersUnspent: true }, 'RECONCILIATION_REQUIRED'], [{ nullifiersUnspent: null }, 'RECONCILIATION_REQUIRED'],
      [{ possiblyPaid: undefined }, 'CONSENT_REQUIRED'], [{ possiblyPaid: false }, 'CONSENT_REQUIRED'], [{ userAcknowledged: false }, 'CONSENT_REQUIRED'],
      [{ chainId: 11155111 }, 'RECONCILIATION_REQUIRED'], [{ revertedAtBlock: 101 }, 'INVALID_INPUT'], [{ searchIncomplete: true }, 'INVALID_INPUT'], [{ matchingDeposit: true }, 'INVALID_INPUT'],
      // the fields of this variant do not fit the others
      [{ receiptFound: false }, 'INVALID_INPUT'], [{ receiptFound: false, spentAtBlock: undefined, nullifiersUnspent: true }, 'INVALID_INPUT'],
      [{ receiptFound: 'reverted-bound', revertedAtBlock: 101 }, 'INVALID_INPUT'], [{ receiptFound: 'success' }, 'RECONCILIATION_REQUIRED'],
    ];
    for (const [over, want] of cases) expect(code(() => validateAbandonEvidence({ ...SPENT, ...over })), JSON.stringify(over)).toBe(want);
  });
});
