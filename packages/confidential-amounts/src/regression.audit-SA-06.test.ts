/**
 * SA-06 regression (audit 2026-12-09; was the failing-first repro): the CT-1 "what is not protected" copy that must be shown before first use (CT-UX-1,
 * `NOT_PROTECTED_KEYS`) and the `CT_HIDES_AMOUNT_ONLY` summary never mention the fee recipient. The router flushes the
 * whole encrypted fee balance of an epoch to `FEE_RECIPIENT`, who can decrypt it; when an epoch holds one payment (or
 * one payment besides the recipient's own), that sum is that payment's fee and `fee * 400` gives the gross amount to
 * within 400 base units (spec `confidential-tokens.md` section 6.3 and residual R-4; the router NatSpec at
 * `GhostPayConfidentialRouter.sol:26-28` says the opposite). `CT_HIDES_AMOUNT_ONLY` lists only "you, the seller and the
 * encryption operator". The P13 mode copy (`future/p13/copy.ts`) names the fee recipient, the CT-1 copy does not.
 * Command: npx --no -- vitest run src/regression.audit-SA-06.test.ts --coverage=false
 */
import { describe, expect, it } from 'vitest';
import { CT_COPY, NOT_PROTECTED_KEYS } from './copy.js';
import { CT1_INFO } from './backends/zama.js';

const mentionsFeeRecipient = (s: string | undefined): boolean => /fee recipient|fee collector|collects the fee/i.test(s ?? '');

describe('SA-06 regression: CT-1 NOT-protected copy names the fee-recipient residual (R-4)', () => {
  it('one of the NOT-protected entries shown before first use names the fee recipient', () => {
    expect(NOT_PROTECTED_KEYS.some((k) => mentionsFeeRecipient(CT_COPY[k]))).toBe(true);
  });

  it('CT1_INFO.whatItDoesNotHide carries that entry', () => {
    expect(CT1_INFO.whatItDoesNotHide.some((k) => mentionsFeeRecipient(CT_COPY[k]))).toBe(true);
  });
});
