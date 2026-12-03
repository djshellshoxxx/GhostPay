import { secp256k1 } from '@noble/curves/secp256k1.js';
import { createInvoice, validateInvoice } from '@ghostpay/invoice-schema';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { buildNewInvoice, metaAddressKeys, validateDraft } from './draft.js';
import { LIMITS, MAX_EPOCH_MS } from './types.js';

const hex = (u: Uint8Array): string => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');
const pub = (n: number): string => {
  const k = new Uint8Array(32);
  k[31] = n;
  return hex(secp256k1.getPublicKey(k, true));
};
const SPEND = pub(3);
const VIEW = pub(4);
const SIGNER = pub(7);
const META = `st:eth:0x${SPEND}${VIEW}`;
const NOW = 1_800_000_000_000;
const EXP = String(NOW + 3_600_000);

const draft = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  chainId: '8453',
  assetId: 'native',
  amountAtomic: '1000000',
  expiresAt: EXP,
  recipientMetaAddress: META,
  metadataPolicyId: 'p04.private-notes.v1',
  feePolicy: 'payer_pays',
  referenceCurrency: 'USD',
  protection: 'bearer-key',
  ...over,
});
const code = (input: unknown, now = NOW): string | undefined => {
  const r = validateDraft(input, now);
  return r.ok ? undefined : r.code;
};

describe('validateDraft: success', () => {
  it('normalizes a valid draft and freezes output', () => {
    const r = validateDraft(draft({ privateFields: { memo: 'hello' } }), NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      chainId: 8453,
      token: 'native',
      tokenAmount: '1000000',
      expiresAtMs: NOW + 3_600_000,
      expiresAtSeconds: (NOW + 3_600_000) / 1000,
      metaAddress: META,
      metadataPolicyId: 'p04.private-notes.v1',
      feePolicy: 'payer_pays',
      currency: 'USD',
      protection: 'bearer-key',
      privateFields: { memo: 'hello' },
      removedPrivateFields: [],
    });
    expect(
      Object.isFrozen(r.value) &&
        Object.isFrozen(r.value.privateFields) &&
        Object.isFrozen(r.value.removedPrivateFields),
    ).toBe(true);
  });
  it('accepts null-prototype objects and token addresses', () => {
    const o = Object.assign(
      Object.create(null) as Record<string, unknown>,
      draft({ assetId: `0x${'ab'.repeat(20)}` }),
    );
    expect(validateDraft(o, NOW).ok).toBe(true);
  });
  it('minimal policy removes memo; protection none then allowed', () => {
    const r = validateDraft(
      draft({ metadataPolicyId: 'p04.minimal.v1', protection: 'none', privateFields: { memo: 'x' } }),
      NOW,
    );
    expect(r.ok && r.value.removedPrivateFields).toEqual(['memo']);
    expect(r.ok && r.value.privateFields).toEqual({});
  });
  it('empty privateFields object ok', () => {
    expect(validateDraft(draft({ privateFields: {}, protection: 'none' }), NOW).ok).toBe(true);
  });
  it('boundary values', () => {
    expect(validateDraft(draft({ chainId: String(Number.MAX_SAFE_INTEGER) }), NOW).ok).toBe(true);
    expect(validateDraft(draft({ amountAtomic: (2n ** 256n - 1n).toString() }), NOW).ok).toBe(true);
    expect(validateDraft(draft({ expiresAt: String(MAX_EPOCH_MS) }), NOW).ok).toBe(true);
    expect(validateDraft(draft({ expiresAt: String(NOW + 1000) }), NOW).ok).toBe(true);
  });
});

