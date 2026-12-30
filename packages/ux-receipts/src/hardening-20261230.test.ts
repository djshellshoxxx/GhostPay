import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical.js';
import { PRESETS, validatePolicy } from './disclose.js';
import { isSafeMemo, sanitizeForDisplay } from './validate.js';

describe('ux-receipts policy, Unicode hygiene, and canonicalization hardening', () => {
  it('rejects out-of-range truncation values in validatePolicy', () => {
    for (const form of [
      { head: 0, tail: 4 },
      { head: -1, tail: 4 },
      { head: 4, tail: 0 },
      { head: 17, tail: 4 },
      { head: 4, tail: 17 },
      { head: 999, tail: 999 },
    ]) {
      expect(() => validatePolicy({ ...PRESETS.full, sender: form })).toThrow(
        expect.objectContaining({ code: 'INVALID_POLICY' }),
      );
    }
    expect(() => validatePolicy({ ...PRESETS.full, sender: { head: 1, tail: 16 } })).not.toThrow();
  });

  it('rejects and strips expanded invisible, line-separator, private-use, and tag characters', () => {
    for (const ch of ['\u2028', '\u2029', '\u2800', '\u00ad', '\u034f', '\u2060', '\ue000', '\u{e0001}']) {
      expect(isSafeMemo(`a${ch}b`)).toBe(false);
      expect(sanitizeForDisplay(`a${ch}b`)).toBe('a\ufffdb');
    }
    expect(isSafeMemo('Invoice #42')).toBe(true);
  });

  it('rejects circular references and DAG exponential blowups in canonicalJson', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    expect(() => canonicalJson(cycle)).toThrow(expect.objectContaining({ code: 'NOT_CANONICALIZABLE' }));

    let dag: unknown = { leaf: 1 };
    for (let i = 0; i < 15; i++) dag = [dag, dag];
    expect(() => canonicalJson(dag)).toThrow(expect.objectContaining({ code: 'NOT_CANONICALIZABLE' }));
  });
});
