import { describe, expect, it } from 'vitest';
import { sanitizeDisplayText } from './text.js';

describe('address-safety sanitizeDisplayText NFC mark-count regressions (2026-12-27)', () => {
  it('rejects combining mark sequences that expand past MAX_STACKED_MARKS during NFC normalization', () => {
    for (const cp of ['\u0344', '\u0f73', '\u0f75', '\u0f81']) {
      expect(sanitizeDisplayText(cp.repeat(4))).toMatchObject({ ok: false, reason: 'excessive_marks' });
    }
  });
});
