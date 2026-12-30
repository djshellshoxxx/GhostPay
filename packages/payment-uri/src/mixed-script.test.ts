import { describe, expect, it } from 'vitest';
import { hasMixedScript } from './text.js';

describe('payment-uri hasMixedScript lookalike coverage', () => {
  it('flags Latin mixed with Armenian, Cherokee, Coptic, Lisu, and Canadian Syllabics', () => {
    expect(hasMixedScript('pay\u0585pal')).toBe(true); // Armenian small letter oh
    expect(hasMixedScript('p\u13AAy')).toBe(true); // Cherokee letter A
    expect(hasMixedScript('pay\u2C9F')).toBe(true); // Coptic capital letter o
    expect(hasMixedScript('p\uA4EEy')).toBe(true); // Lisu letter A
    expect(hasMixedScript('p\u1449y')).toBe(true); // Canadian Syllabics C
  });

  it('does not let non-ASCII spaces split a mixed-script token', () => {
    expect(hasMixedScript('pay\u00a0\u0430')).toBe(true);
    expect(hasMixedScript('pay\u2009\u0430')).toBe(true);
    expect(hasMixedScript('pay \u0430')).toBe(false);
  });
});
