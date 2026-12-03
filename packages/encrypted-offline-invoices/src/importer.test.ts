/**
 * Tests for bounded link intake/egress.
 * Licence: UNLICENSED (GhostPay).
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  FRAGMENT_PREFIX,
  MAX_PAYMENT_REQUEST_FILE_BYTES,
  serializePaymentRequestFile,
} from '@ghostpay/invoice-schema';
import {
  buildFragmentUrl,
  containsSensitiveUrlPart,
  extractFragmentFromRequestFile,
  extractFragmentFromText,
  readBoundedFileText,
  validateLinkBaseUrl,
} from './importer.js';
import { LIMITS } from './types.js';

const FRAG = `${FRAGMENT_PREFIX}AbC_-123xyzA`;
const code = (r: { ok: boolean; code?: string }): string | undefined => (r.ok ? undefined : r.code);

describe('extractFragmentFromText', () => {
  it('accepts a bare fragment, trimming ASCII whitespace', () => {
    expect(extractFragmentFromText(FRAG)).toEqual({ ok: true, value: FRAG });
    expect(extractFragmentFromText(`  \t\r\n${FRAG}\n `)).toEqual({ ok: true, value: FRAG });
  });

  it('accepts https and localhost http links', () => {
    expect(extractFragmentFromText(`https://example.org/app/?x=1${FRAG}`)).toEqual({ ok: true, value: FRAG });
    expect(extractFragmentFromText(`http://localhost:5173/${FRAG}`)).toEqual({ ok: true, value: FRAG });
    expect(extractFragmentFromText(`http://example.org/${FRAG}`)).toEqual({ ok: true, value: FRAG });
  });

  it('refuses non-string input', () => {
    for (const v of [undefined, null, 1, {}, [], Symbol('x')])
      expect(code(extractFragmentFromText(v))).toBe('ARTIFACT_MALFORMED');
  });

  it('refuses bad schemes and credentials', () => {
    for (const s of ['javascript:alert(1)', 'data:text/plain,x', 'file:///etc/passwd', 'ftp://a.b/']) {
      expect(code(extractFragmentFromText(s + FRAG))).toBe('URL_INVALID');
    }
    expect(code(extractFragmentFromText(`https://u:p@example.org/${FRAG}`))).toBe('URL_INVALID');
    expect(code(extractFragmentFromText(`https://u@example.org/${FRAG}`))).toBe('URL_INVALID');
    expect(code(extractFragmentFromText('not a url'))).toBe('URL_INVALID');
    expect(code(extractFragmentFromText(''))).toBe('URL_INVALID');
  });

  it('flags envelope marker outside the fragment', () => {
    expect(code(extractFragmentFromText(`https://e.org/?gpi=v1.AAAA${FRAG}`))).toBe('SENSITIVE_URL_PART');
    expect(code(extractFragmentFromText(`https://e.org/gpi=v1.AAAA${FRAG}`))).toBe('SENSITIVE_URL_PART');
    expect(code(extractFragmentFromText(`https://e.org/%23gpi%3Dv1.AAAA${FRAG}`))).toBe('SENSITIVE_URL_PART');
  });

  it('allows unrelated query with valid hash', () => {
    expect(extractFragmentFromText(`https://e.org/p?ref=abc&lang=en${FRAG}`).ok).toBe(true);
  });

  it('refuses malformed fragments', () => {
    expect(code(extractFragmentFromText('#gpi=v1.'))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromText('#gpi=v1.AB CD'))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromText('#gpi=v1.AB\nCD'))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromText('#gpi=v1.AB+/='))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromText('https://e.org/'))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromText('https://e.org/#other'))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromText('https://e.org/#gpi=v2.AAAA'))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromText('https://e.org/#gpi=v1.AA%20BB'))).toBe('ARTIFACT_MALFORMED');
  });

  it('enforces the char limit before trim or parse', () => {
    const pad = (n: number): string => FRAGMENT_PREFIX + 'A'.repeat(n - FRAGMENT_PREFIX.length);
    expect(extractFragmentFromText(pad(LIMITS.maxImportTextChars)).ok).toBe(true);
    expect(code(extractFragmentFromText(pad(LIMITS.maxImportTextChars + 1)))).toBe('ARTIFACT_TOO_LARGE');
    // oversize whitespace-padded input is refused even though it would trim to a valid fragment
    expect(code(extractFragmentFromText(' '.repeat(LIMITS.maxImportTextChars) + FRAG))).toBe(
      'ARTIFACT_TOO_LARGE',
    );
  });

  it('never throws and never echoes input (fast-check)', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ unit: 'binary' }), fc.string(), fc.anything()), (v) => {
        const r = extractFragmentFromText(v);
        if (!r.ok) expect(Object.keys(r).sort()).toEqual(['code', 'ok', 'retryable']);
        else expect(r.value).toMatch(/^#gpi=v1\.[A-Za-z0-9_-]+$/);
      }),
      { numRuns: 300 },
    );
    fc.assert(
      fc.property(fc.webUrl(), fc.string(), (u, s) => {
        extractFragmentFromText(u + '#' + s);
      }),
      { numRuns: 200 },
    );
  });
});

describe('containsSensitiveUrlPart', () => {
  it('detects markers only before the first #', () => {
    expect(containsSensitiveUrlPart('https://e.org/?GPI=x')).toBe(true);
    expect(containsSensitiveUrlPart('https://e.org/a/gpi%3Dx')).toBe(true);
    expect(containsSensitiveUrlPart('https://e.org/a/GPI%3dx')).toBe(true);
    expect(containsSensitiveUrlPart('https://e.org/%23gpi')).toBe(true);
    expect(containsSensitiveUrlPart('https://e.org/%23GPI')).toBe(true);
    expect(containsSensitiveUrlPart(`https://e.org/${FRAG}`)).toBe(false);
    expect(containsSensitiveUrlPart('https://e.org/?a=1#gpi=v1.AAAA')).toBe(false);
    expect(containsSensitiveUrlPart('gpi=oops')).toBe(true);
    expect(containsSensitiveUrlPart('')).toBe(false);
  });
});

describe('sensitive part bypasses (parsed and decoded forms)', () => {
  const F = '#gpi=v1.AAAA';
  const cases: Record<string, string> = {
    'tab inside path': `https://x.test/g\tpi=v1.AAAA${F}`,
    'newline inside path': `https://x.test/g\npi=v1.AAAA${F}`,
    'percent-encoded path marker': `https://x.test/%67pi=v1.AAAA${F}`,
    'percent-encoded query key': `https://x.test/?%67%70%69=1${F}`,
    'upper-case marker': `https://x.test/?GPI=1${F}`,
    'double-encoded hash marker': `https://x.test/%2523gpi${F}`,
    'triple-encoded marker': `https://x.test/%252567pi=1${F}`,
    'encoded equals': `https://x.test/?gpi%3D1${F}`,
    'undecodable escape before an encoded marker': `https://x.test/%E0%A4%A/%67pi=1${F}`,
    'marker encoded five times': `https://x.test/?x=gpi%252525253D${F}`,
    'marker encoded beyond the decode cap': `https://x.test/?x=gpi%${'25'.repeat(10)}3D${F}`,
    'envelope body before the fragment': `https://x.test/v1.AAAA${F}`,
    'encoded envelope body before the fragment': `https://x.test/v1%2EAAAA${F}`,
  };
  for (const [name, link] of Object.entries(cases)) {
    it(`refuses ${name}`, () => {
      expect(code(extractFragmentFromText(link))).toBe('SENSITIVE_URL_PART');
    });
  }
  it.each([
    `https://x.test/a%20b?lang=en${F}`,
    `https://x.test/50%25off${F}`,
    `https://x.test/50%off${F}`,
    `https://x.test/caf%E9${F}`,
    `https://x.test/%E0%A4%A${F}`,
  ])('keeps unrelated paths and queries valid: %s', (link) => {
    expect(extractFragmentFromText(link)).toEqual({ ok: true, value: '#gpi=v1.AAAA' });
  });
  it('containsSensitiveUrlPart strips tab/CR/LF', () => {
    expect(containsSensitiveUrlPart('https://x.test/g\tp\ri\n=1')).toBe(true);
  });
});

describe('trim performance', () => {
  const inputs: Record<string, string> = {
    spaces: 'x' + ' '.repeat(24574) + 'y',
    tabs: 'x' + '\t'.repeat(24574) + 'y',
    allWhitespace: ' '.repeat(24576),
    alternating: 'x' + ' \t'.repeat(12287) + 'y',
  };
  for (const [name, input] of Object.entries(inputs)) {
    it(`is linear for ${name}`, () => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const t = performance.now();
        extractFragmentFromText(input);
        best = Math.min(best, performance.now() - t);
      }
      expect(best).toBeLessThan(20);
    });
  }
  it('keeps trim results', () => {
    expect(code(extractFragmentFromText(' '.repeat(24576)))).toBe('URL_INVALID');
    expect(extractFragmentFromText(`\v\f${FRAG}\f\v`)).toEqual({ ok: true, value: FRAG });
  });
});

describe('extractFragmentFromRequestFile', () => {
  const file = serializePaymentRequestFile(FRAG);

  it('round-trips and tolerates formatting whitespace', () => {
    expect(extractFragmentFromRequestFile(file)).toEqual({ ok: true, value: FRAG });
    expect(extractFragmentFromRequestFile(JSON.stringify(JSON.parse(file), null, 2)).ok).toBe(true);
  });

  it('maps junk and non-strings to ARTIFACT_MALFORMED', () => {
    expect(code(extractFragmentFromRequestFile(5))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromRequestFile('{'))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromRequestFile('[]'))).toBe('ARTIFACT_MALFORMED');
    expect(code(extractFragmentFromRequestFile(file.replace('ghostpay-payment-request', 'x')))).toBe(
      'ARTIFACT_MALFORMED',
    );
    expect(code(extractFragmentFromRequestFile(file.replace('#gpi=v1.', '#gpi=v9.')))).toBe(
      'ARTIFACT_MALFORMED',
    );
  });

  it('refuses oversize by chars and by UTF-8 bytes', () => {
    expect(code(extractFragmentFromRequestFile(' '.repeat(MAX_PAYMENT_REQUEST_FILE_BYTES + 1)))).toBe(
      'ARTIFACT_TOO_LARGE',
    );
    const multi = 'é'.repeat(MAX_PAYMENT_REQUEST_FILE_BYTES / 2 + 1); // chars <= limit, bytes > limit
    expect(multi.length).toBeLessThanOrEqual(MAX_PAYMENT_REQUEST_FILE_BYTES);
    expect(code(extractFragmentFromRequestFile(multi))).toBe('ARTIFACT_TOO_LARGE');
  });
});

describe('readBoundedFileText', () => {
  const mk = (size: number, text: () => Promise<string>): { size: number; text: () => Promise<string> } => ({
    size,
    text,
  });
  const resolved = (v: string) => () => Promise.resolve(v);

  it('reads within bounds', async () => {
    const text = vi.fn(resolved('hello'));
    expect(await readBoundedFileText(mk(5, text), 5)).toEqual({ ok: true, value: 'hello' });
    expect(text).toHaveBeenCalledTimes(1);
  });

  it('never calls text() when oversize', async () => {
    const text = vi.fn(resolved('x'));
    expect(code(await readBoundedFileText(mk(6, text), 5))).toBe('ARTIFACT_TOO_LARGE');
    expect(text).not.toHaveBeenCalled();
  });

  it('rejects bad sizes', async () => {
    for (const size of [
      -1,
      1.5,
      Number.NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      '3' as unknown as number,
    ]) {
      const text = vi.fn(resolved(''));
      expect(code(await readBoundedFileText(mk(size, text), 10))).toBe('ARTIFACT_MALFORMED');
      expect(text).not.toHaveBeenCalled();
    }
  });

  it('handles TOCTOU growth, rejecting and non-string text()', async () => {
    expect(code(await readBoundedFileText(mk(1, resolved('abcdef')), 5))).toBe('ARTIFACT_TOO_LARGE');
    expect(code(await readBoundedFileText(mk(1, resolved('\u00e9\u00e9\u00e9')), 5))).toBe(
      'ARTIFACT_TOO_LARGE',
    );
    expect(
      code(
        await readBoundedFileText(
          mk(1, () => Promise.reject(new Error('secret'))),
          5,
        ),
      ),
    ).toBe('ARTIFACT_MALFORMED');
    const throwing = (): Promise<string> => {
      throw new Error('sync');
    };
    expect(code(await readBoundedFileText(mk(1, throwing), 5))).toBe('ARTIFACT_MALFORMED');
    expect(
      code(
        await readBoundedFileText(
          mk(1, () => Promise.resolve(5 as unknown as string)),
          5,
        ),
      ),
    ).toBe('ARTIFACT_MALFORMED');
  });
});

describe('validateLinkBaseUrl', () => {
  it('accepts https and localhost http', () => {
    expect(validateLinkBaseUrl('https://example.org/app/')).toEqual({
      ok: true,
      value: 'https://example.org/app/',
    });
    expect(validateLinkBaseUrl('http://localhost:3000/')).toEqual({
      ok: true,
      value: 'http://localhost:3000/',
    });
    expect(validateLinkBaseUrl('http://127.0.0.1/x').ok).toBe(true);
    expect(validateLinkBaseUrl('http://[::1]:8080/').ok).toBe(true);
  });

  it('refuses everything else with URL_INVALID', () => {
    const bad: unknown[] = [
      1,
      null,
      undefined,
      'http://example.org/',
      'ftp://example.org/',
      'javascript:alert(1)',
      'https://e.org/#f',
      'https://e.org/?q=1',
      'https://e.org/#',
      'https://e.org/?',
      'https://u:p@e.org/',
      'https://u@e.org/',
      'nope',
      '',
      'https://e.org/' + 'a'.repeat(2048),
    ];
    for (const b of bad) expect(code(validateLinkBaseUrl(b))).toBe('URL_INVALID');
  });

  it('accepts exactly 2048 chars', () => {
    const s = 'https://e.org/' + 'a'.repeat(2048 - 'https://e.org/'.length);
    expect(s.length).toBe(2048);
    expect(validateLinkBaseUrl(s).ok).toBe(true);
  });
});

describe('buildFragmentUrl', () => {
  it('appends the fragment', () => {
    const r = buildFragmentUrl('https://example.org/app/', FRAG);
    expect(r).toEqual({ ok: true, value: `https://example.org/app/${FRAG}` });
    if (r.ok) {
      expect(containsSensitiveUrlPart(r.value)).toBe(false);
      expect(extractFragmentFromText(r.value)).toEqual({ ok: true, value: FRAG });
    }
  });

  it('propagates base errors and refuses bad fragments', () => {
    expect(code(buildFragmentUrl('http://example.org/', FRAG))).toBe('URL_INVALID');
    expect(code(buildFragmentUrl('https://e.org/?a=1', FRAG))).toBe('URL_INVALID');
    for (const f of ['', '#gpi=v1.', 'gpi=v1.AA', '#gpi=v1.A A', '#gpi=v1.A#B', '?gpi=v1.AA']) {
      expect(code(buildFragmentUrl('https://e.org/', f))).toBe('ARTIFACT_MALFORMED');
    }
  });

  it('refuses a base whose path would carry the marker', () => {
    expect(code(buildFragmentUrl('https://e.org/gpi=x/', FRAG))).toBe('SENSITIVE_URL_PART');
  });
});

describe('review packet 5: bounded file text', () => {
  it('refuses text longer than the byte limit before UTF-8 encoding it', async () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const lying = { size: 10, text: () => Promise.resolve('A'.repeat(MAX_PAYMENT_REQUEST_FILE_BYTES + 1)) };
    expect(await readBoundedFileText(lying, MAX_PAYMENT_REQUEST_FILE_BYTES)).toMatchObject({
      code: 'ARTIFACT_TOO_LARGE',
    });
    expect(encode).not.toHaveBeenCalled();
    encode.mockRestore();
  });
});
