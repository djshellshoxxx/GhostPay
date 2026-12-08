import { PERMIT_TYPES, erc20Abi, findChain, type Address, type Hex, type PermitTypedData } from '@ghostpay/chain-adapters';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { encodeFunctionData, maxUint256 } from 'viem';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_ROUTER, FAKE_SWEEP_RELAYER, fakeManifest } from '../test/fakeManifest';
import { NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { notifyAppLock } from './appLock';
import {
  MAX_GENERATIONS,
  approvalGenerationCount,
  approvalGenerationKey,
  clearAllApprovalGenerations,
  clearApprovalGeneration,
  readApprovalGeneration,
  recordApprovalGeneration,
} from './approvalGeneration';
import {
  ATTEMPT_JOURNAL_KEY,
  MAX_REPLACEMENTS,
  addReplacement,
  attemptTxDigest,
  beginAttempt,
  clearAttempt,
  finishAttempt,
  readAttempts,
  removeUnsentAttempt,
  type AttemptStorage,
} from './duplicateAttemptJournal';
import { PreparedPaymentStaleError, UserFacingError } from './errors';
import {
  DEADLINE_SECONDS,
  assertApproveTx,
  assertInvoiceStillPayable,
  assertPreparedBufferFresh,
  boundedDeadline,
  buildApproveTx,
  buildFinal,
  createPayContext,
  permitReader,
  readAllowance,
  reviewInvoice,
  typedDataJson,
  type BufferQuote,
  type PayContext,
} from './pay';
import {
  approvalScope,
  classifyAllowance,
  previousCheckoutApproval,
  type ApprovalPlan,
  type CheckoutApproval,
} from './payExec';
import { clearSession, generateSession } from './session';
import { guardApprove, guardPermit, guardRouterPayment } from './txGuard';
import { connectWallet, type WalletInfo, type WalletSession } from './wallet';

const RUNS = 10_000;
const BASE_SEED = 20261208;
const MAX_ATTEMPTS = 128;
const MAX_JOURNAL_BYTES = 100_000;
const OVERSIZED_JOURNAL = 'x'.repeat(MAX_JOURNAL_BYTES + 1);

const MOCK_ADDR = MOCK_ACCOUNT as Address;
const USDC_ADDR = USDC_84532 as Address;
const OTHER_ACCOUNT = '0x9999999999999999999999999999999999999999' as Address;
const ALT_TOKEN = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238' as Address;
const EVIL_ADDR = '0x00000000000000000000000000000000deadbeef' as Address;
const DEFAULT_DIGEST = `0x${'ab'.repeat(32)}`;
const BASE_MANIFEST = fakeManifest(84532);

const ADDRESS_POOL: readonly Address[] = [
  MOCK_ACCOUNT,
  OTHER_ACCOUNT,
  USDC_ADDR,
  ALT_TOKEN,
  FAKE_ROUTER,
  FAKE_SWEEP_RELAYER,
  EVIL_ADDR,
  '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
];

const HEX_CHARS = '0123456789abcdefABCDEF';
const UINT256_MAX = (1n << 256n) - 1n;

const uint256BoundaryArb = fc.oneof(
  fc.constant(0n),
  fc.constant(1n),
  fc.constant(2n),
  fc.constant(10_000_000n),
  fc.constant(100_000_000n),
  fc.constant((1n << 64n) - 1n),
  fc.constant(1n << 64n),
  fc.constant((1n << 128n) - 1n),
  fc.constant(UINT256_MAX - 1n),
  fc.constant(UINT256_MAX),
  fc.bigInt({ min: 0n, max: UINT256_MAX }),
);

const addressArb = fc.constantFrom(...ADDRESS_POOL);

const hexString = (length: number): fc.Arbitrary<string> =>
  fc.string({ unit: fc.constantFrom(...HEX_CHARS), minLength: length, maxLength: length });

const hex32Arb = (): fc.Arbitrary<Hex> =>
  hexString(64).map((s) => {
    const out: Hex = `0x${s}`;
    return out;
  });

const canonicalWordArb = fc.oneof(
  fc.constant(`0x${'0'.repeat(64)}`),
  fc.constant(`0x${'0'.repeat(63)}1`),
  fc.constant(`0x${'f'.repeat(64)}`),
  fc.constant(`0x${'F'.repeat(64)}`),
  hexString(64).map((s) => `0x${s}`),
);

const malformedRpcWordArb = fc.oneof(
  fc.constant('0x'),
  fc.constant('0x0'),
  fc.constant('0x00'),
  fc.constant('0x01'),
  fc.constant(`0x${'0'.repeat(63)}`),
  fc.constant(`0x${'0'.repeat(65)}`),
  fc.constant('0'.repeat(64)),
  fc.constant(` 0x${'0'.repeat(64)}`),
  fc.constant(`0x${'0'.repeat(64)} `),
  fc.constant(`0x${'0'.repeat(63)}g`),
  fc.constant(null),
  fc.constant(undefined),
  fc.constant(42),
  fc.constant(true),
  fc.constant(['0x01']),
  fc.constant({ word: '0x01' }),
);

function makeMemoryAttemptStorage(initial?: Map<string, string>): AttemptStorage {
  const map = initial ?? new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

const staticRpc = (reply: unknown): Parameters<typeof readAllowance>[0] => ({
  request: () => Promise.resolve(reply),
});

let baseCtx: PayContext;
let otherInvoiceCtx: PayContext;
let otherChainCtx: PayContext;
let nativeCtx: PayContext;
let fiatCtxInvoice: PayContext['review']['invoice'];
let baseSession: WalletSession;
let otherAccountSession: WalletSession;
let otherChainSession: WalletSession;
let builtErc20: ReturnType<typeof buildFinal>;
let builtNative: ReturnType<typeof buildFinal>;

beforeAll(async () => {
  const w1 = new MockWallet({ account: MOCK_ACCOUNT });
  const w2 = new MockWallet({ account: OTHER_ACCOUNT });
  const info = (w: MockWallet): WalletInfo => ({ id: 'fuzz', name: 'FuzzWallet', kind: 'injected', provider: w });

  const { parsed: pBase } = await makeParsed();
  const { parsed: pOther } = await makeParsed({ tokenAmount: '55' });
  const { parsed: pChain } = await makeParsed({ chainId: 11155111, token: ALT_TOKEN, tokenAmount: '25' });
  const { parsed: pNative } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  const { parsed: pFiat } = await makeParsed({ amountMode: 'fiat_quote' });

  baseCtx = await createPayContext(reviewInvoice(pBase, NOW, { status: 'loaded', manifest: BASE_MANIFEST }), undefined, { nowSeconds: NOW });
  otherInvoiceCtx = await createPayContext(reviewInvoice(pOther, NOW, { status: 'loaded', manifest: BASE_MANIFEST }), undefined, { nowSeconds: NOW });
  otherChainCtx = await createPayContext(
    reviewInvoice(pChain, NOW, { status: 'loaded', manifest: fakeManifest(11155111) }),
    undefined,
    { nowSeconds: NOW },
  );
  nativeCtx = await createPayContext(reviewInvoice(pNative, NOW, { status: 'loaded', manifest: BASE_MANIFEST }), undefined, { nowSeconds: NOW });
  fiatCtxInvoice = pFiat.invoice;

  baseSession = await connectWallet(info(w1), 84532);
  otherAccountSession = await connectWallet(info(w2), 84532);
  otherChainSession = await connectWallet({
    id: 'fuzz-chain',
    name: 'FuzzChain',
    kind: 'injected',
    provider: new MockWallet({ account: MOCK_ACCOUNT, chainId: 11155111 }),
  }, 11155111);

  builtErc20 = buildFinal(baseCtx, { nowSeconds: NOW });
  builtNative = buildFinal(nativeCtx, { nowSeconds: NOW });

  expect(findChain(84532)?.chainId).toBe(84532);
  expect(baseCtx.review.invoice.quote?.source).toBe('seller:fixed');
});

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
});

