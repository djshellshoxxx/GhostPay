import { matchesAddress } from './address.js';
import { digestBody } from './digest.js';
import type { ReceiptIssue } from './errors.js';
import { parseReceipt } from './parse.js';
import type { Receipt } from './types.js';
import { isAddress, isAmountBase, isAssetSymbol, isDecimals, isRedactedAddress } from './validate.js';

/** Facts a chain lookup can return about a transaction. All optional: adapters report what they know. */
export interface ChainFacts {
  readonly confirmed: boolean;
  readonly amountBase?: string;
  readonly assetSymbol?: string;
  readonly sender?: string;
  readonly recipient?: string;
  /** Number of confirmations reported by the adapter (non-negative safe integer). */
  readonly confirmations?: number;
  /** Block hash containing the transaction (string). */
  readonly blockHash?: string;
  /** Token decimals reported by the chain (integer 0..36). */
  readonly assetDecimals?: number;
  /**
   * Token contract address reported by the chain (string).
   * Note: `AssetInfo` in `Receipt` stays strictly `{ symbol, decimals }` because `parse.ts` and
   * `disclose.ts` reject extra asset keys, so `assetContract` is snapshotted and type-validated
   * here without being compared against `r.asset`.
   */
  readonly assetContract?: string;
}

export type ChainLookupResult =
  | { readonly status: 'found'; readonly facts: ChainFacts }
  | { readonly status: 'not_found' }
  | { readonly status: 'unavailable' };

/**
 * Injected chain lookup. The receipts package performs NO network access itself.
 * @security Implementations must not send the receipt (memo, digest) anywhere; only
 * chain + txHash are needed. A lookup reveals to the RPC provider that you are checking that tx.
 */
export interface ChainVerifier {
  lookup(query: { readonly chain: string; readonly txHash: string }): Promise<ChainLookupResult>;
}

export type ChainStatus =
  | 'not_checked' // no verifier injected
  | 'not_checkable' // receipt lacks chain or txHash
  | 'confirmed'
  | 'tx_exists_only' // tx found+confirmed but no revealed field could be compared
  | 'unconfirmed'
  | 'mismatch'
  | 'not_found'
  | 'unavailable';

export type Verdict = 'invalid' | 'self_consistent_unverified' | 'chain_confirmed' | 'chain_problem';

export interface VerificationReport {
  readonly verdict: Verdict;
  /** Shape/digest/time problems; empty when self-consistent. */
  readonly issues: readonly ReceiptIssue[];
  readonly selfConsistent: boolean;
  readonly chain: {
    readonly status: ChainStatus;
    readonly mismatches: readonly string[];
    readonly matched: readonly string[];
  };
  /** Honest limits to show next to the verdict. */
  readonly caveats: readonly string[];
}

export interface VerifyOptions {
  readonly verifier?: ChainVerifier;
  /** Injected "now" (epoch ms). If given, receipts dated more than `maxSkewMs` ahead are flagged. */
  readonly nowMs?: number;
  readonly maxSkewMs?: number;
  /**
   * Optional timeout (ms) for `verifier.lookup(...)`. Positive finite numbers <= 2^31 - 1 race
   * the lookup and return `unavailable` on expiry (clearing the timer and ignoring late rejections).
   * Non-positive, NaN, non-finite, or oversized values are ignored (no timeout).
   */
  readonly lookupTimeoutMs?: number;
  /**
   * Optional minimum required confirmation count (non-negative safe integer). When set,
   * `confirmed: true` requires `facts.confirmations >= minConfirmations`; missing or lower counts
   * yield `unconfirmed` (fail-safe). Invalid values fail closed to `unavailable`.
   */
  readonly minConfirmations?: number;
}

const DEFAULT_SKEW_MS = 5 * 60 * 1000;
const MAX_TIMEOUT_MS = 2_147_483_647;

type OptionSnapshot<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeTimeoutMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_TIMEOUT_MS
    ? value
    : undefined;
}

function snapshotLookupTimeoutMs(options: VerifyOptions): OptionSnapshot<number | undefined> {
  try {
    return { ok: true, value: normalizeTimeoutMs(options.lookupTimeoutMs) };
  } catch {
    return { ok: false };
  }
}

function snapshotMinConfirmations(options: VerifyOptions): OptionSnapshot<number | undefined> {
  try {
    const raw: unknown = options.minConfirmations;
    if (raw === undefined) return { ok: true, value: undefined };
    if (!isNonNegativeSafeInt(raw)) return { ok: false };
    return { ok: true, value: raw };
  } catch {
    return { ok: false };
  }
}

function snapshotVerifier(options: VerifyOptions): ChainVerifier | undefined {
  try {
    const verifier = options.verifier;
    if (verifier === undefined) return undefined;
    const lookup: unknown = Reflect.get(verifier, 'lookup');
    if (typeof lookup === 'function') return { lookup: (lookup as ChainVerifier['lookup']).bind(verifier) };
  } catch {
    // A throwing provider or method accessor is unavailable evidence, not an absent verifier.
  }
  return { lookup: () => Promise.resolve({ status: 'unavailable' }) };
}

