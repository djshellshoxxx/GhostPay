import {
  err,
  ok,
  type AddressRisk,
  type DraftFlag,
  type PayAgainOptions,
  type PayContext,
  type PaymentDraft,
  type PaymentRecord,
  type Preset,
  type Result,
} from './types.js';
import {
  isAddressShape,
  isNonNegativeAmount,
  isPositiveAmount,
  isRisk,
  validatePreset,
  validateRecord,
} from './validate.js';

export const DEFAULT_FEE_TOLERANCE_BPS = 500;
export const DEFAULT_STALE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

const RISK_RANK: Record<Exclude<AddressRisk, 'unknown'>, number> = { none: 0, low: 1, medium: 2, high: 3 };

interface Base {
  readonly payeeRef: string;
  readonly chain: string;
  readonly asset: string;
  readonly amount: bigint | null;
  readonly maxAmount: bigint | null;
  readonly privacyProfile: string;
  readonly memo: string;
  readonly prevAddress: string | null;
  readonly prevFee: bigint | null;
  readonly prevRisk: AddressRisk | null;
  readonly ageMs: number | null;
  readonly source: PaymentDraft['source'];
}

interface ContextSnapshot {
  readonly rawCtx: PayContext;
  readonly now: number;
  readonly resolvedAddress: string | null;
  readonly addressRisk: AddressRisk;
  readonly quotedFee: bigint | null;
  readonly validateAddress: PayContext['validateAddress'];
  readonly supported: PayContext['supported'];
  readonly tol: bigint;
  readonly stale: number;
}

function snapshotContext(ctx: PayContext, opts: PayAgainOptions): Result<ContextSnapshot> {
  const bad = (m: string) => err<ContextSnapshot>('invalid-context', m);
  let now: unknown;
  let validateAddress: unknown;
  let supported: unknown;
  let addressRisk: unknown;
  let quotedFee: unknown;
  let resolvedAddress: unknown;
  let rawTol: unknown;
  let rawStale: unknown;
  try {
    if (typeof ctx !== 'object' || ctx === null || Array.isArray(ctx)) return bad('context');
    if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) return bad('options');
    now = ctx.now;
    validateAddress = ctx.validateAddress;
    supported = ctx.supported;
    addressRisk = ctx.addressRisk;
    quotedFee = ctx.quotedFee;
    resolvedAddress = ctx.resolvedAddress;
    rawTol = opts.feeToleranceBps;
    rawStale = opts.staleAfterMs;
  } catch {
    return bad('context');
  }
  if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) return bad('now');
  if (typeof validateAddress !== 'function') return bad('validateAddress');
  if (supported !== undefined && typeof supported !== 'function') return bad('supported');
  if (!isRisk(addressRisk)) return bad('addressRisk');
  if (quotedFee !== null && !isNonNegativeAmount(quotedFee)) return bad('quotedFee');
  if (resolvedAddress !== null && typeof resolvedAddress !== 'string') return bad('resolvedAddress');
  const tol = rawTol === undefined ? DEFAULT_FEE_TOLERANCE_BPS : rawTol;
  if (typeof tol !== 'number' || !Number.isSafeInteger(tol) || tol < 0 || tol > 10_000)
    return bad('feeToleranceBps');
  const stale = rawStale === undefined ? DEFAULT_STALE_AFTER_MS : rawStale;
  if (typeof stale !== 'number' || !Number.isSafeInteger(stale) || stale < 0) return bad('staleAfterMs');
  return ok({
    rawCtx: ctx,
    now,
    resolvedAddress,
    addressRisk,
    quotedFee,
    validateAddress: validateAddress as PayContext['validateAddress'],
    supported: supported as PayContext['supported'],
    tol: BigInt(tol),
    stale,
  });
}

function safeValidateAddress(snap: ContextSnapshot, chain: string, address: string): boolean {
  try {
    return snap.validateAddress.call(snap.rawCtx, chain, address) === true;
  } catch {
    return false;
  }
}

function safeSupported(snap: ContextSnapshot, chain: string, asset: string): boolean {
  if (snap.supported === undefined) return true;
  try {
    return snap.supported.call(snap.rawCtx, chain, asset) === true;
  } catch {
    return false;
  }
}

/** An EVM checksum-casing change is not a change of the 20-byte recipient. */
function addressesMatch(chain: string, previous: string, current: string): boolean {
  if (previous === current) return true;
  const evmHex = /^0x[0-9a-fA-F]{40}$/;
  return (
    chain.startsWith('eip155:') &&
    evmHex.test(previous) &&
    evmHex.test(current) &&
    previous.toLowerCase() === current.toLowerCase()
  );
}

