import { describe, expect, it } from 'vitest';
import { redactUri } from './uri.js';

describe('ux-links redactUri hardening regressions (2026-12-27)', () => {
  it('redacts percent-encoded parameter names, semicolon delimiters, and triple-encoded fragments', () => {
    for (const uri of [
      'https://pay.test/p?%6b=TOPSECRET',
      'https://pay.test/p?%256b=TOPSECRET',
      'https://pay.test/p?sec%72et=TOPSECRET',
      'https://pay.test/p?a=1;secret=TOPSECRET',
      'https://pay.test/p?a=1%3bsecret=TOPSECRET',
      'https://pay.test/p%252523fragsecret',
    ]) {
      const redacted = redactUri(uri);
      expect(redacted, uri).not.toContain('TOPSECRET');
      expect(redacted, uri).not.toContain('fragsecret');
    }
    expect(redactUri('https://pay.test/p?amount=5&memo=coffee')).toBe('https://pay.test/p?amount=5&memo=coffee');
  });
});