async function lookupWithTimeout(
  verifier: ChainVerifier,
  query: { readonly chain: string; readonly txHash: string },
  timeoutMs: number | undefined,
): Promise<ChainLookupResult> {
  if (timeoutMs === undefined) return verifier.lookup(query);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lookupPromise: Promise<ChainLookupResult>;
  try {
    lookupPromise = Promise.resolve(verifier.lookup(query));
  } catch {
    return { status: 'unavailable' };
  }
  // Prevent unhandledRejection if lookup rejects after timeout has already won the race.
  lookupPromise.catch(() => undefined);
  const timeoutPromise = new Promise<ChainLookupResult>((resolve) => {
    timer = setTimeout(() => { resolve({ status: 'unavailable' }); }, timeoutMs);
  });
  try {
    return await Promise.race([lookupPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Verify a received receipt.
 * Self-consistency (strict shape, digest recomputation, sane date) proves only that the
 * text was not accidentally altered; it proves NOTHING about whether a payment happened,
 * because there is no signature. Corroboration needs an injected ChainVerifier and a
 * receipt revealing both chain and txHash.
 * @security Untrusted input. Verifier failures/throws degrade to `unavailable`, never to success.
 */
export async function verifyReceipt(input: unknown, opts: VerifyOptions = {}): Promise<VerificationReport> {
  const caveats = ['digest_not_signature'];
  const parsed = parseReceipt(input);
  if (!parsed.ok) {
    return {
      verdict: 'invalid',
      issues: parsed.issues,
      selfConsistent: false,
      chain: { status: 'not_checked', mismatches: [], matched: [] },
      caveats,
    };
  }
  // Keep the digest, date checks and asynchronous lookup on one receipt snapshot.
  const { digest: originalDigest, redacted, ...fields } = parsed.receipt;
  const r: Receipt = {
    ...fields,
    // Preserve an explicit undefined property for the existing canonical JSON rejection.
    ...(fields.asset === undefined ? {} : { asset: { ...fields.asset } }),
    redacted: [...redacted],
    digest: { ...originalDigest },
  };
  const issues: ReceiptIssue[] = [];
  // Hashing yields before time and provider checks. Retain this operation's initial policy and capability.
  const optsValid = typeof opts === 'object' && opts !== null && !Array.isArray(opts);
  let nowMs: number | undefined;
  let maxSkewMs: number | undefined;
  if (!optsValid) {
    issues.push({ code: 'INVALID_FIELD', path: 'options', message: 'verification options must be an object' });
  } else {
    try {
      const rawNow: unknown = opts.nowMs;
      if (rawNow !== undefined && (typeof rawNow !== 'number' || !Number.isFinite(rawNow))) {
        issues.push({ code: 'INVALID_FIELD', path: 'nowMs', message: 'nowMs must be a finite number' });
      } else {
        nowMs = rawNow;
      }
      const rawSkew: unknown = opts.maxSkewMs;
      if (rawSkew !== undefined && (typeof rawSkew !== 'number' || !Number.isFinite(rawSkew) || rawSkew < 0)) {
        issues.push({ code: 'INVALID_FIELD', path: 'maxSkewMs', message: 'maxSkewMs must be a non-negative finite number' });
      } else {
        maxSkewMs = rawSkew;
      }
    } catch {
      issues.push({ code: 'INVALID_FIELD', path: 'options', message: 'verification options could not be read' });
    }
  }
  const verifier = optsValid ? snapshotVerifier(opts) : undefined;
  const timeoutSnap: OptionSnapshot<number | undefined> = optsValid ? snapshotLookupTimeoutMs(opts) : { ok: false };
  const minConfSnap: OptionSnapshot<number | undefined> = optsValid ? snapshotMinConfirmations(opts) : { ok: false };
  const { digest, ...body } = r;
  if ((await digestBody(body)) !== digest.hex) {
    issues.push({ code: 'INVALID_FIELD', path: 'digest', message: 'digest does not match content' });
  }
  if (nowMs !== undefined && r.createdAt !== undefined) {
    const t = Date.parse(r.createdAt.length === 10 ? r.createdAt + 'T00:00:00.000Z' : r.createdAt);
    if (t > nowMs + (maxSkewMs ?? DEFAULT_SKEW_MS)) {
      issues.push({ code: 'INVALID_FIELD', path: 'createdAt', message: 'receipt is dated in the future' });
    }
  }
  if (issues.length > 0) {
    return {
      verdict: 'invalid',
      issues,
      selfConsistent: false,
      chain: { status: 'not_checked', mismatches: [], matched: [] },
      caveats,
    };
  }

  const chain = await checkChain(r, verifier, timeoutSnap, minConfSnap);
  let verdict: Verdict = 'self_consistent_unverified';
  if (chain.status === 'confirmed') verdict = 'chain_confirmed';
  else if (['mismatch', 'not_found', 'unconfirmed'].includes(chain.status)) verdict = 'chain_problem';
  if (chain.status === 'unavailable') caveats.push('chain_unavailable');
  if (chain.status === 'not_checkable') caveats.push('not_chain_checkable');
  if (chain.status === 'not_checked') caveats.push('chain_not_checked');
  if (chain.status === 'tx_exists_only') caveats.push('tx_exists_but_unmatched');
  return { verdict, issues: [], selfConsistent: true, chain, caveats };
}

async function checkChain(
  r: Receipt,
  verifier: ChainVerifier | undefined,
  timeoutSnap: OptionSnapshot<number | undefined>,
  minConfSnap: OptionSnapshot<number | undefined>,
): Promise<VerificationReport['chain']> {
  const none = (status: ChainStatus): VerificationReport['chain'] => ({
    status,
    mismatches: [],
    matched: [],
  });
  if (verifier === undefined) return none('not_checked');
  if (r.chain === undefined || r.txHash === undefined) return none('not_checkable');
  if (!timeoutSnap.ok || !minConfSnap.ok) return none('unavailable');
  const minConfirmations = minConfSnap.value;
  let res: ChainLookupResult;
  try {
    res = await lookupWithTimeout(verifier, { chain: r.chain, txHash: r.txHash }, timeoutSnap.value);
  } catch {
    return none('unavailable');
  }
  // An injected lookup can resolve a throwing object or proxy; do not let it reject verification.
  try {
    // A runtime adapter may violate the TypeScript result union; never trust a malformed envelope.
    if (typeof res !== 'object' || res === null || Array.isArray(res)) return none('unavailable');
    // RCPT-L2: read each adapter-controlled accessor exactly once; every later check uses the snapshot.
    const envelope = res as { readonly status?: unknown; readonly facts?: unknown };
    const status = envelope.status;
    if (status === 'unavailable') return none('unavailable');
    if (status === 'not_found') return none('not_found');
    if (status !== 'found') return none('unavailable');
    const f = envelope.facts;
    if (typeof f !== 'object' || f === null || Array.isArray(f)) return none('unavailable');
    const facts = f as Partial<Record<keyof ChainFacts, unknown>>;
    const confirmed = facts.confirmed;
    const amountBase = facts.amountBase;
    const assetSymbol = facts.assetSymbol;
    const sender = facts.sender;
    const recipient = facts.recipient;
    const confirmations = facts.confirmations;
    const blockHash = facts.blockHash;
    const assetDecimals = facts.assetDecimals;
    const assetContract = facts.assetContract;
    if (typeof confirmed !== 'boolean') return none('unavailable');
    // Malformed optional evidence must not be mistaken for a valid match or throw during address comparisons.
    if (
      (amountBase !== undefined && !isAmountBase(amountBase)) ||
      (assetSymbol !== undefined && !isAssetSymbol(assetSymbol)) ||
      (sender !== undefined && !isAddress(sender)) ||
      (recipient !== undefined && !isAddress(recipient)) ||
      (confirmations !== undefined && !isNonNegativeSafeInt(confirmations)) ||
      (blockHash !== undefined && (typeof blockHash !== 'string' || blockHash.trim() === '')) ||
      (assetDecimals !== undefined && !isDecimals(assetDecimals)) ||
      (assetContract !== undefined && typeof assetContract !== 'string')
    ) {
      return none('unavailable');
    }
    const matched: string[] = [];
    const mismatches: string[] = [];
    const cmp = (name: string, ok: boolean | undefined): void => {
      if (ok === undefined) return;
      (ok ? matched : mismatches).push(name);
    };
    cmp('amount', r.amount !== undefined && amountBase !== undefined ? r.amount === amountBase : undefined);
    cmp('asset', r.asset !== undefined && assetSymbol !== undefined ? r.asset.symbol === assetSymbol : undefined);
    cmp(
      'assetDecimals',
      r.asset !== undefined && assetDecimals !== undefined ? r.asset.decimals === assetDecimals : undefined,
    );
    cmp('sender', r.sender !== undefined && sender !== undefined ? matchesAddress(r.sender, sender) : undefined);
    cmp(
      'recipient',
      r.recipient !== undefined && recipient !== undefined ? matchesAddress(r.recipient, recipient) : undefined,
    );
    if (mismatches.length > 0) return { status: 'mismatch', mismatches, matched };
    if (!confirmed) return { status: 'unconfirmed', mismatches, matched };
    if (
      (minConfirmations !== undefined && (confirmations === undefined || confirmations < minConfirmations)) ||
      (minConfirmations === undefined && confirmations === 0)
    ) {
      return { status: 'unconfirmed', mismatches, matched };
    }
    // Asset symbol/decimals and truncated (redacted) addresses alone cannot corroborate a payment's amount or parties.
    const corroboratedPayment = matched.some(
      (field) =>
        field === 'amount' ||
        (field === 'sender' && r.sender !== undefined && !isRedactedAddress(r.sender)) ||
        (field === 'recipient' && r.recipient !== undefined && !isRedactedAddress(r.recipient)),
    );
    return { status: corroboratedPayment ? 'confirmed' : 'tx_exists_only', mismatches, matched };
  } catch {
    return none('unavailable');
  }
}