function buildDraft(base: Base, snap: ContextSnapshot): Result<PaymentDraft> {
  if (!safeSupported(snap, base.chain, base.asset))
    return err('chain-mismatch', 'chain or asset not supported');
  const address = snap.resolvedAddress;
  if (address === null) return err('payee-mismatch', 'payee no longer resolves to an address');
  if (!isAddressShape(address) || !safeValidateAddress(snap, base.chain, address)) {
    return err('invalid-address', 'resolved address is not valid for the chain');
  }

  const flags: DraftFlag[] = [];

  if (base.prevAddress !== null && !addressesMatch(base.chain, base.prevAddress, address)) {
    flags.push({
      code: 'address-changed',
      severity: 'block',
      detail: { previous: base.prevAddress, current: address },
    });
  }

  const risk = snap.addressRisk;
  if (risk === 'high') {
    flags.push({ code: 'address-risk-high', severity: 'block' });
  } else if (risk === 'unknown') {
    flags.push({ code: 'address-risk-unknown', severity: 'warn' });
  } else if (
    base.prevRisk !== null &&
    base.prevRisk !== 'unknown' &&
    RISK_RANK[risk] > RISK_RANK[base.prevRisk]
  ) {
    flags.push({
      code: 'address-risk-increased',
      severity: 'warn',
      detail: { previous: base.prevRisk, current: risk },
    });
  }

  const fee = snap.quotedFee;
  if (fee === null) {
    flags.push({ code: 'fee-unavailable', severity: 'warn' });
  } else if (base.prevFee !== null && fee !== base.prevFee) {
    const diff = fee > base.prevFee ? fee - base.prevFee : base.prevFee - fee;
    if (diff * 10_000n > base.prevFee * snap.tol) {
      flags.push({
        code: 'fee-changed',
        severity: fee > base.prevFee ? 'warn' : 'info',
        detail: { previous: base.prevFee.toString(), current: fee.toString() },
      });
    }
  }

  if (base.ageMs !== null && base.ageMs > snap.stale) {
    flags.push({ code: 'record-stale', severity: 'info', detail: { ageMs: String(base.ageMs) } });
  }

  return ok({
    autoSend: false,
    requiresReview: true,
    blocked: flags.some((f) => f.severity === 'block'),
    payeeRef: base.payeeRef,
    address,
    chain: base.chain,
    asset: base.asset,
    amount: base.amount,
    maxAmount: base.maxAmount,
    fee,
    privacyProfile: base.privacyProfile,
    memo: base.memo,
    flags,
    source: base.source,
  });
}

/**
 * One-tap "pay again": derive a prefilled draft from a past payment record.
 *
 * Everything is re-validated against the present: the record's shape, the
 * payee's current address (syntax via the injected validator), chain/asset
 * support, a fresh fee quote and the current address risk. The draft always
 * uses the CURRENT resolved address, never the recorded one.
 *
 * @security Never sends. The returned draft has `autoSend: false` and
 * `requiresReview: true` as literal types. A changed address or high risk
 * yields a `block` flag; fee drift beyond tolerance, rising or unknown risk
 * yield `warn`. All inputs, including the record, are treated as untrusted.
 */
export function derivePayAgain(
  record: PaymentRecord,
  ctx: PayContext,
  opts: PayAgainOptions = {},
): Result<PaymentDraft> {
  const r = validateRecord(record);
  if (!r.ok) return r;
  const c = snapshotContext(ctx, opts);
  if (!c.ok) return c;
  const rec = r.value;
  const age = c.value.now - rec.paidAt;
  if (age < 0) return err('invalid-record', 'record is dated in the future');
  return buildDraft(
    {
      payeeRef: rec.payeeRef,
      chain: rec.chain,
      asset: rec.asset,
      amount: rec.amount,
      maxAmount: null,
      privacyProfile: rec.privacyProfile,
      memo: rec.memo,
      prevAddress: rec.address,
      prevFee: rec.fee,
      prevRisk: rec.addressRisk,
      ageMs: age,
      source: { kind: 'record', id: rec.id },
    },
    c.value,
  );
}

/**
 * Apply a saved preset to produce a draft. `amountInput` is required for
 * `ask` rules (optional pre-entry for `up-to`) and forbidden for `fixed`.
 * @security Same guarantees as {@link derivePayAgain}; never sends.
 */
export function presetToDraft(
  preset: Preset,
  ctx: PayContext,
  amountInput?: bigint,
  opts: PayAgainOptions = {},
): Result<PaymentDraft> {
  const p = validatePreset(preset);
  if (!p.ok) return p;
  const c = snapshotContext(ctx, opts);
  if (!c.ok) return c;
  const rule = p.value.amountRule;
  let amount: bigint | null = null;
  let maxAmount: bigint | null = null;
  if (rule.kind === 'fixed') {
    if (amountInput !== undefined) return err('invalid-amount', 'fixed preset takes no amount');
    amount = rule.amount;
  } else {
    if (amountInput !== undefined) {
      if (!isPositiveAmount(amountInput)) return err('invalid-amount', 'amount must be positive');
      if (rule.kind === 'up-to' && amountInput > rule.max)
        return err('invalid-amount', 'amount exceeds preset cap');
      amount = amountInput;
    }
    if (rule.kind === 'up-to') maxAmount = rule.max;
  }
  return buildDraft(
    {
      payeeRef: p.value.payeeRef,
      chain: p.value.chain,
      asset: p.value.asset,
      amount,
      maxAmount,
      privacyProfile: p.value.privacyProfile,
      memo: p.value.memo,
      prevAddress: null,
      prevFee: null,
      prevRisk: null,
      ageMs: null,
      source: { kind: 'preset', id: p.value.id },
    },
    c.value,
  );
}