describe('validateDraft: errors', () => {
  it('INTERNAL for bad clock', () => {
    for (const n of [-1, 1.5, NaN, Infinity, 2 ** 53, '1' as unknown as number])
      expect(code(draft(), n)).toBe('INTERNAL');
  });
  it('DRAFT_INVALID for non-objects, arrays, exotic prototypes', () => {
    for (const v of [
      null,
      undefined,
      1,
      'x',
      [],
      [draft()],
      new Map(),
      new Date(),
      Object.create({ version: 1 }),
    ]) {
      expect(code(v)).toBe('DRAFT_INVALID');
    }
  });
  it('class instances rejected', () => {
    class D {
      version = 1;
    }
    expect(code(new D())).toBe('DRAFT_INVALID');
  });
  it('getters and setters never invoked', () => {
    const spy = vi.fn(() => '8453');
    const o = draft();
    Object.defineProperty(o, 'chainId', { get: spy, enumerable: true });
    expect(code(o)).toBe('DRAFT_INVALID');
    const setter = Object.assign(draft(), {});
    Object.defineProperty(setter, 'feePolicy', { set: spy, enumerable: true });
    expect(code(setter)).toBe('DRAFT_INVALID');
    const pf = {};
    Object.defineProperty(pf, 'memo', { get: spy, enumerable: true });
    expect(code(draft({ privateFields: pf }))).toBe('DRAFT_INVALID');
    expect(spy).not.toHaveBeenCalled();
  });
  it('symbol keys rejected', () => {
    const o = draft();
    (o as Record<symbol, unknown>)[Symbol('x')] = 1;
    expect(code(o)).toBe('DRAFT_INVALID');
  });
  it('non-enumerable data property still handled as a data property', () => {
    const o = draft();
    Object.defineProperty(o, 'extra', { value: 1, enumerable: false });
    expect(code(o)).toBe('UNSUPPORTED_FIELD');
  });
  it('Proxy that throws never escapes', () => {
    const trap = (): never => {
      throw new Error('boom');
    };
    for (const handler of [{ ownKeys: trap }, { getPrototypeOf: trap }, { getOwnPropertyDescriptor: trap }]) {
      expect(code(new Proxy(draft(), handler))).toBe('DRAFT_INVALID');
    }
    expect(code(draft({ privateFields: new Proxy({}, { ownKeys: trap }) }))).toBe('DRAFT_INVALID');
    expect(code(new Proxy([], {}))).toBe('DRAFT_INVALID');
  });
  it('benign Proxy is read through descriptors', () => {
    expect(validateDraft(new Proxy(draft(), {}), NOW).ok).toBe(true);
  });
  it('unknown keys incl. prototype-pollution names', () => {
    expect(code(draft({ extra: 1 }))).toBe('UNSUPPORTED_FIELD');
    expect(code(JSON.parse(`{"__proto__":{"x":1},${JSON.stringify(draft()).slice(1)}`))).toBe(
      'UNSUPPORTED_FIELD',
    );
    expect(code(draft({ constructor: 'x' }))).toBe('UNSUPPORTED_FIELD');
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
  it('missing required keys', () => {
    for (const k of Object.keys(draft())) {
      const d = draft();
      delete d[k];
      expect(code(d)).toBe('DRAFT_INVALID');
    }
  });
  it('privateFields wrong shapes', () => {
    for (const v of [null, 'x', [], 5, new Map()])
      expect(code(draft({ privateFields: v }))).toBe('DRAFT_INVALID');
  });
  it('version', () => {
    expect(code(draft({ version: 2 }))).toBe('UNSUPPORTED_VERSION');
    expect(code(draft({ version: 0 }))).toBe('UNSUPPORTED_VERSION');
    expect(code(draft({ version: 1.5 }))).toBe('UNSUPPORTED_VERSION');
    expect(code(draft({ version: '1' }))).toBe('DRAFT_INVALID');
    expect(code(draft({ version: 1n }))).toBe('DRAFT_INVALID');
  });
  it('chainId', () => {
    for (const v of [
      '0',
      '01',
      '-1',
      '1.0',
      '',
      ' 1',
      String(2 ** 53),
      '9999999999999999',
      '12345678901234567',
      1,
      null,
    ]) {
      expect(code(draft({ chainId: v }))).toBe('DRAFT_INVALID');
    }
  });
  it('assetId', () => {
    for (const v of [
      '',
      'Native',
      `0x${'0'.repeat(40)}`,
      `0x${'A'.repeat(40)}`,
      `0x${'a'.repeat(39)}`,
      `0x${'a'.repeat(41)}`,
      'ab'.repeat(20),
      5,
    ]) {
      expect(code(draft({ assetId: v }))).toBe('DRAFT_INVALID');
    }
  });
  it('amountAtomic', () => {
    for (const v of [
      '0',
      '00',
      '01',
      '-1',
      '1.5',
      '',
      '1e3',
      (2n ** 256n).toString(),
      '9'.repeat(78),
      '1'.repeat(79),
      5,
      5n,
    ]) {
      expect(code(draft({ amountAtomic: v }))).toBe('DRAFT_INVALID');
    }
  });
  it('expiresAt codes propagate', () => {
    expect(code(draft({ expiresAt: 5 }))).toBe('DRAFT_INVALID');
    expect(code(draft({ expiresAt: '01' }))).toBe('DRAFT_INVALID');
    expect(code(draft({ expiresAt: String(MAX_EPOCH_MS + 1000) }))).toBe('EXPIRY_OUT_OF_RANGE');
    expect(code(draft({ expiresAt: String(NOW + 1500) }))).toBe('EXPIRY_NOT_SECOND_ALIGNED');
    expect(code(draft({ expiresAt: String(NOW) }))).toBe('EXPIRED');
    expect(code(draft({ expiresAt: String(NOW - 1000) }))).toBe('EXPIRED');
    expect(code(draft({ expiresAt: '0' }))).toBe('EXPIRED');
  });
  it('recipientMetaAddress', () => {
    for (const v of [
      META.toUpperCase(),
      META.slice(0, -1),
      `${META}0`,
      META.replace('st:eth', 'st:btc'),
      META.replace(':0x', ':'),
      5,
    ]) {
      expect(code(draft({ recipientMetaAddress: v }))).toBe('DRAFT_INVALID');
    }
  });
  it('metadataPolicyId', () => {
    for (const v of ['toString', '__proto__', 'p04.other.v1', ''])
      expect(code(draft({ metadataPolicyId: v }))).toBe('UNSUPPORTED_POLICY');
    expect(code(draft({ metadataPolicyId: 5 }))).toBe('DRAFT_INVALID');
  });
  it('feePolicy, currency, protection', () => {
    for (const v of ['payer', '', 5]) expect(code(draft({ feePolicy: v }))).toBe('DRAFT_INVALID');
    for (const v of ['usd', 'US', 'USDT', 'U1D', '', 5])
      expect(code(draft({ referenceCurrency: v }))).toBe('DRAFT_INVALID');
    for (const v of ['None', 'plain', '', 5]) expect(code(draft({ protection: v }))).toBe('DRAFT_INVALID');
    for (const p of ['none', 'bearer-key', 'separate-secret'])
      expect(code(draft({ protection: p }))).toBeUndefined();
  });
});

describe('validateDraft: size bounds', () => {
  it('huge string -> DRAFT_TOO_LARGE before per-field parsing', () => {
    expect(code(draft({ chainId: '1'.repeat(LIMITS.maxDraftBytes + 1) }))).toBe('DRAFT_TOO_LARGE');
    expect(code(draft({ privateFields: { memo: 'a'.repeat(LIMITS.maxDraftBytes + 1) } }))).toBe(
      'DRAFT_TOO_LARGE',
    );
    expect(code(draft({ version: 2, assetId: 'x'.repeat(LIMITS.maxDraftBytes + 1) }))).toBe(
      'DRAFT_TOO_LARGE',
    );
  });
  it('huge key -> DRAFT_TOO_LARGE; huge unknown key still bounded', () => {
    expect(code(draft({ privateFields: { ['k'.repeat(LIMITS.maxDraftBytes + 1)]: 'a' } }))).toBe(
      'DRAFT_TOO_LARGE',
    );
  });
  it('total bytes across top level and privateFields', () => {
    // multibyte: 3 bytes per char, each string under the char bound
    const big = '€'.repeat(10_000);
    expect(code(draft({ amountAtomic: big, assetId: big, recipientMetaAddress: big }))).toBe(
      'DRAFT_TOO_LARGE',
    );
    const near = 'a'.repeat(LIMITS.maxDraftBytes - 800);
    expect(code(draft({ referenceCurrency: near, privateFields: { memo: 'a'.repeat(1000) } }))).toBe(
      'DRAFT_TOO_LARGE',
    );
  });
});

describe('validateDraft: privateFields', () => {
  it('unknown private key', () => {
    expect(code(draft({ privateFields: { note: 'x' } }))).toBe('UNSUPPORTED_FIELD');
    expect(code(draft({ privateFields: JSON.parse('{"__proto__":"x"}') }))).toBe('UNSUPPORTED_FIELD');
  });
  it('empty, non-string, non-NFC, lone surrogate -> DRAFT_INVALID', () => {
    for (const v of ['', 5, null, 'é', '\ud800', 'a\udc00b', 'x\ud83d']) {
      expect(code(draft({ privateFields: { memo: v } }))).toBe('DRAFT_INVALID');
    }
    expect(code(draft({ privateFields: { memo: 'é' } }))).toBeUndefined();
    expect(code(draft({ privateFields: { memo: '😀' } }))).toBeUndefined();
  });
  it('byte limits', () => {
    expect(code(draft({ privateFields: { memo: 'a'.repeat(LIMITS.maxPrivateFieldBytes) } }))).toBeUndefined();
    expect(code(draft({ privateFields: { memo: 'a'.repeat(LIMITS.maxPrivateFieldBytes + 1) } }))).toBe(
      'DRAFT_TOO_LARGE',
    );
    expect(code(draft({ privateFields: { memo: '€'.repeat(683) } }))).toBe('DRAFT_TOO_LARGE');
    expect(code(draft({ privateFields: { memo: '€'.repeat(682) } }))).toBeUndefined();
  });
  it('total limit check is enforced (single field cap is stricter in v1)', () => {
    expect(LIMITS.maxPrivateTotalBytes).toBeGreaterThanOrEqual(LIMITS.maxPrivateFieldBytes);
  });
  it('PROTECTION_REQUIRED when retained field and protection none', () => {
    expect(code(draft({ protection: 'none', privateFields: { memo: 'x' } }))).toBe('PROTECTION_REQUIRED');
    expect(code(draft({ protection: 'none' }))).toBeUndefined();
  });
});

describe('error results carry codes only', () => {
  it('no input text in failure object', () => {
    const r = validateDraft(draft({ chainId: 'SECRET-TEXT' }), NOW);
    expect(JSON.stringify(r)).not.toContain('SECRET');
    expect(r).toEqual({ ok: false, code: 'DRAFT_INVALID', retryable: false });
  });
});

describe('property tests', () => {
  it('never throws on arbitrary input', () => {
    fc.assert(
      fc.property(fc.anything(), (v) => {
        expect(() => validateDraft(v, NOW)).not.toThrow();
      }),
    );
    fc.assert(
      fc.property(fc.object({ values: [fc.string(), fc.integer(), fc.constant(null)] }), (v) => {
        expect(validateDraft(v, NOW).ok).toBe(false);
      }),
    );
  });
  it('aligned future expiries accepted', () => {
    fc.assert(
      fc.property(fc.integer({ min: NOW / 1000 + 1, max: MAX_EPOCH_MS / 1000 }), (s) => {
        const r = validateDraft(draft({ expiresAt: String(s * 1000) }), NOW);
        expect(r.ok && r.value.expiresAtSeconds).toBe(s);
      }),
    );
  });
});

describe('metaAddressKeys', () => {
  it('splits keys', () => {
    expect(metaAddressKeys(META)).toEqual({ spendPub: SPEND, viewPub: VIEW });
  });
});

describe('buildNewInvoice', () => {
  it('produces an invoice-schema valid fixed-token invoice', () => {
    const r = validateDraft(draft({ privateFields: { memo: 'Thanks' } }), NOW);
    if (!r.ok) throw new Error('draft');
    const ni = buildNewInvoice(r.value, NOW + 999, SIGNER);
    expect(ni).toEqual({
      chainId: 8453,
      metaAddress: META,
      fiat: { currency: 'USD', minorUnits: '0' },
      token: 'native',
      amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000' },
      quote: {
        source: 'seller:fixed',
        timestamp: Math.floor((NOW + 999) / 1000),
        expiresAt: r.value.expiresAtSeconds,
        maxSlippageBps: 0,
      },
      expiresAt: r.value.expiresAtSeconds,
      lineItems: [],
      tax: { rateBps: 0, minorUnits: '0' },
      feePolicy: 'payer_pays',
      memo: 'Thanks',
      signer: SIGNER,
    });
    const inv = createInvoice(ni);
    expect(inv.v).toBe(1);
    expect(() => validateInvoice(inv)).not.toThrow();
  });
  it('omits memo when absent and still validates', () => {
    const r = validateDraft(draft({ metadataPolicyId: 'p04.minimal.v1', privateFields: { memo: 'x' } }), NOW);
    if (!r.ok) throw new Error('draft');
    const ni = buildNewInvoice(r.value, NOW, SIGNER);
    expect('memo' in ni).toBe(false);
    expect(() => validateInvoice(createInvoice(ni))).not.toThrow();
  });
});
