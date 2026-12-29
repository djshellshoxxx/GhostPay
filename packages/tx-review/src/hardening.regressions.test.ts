import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CHAIN,
  DEST,
  FEE_RECIPIENT,
  NOW,
  OWNER,
  RELAYER,
  ROUTER,
  STEALTH,
  approve,
  buildTx,
  buildTyped,
  directSweep,
  permitSig,
  policy,
  relayedSweep,
} from './build.testutil.js';
import { decodeTx, decodeTypedData } from './decode.js';
import { ReviewRefusedError, TxReviewError } from './errors.js';
import { assertReviewed, review } from './review.js';
import type { DecodeFailureCode, Intent, ReviewContext, ReviewPolicy, TxInput, TypedDataInput, UnknownIntent } from './types.js';

const SALT = `0x${'11'.repeat(32)}` as const;
const ZERO = '0x0000000000000000000000000000000000000000';
const MAX_UINT256 = (1n << 256n) - 1n;

describe('tx-review hardening regressions', () => {
  describe('EIP-712 domain, types, and message structural enforcement in decodeTypedData', () => {
    it('rejects enumerable domain.salt masked by making verifyingContract non-enumerable', () => {
      const base = buildTyped(relayedSweep());
      const domain: Record<string, unknown> = {
        name: base.domain['name'],
        version: base.domain['version'],
        chainId: base.domain['chainId'],
        salt: SALT,
      };
      Object.defineProperty(domain, 'verifyingContract', {
        value: base.domain['verifyingContract'],
        enumerable: false,
      });
      expect(decodeTypedData({ ...base, domain })).toEqual({ kind: 'unknown', reason: 'INVALID_TYPED_DATA' });

      const basePermit = buildTyped(permitSig());
      const permitDomain: Record<string, unknown> = {
        name: basePermit.domain['name'],
        version: basePermit.domain['version'],
        chainId: basePermit.domain['chainId'],
        salt: SALT,
      };
      Object.defineProperty(permitDomain, 'verifyingContract', {
        value: basePermit.domain['verifyingContract'],
        enumerable: false,
      });
      expect(decodeTypedData({ ...basePermit, domain: permitDomain })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });
    });

    it('rejects non-enumerable own salt, inherited prototype salt, array-backed containers, and symbol keys', () => {
      const base = buildTyped(permitSig());

      const withNonEnumSalt = { ...base.domain };
      Object.defineProperty(withNonEnumSalt, 'salt', { value: SALT, enumerable: false });
      expect(decodeTypedData({ ...base, domain: withNonEnumSalt })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });

      const inheritedDomain = Object.assign(
        Object.create({ salt: SALT }) as Record<string, unknown>,
        base.domain,
      );
      expect(decodeTypedData({ ...base, domain: inheritedDomain })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });

      const arrayDomain = Object.assign([], base.domain) as unknown as Record<string, unknown>;
      expect(decodeTypedData({ ...base, domain: arrayDomain })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });

      const symbolDomain: Record<PropertyKey, unknown> = { ...base.domain, [Symbol('salt')]: SALT };
      expect(decodeTypedData({ ...base, domain: symbolDomain })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });

      const inheritedMsg = Object.assign(
        Object.create({ extra: 1n }) as Record<string, unknown>,
        base.message,
      );
      expect(decodeTypedData({ ...base, message: inheritedMsg })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });
    });

    it('rejects non-array types[k], sparse type arrays, inherited EIP712Domain, and extra non-enumerable types', () => {
      const base = buildTyped(permitSig());
      const permitFields = base.types['Permit']!;

      const arrayLike = Object.fromEntries(permitFields.map((f, i) => [i, f]));
      Object.assign(arrayLike, { length: permitFields.length });
      expect(
        decodeTypedData({
          ...base,
          types: { Permit: arrayLike as unknown as typeof permitFields },
        }),
      ).toEqual({ kind: 'unknown', reason: 'INVALID_TYPED_DATA' });

      const sparse = new Array<typeof permitFields[number]>(permitFields.length);
      for (let i = 1; i < permitFields.length; i++) sparse[i] = permitFields[i]!;
      expect(decodeTypedData({ ...base, types: { Permit: sparse } })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });

      const typesWithNonEnum = { Permit: permitFields };
      Object.defineProperty(typesWithNonEnum, 'EIP712Domain', {
        value: [{ name: 'salt', type: 'bytes32' }],
        enumerable: false,
      });
      expect(decodeTypedData({ ...base, types: typesWithNonEnum })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });

      const typesInherited = Object.assign(
        Object.create({ EIP712Domain: [{ name: 'salt', type: 'bytes32' }] }) as TypedDataInput['types'],
        { Permit: permitFields },
      );
      expect(decodeTypedData({ ...base, types: typesInherited })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });

      const fieldWithExtra = { ...permitFields[0]!, custom: true };
      expect(
        decodeTypedData({
          ...base,
          types: { Permit: [fieldWithExtra as unknown as typeof permitFields[number], ...permitFields.slice(1)] },
        }),
      ).toEqual({ kind: 'unknown', reason: 'INVALID_TYPED_DATA' });
    });
  });

  describe('fail-closed container/getter safety and TOCTOU immunity ("Never throws")', () => {
    it('decodeTx and decodeTypedData never throw on null, primitives, arrays, null sub-objects, or throwing getters', () => {
      for (const bad of [null, undefined, 42, '0x', []]) {
        expect(decodeTx(bad as unknown as TxInput).kind).toBe('unknown');
        expect(decodeTypedData(bad as unknown as TypedDataInput).kind).toBe('unknown');
      }

      const basePermit = buildTyped(permitSig());
      for (const badTypes of [null, undefined, { Permit: null }, { Permit: [null] }]) {
        expect(decodeTypedData({ ...basePermit, types: badTypes as unknown as TypedDataInput['types'] })).toEqual({
          kind: 'unknown',
          reason: 'INVALID_TYPED_DATA',
        });
      }
      expect(decodeTypedData({ ...basePermit, domain: null as unknown as Record<string, unknown> })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });
      expect(decodeTypedData({ ...basePermit, message: null as unknown as Record<string, unknown> })).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });

      const baseTx = buildTx(directSweep());
      for (const field of ['chainId', 'to', 'value', 'data', 'authorizationList', 'from', 'maxFeePerGas', 'maxPriorityFeePerGas', 'gasLimit'] as const) {
        const hostile = { ...baseTx };
        Object.defineProperty(hostile, field, {
          get() {
            throw new Error(`boom:${field}`);
          },
        });
        expect(decodeTx(hostile).kind).toBe('unknown');
      }

      for (const field of ['primaryType', 'types', 'domain', 'message'] as const) {
        const hostile = { ...basePermit };
        Object.defineProperty(hostile, field, {
          get() {
            throw new Error(`boom:${field}`);
          },
        });
        expect(decodeTypedData(hostile).kind).toBe('unknown');
      }
    });

    it('snapshots caller fields once in decodeTx and decodeTypedData to block getter TOCTOU', () => {
      const baseDirect = buildTx(directSweep({ token: 'native', amount: 10n ** 18n }));
      let chainCalls = 0;
      let valueCalls = 0;
      let toCalls = 0;
      let dataCalls = 0;
      let fromCalls = 0;
      const toctouTx: TxInput = {
        get chainId() {
          chainCalls++;
          return chainCalls === 1 ? CHAIN : -1;
        },
        get to() {
          toCalls++;
          return toCalls === 1 ? baseDirect.to : ZERO;
        },
        get value() {
          valueCalls++;
          return valueCalls === 1 ? 10n ** 18n : 0n;
        },
        get data() {
          dataCalls++;
          return dataCalls === 1 ? '0x' : ('invalid' as unknown as `0x${string}`);
        },
        get from() {
          fromCalls++;
          return fromCalls === 1 ? STEALTH : ZERO;
        },
        maxFeePerGas: baseDirect.maxFeePerGas!,
        maxPriorityFeePerGas: baseDirect.maxPriorityFeePerGas!,
        gasLimit: baseDirect.gasLimit!,
      };
      const decodedTx = decodeTx(toctouTx);
      expect(decodedTx).toEqual(directSweep({ token: 'native', amount: 10n ** 18n }));
      expect(chainCalls).toBe(1);
      expect(valueCalls).toBe(1);
      expect(toCalls).toBe(1);
      expect(dataCalls).toBe(1);
      expect(fromCalls).toBe(1);

      const basePermit = buildTyped(permitSig());
      let ptCalls = 0;
      let nameCalls = 0;
      let versionCalls = 0;
      let spenderCalls = 0;
      const toctouDomain = {
        get name() {
          nameCalls++;
          return nameCalls === 1 ? 'USD Coin' : '';
        },
        get version() {
          versionCalls++;
          return versionCalls === 1 ? '2' : '';
        },
        chainId: basePermit.domain['chainId'],
        verifyingContract: basePermit.domain['verifyingContract'],
      };
      const toctouMsg = {
        ...basePermit.message,
        get spender() {
          spenderCalls++;
          return spenderCalls === 1 ? ROUTER : ZERO;
        },
      };
      const toctouTyped: TypedDataInput = {
        get primaryType() {
          ptCalls++;
          return ptCalls === 1 ? 'Permit' : 'Mail';
        },
        types: basePermit.types,
        domain: toctouDomain,
        message: toctouMsg,
      };
      const decodedTd = decodeTypedData(toctouTyped);
      expect(decodedTd).toEqual(permitSig());
      expect(ptCalls).toBe(1);
      expect(nameCalls).toBe(1);
      expect(versionCalls).toBe(1);
      expect(spenderCalls).toBe(1);
    });
  });

  describe('economic and protocol validity invariants', () => {
    it('rejects direct_sweep where maxPriorityFeePerGas > maxFeePerGas (EIP-1559 consensus rule)', () => {
      const badFeeTx = buildTx(directSweep({ maxFeePerGas: 10n, maxPriorityFeePerGas: 11n }));
      expect(decodeTx(badFeeTx)).toEqual({ kind: 'unknown', reason: 'INVALID_TX_FIELD' });

      const equalFeeTx = buildTx(directSweep({ maxFeePerGas: 10n, maxPriorityFeePerGas: 10n }));
      expect(decodeTx(equalFeeTx).kind).toBe('direct_sweep');
    });

    it('rejects relayed_sweep_sig with zero amount, fee >= amount, or owner === destination in decodeTypedData', () => {
      expect(decodeTypedData(buildTyped(relayedSweep({ amount: 0n, fee: 0n })))).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });
      expect(decodeTypedData(buildTyped(relayedSweep({ amount: 100n, fee: 100n })))).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });
      expect(decodeTypedData(buildTyped(relayedSweep({ amount: 100n, fee: 101n })))).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });
      expect(decodeTypedData(buildTyped(relayedSweep({ owner: STEALTH, destination: STEALTH })))).toEqual({
        kind: 'unknown',
        reason: 'INVALID_TYPED_DATA',
      });
      for (const invalid of [
        relayedSweep({ feeTo: STEALTH }),
        relayedSweep({ feeTo: DEST }),
        relayedSweep({ token: RELAYER }),
        relayedSweep({ owner: RELAYER }),
        relayedSweep({ destination: RELAYER }),
        relayedSweep({ feeTo: RELAYER }),
      ]) {
        expect(decodeTypedData(buildTyped(invalid))).toEqual({
          kind: 'unknown',
          reason: 'INVALID_TYPED_DATA',
        });
      }
      // Positive control: zero relayer fee with amount = 1n stays valid (used by web sweep relayer free-quote tests).
      expect(decodeTypedData(buildTyped(relayedSweep({ amount: 1n, fee: 0n }))).kind).toBe('relayed_sweep_sig');
    });
  });

  describe('review() and validatePolicy() hardening', () => {
    it('rejects non-bigint, negative, string, NaN, Infinity, or > MAX_UINT256 ctx.paymentGross instead of letting MAX_UINT256 approve pass', () => {
      const unlimited = approve({ amount: MAX_UINT256 });
      for (const badGross of [
        '999999999999999999999999999',
        1000,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        -1n,
        MAX_UINT256 + 1n,
        true,
        null,
      ]) {
        expect(() =>
          review(unlimited, unlimited, policy(), NOW, { paymentGross: badGross as unknown as bigint }),
        ).toThrow(TxReviewError);
      }

      // Positive controls: bigint 0n (allowance reset) and sufficient bigint both work.
      expect(review(approve({ amount: 0n }), approve({ amount: 0n }), policy(), NOW, { paymentGross: 0n })).toEqual({
        ok: true,
      });
      expect(review(unlimited, unlimited, policy(), NOW, { paymentGross: 1_000n })).toEqual({
        ok: false,
        reasons: ['APPROVE_EXCEEDS_GROSS'],
      });
    });

    it('enforces ctx.paymentGross against permit_sig value and requires paymentGross for router permits', () => {
      const oversizedPermit = permitSig({ value: 2_000n });
      expect(review(oversizedPermit, oversizedPermit, policy(), NOW, { paymentGross: 1_000n })).toEqual({
        ok: false,
        reasons: ['APPROVE_EXCEEDS_GROSS'],
      });
      // Router payment permits must bind paymentGross; omitting it fails closed.
      expect(review(oversizedPermit, oversizedPermit, policy(), NOW)).toEqual({
        ok: false,
        reasons: ['APPROVE_WITHOUT_PAYMENT'],
      });
      // Relayed sweep permits (spender === sweepRelayer) do not require paymentGross.
      const sweepPermit = permitSig({ spender: RELAYER, value: 2_000n });
      expect(review(sweepPermit, sweepPermit, policy(), NOW)).toEqual({ ok: true });
    });

    it('validatePolicy rejects ZERO_ADDRESS contracts/feeRecipient, null/non-object containers, bad tokens Map, and unsafe maxDeadlineSeconds with TxReviewError', () => {
      for (const badField of ['router', 'sweepRelayer', 'announcer'] as const) {
        const base = policy();
        const bad = { ...base, contracts: { ...base.contracts, [badField]: ZERO } };
        expect(() => review(approve(), approve(), bad, NOW, { paymentGross: 1_000_000_000n })).toThrow(TxReviewError);
      }
      expect(() =>
        review(approve(), approve(), policy({ feeRecipient: ZERO }), NOW, { paymentGross: 1_000_000_000n }),
      ).toThrow(TxReviewError);

      for (const badPolicy of [
        null,
        undefined,
        [],
        { ...policy(), contracts: null },
        { ...policy(), feeCaps: null },
        { ...policy(), tokens: {} },
        { ...policy(), tokens: new Map([[CHAIN, ['not-a-set']]]) },
        { ...policy(), maxDeadlineSeconds: 1e30 },
      ]) {
        expect(() =>
          assertReviewed(approve(), approve(), badPolicy as unknown as ReviewPolicy, NOW, {
            paymentGross: 1_000_000_000n,
          }),
        ).toThrow(TxReviewError);
      }

      for (const badCtx of [null, []]) {
        expect(() =>
          review(approve(), approve(), policy(), NOW, badCtx as unknown as ReviewContext),
        ).toThrow(TxReviewError);
      }
      for (const badArg of [null, undefined, 123, []]) {
        expect(() => review(badArg as unknown as Intent, approve(), policy(), NOW)).toThrow(TxReviewError);
        expect(() => review(approve(), badArg as unknown as Intent, policy(), NOW)).toThrow(TxReviewError);
      }
    });

    it('refuses missing own properties when expected and intent both omit a required field', () => {
      const i = { ...approve() } as Record<string, unknown>;
      const e = { ...approve() } as Record<string, unknown>;
      delete i['spender'];
      delete e['spender'];
      const r = review(i as unknown as Intent, e as unknown as Intent, policy(), NOW, { paymentGross: 1_000_000_000n });
      expect(r.ok).toBe(false);
    });

    it('snapshots ctx.paymentGross and policy fields once to resist getter TOCTOU', () => {
      let grossReads = 0;
      const hostileCtx: ReviewContext = {
        get paymentGross() {
          grossReads++;
          return grossReads === 1 ? 10_000n : MAX_UINT256;
        },
      };
      const a = approve({ amount: MAX_UINT256 });
      const res = review(a, a, policy(), NOW, hostileCtx);
      expect(res).toEqual({ ok: false, reasons: ['APPROVE_EXCEEDS_GROSS'] });
      expect(grossReads).toBe(1);

      let routerReads = 0;
      const p = policy();
      const hostilePolicy: ReviewPolicy = {
        ...p,
        contracts: {
          get router() {
            routerReads++;
            return routerReads === 1 ? ROUTER : DEST;
          },
          sweepRelayer: RELAYER,
          announcer: p.contracts.announcer,
        },
      };
      expect(review(approve(), approve(), hostilePolicy, NOW, { paymentGross: 1_000_000_000n })).toEqual({ ok: true });
      expect(routerReads).toBe(1);
    });

    it('reports fee and gas reasons when valid uint256 maxFeePerGas * gasLimit exceeds MAX_UINT256 on direct_sweep', () => {
      const highFeeSweep = directSweep({
        token: 'native',
        amount: 10n ** 18n,
        maxFeePerGas: 1n << 200n,
        maxPriorityFeePerGas: 1n,
        gasLimit: 1n << 100n,
      });
      const res = review(highFeeSweep, highFeeSweep, policy(), NOW);
      expect(res).toEqual({
        ok: false,
        reasons: ['FEE_PER_GAS_ABOVE_CAP', 'GAS_LIMIT_ABOVE_CAP', 'FEE_SHARE_ABOVE_CAP'],
      });
    });

    it('handles revoked Proxy inputs across decodeTx, decodeTypedData, and review without leaking raw TypeError', () => {
      const makeRevoked = <T extends object>(): T => {
        const rev = Proxy.revocable({} as T, {});
        rev.revoke();
        return rev.proxy;
      };
      expect(decodeTx(makeRevoked())).toEqual({ kind: 'unknown', reason: 'INVALID_TX_FIELD' });
      expect(decodeTypedData(makeRevoked())).toEqual({ kind: 'unknown', reason: 'INVALID_TYPED_DATA' });
      expect(() => review(makeRevoked(), approve(), policy(), NOW)).toThrow(TxReviewError);
      expect(() => review(approve(), makeRevoked(), policy(), NOW)).toThrow(TxReviewError);
      expect(() => review(approve(), approve(), makeRevoked(), NOW)).toThrow(TxReviewError);
      expect(() => review(approve(), approve(), policy(), NOW, makeRevoked())).toThrow(TxReviewError);
    });

    it('converts throwing getters and hostile iterators on policy, ctx, intent, and expected into typed TxReviewError', () => {
      const base = policy();
      const throwingPolicy = {
        get contracts() {
          throw new Error('boom-contracts');
        },
        feeCaps: base.feeCaps,
        feeRecipient: base.feeRecipient,
        maxDeadlineSeconds: base.maxDeadlineSeconds,
        tokens: base.tokens,
      } as unknown as ReviewPolicy;
      expect(() => review(approve(), approve(), throwingPolicy, NOW, { paymentGross: 1_000_000_000n })).toThrow(
        TxReviewError,
      );

      const throwingTokensPolicy: ReviewPolicy = {
        ...base,
        tokens: new Map([[1, { [Symbol.iterator]: () => { throw new Error('boom-set'); } } as unknown as ReadonlySet<`0x${string}`>]]),
      };
      expect(() => review(approve(), approve(), throwingTokensPolicy, NOW, { paymentGross: 1_000_000_000n })).toThrow(
        TxReviewError,
      );

      const throwingCtx: ReviewContext = {
        get paymentGross(): bigint {
          throw new Error('boom-gross');
        },
      };
      expect(() => review(approve(), approve(), base, NOW, throwingCtx)).toThrow(TxReviewError);

      const throwingKindIntent = {
        get kind() {
          throw new Error('boom-kind');
        },
      } as unknown as Intent;
      expect(() => review(throwingKindIntent, approve(), base, NOW)).toThrow(TxReviewError);
      expect(() => review(approve(), throwingKindIntent, base, NOW)).toThrow(TxReviewError);

      const throwingReasonUnknown = {
        kind: 'unknown',
        get reason() {
          throw new Error('boom-reason');
        },
      } as unknown as Intent;
      expect(() => review(throwingReasonUnknown, approve(), base, NOW)).toThrow(TxReviewError);

      const throwingFieldApprove = {
        ...approve(),
        get spender() {
          throw new Error('boom-spender');
        },
      } as unknown as Intent;
      expect(() => review(throwingFieldApprove, approve(), base, NOW, { paymentGross: 1_000_000_000n })).toThrow(
        TxReviewError,
      );
      expect(() => review(approve(), throwingFieldApprove, base, NOW, { paymentGross: 1_000_000_000n })).toThrow(
        TxReviewError,
      );
    });

    it('rejects zero/invalid addresses in policy.tokens and invalid chainId or overflow fee/amount in direct review()', () => {
      const zeroTokenPolicy = policy({ tokens: new Map([[1, new Set([ZERO])]]) });
      expect(() => review(approve(), approve(), zeroTokenPolicy, NOW, { paymentGross: 1_000_000_000n })).toThrow(
        TxReviewError,
      );

      const badChain = approve({ chainId: -1 });
      expect(() => review(badChain, badChain, policy(), NOW, { paymentGross: 1_000_000_000n })).toThrow(TxReviewError);

      const overflowFee = relayedSweep({ fee: MAX_UINT256 + 1n, amount: MAX_UINT256 });
      expect(() => review(overflowFee, overflowFee, policy(), NOW)).toThrow(TxReviewError);

      const overflowAmount = relayedSweep({ fee: 1n, amount: MAX_UINT256 + 1n });
      expect(() => review(overflowAmount, overflowAmount, policy(), NOW)).toThrow(TxReviewError);
    });

    it('accepts only exhaustive DecodeFailureCode values for kind unknown and rejects arbitrary reasons without echoing them', () => {
      const base = policy();
      const validMap: Readonly<Record<DecodeFailureCode, true>> = {
        UNKNOWN_SELECTOR: true,
        MALFORMED_CALLDATA: true,
        TRAILING_BYTES: true,
        NON_CANONICAL_CALLDATA: true,
        VALUE_UNEXPECTED: true,
        BUFFER_PAYMENT_UNSUPPORTED: true,
        INVALID_PAYMENT: true,
        INVALID_TX_FIELD: true,
        UNSUPPORTED_TX_FEATURE: true,
        MISSING_TX_FIELD: true,
        UNKNOWN_TYPED_DATA: true,
        INVALID_TYPED_DATA: true,
      };
      for (const code of Object.keys(validMap) as DecodeFailureCode[]) {
        const unknownIntent: UnknownIntent = { kind: 'unknown', reason: code };
        expect(review(unknownIntent, approve(), base, NOW)).toEqual({ ok: false, reasons: [code] });
        try {
          assertReviewed(unknownIntent, approve(), base, NOW);
          expect.unreachable();
        } catch (e) {
          expect(e).toBeInstanceOf(ReviewRefusedError);
          const err = e as ReviewRefusedError;
          expect(err.code).toBe('REVIEW_REFUSED');
          expect(err.reasons).toEqual([code]);
          expect(err.message).toBe(`transaction refused: ${code}`);
        }
      }

      const invalidReasons: readonly unknown[] = [
        '0xdeadbeef',
        '0x1234567890abcdef1234567890abcdef12345678',
        'UNKNOWN_SELECTOR\nINJECTED',
        'UNKNOWN_SELECTOR\u0000',
        'A'.repeat(10_000),
        '__proto__',
        'constructor',
        'toString',
        'hasOwnProperty',
        'valueOf',
        'prototype',
        'DEADLINE_EXPIRED',
        'MISMATCH_KIND',
        'TOKEN_NOT_ALLOWLISTED',
        '',
        '   ',
        ' UNKNOWN_SELECTOR',
        'UNKNOWN_SELECTOR ',
        'unknown_selector',
        undefined,
        null,
        42,
        true,
        {},
        [],
        Symbol('UNKNOWN_SELECTOR'),
        new String('UNKNOWN_SELECTOR'),
      ];
      for (const badReason of invalidReasons) {
        const tampered = { kind: 'unknown', reason: badReason } as unknown as Intent;
        for (const fn of [review, assertReviewed]) {
          try {
            fn(tampered, approve(), base, NOW);
            expect.unreachable();
          } catch (e) {
            expect(e).toBeInstanceOf(TxReviewError);
            expect(e).not.toBeInstanceOf(ReviewRefusedError);
            const err = e as TxReviewError;
            expect(err.code).toBe('INVALID_INPUT');
            expect(err.message).toBe('reason');
          }
        }
      }

      let reasonReads = 0;
      const toctouUnknown = {
        kind: 'unknown',
        get reason() {
          reasonReads++;
          return reasonReads === 1 ? 'UNKNOWN_SELECTOR' : '0xdeadbeef';
        },
      } as unknown as Intent;
      expect(review(toctouUnknown, approve(), base, NOW)).toEqual({ ok: false, reasons: ['UNKNOWN_SELECTOR'] });
      expect(reasonReads).toBe(1);
    });
  });

  describe('seeded property fuzz: hostile JS inputs, prototype pollution, and EIP-712 salt injection', () => {
    it('2,500 hostile typed-data and tx shapes never throw and never authorize with hidden domain.salt or priority > maxFee', () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 0, max: 7 }),
          fc.constantFrom<'Sweep' | 'Permit'>('Sweep', 'Permit'),
          fc.bigInt({ min: 0n, max: 10n ** 12n }),
          fc.bigInt({ min: 0n, max: 10n ** 12n }),
          fc.boolean(),
          (variant, pt, a, b, includeSalt) => {
            const base =
              pt === 'Sweep'
                ? buildTyped(relayedSweep({ owner: OWNER, destination: DEST, feeTo: FEE_RECIPIENT }))
                : buildTyped(permitSig());
            if (pt === 'Sweep' && includeSalt) {
              const d = { ...base.domain, salt: SALT };
              if (variant % 2 === 0) Object.defineProperty(d, 'verifyingContract', { value: RELAYER, enumerable: false });
              else Object.defineProperty(d, 'salt', { value: SALT, enumerable: false });
              expect(decodeTypedData({ ...base, domain: d }).kind).toBe('unknown');
            } else {
              const hostileTypes: unknown =
                variant === 0
                  ? null
                  : variant === 1
                    ? { [pt]: { length: 1 } }
                    : variant === 2
                      ? Object.assign(
                          Object.create({ EIP712Domain: [{ name: 'salt', type: 'bytes32' }] }) as Record<string, unknown>,
                          base.types,
                        )
                      : base.types;
              const td = { ...base, types: hostileTypes as TypedDataInput['types'] };
              const res = decodeTypedData(td);
              expect(typeof res.kind).toBe('string');
              if (variant <= 2) expect(res.kind).toBe('unknown');
            }

            const sweepTx = buildTx(
              directSweep({
                maxFeePerGas: a,
                maxPriorityFeePerGas: b,
              }),
            );
            const txRes = decodeTx(sweepTx);
            if (b > a) {
              expect(txRes).toEqual({ kind: 'unknown', reason: 'INVALID_TX_FIELD' });
            } else {
              expect(txRes.kind).toBe('direct_sweep');
            }
          },
        ),
        { seed: 0x54585256, numRuns: 2500 },
      );
    });
  });
});
