import { describe, expect, it } from 'vitest';
import {
  ALLOWED_CHAIN_IDS,
  APPROVED_TESTNET_STABLECOINS,
  ExternalPoolError,
  SETTLEMENT_PHASES,
  VaultRestoreError,
  assertProviderCapabilities,
  canAttemptSubmission,
  createSettlementState,
  feeFloor,
  redactProviderError,
  redactSensitiveText,
  reduceSettlementState,
  verifyProviderCapabilities,
  verifyProviderConsent,
  type ApprovedStablecoinAsset,
  type ExplicitProviderConsent,
  type ProviderCapabilityDeclaration,
  type ProviderQuoteTerms,
  type SettlementReconciliationEvent,
} from './index.js';
import type { Address, Hex } from './types.js';

const SEPOLIA_USDC = APPROVED_TESTNET_STABLECOINS.find((a) => a.chainId === 11155111 && a.symbol === 'USDC')!;
const BASE_SEPOLIA_USDC = APPROVED_TESTNET_STABLECOINS.find((a) => a.chainId === 84532 && a.symbol === 'USDC')!;
const ZERO_ADDR: Address = '0x0000000000000000000000000000000000000000';
const QUOTE_DIGEST: Hex = ('0x' + 'ab'.repeat(32)) as Hex;
const DEPOSIT_TX: Hex = ('0x' + '11'.repeat(32)) as Hex;
const DEPOSIT_TX_2: Hex = ('0x' + '22'.repeat(32)) as Hex;
const WITHDRAW_TX: Hex = ('0x' + '33'.repeat(32)) as Hex;
const WITHDRAW_TX_2: Hex = ('0x' + '44'.repeat(32)) as Hex;

function validDeclaration(overrides: Partial<ProviderCapabilityDeclaration> = {}): ProviderCapabilityDeclaration {
  return {
    providerId: 'synthetic-testnet-provider',
    chainIds: [11155111, 84532],
    assets: [SEPOLIA_USDC, BASE_SEPOLIA_USDC],
    custody: 'client-only',
    qualificationStatus: 'qualified-testnet',
    clientSideSigningOnly: true,
    requiresRelayedPrivateKey: false,
    supportsIndependentRecovery: true,
    ...overrides,
  };
}

function validQuote(overrides: Partial<ProviderQuoteTerms> = {}): ProviderQuoteTerms {
  return {
    providerId: 'synthetic-testnet-provider',
    chainId: 84532,
    asset: BASE_SEPOLIA_USDC.address,
    grossAmount: 10_000_000n,
    feeAmount: 50_000n, // 50 bps
    netAmount: 9_950_000n,
    maxFeeBps: 100,
    expiresAt: 1_800_000_600,
    quoteDigest: QUOTE_DIGEST,
    ...overrides,
  };
}

function validConsent(overrides: Partial<ExplicitProviderConsent> = {}): ExplicitProviderConsent {
  const q = validQuote();
  return {
    acknowledged: true,
    providerId: q.providerId,
    chainId: q.chainId,
    asset: q.asset,
    grossAmount: q.grossAmount,
    feeAmount: q.feeAmount,
    netAmount: q.netAmount,
    maxFeeBps: q.maxFeeBps,
    expiresAt: q.expiresAt,
    quoteDigest: q.quoteDigest,
    ...overrides,
  };
}

