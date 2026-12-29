import { describe, expect, it } from 'vitest';
import { buildInvoiceLink, parseInvoiceLink } from './invoice-link.js';
import { parsePaymentUri } from './parse.js';
import { buildQuery, parseQuery } from './query.js';

describe('payment-uri hardening regressions (2026-12-27)', () => {
  it('parseInvoiceLink rejects non-array/string allowedHosts, null options, and getter swaps', () => {
    expect(() =>
      parseInvoiceLink('https://example.com/pay#gpi=v1.AAAA', {
        allowedHosts: 'pay.example.com' as unknown as readonly string[],
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      parseInvoiceLink('https://example.com/pay#gpi=v1.AAAA', null as unknown as Record<string, never>),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    const sparse: string[] = [];
    sparse.length = 1;
    expect(() =>
      parseInvoiceLink('https://example.com/pay#gpi=v1.AAAA', { allowedHosts: sparse }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));

    let reads = 0;
    const opts = {
      get allowedHosts(): readonly string[] {
        reads++;
        return reads === 1 ? ['example.com'] : ['other.example'];
      },
    };
    expect(parseInvoiceLink('https://example.com/pay#gpi=v1.AAAA', opts).host).toBe('example.com');
    expect(reads).toBe(1);
  });

  it('buildInvoiceLink rejects origin/path port or prefix injection', () => {
    expect(() => buildInvoiceLink('https://a.example', '#gpi=v1.AAAA', ':8443/pay')).toThrowError(
      expect.objectContaining({ code: 'INVALID_LINK' }),
    );
    expect(() => buildInvoiceLink('https://a.example/prefix', '#gpi=v1.AAAA', '/pay')).toThrowError(
      expect.objectContaining({ code: 'INVALID_LINK' }),
    );
  });

  it('parseQuery snapshots foldKeys/repeatable and validates repeatable.has', () => {
    let foldReads = 0;
    const opts = {
      get foldKeys(): boolean {
        foldReads++;
        return foldReads === 1;
      },
    };
    expect(() => parseQuery('Amount=1&Amount=2', opts)).toThrowError(
      expect.objectContaining({ code: 'DUPLICATE_PARAM' }),
    );
    expect(foldReads).toBe(1);

    const repeatable = new Set(['a']);
    let reads = 0;
    Object.defineProperty(repeatable, 'has', {
      get() {
        reads++;
        return reads === 1 ? function (this: Set<string>, key: string) { return this.size === 1 && key === 'a'; } : () => false;
      },
    });
    expect(parseQuery('a=1&a=2', { foldKeys: false, repeatable })).toHaveLength(2);
    expect(reads).toBe(1);

    expect(() =>
      parseQuery('a=1', { foldKeys: true, repeatable: true as unknown as ReadonlySet<string> }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('binds the repeatable receiver for folded keys and reads its method once', () => {
    let hasReads = 0;
    const allowed = new Set(['tag']);
    const repeatable = {
      allowed,
      get has() {
        hasReads++;
        return function (this: { allowed: Set<string> }, key: string): boolean {
          return this.allowed.has(key);
        };
      },
    } as unknown as ReadonlySet<string>;
    expect(parseQuery('tag=1&tag=2', { foldKeys: true, repeatable })).toEqual([
      { key: 'tag', value: '1' },
      { key: 'tag', value: '2' },
    ]);
    expect(hasReads).toBe(1);
  });

  it('buildQuery rejects sparse arrays and tuples with length !== 2', () => {
    const sparse = [['amount', '1']] as (readonly [string, string])[];
    sparse.length = 2;
    expect(() => buildQuery(sparse)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      buildQuery([['amount', '1', 'extra'] as unknown as readonly [string, string]]),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('parsePaymentUri rejects explicit null chainShortNames instead of defaulting', () => {
    expect(() =>
      parsePaymentUri('eth:0x1111111111111111111111111111111111111111', {
        chainShortNames: null as unknown as Readonly<Record<string, number>>,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});