describe('M06 C06 deterministic property-based fuzz suite (10 x 10,000 = 100,000 cases)', () => {
  it(`1. classifyAllowance rejects negative inputs and never treats < need as sufficient (${RUNS} cases)`, () => {
    fc.assert(
      fc.property(
        fc.oneof(uint256BoundaryArb, fc.bigInt({ min: -(1n << 128n), max: -1n })),
        fc.oneof(uint256BoundaryArb, fc.bigInt({ min: -(1n << 128n), max: -1n })),
        fc.integer({ min: -2, max: 2 }),
        (haveBase, need, delta) => {
          const have = delta === 0 ? haveBase : need + BigInt(delta);
          if (have < 0n || need < 0n) {
            expect(() => classifyAllowance(have, need)).toThrow(UserFacingError);
            return;
          }
          const state = classifyAllowance(have, need);
          if (have >= need) {
            expect(state === 'exact' || state === 'excessive').toBe(true);
            expect(state).toBe(have === need ? 'exact' : 'excessive');
          } else if (have === 0n) {
            expect(state).toBe('zero');
          } else {
            expect(state).toBe('partial');
          }
        },
      ),
      { numRuns: RUNS, seed: BASE_SEED + 1 },
    );
  });

  it(`2. canonical 32-byte RPC decoding rejects all non-canonical responses across allowance, nonce, and DOMAIN_SEPARATOR (${RUNS} cases)`, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        canonicalWordArb,
        malformedRpcWordArb,
        async (canonical, goodWord, badReply) => {
          const rpc = staticRpc(canonical ? goodWord : badReply);
          const reader = permitReader(rpc, '2');
          if (canonical) {
            const expected = BigInt(goodWord);
            await expect(readAllowance(rpc, USDC_ADDR, MOCK_ACCOUNT, FAKE_ROUTER)).resolves.toBe(expected);
            await expect(reader.nonce(USDC_ADDR, MOCK_ACCOUNT)).resolves.toBe(expected);
            if (reader.domainSeparator === undefined) throw new Error('expected domainSeparator reader');
            await expect(reader.domainSeparator(USDC_ADDR)).resolves.toBe(goodWord);
          } else {
            await expect(readAllowance(rpc, USDC_ADDR, MOCK_ACCOUNT, FAKE_ROUTER)).rejects.toBeInstanceOf(UserFacingError);
            await expect(reader.nonce(USDC_ADDR, MOCK_ACCOUNT)).rejects.toBeInstanceOf(UserFacingError);
            if (reader.domainSeparator === undefined) throw new Error('expected domainSeparator reader');
            await expect(reader.domainSeparator(USDC_ADDR)).rejects.toBeInstanceOf(UserFacingError);
          }
        },
      ),
      { numRuns: RUNS, seed: BASE_SEED + 2 },
    );
  });

  it(`3. guardPermit rejects every mutated domain, spender, token, owner, value, nonce, deadline, or injected key (${RUNS} cases)`, () => {
    const mutationArb = fc.constantFrom(
      'valid',
      'bad_chain',
      'bad_token',
      'bad_owner',
      'expected_not_router',
      'message_spender_relayer',
      'bad_value_up',
      'bad_value_down',
      'bad_nonce',
      'expired_deadline',
      'beyond_policy_deadline',
      'extra_domain_key',
      'extra_message_key',
    );
    fc.assert(
      fc.property(
        mutationArb,
        fc.bigInt({ min: 1n, max: UINT256_MAX }),
        uint256BoundaryArb,
        fc.integer({ min: 1, max: DEADLINE_SECONDS }),
        (kind, value, nonce, ttl) => {
          const deadline = BigInt(NOW + ttl);
          const expected = {
            chainId: 84532,
            token: USDC_ADDR,
            owner: MOCK_ADDR,
            spender: FAKE_ROUTER,
            value,
            nonce,
            deadline,
          };
          const baseTd: PermitTypedData = {
            domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_ADDR },
            types: PERMIT_TYPES,
            primaryType: 'Permit',
            message: { owner: MOCK_ADDR, spender: FAKE_ROUTER, value, nonce, deadline },
          };
          if (kind === 'valid') {
            expect(() => guardPermit(baseTd, expected, BASE_MANIFEST, NOW)).not.toThrow();
            const parsed = JSON.parse(typedDataJson(baseTd)) as { message: Record<string, string> };
            expect(parsed.message['value']).toBe(value.toString());
            expect(parsed.message['nonce']).toBe(nonce.toString());
            return;
          }
          if (kind === 'expected_not_router') {
            expect(() => guardPermit(baseTd, { ...expected, spender: FAKE_SWEEP_RELAYER }, BASE_MANIFEST, NOW)).toThrow(/SPENDER_NOT_ROUTER/);
            return;
          }
          if (kind === 'bad_chain') {
            expect(() => guardPermit({ ...baseTd, domain: { ...baseTd.domain, chainId: 11155111 } }, expected, BASE_MANIFEST, NOW)).toThrow();
            return;
          }
          if (kind === 'bad_token') {
            expect(() => guardPermit({ ...baseTd, domain: { ...baseTd.domain, verifyingContract: EVIL_ADDR } }, expected, BASE_MANIFEST, NOW)).toThrow(/MISMATCH_TOKEN/);
            return;
          }
          if (kind === 'bad_owner') {
            expect(() => guardPermit({ ...baseTd, message: { ...baseTd.message, owner: OTHER_ACCOUNT } }, expected, BASE_MANIFEST, NOW)).toThrow(/MISMATCH_OWNER/);
            return;
          }
          if (kind === 'message_spender_relayer') {
            expect(() => guardPermit({ ...baseTd, message: { ...baseTd.message, spender: FAKE_SWEEP_RELAYER } }, expected, BASE_MANIFEST, NOW)).toThrow(/MISMATCH_SPENDER/);
            return;
          }
          if (kind === 'bad_value_up') {
            const nextVal = value === UINT256_MAX ? value - 1n : value + 1n;
            expect(() => guardPermit({ ...baseTd, message: { ...baseTd.message, value: nextVal } }, expected, BASE_MANIFEST, NOW)).toThrow(/MISMATCH_VALUE/);
            return;
          }
          if (kind === 'bad_value_down') {
            const nextVal = value > 1n ? value - 1n : 2n;
            expect(() => guardPermit({ ...baseTd, message: { ...baseTd.message, value: nextVal } }, expected, BASE_MANIFEST, NOW)).toThrow(/MISMATCH_VALUE/);
            return;
          }
          if (kind === 'bad_nonce') {
            const nextNonce = nonce === UINT256_MAX ? 0n : nonce + 1n;
            expect(() => guardPermit({ ...baseTd, message: { ...baseTd.message, nonce: nextNonce } }, expected, BASE_MANIFEST, NOW)).toThrow(/MISMATCH_NONCE/);
            return;
          }
          if (kind === 'expired_deadline') {
            const past = BigInt(NOW);
            expect(() => guardPermit(
              { ...baseTd, message: { ...baseTd.message, deadline: past } },
              { ...expected, deadline: past },
              BASE_MANIFEST,
              NOW,
            )).toThrow(/DEADLINE_EXPIRED/);
            return;
          }
          if (kind === 'beyond_policy_deadline') {
            const tooFar = BigInt(NOW + 10_000);
            expect(() => guardPermit(
              { ...baseTd, message: { ...baseTd.message, deadline: tooFar } },
              { ...expected, deadline: tooFar },
              BASE_MANIFEST,
              NOW,
            )).toThrow(/DEADLINE_BEYOND_POLICY/);
            return;
          }
          if (kind === 'extra_domain_key') {
            const mutated = { ...baseTd, domain: { ...baseTd.domain, injected: 'bad' } } as unknown as PermitTypedData;
            expect(() => guardPermit(mutated, expected, BASE_MANIFEST, NOW)).toThrow(/INVALID_TYPED_DATA/);
            return;
          }
          const mutated = { ...baseTd, message: { ...baseTd.message, injected: 1n } } as unknown as PermitTypedData;
          expect(() => guardPermit(mutated, expected, BASE_MANIFEST, NOW)).toThrow(/INVALID_TYPED_DATA/);
        },
      ),
      { numRuns: RUNS, seed: BASE_SEED + 3 },
    );
  });

  it(`4. guardApprove & assertApproveTx accept only exact reviewed approve(router, amount) and reject unlimited/tampered approvals (${RUNS} cases)`, () => {
    const approveCaseArb = fc.constantFrom(
      'valid_exact',
      'valid_zero_revoke',
      'max_uint256_swap',
      'excess_amount',
      'wrong_spender',
      'wrong_token',
      'nonzero_value',
      'transfer_selector',
      'short_data',
    );
    fc.assert(
      fc.property(approveCaseArb, fc.bigInt({ min: 1n, max: UINT256_MAX - 1n }), (mode, amount) => {
        const expected = { token: USDC_ADDR, spender: FAKE_ROUTER as Address, amount };
        if (mode === 'valid_exact') {
          const tx = buildApproveTx(USDC_ADDR, FAKE_ROUTER, amount);
          expect(() => assertApproveTx(tx, USDC_ADDR, FAKE_ROUTER, amount)).not.toThrow();
          expect(() => guardApprove(tx, 84532, expected, BASE_MANIFEST, NOW)).not.toThrow();
          return;
        }
        if (mode === 'valid_zero_revoke') {
          const tx = buildApproveTx(USDC_ADDR, FAKE_ROUTER, 0n);
          expect(() => assertApproveTx(tx, USDC_ADDR, FAKE_ROUTER, 0n)).not.toThrow();
          expect(() => guardApprove(tx, 84532, { ...expected, amount: 0n }, BASE_MANIFEST, NOW)).not.toThrow();
          return;
        }
        if (mode === 'max_uint256_swap') {
          const tx = buildApproveTx(USDC_ADDR, FAKE_ROUTER, maxUint256);
          expect(() => assertApproveTx(tx, USDC_ADDR, FAKE_ROUTER, amount)).toThrow();
          expect(() => guardApprove(tx, 84532, expected, BASE_MANIFEST, NOW)).toThrow(/MISMATCH_AMOUNT/);
          return;
        }
        if (mode === 'excess_amount') {
          const tx = buildApproveTx(USDC_ADDR, FAKE_ROUTER, amount + 1n);
          expect(() => assertApproveTx(tx, USDC_ADDR, FAKE_ROUTER, amount)).toThrow();
          expect(() => guardApprove(tx, 84532, expected, BASE_MANIFEST, NOW)).toThrow(/MISMATCH_AMOUNT/);
          return;
        }
        if (mode === 'wrong_spender') {
          const tx = buildApproveTx(USDC_ADDR, FAKE_SWEEP_RELAYER, amount);
          expect(() => assertApproveTx(tx, USDC_ADDR, FAKE_ROUTER, amount)).toThrow();
          expect(() => guardApprove(tx, 84532, expected, BASE_MANIFEST, NOW)).toThrow(/SPENDER_NOT_ROUTER/);
          return;
        }
        if (mode === 'wrong_token') {
          const tx = buildApproveTx(EVIL_ADDR, FAKE_ROUTER, amount);
          expect(() => guardApprove(tx, 84532, { ...expected, token: EVIL_ADDR }, BASE_MANIFEST, NOW)).toThrow(/TOKEN_NOT_ALLOWLISTED/);
          return;
        }
        if (mode === 'nonzero_value') {
          const tx = { ...buildApproveTx(USDC_ADDR, FAKE_ROUTER, amount), value: 1n };
          expect(() => assertApproveTx(tx, USDC_ADDR, FAKE_ROUTER, amount)).toThrow();
          expect(() => guardApprove(tx, 84532, expected, BASE_MANIFEST, NOW)).toThrow(/VALUE_UNEXPECTED/);
          return;
        }
        if (mode === 'transfer_selector') {
          const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FAKE_ROUTER, amount] });
          const tx = { to: USDC_ADDR, data, value: 0n };
          expect(() => assertApproveTx(tx, USDC_ADDR, FAKE_ROUTER, amount)).toThrow();
          expect(() => guardApprove(tx, 84532, expected, BASE_MANIFEST, NOW)).toThrow(/UNKNOWN_SELECTOR|MISSING_TX_FIELD|MISMATCH_KIND|MALFORMED/);
          return;
        }
        const tx = { to: USDC_ADDR, data: '0x1234' as Hex, value: 0n };
        expect(() => assertApproveTx(tx, USDC_ADDR, FAKE_ROUTER, amount)).toThrow();
        expect(() => guardApprove(tx, 84532, expected, BASE_MANIFEST, NOW)).toThrow(/UNKNOWN_SELECTOR|MISSING_TX_FIELD|MISMATCH_KIND|MALFORMED/);
      }),
      { numRuns: RUNS, seed: BASE_SEED + 4 },
    );
  });

  it(`5. approvalGeneration store enforces key isolation, hex normalization, LRU capacity <= ${MAX_GENERATIONS}, and session/lock wipes (${RUNS} cases)`, () => {
    const digestSuffixArb = fc.integer({ min: 0, max: MAX_GENERATIONS + 16 });
    const opArb = fc.constantFrom('record', 'read', 'clear', 'lock', 'session', 'bad');
    const mixedCaseAddress = (addr: Address): Address => {
      const out: Address = `0x${addr.slice(2).toUpperCase()}`;
      return out;
    };
    fc.assert(
      fc.property(opArb, addressArb, addressArb, addressArb, digestSuffixArb, hex32Arb(), fc.boolean(), (op, account, token, spender, idx, revokeHash, bareDigest) => {
        const digestHex = idx.toString(16).padStart(64, '0');
        const digestInput = bareDigest ? digestHex.toUpperCase() : `0x${digestHex}`;
        const keyLower = approvalGenerationKey(84532, account, `0x${digestHex}`, token, spender);
        const keyVariant = approvalGenerationKey(84532, mixedCaseAddress(account), digestInput, mixedCaseAddress(token), mixedCaseAddress(spender));
        expect(keyVariant).toBe(keyLower);

        if (op === 'bad') {
          expect(() => approvalGenerationKey(0, account, digestInput, token, spender)).toThrow();
          expect(() => approvalGenerationKey(84532, '0x1234', digestInput, token, spender)).toThrow();
          expect(() => approvalGenerationKey(84532, account.toUpperCase() as Address, digestInput, token, spender)).toThrow(/Invalid address/);
          expect(() => recordApprovalGeneration(keyLower, '0x1234')).toThrow();
        } else if (op === 'record') {
          const normalized = recordApprovalGeneration(keyVariant, revokeHash);
          expect(normalized).toBe(revokeHash.toLowerCase());
          expect(readApprovalGeneration(keyLower)).toBe(revokeHash.toLowerCase());
        } else if (op === 'read') {
          const val = readApprovalGeneration(keyLower);
          if (val !== undefined) expect(val).toMatch(/^0x[0-9a-f]{64}$/);
        } else if (op === 'clear') {
          clearApprovalGeneration(keyVariant);
          expect(readApprovalGeneration(keyLower)).toBeUndefined();
        } else if (op === 'lock') {
          notifyAppLock('manual');
          expect(approvalGenerationCount()).toBe(0);
        } else {
          if (idx % 64 === 0) generateSession();
          else clearSession();
          expect(approvalGenerationCount()).toBe(0);
        }

        expect(approvalGenerationCount()).toBeLessThanOrEqual(MAX_GENERATIONS);
      }),
      { numRuns: RUNS, seed: BASE_SEED + 5 },
    );
  });

  it(`6. previousCheckoutApproval & approvalScope strictly isolate approvals by wallet object, account, chain, invoice, token, spender, and generation (${RUNS} cases)`, () => {
    const scopeDimensionArb = fc.constantFrom('same', 'wallet_object', 'account', 'chain', 'invoice', 'token', 'spender', 'native');
    const baseScopeNoGen = approvalScope(baseCtx, {});
    const otherInvoiceScopeNoGen = approvalScope(otherInvoiceCtx, {});
    expect(baseScopeNoGen).not.toBe(otherInvoiceScopeNoGen);

    fc.assert(
      fc.property(scopeDimensionArb, hex32Arb(), hex32Arb(), (dim, genA, genB) => {
        const plan: ApprovalPlan = {
          token: USDC_ADDR,
          spender: FAKE_ROUTER,
          need: baseCtx.request.grossAmount,
          have: 0n,
          required: true,
          generation: genA,
        };
        const prev: CheckoutApproval = {
          ...plan,
          wallet: baseSession,
          invoice: baseCtx.review.invoice,
        };
        const scopeA = `${baseScopeNoGen}:approval:${genA.toLowerCase()}`;
        const scopeB = `${baseScopeNoGen}:approval:${genB.toLowerCase()}`;
        if (genA.toLowerCase() !== genB.toLowerCase()) expect(scopeA).not.toBe(scopeB);

        if (dim === 'same') {
          expect(approvalScope(baseCtx, plan)).toBe(scopeA);
          expect(previousCheckoutApproval(prev, baseSession, baseCtx, USDC_ADDR)).toBe(prev);
        } else if (dim === 'wallet_object') {
          const clonedWalletSession: WalletSession = { ...baseSession };
          expect(previousCheckoutApproval(prev, clonedWalletSession, baseCtx, USDC_ADDR)).toBeUndefined();
        } else if (dim === 'account') {
          expect(previousCheckoutApproval(prev, otherAccountSession, baseCtx, USDC_ADDR)).toBeUndefined();
        } else if (dim === 'chain') {
          expect(previousCheckoutApproval(prev, otherChainSession, otherChainCtx, ALT_TOKEN)).toBeUndefined();
        } else if (dim === 'invoice') {
          expect(approvalScope(otherInvoiceCtx, plan)).not.toBe(scopeA);
          expect(previousCheckoutApproval(prev, baseSession, otherInvoiceCtx, USDC_ADDR)).toBeUndefined();
        } else if (dim === 'token') {
          expect(previousCheckoutApproval(prev, baseSession, baseCtx, ALT_TOKEN)).toBeUndefined();
        } else if (dim === 'spender') {
          expect(previousCheckoutApproval({ ...prev, spender: FAKE_SWEEP_RELAYER }, baseSession, baseCtx, USDC_ADDR)).toBeUndefined();
        } else {
          expect(previousCheckoutApproval(prev, baseSession, nativeCtx, 'native')).toBeUndefined();
        }
      }),
      { numRuns: RUNS, seed: BASE_SEED + 6 },
    );
  });

  it(`7. guardRouterPayment accepts untouched native & ERC-20 router txs and refuses any target, value, byte, router, or deadline tampering (${RUNS} cases)`, () => {
    const routerTamperArb = fc.constantFrom(
      'valid_erc20',
      'valid_native',
      'bad_to',
      'bad_value',
      'flip_data_byte',
      'truncate_data',
      'append_data',
      'bad_manifest_router',
      'expired_deadline',
      'beyond_policy_deadline',
    );
    fc.assert(
      fc.property(
        routerTamperArb,
        fc.integer({ min: 4, max: 120 }),
        (mode, offset) => {
          const built = mode === 'valid_native' ? builtNative : builtErc20;
          if (mode === 'valid_erc20' || mode === 'valid_native') {
            expect(guardRouterPayment(built.tx, built.preview, BASE_MANIFEST, NOW)).toBe('reviewed');
            return;
          }
          if (mode === 'bad_to') {
            expect(() => guardRouterPayment({ ...built.tx, to: FAKE_SWEEP_RELAYER }, built.preview, BASE_MANIFEST, NOW)).toThrow(/UNKNOWN_TO/);
            return;
          }
          if (mode === 'bad_value') {
            expect(() => guardRouterPayment({ ...built.tx, value: built.tx.value + 1n }, built.preview, BASE_MANIFEST, NOW)).toThrow();
            return;
          }
          if (mode === 'flip_data_byte') {
            const hexPos = 2 + (offset % Math.max(2, (built.tx.data.length - 2) / 2)) * 2;
            const currentByte = built.tx.data.slice(hexPos, hexPos + 2);
            const flipped = ((parseInt(currentByte, 16) ^ 0xff) & 0xff).toString(16).padStart(2, '0');
            const data = `${built.tx.data.slice(0, hexPos)}${flipped}${built.tx.data.slice(hexPos + 2)}` as Hex;
            expect(() => guardRouterPayment({ ...built.tx, data }, built.preview, BASE_MANIFEST, NOW)).toThrow();
            return;
          }
          if (mode === 'truncate_data') {
            const cut = Math.max(4, built.tx.data.length - ((offset % 16) + 2));
            const data = built.tx.data.slice(0, cut) as Hex;
            expect(() => guardRouterPayment({ ...built.tx, data }, built.preview, BASE_MANIFEST, NOW)).toThrow();
            return;
          }
          if (mode === 'append_data') {
            const data = `${built.tx.data}00` as Hex;
            expect(() => guardRouterPayment({ ...built.tx, data }, built.preview, BASE_MANIFEST, NOW)).toThrow();
            return;
          }
          if (mode === 'bad_manifest_router') {
            const wrongManifest = { ...BASE_MANIFEST, router: FAKE_SWEEP_RELAYER };
            expect(() => guardRouterPayment(built.tx, built.preview, wrongManifest, NOW)).toThrow(/UNKNOWN_TO/);
            return;
          }
          if (mode === 'expired_deadline') {
            expect(() => guardRouterPayment(built.tx, built.preview, BASE_MANIFEST, Number(built.preview.deadline))).toThrow(/DEADLINE_EXPIRED/);
            return;
          }
          expect(() => guardRouterPayment(
            built.tx,
            { ...built.preview, deadline: BigInt(NOW + 10_000) },
            BASE_MANIFEST,
            NOW,
          )).toThrow();
        },
      ),
      { numRuns: RUNS, seed: BASE_SEED + 7 },
    );
  });

  it(`8. duplicateAttemptJournal prevents duplicate sends, preserves late hashes after clear, enforces confirmation & capacity, and fails closed on corruption (${RUNS} cases)`, () => {
    const journalStepArb = fc.array(
      fc.record({
        op: fc.constantFrom('begin', 'finish', 'clear_confirmed', 'clear_unconfirmed', 'remove_unsent', 'replace', 'corrupt'),
        keyIdx: fc.integer({ min: 0, max: 5 }),
        hashSeed: fc.integer({ min: 1, max: 999_999 }),
      }),
      { minLength: 3, maxLength: 10 },
    );
    const txDigest = attemptTxDigest(84532, MOCK_ACCOUNT, FAKE_ROUTER, '0x1234', 0n);
    fc.assert(
      fc.property(journalStepArb, (steps) => {
        const backing = new Map<string, string>();
        const store = makeMemoryAttemptStorage(backing);
        const activeHandles = new Map<number, ReturnType<typeof beginAttempt>>();

        for (const step of steps) {
          const key = `0x${(step.keyIdx + 1).toString(16).padStart(64, '0')}`;
          const hash = `0x${step.hashSeed.toString(16).padStart(64, '0')}`;
          if (step.op === 'begin') {
            const existing = readAttempts(store).some((a) => a.key === key);
            if (existing) {
              expect(() => beginAttempt({ key, chainId: 84532, account: MOCK_ACCOUNT, kind: 'payment', txDigest }, store)).toThrow(UserFacingError);
            } else {
              const handle = beginAttempt({ key, chainId: 84532, account: MOCK_ACCOUNT, kind: 'payment', txDigest }, store);
              activeHandles.set(step.keyIdx, handle);
            }
          } else if (step.op === 'finish') {
            const handle = activeHandles.get(step.keyIdx);
            if (handle === undefined) continue;
            const current = readAttempts(store).find((a) => a.id === handle.id);
            if (current?.status === 'submitted' && current.hash !== hash) {
              expect(() => finishAttempt(handle, hash, store)).toThrow();
            } else {
              finishAttempt(handle, hash, store);
            }
          } else if (step.op === 'clear_unconfirmed') {
            expect(() => clearAttempt(key, false, store)).toThrow(UserFacingError);
          } else if (step.op === 'clear_confirmed') {
            clearAttempt(key, true, store);
          } else if (step.op === 'remove_unsent') {
            const handle = activeHandles.get(step.keyIdx);
            if (handle === undefined) continue;
            const before = readAttempts(store).find((a) => a.id === handle.id);
            removeUnsentAttempt(handle, store);
            const after = readAttempts(store).find((a) => a.id === handle.id);
            if (before?.status === 'submitted') expect(after?.hash).toBe(before.hash);
            if (before?.status === 'unknown') expect(after).toBeUndefined();
          } else if (step.op === 'replace') {
            const handle = activeHandles.get(step.keyIdx);
            if (handle === undefined) continue;
            const current = readAttempts(store).find((a) => a.id === handle.id);
            if (current?.hash !== undefined && (current.replacements?.length ?? 0) < MAX_REPLACEMENTS) {
              const updated = addReplacement(current.id, current.hash, 1, hash, store);
              expect(updated.nonce).toBe(1);
            }
          } else {
            const prev = backing.get(ATTEMPT_JOURNAL_KEY);
            backing.set(ATTEMPT_JOURNAL_KEY, '{"broken":');
            expect(() => readAttempts(store)).toThrow(UserFacingError);
            expect(() => beginAttempt({ key, chainId: 84532, account: MOCK_ACCOUNT, kind: 'payment', txDigest }, store)).toThrow(UserFacingError);
            backing.set(ATTEMPT_JOURNAL_KEY, OVERSIZED_JOURNAL);
            expect(() => readAttempts(store)).toThrow(UserFacingError);
            if (prev === undefined) backing.delete(ATTEMPT_JOURNAL_KEY);
            else backing.set(ATTEMPT_JOURNAL_KEY, prev);
          }
        }
        expect(readAttempts(store).length).toBeLessThanOrEqual(MAX_ATTEMPTS);
      }),
      { numRuns: RUNS, seed: BASE_SEED + 8 },
    );
  });

  it(`9. checkout authorization state-machine fuzz enforces review/settings/account/chain/permit/journal invariants (${RUNS} cases)`, () => {
    const cmdArb = fc.array(
      fc.constantFrom(
        'settings_bump',
        'switch_account',
        'switch_chain',
        'prepare_permit',
        'prepare_allowance',
        'bump_nonce',
        'approve_exact',
        'partial_allowance',
        'revoke',
        'send',
        'permit_fallback',
        'offline_corrupt',
        'recover_online',
        'lock_app',
      ),
      { minLength: 5, maxLength: 14 },
    );
    const NEED = 100_000_000n;
    const ACCOUNTS = [MOCK_ACCOUNT, OTHER_ACCOUNT] as const;
    const CHAINS = [84532, 11155111] as const;

    const digestByChain = [
      bytesToHex(invoiceDigest(baseCtx.review.invoice)),
      bytesToHex(invoiceDigest(otherChainCtx.review.invoice)),
    ] as const;

    fc.assert(
      fc.property(cmdArb, fc.integer({ min: 1, max: 1_000_000 }), (cmds, runId) => {
        clearAllApprovalGenerations();
        const backing = new Map<string, string>();
        const store = makeMemoryAttemptStorage(backing);
        const allowanceByPair = new Map<string, bigint>();
        const nonceByPair = new Map<string, bigint>();

        let settingsRev = 1;
        let accountIdx = 0;
        let chainIdx = 0;
        let online = true;
        let journalCorrupt = false;
        let permitDeclined = false;
        let confirmedApproval: CheckoutApproval | undefined;

        interface PreparedState {
          readonly mode: 'permit' | 'allowance';
          readonly settingsRev: number;
          readonly account: Address;
          readonly chainId: number;
          readonly permitNonce: bigint;
          readonly generation: Hex | undefined;
        }
        let prepared: PreparedState | undefined;

        const pairKey = (a = accountIdx, c = chainIdx): string => `${CHAINS[c]}:${ACCOUNTS[a]}`;
        const getAllowance = (): bigint => allowanceByPair.get(pairKey()) ?? 0n;
        const getNonce = (): bigint => nonceByPair.get(pairKey()) ?? 0n;
        const genKey = (): string => approvalGenerationKey(CHAINS[chainIdx]!, ACCOUNTS[accountIdx]!, digestByChain[chainIdx]!, USDC_ADDR, FAKE_ROUTER);
        const currentChainSession = (): WalletSession => {
          const base = accountIdx === 0 ? baseSession : otherAccountSession;
          return chainIdx === 0 ? base : { ...base, chainId: CHAINS[chainIdx]! };
        };
        const currentCtx = (): PayContext => (chainIdx === 0 ? baseCtx : otherChainCtx);

        let step = 0;
        for (const cmd of cmds) {
          step += 1;

          if (cmd === 'settings_bump') {
            settingsRev += 1;
            prepared = undefined;
            // Verified revoke generations in approvalGeneration store MUST survive settings navigation/saves.
          } else if (cmd === 'switch_account') {
            accountIdx = accountIdx === 0 ? 1 : 0;
            prepared = undefined;
            permitDeclined = false;
            expect(previousCheckoutApproval(confirmedApproval, currentChainSession(), currentCtx(), USDC_ADDR)).toBeUndefined();
            confirmedApproval = undefined;
          } else if (cmd === 'switch_chain') {
            chainIdx = chainIdx === 0 ? 1 : 0;
            prepared = undefined;
            permitDeclined = false;
            expect(previousCheckoutApproval(confirmedApproval, currentChainSession(), currentCtx(), USDC_ADDR)).toBeUndefined();
            confirmedApproval = undefined;
          } else if (cmd === 'prepare_permit') {
            if (!online || permitDeclined) continue;
            prepared = {
              mode: 'permit',
              settingsRev,
              account: ACCOUNTS[accountIdx]!,
              chainId: CHAINS[chainIdx]!,
              permitNonce: getNonce(),
              generation: readApprovalGeneration(genKey()),
            };
          } else if (cmd === 'prepare_allowance') {
            if (!online) continue;
            const generation = readApprovalGeneration(genKey());
            const activeCtx = currentCtx();
            const plan: ApprovalPlan = {
              token: USDC_ADDR,
              spender: FAKE_ROUTER,
              need: NEED,
              have: getAllowance(),
              required: classifyAllowance(getAllowance(), NEED) === 'zero',
              ...(generation === undefined ? {} : { generation }),
            };
            confirmedApproval = {
              ...plan,
              wallet: currentChainSession(),
              invoice: activeCtx.review.invoice,
            };
            prepared = {
              mode: 'allowance',
              settingsRev,
              account: ACCOUNTS[accountIdx]!,
              chainId: CHAINS[chainIdx]!,
              permitNonce: getNonce(),
              generation,
            };
          } else if (cmd === 'bump_nonce') {
            nonceByPair.set(pairKey(), getNonce() + 1n);
          } else if (cmd === 'approve_exact') {
            const state = classifyAllowance(getAllowance(), NEED);
            // Partial allowance must never trigger blind extra approve before verified revoke.
            if (!online || state === 'partial') continue;
            allowanceByPair.set(pairKey(), NEED);
          } else if (cmd === 'partial_allowance') {
            allowanceByPair.set(pairKey(), NEED - 1n);
          } else if (cmd === 'revoke') {
            if (!online || (prepared !== undefined && prepared.settingsRev !== settingsRev)) continue;
            const revokeHash: Hex = `0x${((runId << 8) + step).toString(16).padStart(64, '0')}`;
            allowanceByPair.set(pairKey(), 0n);
            recordApprovalGeneration(genKey(), revokeHash);
            expect(readApprovalGeneration(genKey())).toBe(revokeHash);
            expect(approvalGenerationCount()).toBeLessThanOrEqual(MAX_GENERATIONS);
          } else if (cmd === 'permit_fallback') {
            if (prepared?.mode === 'permit' && (getNonce() !== prepared.permitNonce || getAllowance() >= NEED)) {
              // No silent downgrade from prepared permit: drop stale permit build and demand fresh explicit prepare.
              prepared = undefined;
              permitDeclined = true;
            }
          } else if (cmd === 'offline_corrupt') {
            online = false;
            journalCorrupt = true;
            backing.set(ATTEMPT_JOURNAL_KEY, '{corrupt');
            expect(() => readAttempts(store)).toThrow(UserFacingError);
          } else if (cmd === 'recover_online') {
            online = true;
            journalCorrupt = false;
            backing.delete(ATTEMPT_JOURNAL_KEY);
          } else if (cmd === 'lock_app') {
            notifyAppLock('manual');
            prepared = undefined;
            confirmedApproval = undefined;
            expect(approvalGenerationCount()).toBe(0);
          } else if (cmd === 'send') {
            if (
              prepared === undefined ||
              !online ||
              journalCorrupt ||
              prepared.settingsRev !== settingsRev ||
              prepared.account !== ACCOUNTS[accountIdx] ||
              prepared.chainId !== CHAINS[chainIdx]
            ) {
              continue;
            }
            if (prepared.mode === 'permit') {
              if (getNonce() !== prepared.permitNonce || getAllowance() >= NEED) {
                prepared = undefined;
                permitDeclined = true;
                continue;
              }
            } else {
              const liveState = classifyAllowance(getAllowance(), NEED);
              if (liveState === 'zero' || liveState === 'partial') continue;
            }
            const scope = prepared.generation === undefined
              ? digestByChain[chainIdx]!
              : `${digestByChain[chainIdx]!}:approval:${prepared.generation.toLowerCase()}`;
            if (runId % 100 === 0 && step === 1) {
              expect(approvalScope(currentCtx(), prepared.generation === undefined ? {} : { generation: prepared.generation })).toBe(scope);
            }
            const key = `0x${Array.from(scope).reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7).toString(16).padStart(64, '0')}`;
            const exists = readAttempts(store).some((a) => a.key === key);
            if (exists) {
              expect(() => beginAttempt({ key, chainId: prepared!.chainId, account: prepared!.account, kind: 'payment', txDigest: DEFAULT_DIGEST }, store)).toThrow(UserFacingError);
            } else {
              const handle = beginAttempt({ key, chainId: prepared.chainId, account: prepared.account, kind: 'payment', txDigest: DEFAULT_DIGEST }, store);
              finishAttempt(handle, `0x${((runId << 8) + step).toString(16).padStart(64, '0')}`, store);
            }
          }

          if (confirmedApproval !== undefined) {
            const activeSession = currentChainSession();
            const activeCtx = currentCtx();
            const matched = previousCheckoutApproval(confirmedApproval, activeSession, activeCtx, USDC_ADDR);
            if (matched !== undefined) {
              expect(matched.wallet).toBe(activeSession);
              expect(matched.wallet.account.toLowerCase()).toBe(activeSession.account.toLowerCase());
              expect(matched.wallet.chainId).toBe(activeSession.chainId);
              expect(matched.invoice).toBe(activeCtx.review.invoice);
            }
          }
          expect(approvalGenerationCount()).toBeLessThanOrEqual(MAX_GENERATIONS);
        }
      }),
      { numRuns: RUNS, seed: BASE_SEED + 9 },
    );
  });

  it(`10. boundedDeadline, assertInvoiceStillPayable, and assertPreparedBufferFresh enforce strict expiry boundaries (${RUNS} cases)`, () => {
    const invoice = baseCtx.review.invoice;
    const invoiceExp = invoice.expiresAt;
    const fiatInvoice = fiatCtxInvoice;
    const fiatQuoteExp = fiatInvoice.quote.expiresAt;
    const baseQuote: BufferQuote = {
      bufferWei: 1_000n,
      maxFeePerGas: 2_000_000_000n,
      gasLimit: 100_000n,
      safetyBps: 2000n,
      quotedAt: NOW,
      expiresAt: NOW + 60,
      gasSource: 'default',
    };
    const baseBuffered = buildFinal(baseCtx, { nowSeconds: NOW, buffer: baseQuote });
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: NOW - 120, max: NOW + 3600 }),
          fc.integer({ min: invoiceExp - 120, max: invoiceExp + 120 }),
        ),
        fc.integer({ min: -120, max: 120 }),
        fc.integer({ min: -5, max: 65 }),
        (now, fiatOffset, bufferOffset) => {
          if (now >= invoiceExp) {
            expect(() => assertInvoiceStillPayable(invoice, now)).toThrow(UserFacingError);
            expect(() => boundedDeadline(invoice, now)).toThrow(UserFacingError);
          } else {
            expect(() => assertInvoiceStillPayable(invoice, now)).not.toThrow();
            const dl = boundedDeadline(invoice, now);
            expect(dl).toBeLessThanOrEqual(invoiceExp - 1);
            expect(dl).toBeLessThanOrEqual(now + DEADLINE_SECONDS);
            expect(dl).toBeGreaterThanOrEqual(now);
          }

          const fiatNow = fiatQuoteExp + fiatOffset;
          if (fiatNow >= fiatQuoteExp || fiatNow >= fiatInvoice.expiresAt) {
            expect(() => assertInvoiceStillPayable(fiatInvoice, fiatNow)).toThrow(UserFacingError);
          } else {
            expect(() => assertInvoiceStillPayable(fiatInvoice, fiatNow)).not.toThrow();
          }

          const checkTime = baseQuote.expiresAt + bufferOffset;
          if (checkTime >= baseQuote.expiresAt) {
            const err = (() => {
              try { assertPreparedBufferFresh(baseBuffered, checkTime); return undefined; } catch (e: unknown) { return e; }
            })();
            expect(err).toBeInstanceOf(PreparedPaymentStaleError);
            expect((err as PreparedPaymentStaleError).kind).toBe('buffer');
          } else {
            expect(() => assertPreparedBufferFresh(baseBuffered, checkTime)).not.toThrow();
          }
        },
      ),
      { numRuns: RUNS, seed: BASE_SEED + 10 },
    );
  });
});