describe('provider-boundary: capability verifier', () => {
  it('approves valid noncustodial testnet stablecoin declarations as dormant and non-active', () => {
    const res = verifyProviderCapabilities(validDeclaration(), { approvedAssets: APPROVED_TESTNET_STABLECOINS });
    expect(res.ok).toBe(true);
    expect(res.dormant).toBe(true);
    expect(res.settlementActive).toBe(false);
    expect(Object.isFrozen(res)).toBe(true);
    if (res.ok) {
      expect(res.custody).toBe('client-only');
      expect(res.chainIds).toEqual([11155111, 84532]);
      expect(res.assets).toHaveLength(2);
    }
    const asserted = assertProviderCapabilities(validDeclaration(), { approvedAssets: APPROVED_TESTNET_STABLECOINS });
    expect(asserted.ok).toBe(true);
    expect(asserted.settlementActive).toBe(false);
  });

  it('rejects custodial, relayed-key, or non-client-side-signing capabilities fail-closed', () => {
    const cases: Partial<ProviderCapabilityDeclaration>[] = [
      { custody: 'custodial' },
      { custody: 'relayed-key' },
      { custody: 'unknown' as ProviderCapabilityDeclaration['custody'] },
      { clientSideSigningOnly: false },
      { requiresRelayedPrivateKey: true },
    ];
    for (const c of cases) {
      const res = verifyProviderCapabilities(validDeclaration(c), { approvedAssets: APPROVED_TESTNET_STABLECOINS });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reasons).toContain('CUSTODY_VIOLATION');
      expect(() =>
        assertProviderCapabilities(validDeclaration(c), { approvedAssets: APPROVED_TESTNET_STABLECOINS }),
      ).toThrow(expect.objectContaining({ code: 'NOT_SUPPORTED' }));
    }
  });

  it('gates paused and unqualified providers fail-closed unless explicitly inspected as dormant', () => {
    for (const [status, expectedReason] of [
      ['paused', 'PROVIDER_PAUSED'],
      ['unqualified', 'PROVIDER_UNQUALIFIED'],
      ['mainnet-live' as ProviderCapabilityDeclaration['qualificationStatus'], 'PROVIDER_UNQUALIFIED'],
    ] as const) {
      const res = verifyProviderCapabilities(validDeclaration({ qualificationStatus: status }), {
        approvedAssets: APPROVED_TESTNET_STABLECOINS,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reasons).toContain(expectedReason);
      expect(() =>
        assertProviderCapabilities(validDeclaration({ qualificationStatus: status }), {
          approvedAssets: APPROVED_TESTNET_STABLECOINS,
        }),
      ).toThrow(expect.objectContaining({ code: 'POOL_NOT_ACTIVE' }));
    }

    // Explicit dormant inspection flag permits paused/unqualified inspection while keeping settlementActive: false
    const inspected = verifyProviderCapabilities(validDeclaration({ qualificationStatus: 'paused' }), {
      approvedAssets: APPROVED_TESTNET_STABLECOINS,
      allowPausedOrUnqualified: true,
    });
    expect(inspected.ok).toBe(true);
    expect(inspected.dormant).toBe(true);
    expect(inspected.settlementActive).toBe(false);

    // Unknown status is still rejected even with allowPausedOrUnqualified: true
    const unknown = verifyProviderCapabilities(
      validDeclaration({ qualificationStatus: 'experimental' as ProviderCapabilityDeclaration['qualificationStatus'] }),
      { approvedAssets: APPROVED_TESTNET_STABLECOINS, allowPausedOrUnqualified: true },
    );
    expect(unknown.ok).toBe(false);
  });

  it('enforces ALLOWED_CHAIN_IDS allowlist and rejects mainnets, duplicates, and unsupported chains', () => {
    for (const disallowed of [[1], [8453], [11155111, 1], [11155111, 11155111], []]) {
      const res = verifyProviderCapabilities(validDeclaration({ chainIds: disallowed }), {
        approvedAssets: APPROVED_TESTNET_STABLECOINS,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        if (disallowed.length === 0) expect(res.reasons).toContain('INVALID_DECLARATION');
        else expect(res.reasons).toContain('CHAIN_NOT_ALLOWED');
      }
    }
    expect(() =>
      assertProviderCapabilities(validDeclaration({ chainIds: [1] }), { approvedAssets: APPROVED_TESTNET_STABLECOINS }),
    ).toThrow(expect.objectContaining({ code: 'CHAIN_NOT_ALLOWED' }));
    expect(ALLOWED_CHAIN_IDS).not.toContain(1);
  });

  it('validates stablecoin asset descriptors (address, decimals, symbol, chain match) and independent recovery', () => {
    const badAssets: ApprovedStablecoinAsset[] = [
      { ...SEPOLIA_USDC, address: ZERO_ADDR },
      { ...SEPOLIA_USDC, address: 'not-an-address' as Address },
      { ...SEPOLIA_USDC, decimals: 18 }, // mismatched decimals vs approved 6
      { ...SEPOLIA_USDC, decimals: -1 },
      { ...SEPOLIA_USDC, decimals: 19 },
      { ...SEPOLIA_USDC, symbol: 'FAKE' },
      { ...SEPOLIA_USDC, address: '0x9999999999999999999999999999999999999999' },
    ];
    for (const asset of badAssets) {
      const res = verifyProviderCapabilities(validDeclaration({ assets: [asset] }), {
        approvedAssets: APPROVED_TESTNET_STABLECOINS,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reasons.some((r) => r === 'ASSET_INVALID' || r === 'ASSET_NOT_APPROVED')).toBe(true);
      }
    }

    // Asset declared on chain not in declaration.chainIds
    const missingChain = verifyProviderCapabilities(
      validDeclaration({ chainIds: [11155111], assets: [BASE_SEPOLIA_USDC] }),
      { approvedAssets: APPROVED_TESTNET_STABLECOINS },
    );
    expect(missingChain.ok).toBe(false);
    if (!missingChain.ok) expect(missingChain.reasons).toContain('ASSET_INVALID');

    // Recovery unsupported
    const noRecovery = verifyProviderCapabilities(validDeclaration({ supportsIndependentRecovery: false }), {
      approvedAssets: APPROVED_TESTNET_STABLECOINS,
    });
    expect(noRecovery.ok).toBe(false);
    if (!noRecovery.ok) expect(noRecovery.reasons).toContain('RECOVERY_UNSUPPORTED');

    // Malformed declaration / policy / throwing accessor fails closed
    expect(
      verifyProviderCapabilities(null as unknown as ProviderCapabilityDeclaration, {
        approvedAssets: APPROVED_TESTNET_STABLECOINS,
      }).ok,
    ).toBe(false);
    expect(verifyProviderCapabilities(validDeclaration(), { approvedAssets: [] }).ok).toBe(false);
    expect(verifyProviderCapabilities(validDeclaration({ providerId: 'BAD ID!' }), { approvedAssets: APPROVED_TESTNET_STABLECOINS }).ok).toBe(false);
    const trap = Object.defineProperty(validDeclaration(), 'custody', {
      get() {
        throw new Error('trap');
      },
    });
    expect(verifyProviderCapabilities(trap, { approvedAssets: APPROVED_TESTNET_STABLECOINS }).ok).toBe(false);
  });
});

describe('provider-boundary: explicit consent and fee bound guard', () => {
  it('accepts matching unexpired consent within fee bounds and optional signature verifier', () => {
    const quote = validQuote();
    const consent = validConsent({ signature: ('0x' + 'cc'.repeat(65)) as Hex });
    let seenConsent: Readonly<ExplicitProviderConsent> | undefined;
    const verified = verifyProviderConsent(quote, consent, {
      nowSeconds: 1_800_000_000,
      maxAllowedFeeBps: 300,
      verifySignature(c) {
        seenConsent = c;
        return Object.isFrozen(c) && c.quoteDigest === QUOTE_DIGEST;
      },
    });
    expect(verified).toEqual({
      ok: true,
      dormant: true,
      settlementActive: false,
      providerId: quote.providerId,
      chainId: quote.chainId,
      asset: quote.asset,
      grossAmount: quote.grossAmount,
      feeAmount: quote.feeAmount,
      netAmount: quote.netAmount,
      maxFeeBps: quote.maxFeeBps,
      expiresAt: quote.expiresAt,
      quoteDigest: quote.quoteDigest,
    });
    expect(Object.isFrozen(verified)).toBe(true);
    expect(seenConsent?.signature).toBe(consent.signature);
  });

  it('fails closed on missing acknowledgement, expired quotes, mismatched fields, accounting violations, and excessive fees', () => {
    const opts = { nowSeconds: 1_800_000_000, maxAllowedFeeBps: 300 };

    // Missing / false acknowledgement
    expect(() =>
      verifyProviderConsent(validQuote(), { ...validConsent(), acknowledged: false as unknown as true }, opts),
    ).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));

    // Expired (nowSeconds === expiresAt and nowSeconds > expiresAt)
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent(), { ...opts, nowSeconds: 1_800_000_600 }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent(), { ...opts, nowSeconds: 1_800_000_601 }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

    // Disallowed chain (mainnet)
    expect(() =>
      verifyProviderConsent(validQuote({ chainId: 1 }), validConsent({ chainId: 1 }), opts),
    ).toThrow(expect.objectContaining({ code: 'CHAIN_NOT_ALLOWED' }));

    // Field mismatches between quote and consent
    const mismatches: Partial<ExplicitProviderConsent>[] = [
      { providerId: 'other-provider' },
      { chainId: 11155111 },
      { asset: SEPOLIA_USDC.address },
      { grossAmount: 10_000_001n },
      { feeAmount: 50_001n },
      { netAmount: 9_949_999n },
      { maxFeeBps: 101 },
      { expiresAt: 1_800_000_601 },
      { quoteDigest: ('0x' + 'dd'.repeat(32)) as Hex },
    ];
    for (const patch of mismatches) {
      expect(() => verifyProviderConsent(validQuote(), validConsent(patch), opts)).toThrow(
        expect.objectContaining({ code: 'ACK_REQUIRED' }),
      );
    }

    // Conservation mismatch (assertAccounting)
    expect(() =>
      verifyProviderConsent(
        validQuote({ netAmount: 9_950_001n }),
        validConsent({ netAmount: 9_950_001n }),
        opts,
      ),
    ).toThrow(expect.objectContaining({ code: 'ACCOUNTING_MISMATCH' }));

    // Excessive fee: feeAmount > feeFloor(grossAmount, maxFeeBps)
    const maxAt100Bps = feeFloor(10_000_000n, 100);
    expect(maxAt100Bps).toBe(100_000n);
    expect(() =>
      verifyProviderConsent(
        validQuote({ feeAmount: maxAt100Bps + 1n, netAmount: 10_000_000n - (maxAt100Bps + 1n) }),
        validConsent({ feeAmount: maxAt100Bps + 1n, netAmount: 10_000_000n - (maxAt100Bps + 1n) }),
        opts,
      ),
    ).toThrow(expect.objectContaining({ code: 'FEE_TOO_HIGH' }));

    // Excessive maxFeeBps above caller policy limit
    expect(() =>
      verifyProviderConsent(validQuote({ maxFeeBps: 301 }), validConsent({ maxFeeBps: 301 }), opts),
    ).toThrow(expect.objectContaining({ code: 'FEE_TOO_HIGH' }));

    // Zero net or zero gross refused
    expect(() =>
      verifyProviderConsent(
        validQuote({ grossAmount: 0n, feeAmount: 0n, netAmount: 0n }),
        validConsent({ grossAmount: 0n, feeAmount: 0n, netAmount: 0n }),
        opts,
      ),
    ).toThrow(expect.objectContaining({ code: 'ACCOUNTING_MISMATCH' }));

    // Signature verifier failures (missing signature, false, non-boolean, throw)
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent(), { ...opts, verifySignature: () => true }),
    ).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent({ signature: '0xdead' }), { ...opts, verifySignature: () => false }),
    ).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent({ signature: '0xdead' }), {
        ...opts,
        verifySignature: (() => 'yes') as unknown as () => boolean,
      }),
    ).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent({ signature: '0xdead' }), {
        ...opts,
        verifySignature: () => {
          throw new Error('sensitive signer failure');
        },
      }),
    ).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));
  });

  it('rejects getter traps and extra fields on consent records', () => {
    const opts = { nowSeconds: 1_800_000_000, maxAllowedFeeBps: 300 };
    const trapped = Object.defineProperty(validConsent(), 'acknowledged', {
      get() {
        return true;
      },
    });
    expect(() => verifyProviderConsent(validQuote(), trapped, opts)).toThrow(
      expect.objectContaining({ code: 'ACK_REQUIRED' }),
    );
    expect(() =>
      verifyProviderConsent(validQuote(), { ...validConsent(), extra: 'x' } as unknown as ExplicitProviderConsent, opts),
    ).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));
  });
});

