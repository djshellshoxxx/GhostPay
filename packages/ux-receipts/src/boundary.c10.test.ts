import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical.js';
import { createReceipt, PRESETS, validatePolicy, validateRecord } from './disclose.js';
import { ReceiptError } from './errors.js';
import { record } from './fixtures.testutil.js';
import { MAX_RECEIPT_CHARS, parseReceipt } from './parse.js';
import { renderJson } from './render.js';
import { isAmountBase, isSafeMemo } from './validate.js';
import { verifyReceipt } from './verify.js';

describe('GP-C10 ux-receipts boundary hardening (C10-D5, D6, D7, D9)', () => {
  describe('C10-D5: strict JSON parsing, UTF-8 byte cap, and surrogate rejection', () => {
    it('rejects duplicate object keys at top level and nested objects with MALFORMED', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const dupTop = `{"v":1,"v":2,${JSON.stringify(receipt).slice(1)}`;
      const dupNested = JSON.stringify(receipt).replace(
        '"asset":{"symbol":"USDC","decimals":6}',
        '"asset":{"symbol":"USDC","symbol":"DAI","decimals":6}',
      );
      const dupDigest = JSON.stringify(receipt).replace(
        '"alg":"SHA-256"',
        '"alg":"MD5","alg":"SHA-256"',
      );
      for (const raw of [dupTop, dupNested, dupDigest]) {
        const res = parseReceipt(raw);
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.issues[0]?.code).toBe('MALFORMED');
      }
    });

    it('enforces UTF-8 byte ceiling even when UTF-16 character length fits MAX_RECEIPT_CHARS', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      // 3000 euro signs = 3000 UTF-16 code units (< 8192) but 9000 UTF-8 bytes (> 8192).
      const payload = JSON.stringify({ ...receipt, memo: '€'.repeat(3000) });
      expect(payload.length).toBeLessThan(MAX_RECEIPT_CHARS);
      expect(new TextEncoder().encode(payload).byteLength).toBeGreaterThan(MAX_RECEIPT_CHARS);
      const res = parseReceipt(payload);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.issues[0]?.code).toBe('TOO_LARGE');
    });

    it('rejects literal and escaped lone UTF-16 surrogates while preserving valid astral pairs', async () => {
      const receipt = await createReceipt(record({ memo: 'ok 😀' }), PRESETS.full);
      expect(parseReceipt(JSON.stringify(receipt)).ok).toBe(true);
      expect((await verifyReceipt(JSON.stringify(receipt))).verdict).toBe('self_consistent_unverified');

      const base = JSON.stringify(receipt);
      const literalHigh = base.replace('ok 😀', 'ok \uD800');
      const literalLow = base.replace('ok 😀', 'ok \uDFFF');
      const escapedHigh = base.replace('ok 😀', 'ok \\uD800');
      const escapedLow = base.replace('ok 😀', 'ok \\uDFFF');
      const escapedReversed = base.replace('ok 😀', 'ok \\uDC00\\uD800');
      for (const bad of [literalHigh, literalLow, escapedHigh, escapedLow, escapedReversed]) {
        const res = parseReceipt(bad);
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.issues[0]?.code).toBe('MALFORMED');
      }
      const validEscapedPair = base.replace('ok 😀', 'ok \\uD83D\\uDE00');
      const escapedRes = parseReceipt(validEscapedPair);
      expect(escapedRes.ok).toBe(true);
    });

    it('preserves __proto__ key detection without prototype pollution and rejects trailing/deep nesting', async () => {
      const protoRes = parseReceipt('{"__proto__":{"x":1}}');
      expect(protoRes.ok).toBe(false);
      if (!protoRes.ok) expect(protoRes.issues.map((i) => i.code)).toContain('UNKNOWN_FIELD');
      expect(({} as Record<string, unknown>)['x']).toBeUndefined();

      const receipt = await createReceipt(record(), PRESETS.full);
      expect(parseReceipt(`${JSON.stringify(receipt)} {}`).ok).toBe(false);
      expect(parseReceipt('['.repeat(20) + '1' + ']'.repeat(20)).ok).toBe(false);
    });
  });

  describe('C10-D6 & C10-D9: uint256 bound and well-formed memo check', () => {
    it('accepts MAX_UINT256 and rejects uint256 overflows', async () => {
      const maxUint256 = ((1n << 256n) - 1n).toString();
      const overflowUint256 = (1n << 256n).toString();
      const max78Digits = '9'.repeat(78);
      expect(isAmountBase(maxUint256)).toBe(true);
      expect(isAmountBase(overflowUint256)).toBe(false);
      expect(isAmountBase(max78Digits)).toBe(false);

      expect(() => validateRecord(record({ amountBase: overflowUint256 }))).toThrow(ReceiptError);
      expect(() => validateRecord(record({ amountBase: max78Digits }))).toThrow(ReceiptError);

      const receipt = await createReceipt(record(), PRESETS.full);
      const parsedOverflow = parseReceipt({ ...receipt, amount: overflowUint256 });
      expect(parsedOverflow.ok).toBe(false);
    });

    it('rejects lone UTF-16 surrogates in memos while allowing astral Unicode characters', () => {
      expect(isSafeMemo('ok 😀')).toBe(true);
      expect(isSafeMemo('bad\uD800memo')).toBe(false);
      expect(isSafeMemo('bad\uDFFFmemo')).toBe(false);
    });
  });

  describe('C10-D7: snapshot isolation and descriptor hardening across parse/canonical/disclose', () => {
    it('detaches parsed receipts from caller object and array mutations', async () => {
      const raw = await createReceipt(record(), PRESETS.full);
      const assetCopy = { ...raw.asset! };
      const digestCopy = { ...raw.digest };
      const redactedCopy = [...raw.redacted];
      const mutable = { ...raw, asset: assetCopy, digest: digestCopy, redacted: redactedCopy };

      const parsed = parseReceipt(mutable);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error('expected valid receipt');

      mutable.amount = '9999999';
      assetCopy.symbol = 'DAI';
      digestCopy.hex = '00'.repeat(32);
      redactedCopy.push('memo');

      expect(parsed.receipt.amount).toBe('1500000');
      expect(parsed.receipt.asset?.symbol).toBe('USDC');
      expect(parsed.receipt.digest.hex).toBe(raw.digest.hex);
      expect(parsed.receipt.redacted).toEqual([]);
    });

    it('rejects getters without invoking them across parseReceipt, validateRecord, validatePolicy, and canonicalJson', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      let getterCalled = false;

      const withGetter = { ...receipt };
      Object.defineProperty(withGetter, 'amount', {
        enumerable: true,
        get(): string {
          getterCalled = true;
          return '1500000';
        },
      });
      expect(parseReceipt(withGetter).ok).toBe(false);
      expect(() => canonicalJson(withGetter)).toThrow(ReceiptError);

      const nestedAssetGetter = { symbol: 'USDC', decimals: 6 };
      Object.defineProperty(nestedAssetGetter, 'symbol', {
        enumerable: true,
        get(): string {
          getterCalled = true;
          return 'USDC';
        },
      });
      expect(parseReceipt({ ...receipt, asset: nestedAssetGetter }).ok).toBe(false);
      expect(() => validateRecord(record({ asset: nestedAssetGetter }))).toThrow(ReceiptError);

      const recordGetter = { ...record() };
      Object.defineProperty(recordGetter, 'amountBase', {
        enumerable: true,
        get(): string {
          getterCalled = true;
          return '1500000';
        },
      });
      expect(() => validateRecord(recordGetter)).toThrow(ReceiptError);

      const policyGetter = { ...PRESETS.full };
      Object.defineProperty(policyGetter, 'chain', {
        enumerable: true,
        get(): boolean {
          getterCalled = true;
          return true;
        },
      });
      expect(() => validatePolicy(policyGetter)).toThrow(ReceiptError);

      expect(getterCalled).toBe(false);
    });

    it('rejects Symbol keys, non-enumerable properties, proxies, and unknown policy keys', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const sym = Symbol('hidden');

      const withSymbol = { ...receipt, [sym]: 1 };
      expect(parseReceipt(withSymbol).ok).toBe(false);
      expect(() => canonicalJson({ a: 1, [sym]: 2 })).toThrow(ReceiptError);
      expect(() => validateRecord({ ...record(), [sym]: 1 })).toThrow(ReceiptError);
      expect(() => validatePolicy({ ...PRESETS.full, [sym]: 1 })).toThrow(ReceiptError);

      const withNonEnum = { ...receipt };
      Object.defineProperty(withNonEnum, 'hidden', { enumerable: false, value: 1 });
      expect(parseReceipt(withNonEnum).ok).toBe(false);
      expect(() => canonicalJson({ a: 1 })).not.toThrow();
      const canNonEnum: Record<string, unknown> = { a: 1 };
      Object.defineProperty(canNonEnum, 'b', { enumerable: false, value: 2 });
      expect(() => canonicalJson(canNonEnum)).toThrow(ReceiptError);

      const throwingProxy = new Proxy(
        {},
        {
          ownKeys(): ArrayLike<string | symbol> {
            throw new Error('secret-leak-proxy');
          },
        },
      );
      expect(parseReceipt(throwingProxy).ok).toBe(false);
      try {
        canonicalJson(throwingProxy);
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(ReceiptError);
        expect((err as Error).message).not.toContain('secret-leak-proxy');
      }

      expect(() => validatePolicy({ ...PRESETS.full, unknownFlag: true })).toThrow(
        expect.objectContaining({ code: 'INVALID_POLICY' }),
      );
      expect(() =>
        validatePolicy({ ...PRESETS.full, sender: { head: 4, tail: 4, extra: 1 } }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_POLICY' }));

      const polInput = { ...PRESETS.standard };
      const validated = validatePolicy(polInput);
      (polInput as { chain: boolean }).chain = false;
      expect(validated.chain).toBe(true);
      expect(renderJson(receipt).startsWith('{"amount"')).toBe(true);
    });
  });
});
