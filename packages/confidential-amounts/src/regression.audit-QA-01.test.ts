/**
 * QA-01 regression (audit 2026-12-09; was the failing-first repro): the copy wording guard misses noun and derived forms of the banned claims.
 * `findForbiddenWording` (src/copy.ts:56) matches the banned adjectives and "encrypted amount(s)" only as whole words
 * with a single space, so the noun forms below, "anonymized"/"anonymised" and "encrypted-amount" pass.
 * Expected behaviour: each of these is refused. Fails on the current code.
 */
import { describe, expect, it } from 'vitest';
import { findForbiddenWording } from './copy.js';

describe('QA-01 regression: wording guard covers derived forms of banned claims', () => {
  for (const text of [
    'Strong unlinkability for every payer.',
    'Untraceability of each payment.',
    'Amounts are anonymized before sending.',
    'Amounts are anonymised before sending.',
    'Use encrypted-amount payments.',
  ]) {
    it(`refuses ${JSON.stringify(text)}`, () => {
      expect(findForbiddenWording(text)).not.toBeNull();
    });
  }
});