describe('provider-boundary: interrupted settlement reconciliation state machine', () => {
  it('covers all nine phases deterministically on happy path and interrupted-recovery paths', () => {
    expect(SETTLEMENT_PHASES).toEqual([
      'deposit-prepared',
      'deposit-submitted',
      'deposit-uncertain',
      'deposit-confirmed',
      'withdrawal-prepared',
      'withdrawal-submitted',
      'withdrawal-uncertain',
      'withdrawal-confirmed',
      'reconciled',
    ]);

    // Happy path
    let s = createSettlementState('attempt-001');
    expect(s.phase).toBe('deposit-prepared');
    expect(s.autoResubmitAllowed).toBe(false);
    expect(s.settled).toBe(false);
    expect(canAttemptSubmission(s)).toBe(true);

    s = reduceSettlementState(s, { type: 'DEPOSIT_SUBMITTED', txHash: DEPOSIT_TX });
    expect(s.phase).toBe('deposit-submitted');
    expect(canAttemptSubmission(s)).toBe(false);

    s = reduceSettlementState(s, { type: 'DEPOSIT_CONFIRMED', txHash: DEPOSIT_TX, verifiedOnChain: true });
    expect(s.phase).toBe('deposit-confirmed');
    expect(s.settled).toBe(false);

    s = reduceSettlementState(s, { type: 'WITHDRAWAL_PREPARED' });
    expect(s.phase).toBe('withdrawal-prepared');
    expect(canAttemptSubmission(s)).toBe(true);

    s = reduceSettlementState(s, { type: 'WITHDRAWAL_SUBMITTED', txHash: WITHDRAW_TX });
    expect(s.phase).toBe('withdrawal-submitted');
    expect(canAttemptSubmission(s)).toBe(false);

    s = reduceSettlementState(s, { type: 'WITHDRAWAL_CONFIRMED', txHash: WITHDRAW_TX, verifiedOnChain: true });
    expect(s.phase).toBe('withdrawal-confirmed');
    expect(s.settled).toBe(false);

    s = reduceSettlementState(s, { type: 'MARK_RECONCILED', journalSynced: true });
    expect(s.phase).toBe('reconciled');
    expect(s.settled).toBe(true);
    expect(s.requiresReconciliation).toBe(false);
    expect(s.stepCount).toBe(6);
    expect(canAttemptSubmission(s)).toBe(false);

    // Terminal state rejects any further transition
    expect(() => reduceSettlementState(s, { type: 'WITHDRAWAL_PREPARED' })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
  });

  it('NEVER auto-resubmits an uncertain transaction and NEVER marks unverified submissions as settled', () => {
    // Deposit interrupted before hash returned
    let d = createSettlementState('attempt-uncertain-deposit');
    d = reduceSettlementState(d, { type: 'DEPOSIT_OUTCOME_UNCERTAIN' });
    expect(d.phase).toBe('deposit-uncertain');
    expect(d.requiresReconciliation).toBe(true);
    expect(d.settled).toBe(false);
    expect(d.autoResubmitAllowed).toBe(false);
    expect(canAttemptSubmission(d)).toBe(false);

    // Resubmission from deposit-uncertain is strictly forbidden!
    expect(() => reduceSettlementState(d, { type: 'DEPOSIT_SUBMITTED', txHash: DEPOSIT_TX })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
    // Marking reconciled from deposit-uncertain is strictly forbidden!
    expect(() => reduceSettlementState(d, { type: 'MARK_RECONCILED', journalSynced: true })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
    // Unverified confirmation is forbidden!
    expect(() =>
      reduceSettlementState(d, {
        type: 'DEPOSIT_CONFIRMED',
        txHash: DEPOSIT_TX,
        verifiedOnChain: false as unknown as true,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

    // Reconciled via verified on-chain confirmation
    d = reduceSettlementState(d, { type: 'DEPOSIT_CONFIRMED', txHash: DEPOSIT_TX, verifiedOnChain: true });
    expect(d.phase).toBe('deposit-confirmed');
    expect(d.depositTxHash).toBe(DEPOSIT_TX);

    // Deposit submitted -> uncertain preserves txHash and refuses conflicting hash
    let d2 = createSettlementState('attempt-sub-uncertain');
    d2 = reduceSettlementState(d2, { type: 'DEPOSIT_SUBMITTED', txHash: DEPOSIT_TX });
    expect(() => reduceSettlementState(d2, { type: 'DEPOSIT_OUTCOME_UNCERTAIN', txHash: DEPOSIT_TX_2 })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
    d2 = reduceSettlementState(d2, { type: 'DEPOSIT_OUTCOME_UNCERTAIN', txHash: DEPOSIT_TX });
    expect(d2.phase).toBe('deposit-uncertain');
    expect(() =>
      reduceSettlementState(d2, { type: 'DEPOSIT_CONFIRMED', txHash: DEPOSIT_TX_2, verifiedOnChain: true }),
    ).toThrow(expect.objectContaining({ code: 'NOTE_STATE' }));

    // Withdrawal uncertain refuses resubmission and refuses settling without verified confirmation
    let w = reduceSettlementState(d, { type: 'WITHDRAWAL_PREPARED' });
    w = reduceSettlementState(w, { type: 'WITHDRAWAL_SUBMITTED', txHash: WITHDRAW_TX });
    // Cannot skip confirmation to reconcile
    expect(() => reduceSettlementState(w, { type: 'MARK_RECONCILED', journalSynced: true })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
    w = reduceSettlementState(w, { type: 'WITHDRAWAL_OUTCOME_UNCERTAIN' });
    expect(w.phase).toBe('withdrawal-uncertain');
    expect(w.requiresReconciliation).toBe(true);
    expect(canAttemptSubmission(w)).toBe(false);
    expect(() => reduceSettlementState(w, { type: 'WITHDRAWAL_SUBMITTED', txHash: WITHDRAW_TX_2 })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
    expect(() => reduceSettlementState(w, { type: 'MARK_RECONCILED', journalSynced: true })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
    // Cannot confirm withdrawal with conflicting hash or same hash as deposit
    expect(() =>
      reduceSettlementState(w, { type: 'WITHDRAWAL_CONFIRMED', txHash: WITHDRAW_TX_2, verifiedOnChain: true }),
    ).toThrow(expect.objectContaining({ code: 'NOTE_STATE' }));

    w = reduceSettlementState(w, { type: 'WITHDRAWAL_CONFIRMED', txHash: WITHDRAW_TX, verifiedOnChain: true });
    expect(w.phase).toBe('withdrawal-confirmed');
    expect(w.settled).toBe(false);
    expect(() =>
      reduceSettlementState(w, { type: 'MARK_RECONCILED', journalSynced: false as unknown as true }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    w = reduceSettlementState(w, { type: 'MARK_RECONCILED', journalSynced: true });
    expect(w.phase).toBe('reconciled');
    expect(w.settled).toBe(true);
  });

  it('rejects withdrawal reusing deposit tx hash, malformed attempt ids, and forged states', () => {
    expect(() => createSettlementState('')).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => createSettlementState('bad\nid')).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

    let s = createSettlementState('attempt-dup-hash');
    s = reduceSettlementState(s, { type: 'DEPOSIT_SUBMITTED', txHash: DEPOSIT_TX });
    s = reduceSettlementState(s, { type: 'DEPOSIT_CONFIRMED', txHash: DEPOSIT_TX, verifiedOnChain: true });
    s = reduceSettlementState(s, { type: 'WITHDRAWAL_PREPARED' });
    expect(() => reduceSettlementState(s, { type: 'WITHDRAWAL_SUBMITTED', txHash: DEPOSIT_TX })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );

    // Forged state with settled=true in deposit-submitted is rejected
    const forged = { ...s, settled: true };
    expect(() =>
      reduceSettlementState(forged, { type: 'WITHDRAWAL_SUBMITTED', txHash: WITHDRAW_TX }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

    // Unknown event rejected
    expect(() =>
      reduceSettlementState(s, { type: 'BOGUS' } as unknown as SettlementReconciliationEvent),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('provider-boundary: privacy-preserving error redactor', () => {
  const SECRET_URL = 'https://user:supersecret@rpc.provider.invalid/v2/api-key-987654321?token=abcdef';
  const SECRET_ADDR = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const SECRET_HASH = '0x' + 'ef'.repeat(32);
  const SECRET_AMOUNT = '1234567890000000000 wei';
  const SECRET_NOTE = 'note=preimage-super-secret-value nullifier=0x' + '99'.repeat(32);

  it('maps arbitrary provider/RPC errors into safe static diagnostic codes with zero secret leakage', () => {
    const cases: Array<[unknown, string, boolean]> = [
      [new Error(`Request to ${SECRET_URL} timed out for ${SECRET_ADDR} tx ${SECRET_HASH} (${SECRET_AMOUNT}) ${SECRET_NOTE}`), 'PROVIDER_TIMEOUT', true],
      [Object.assign(new Error(`fetch failed at ${SECRET_URL}`), { code: 'ECONNREFUSED' }), 'PROVIDER_NETWORK_ERROR', true],
      [{ status: 429, message: `rate limit exceeded for ${SECRET_ADDR}` }, 'PROVIDER_RATE_LIMITED', true],
      [{ status: 503, message: `service offline at ${SECRET_URL}` }, 'PROVIDER_UNAVAILABLE', true],
      [{ status: 403, message: `rejected for ${SECRET_ADDR}` }, 'PROVIDER_REJECTED', false],
      [new Error(`malformed JSON response containing ${SECRET_HASH}`), 'PROVIDER_INVALID_RESPONSE', false],
      [new ExternalPoolError('CHAIN_NOT_ALLOWED', `chain 1 ${SECRET_ADDR}`), 'CHAIN_NOT_ALLOWED', false],
      [new ExternalPoolError('ACK_REQUIRED', `missing ack ${SECRET_NOTE}`), 'CONSENT_REQUIRED', false],
      [new ExternalPoolError('FEE_TOO_HIGH', `fee ${SECRET_AMOUNT}`), 'FEE_OUT_OF_BOUNDS', false],
      [new ExternalPoolError('ACCOUNTING_MISMATCH', `amount ${SECRET_AMOUNT}`), 'ACCOUNTING_ERROR', false],
      [new ExternalPoolError('NOTE_STATE', `state conflict ${SECRET_HASH}`), 'STATE_CONFLICT', false],
      [new ExternalPoolError('VAULT_LOCKED', `vault locked ${SECRET_NOTE}`), 'VAULT_ERROR', false],
      [new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN'), 'STATE_CONFLICT', false],
      [new VaultRestoreError('RESTORE_VALIDATION_FAILED'), 'VAULT_ERROR', false],
      [new Error(`unclassified error ${SECRET_URL} ${SECRET_ADDR} ${SECRET_HASH} ${SECRET_AMOUNT} ${SECRET_NOTE}`), 'UNKNOWN_PROVIDER_ERROR', false],
      [null, 'UNKNOWN_PROVIDER_ERROR', false],
      ['raw string ' + SECRET_URL, 'UNKNOWN_PROVIDER_ERROR', false],
    ];

    for (const [input, expectedCode, expectedRetryable] of cases) {
      const redacted = redactProviderError(input);
      expect(redacted.code).toBe(expectedCode);
      expect(redacted.retryable).toBe(expectedRetryable);
      expect(Object.isFrozen(redacted)).toBe(true);
      const serialized = JSON.stringify(redacted);
      expect(serialized).not.toContain('rpc.provider.invalid');
      expect(serialized).not.toContain('supersecret');
      expect(serialized).not.toContain('api-key-987654321');
      expect(serialized).not.toContain(SECRET_ADDR.slice(2, 12));
      expect(serialized).not.toContain(SECRET_HASH.slice(2, 16));
      expect(serialized).not.toContain('1234567890');
      expect(serialized).not.toContain('preimage-super-secret');
    }
  });

  it('handles hostile throwing getters and proxies without throwing or leaking', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error(SECRET_URL + SECRET_ADDR);
        },
      },
    );
    const redacted = redactProviderError(hostile);
    expect(redacted.code).toBe('UNKNOWN_PROVIDER_ERROR');
    expect(redacted.retryable).toBe(false);
    expect(JSON.stringify(redacted)).not.toContain('provider.invalid');
  });

  it('redactSensitiveText strips URLs, hex addresses/hashes, secrets, and amounts', () => {
    const raw = `POST ${SECRET_URL} failed for ${SECRET_ADDR} tx ${SECRET_HASH} amount=${SECRET_AMOUNT} ${SECRET_NOTE}\x00\n`;
    const clean = redactSensitiveText(raw);
    expect(clean).not.toContain('https://');
    expect(clean).not.toContain('supersecret');
    expect(clean).not.toContain('0x036CbD');
    expect(clean).not.toContain('efefef');
    expect(clean).not.toContain('1234567890');
    expect(clean).not.toContain('preimage-super-secret');
    expect(clean).not.toContain('\x00');
    expect(clean.length).toBeLessThanOrEqual(160);
    expect(redactSensitiveText(null as unknown as string)).toBe('');
  });

  it('covers remaining defensive branches across capability assertions, consent validation, state transitions, and redaction', () => {
    // assertProviderCapabilities error mappings (asset/recovery -> NOT_SUPPORTED, invalid -> INVALID_INPUT)
    expect(() =>
      assertProviderCapabilities(validDeclaration({ supportsIndependentRecovery: false }), {
        approvedAssets: APPROVED_TESTNET_STABLECOINS,
      }),
    ).toThrow(expect.objectContaining({ code: 'NOT_SUPPORTED' }));
    expect(() =>
      assertProviderCapabilities(validDeclaration({ assets: [] }), {
        approvedAssets: APPROVED_TESTNET_STABLECOINS,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(
      verifyProviderCapabilities(validDeclaration(), {
        approvedAssets: [{ ...SEPOLIA_USDC, address: ZERO_ADDR }],
      }).ok,
    ).toBe(false);

    // Consent guard invalid options, malformed quote fields, and malformed signature hex
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent(), { nowSeconds: -1, maxAllowedFeeBps: 300 }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      verifyProviderConsent(null as unknown as ProviderQuoteTerms, validConsent(), {
        nowSeconds: 1_800_000_000,
        maxAllowedFeeBps: 300,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      verifyProviderConsent(validQuote({ providerId: 'BAD ID' }), validConsent({ providerId: 'BAD ID' }), {
        nowSeconds: 1_800_000_000,
        maxAllowedFeeBps: 300,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      verifyProviderConsent(validQuote({ asset: ZERO_ADDR }), validConsent({ asset: ZERO_ADDR }), {
        nowSeconds: 1_800_000_000,
        maxAllowedFeeBps: 300,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent({ asset: ZERO_ADDR }), {
        nowSeconds: 1_800_000_000,
        maxAllowedFeeBps: 300,
      }),
    ).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));
    expect(() =>
      verifyProviderConsent(
        validQuote({ quoteDigest: '0x1234' }),
        validConsent({ quoteDigest: '0x1234' }),
        { nowSeconds: 1_800_000_000, maxAllowedFeeBps: 300 },
      ),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      verifyProviderConsent(validQuote({ expiresAt: 0 }), validConsent({ expiresAt: 0 }), {
        nowSeconds: 1_800_000_000,
        maxAllowedFeeBps: 300,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      verifyProviderConsent(validQuote({ maxFeeBps: -1 }), validConsent({ maxFeeBps: -1 }), {
        nowSeconds: 1_800_000_000,
        maxAllowedFeeBps: 300,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      verifyProviderConsent(validQuote(), validConsent({ signature: 'not-hex' as Hex }), {
        nowSeconds: 1_800_000_000,
        maxAllowedFeeBps: 300,
      }),
    ).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));

    // State machine additional invalid transitions & malformed inputs
    const prep = createSettlementState('attempt-edge');
    expect(() =>
      reduceSettlementState(prep, { type: 'DEPOSIT_SUBMITTED', txHash: '0x1234' }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      reduceSettlementState(null as unknown as typeof prep, { type: 'WITHDRAWAL_PREPARED' }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      reduceSettlementState(prep, null as unknown as SettlementReconciliationEvent),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      reduceSettlementState(prep, { type: 'DEPOSIT_CONFIRMED', txHash: DEPOSIT_TX, verifiedOnChain: true }),
    ).toThrow(expect.objectContaining({ code: 'NOTE_STATE' }));
    const depConf = reduceSettlementState(
      reduceSettlementState(prep, { type: 'DEPOSIT_SUBMITTED', txHash: DEPOSIT_TX }),
      { type: 'DEPOSIT_CONFIRMED', txHash: DEPOSIT_TX, verifiedOnChain: true },
    );
    expect(() => reduceSettlementState(depConf, { type: 'DEPOSIT_OUTCOME_UNCERTAIN' })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
    expect(() => reduceSettlementState(depConf, { type: 'WITHDRAWAL_OUTCOME_UNCERTAIN' })).toThrow(
      expect.objectContaining({ code: 'NOTE_STATE' }),
    );
    const wPrep = reduceSettlementState(depConf, { type: 'WITHDRAWAL_PREPARED' });
    expect(() =>
      reduceSettlementState(wPrep, { type: 'WITHDRAWAL_OUTCOME_UNCERTAIN', txHash: DEPOSIT_TX }),
    ).toThrow(expect.objectContaining({ code: 'NOTE_STATE' }));
    expect(() =>
      reduceSettlementState(wPrep, { type: 'WITHDRAWAL_CONFIRMED', txHash: WITHDRAW_TX, verifiedOnChain: false as unknown as true }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      reduceSettlementState(wPrep, { type: 'WITHDRAWAL_CONFIRMED', txHash: WITHDRAW_TX, verifiedOnChain: true }),
    ).toThrow(expect.objectContaining({ code: 'NOTE_STATE' }));
    const wSub = reduceSettlementState(wPrep, { type: 'WITHDRAWAL_SUBMITTED', txHash: WITHDRAW_TX });
    expect(() =>
      reduceSettlementState(wSub, { type: 'WITHDRAWAL_OUTCOME_UNCERTAIN', txHash: WITHDRAW_TX_2 }),
    ).toThrow(expect.objectContaining({ code: 'NOTE_STATE' }));
    const wUnc = reduceSettlementState(wPrep, { type: 'WITHDRAWAL_OUTCOME_UNCERTAIN' });
    expect(() =>
      reduceSettlementState(wUnc, { type: 'WITHDRAWAL_CONFIRMED', txHash: DEPOSIT_TX, verifiedOnChain: true }),
    ).toThrow(expect.objectContaining({ code: 'NOTE_STATE' }));

    // Additional error redactor mappings
    expect(redactProviderError(new ExternalPoolError('POOL_NOT_ACTIVE', 'paused')).code).toBe('PROVIDER_UNAVAILABLE');
    expect(redactProviderError(new ExternalPoolError('RELAYER_SCHEMA_DRIFT', 'drift')).code).toBe('PROVIDER_INVALID_RESPONSE');
    expect(redactProviderError(new ExternalPoolError('RELAYER_REJECTED', 'rej')).code).toBe('PROVIDER_REJECTED');
    expect(redactProviderError(new ExternalPoolError('INVALID_INPUT', 'bad')).code).toBe('UNKNOWN_PROVIDER_ERROR');
    expect(redactProviderError({ status: 408 }).code).toBe('PROVIDER_TIMEOUT');
    expect(redactProviderError({ code: '-32005' }).code).toBe('PROVIDER_RATE_LIMITED');
    expect(redactProviderError(new Error('endpoint offline right now')).code).toBe('PROVIDER_UNAVAILABLE');
    expect(redactProviderError(new Error('execution reverted')).code).toBe('PROVIDER_REJECTED');
  });
});
