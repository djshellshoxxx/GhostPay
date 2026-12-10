/**
 * SB-02 regression (audit 2026-12-09; was the failing-first repro): `findForbiddenWording` (exported from the package entry and used by the P13 mode and disclosure
 * builders) misses banned wording that differs only by inflection or by invisible / look-alike characters. The repo ban
 * is "mix*" and "tumbl*" (prefix bans) plus anonymous / untraceable / unlinkable / private. Expected: each sample below
 * is reported (non-null).
 */
import { describe, expect, it } from 'vitest';
import { findForbiddenWording } from './copy.js';

const SAMPLES: readonly [string, string][] = [
  ['mix* inflection', 'This route mixes payments with others.'],
  ['mix* compound', 'Payments go through a mixnet.'],
  ['unlinkable noun form', 'Offers unlinkability between payer and seller.'],
  ['untraceable noun form', 'Gives untraceability of every payment.'],
  ['zero-width space inside a banned word', 'Payments are anon​ymous.'],
  ['soft hyphen inside a banned word', 'Amounts stay priv­ate.'],
  ['Cyrillic a homoglyph', 'Payments are аnonymous.'],
];

describe('SB-02 regression: forbidden-wording guard catches inflections, invisible and look-alike characters', () => {
  for (const [label, text] of SAMPLES) {
    it(`reports ${label}`, () => {
      expect(findForbiddenWording(text)).not.toBeNull();
    });
  }
});
