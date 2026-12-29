import { isAddress } from 'viem';
import { ReviewRefusedError, TxReviewError, require_ } from './errors.js';
import type {
  Address,
  DecodeFailureCode,
  DirectSweepIntent,
  Intent,
  MismatchCode,
  ReasonCode,
  ReviewContext,
  ReviewPolicy,
  ReviewResult,
  UnknownIntent,
} from './types.js';

const BPS = 10_000n;
const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO = '0x0000000000000000000000000000000000000000';

/** Fields compared with `expected`, per kind (every one has its own reason code). */
const FIELD_REASON: Readonly<Record<string, MismatchCode>> = {
  chainId: 'CHAIN_MISMATCH',
  method: 'MISMATCH_METHOD',
  router: 'MISMATCH_ROUTER',
  token: 'MISMATCH_TOKEN',
  stealth: 'MISMATCH_STEALTH',
  gross: 'MISMATCH_GROSS',
  minNet: 'MISMATCH_MIN_NET',
  fee: 'MISMATCH_FEE',
  deadline: 'MISMATCH_DEADLINE',
  metadata: 'MISMATCH_METADATA',
  ephemeralKey: 'MISMATCH_EPHEMERAL_KEY',
  spender: 'MISMATCH_SPENDER',
  amount: 'MISMATCH_AMOUNT',
  from: 'MISMATCH_FROM',
  to: 'MISMATCH_TO',
  maxFeePerGas: 'MISMATCH_MAX_FEE_PER_GAS',
  maxPriorityFeePerGas: 'MISMATCH_MAX_PRIORITY_FEE_PER_GAS',
  gasLimit: 'MISMATCH_GAS_LIMIT',
  verifyingContract: 'MISMATCH_VERIFYING_CONTRACT',
  owner: 'MISMATCH_OWNER',
  destination: 'MISMATCH_DESTINATION',
  feeTo: 'MISMATCH_FEE_TO',
  value: 'MISMATCH_VALUE',
  nonce: 'MISMATCH_NONCE',
};

const KIND_FIELDS: Readonly<Record<Intent['kind'], readonly string[]>> = {
  router_payment: ['chainId', 'method', 'router', 'token', 'stealth', 'gross', 'minNet', 'fee', 'deadline', 'metadata', 'ephemeralKey'],
  erc20_approve: ['chainId', 'token', 'spender', 'amount'],
  direct_sweep: ['chainId', 'from', 'token', 'to', 'amount', 'maxFeePerGas', 'maxPriorityFeePerGas', 'gasLimit'],
  relayed_sweep_sig: ['chainId', 'verifyingContract', 'owner', 'token', 'destination', 'amount', 'fee', 'feeTo', 'deadline', 'nonce'],
  permit_sig: ['chainId', 'token', 'owner', 'spender', 'value', 'nonce', 'deadline'],
};

const DECODE_FAILURE_CODES: Readonly<Record<DecodeFailureCode, true>> = {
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

function isDecodeFailureCode(v: unknown): v is DecodeFailureCode {
  return typeof v === 'string' && Object.hasOwn(DECODE_FAILURE_CODES, v);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isObjSafe(v: unknown): v is Record<string, unknown> {
  try {
    return isObj(v);
  } catch {
    return false;
  }
}

function same(a: Record<string, unknown>, e: Record<string, unknown>, f: string): boolean {
  if (!Object.hasOwn(a, f) || !Object.hasOwn(e, f)) return false;
  const av = a[f];
  const ev = e[f];
  if (av === undefined || ev === undefined) return false;
  return typeof av === 'string' && typeof ev === 'string' ? av.toLowerCase() === ev.toLowerCase() : av === ev;
}

const eq = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

function snapshotPolicy(p: ReviewPolicy): ReviewPolicy {
  require_(isObjSafe(p), 'INVALID_POLICY', 'policy');
  const addrOk = (a: unknown): a is Address =>
    typeof a === 'string' && isAddress(a, { strict: false }) && a.toLowerCase() !== ZERO;
  try {
    const cRaw = p.contracts;
    const fcRaw = p.feeCaps;
    const rawRecipient = p.feeRecipient;
    const maxDeadlineSeconds = p.maxDeadlineSeconds;
    const rawTokens = p.tokens;
    require_(isObj(cRaw), 'INVALID_POLICY', 'contracts');
    const router = cRaw.router;
    const sweepRelayer = cRaw.sweepRelayer;
    const announcer = cRaw.announcer;
    require_(addrOk(router) && addrOk(sweepRelayer) && addrOk(announcer) && addrOk(rawRecipient), 'INVALID_POLICY', 'contract addresses');
    require_(isObj(fcRaw), 'INVALID_POLICY', 'feeCaps');
    const maxFeePerGasWei = fcRaw.maxFeePerGasWei;
    const maxGasLimit = fcRaw.maxGasLimit;
    const maxFeeShareBps = fcRaw.maxFeeShareBps;
    require_(typeof maxFeePerGasWei === 'bigint' && maxFeePerGasWei > 0n, 'INVALID_POLICY', 'maxFeePerGasWei');
    require_(typeof maxGasLimit === 'bigint' && maxGasLimit > 0n, 'INVALID_POLICY', 'maxGasLimit');
    require_(Number.isSafeInteger(maxFeeShareBps) && maxFeeShareBps >= 0 && maxFeeShareBps <= 10_000, 'INVALID_POLICY', 'maxFeeShareBps');
    require_(Number.isSafeInteger(maxDeadlineSeconds) && maxDeadlineSeconds > 0, 'INVALID_POLICY', 'maxDeadlineSeconds');
    require_(rawTokens instanceof Map, 'INVALID_POLICY', 'tokens');
    const tokens = new Map<number, ReadonlySet<string>>();
    for (const [chainId, set] of rawTokens.entries()) {
      require_(Number.isSafeInteger(chainId) && chainId >= 1, 'INVALID_POLICY', 'tokens');
      require_(set instanceof Set, 'INVALID_POLICY', 'tokens');
      const copy = new Set<string>();
      for (const t of set) {
        require_(addrOk(t), 'INVALID_POLICY', 'tokens');
        copy.add(t);
      }
      tokens.set(chainId, copy);
    }
    return {
      tokens,
      contracts: { router, sweepRelayer, announcer },
      feeCaps: { maxFeePerGasWei, maxGasLimit, maxFeeShareBps },
      feeRecipient: rawRecipient,
      maxDeadlineSeconds,
    };
  } catch (e) {
    if (e instanceof TxReviewError) throw e;
    throw new TxReviewError('INVALID_POLICY', 'policy');
  }
}

function snapshotContext(ctx: ReviewContext): ReviewContext {
  if (!isObjSafe(ctx)) throw new TxReviewError('INVALID_INPUT', 'context');
  let paymentGross: unknown;
  try {
    paymentGross = ctx.paymentGross;
  } catch {
    throw new TxReviewError('INVALID_INPUT', 'paymentGross');
  }
  if (paymentGross === undefined) return {};
  if (typeof paymentGross !== 'bigint' || paymentGross < 0n || paymentGross > MAX_UINT256) {
    throw new TxReviewError('INVALID_INPUT', 'paymentGross');
  }
  return { paymentGross };
}

function snapshotFields(src: unknown, label: string, fields: readonly string[]): Record<string, unknown> {
  if (!isObjSafe(src)) throw new TxReviewError('INVALID_INPUT', label);
  const out: Record<string, unknown> = {};
  try {
    for (const f of fields) {
      if (Object.hasOwn(src, f)) out[f] = src[f];
    }
  } catch {
    throw new TxReviewError('INVALID_INPUT', label);
  }
  return out;
}

function isUint256(v: unknown): v is bigint {
  return typeof v === 'bigint' && v >= 0n && v <= MAX_UINT256;
}

function tokenListed(policy: ReviewPolicy, chainId: number, token: string): boolean {
  if (typeof token !== 'string') return false;
  const set = policy.tokens.get(chainId);
  if (set === undefined) return false;
  for (const t of set) if (eq(t, token)) return true;
  return false;
}

function deadlineReasons(deadline: bigint, now: number, policy: ReviewPolicy, out: ReasonCode[]): void {
  require_(isUint256(deadline), 'INVALID_INPUT', 'deadline');
  if (deadline <= BigInt(now)) out.push('DEADLINE_EXPIRED');
  else if (deadline > BigInt(now) + BigInt(policy.maxDeadlineSeconds)) out.push('DEADLINE_BEYOND_POLICY');
}

function shareExceeded(fee: bigint, base: bigint, policy: ReviewPolicy): boolean {
  require_(typeof fee === 'bigint' && fee >= 0n && isUint256(base), 'INVALID_INPUT', 'fee');
  return fee * BPS > base * BigInt(policy.feeCaps.maxFeeShareBps);
}

function policyReasons(i: Intent, policy: ReviewPolicy, now: number, ctx: ReviewContext): ReasonCode[] {
  const out: ReasonCode[] = [];
  require_(Number.isSafeInteger(i.chainId) && i.chainId >= 1, 'INVALID_INPUT', 'chainId');
  const { router, sweepRelayer } = policy.contracts;
  const listed = (token: Address | 'native'): boolean => token === 'native' || tokenListed(policy, i.chainId, token);
  switch (i.kind) {
    case 'router_payment':
      if (!eq(i.router, router)) out.push('UNKNOWN_TO');
      if (!listed(i.token)) out.push('TOKEN_NOT_ALLOWLISTED');
      deadlineReasons(i.deadline, now, policy, out);
      require_(isUint256(i.fee), 'INVALID_INPUT', 'fee');
      if (shareExceeded(i.fee, i.gross, policy)) out.push('FEE_SHARE_ABOVE_CAP');
      break;
    case 'erc20_approve':
      if (!listed(i.token)) out.push('TOKEN_NOT_ALLOWLISTED');
      if (!eq(i.spender, router)) out.push('SPENDER_NOT_ROUTER');
      require_(isUint256(i.amount), 'INVALID_INPUT', 'amount');
      if (ctx.paymentGross === undefined) out.push('APPROVE_WITHOUT_PAYMENT');
      else if (i.amount > ctx.paymentGross) out.push('APPROVE_EXCEEDS_GROSS');
      break;
    case 'direct_sweep':
      directSweepReasons(i, policy, listed(i.token), out);
      destinationReasons(i.to, i.token, i.chainId, policy, out);
      break;
    case 'relayed_sweep_sig':
      if (!eq(i.verifyingContract, sweepRelayer)) out.push('UNKNOWN_TO');
      if (!listed(i.token)) out.push('TOKEN_NOT_ALLOWLISTED');
      if (!eq(i.feeTo, policy.feeRecipient)) out.push('FEE_RECIPIENT_MISMATCH');
      deadlineReasons(i.deadline, now, policy, out);
      require_(isUint256(i.fee), 'INVALID_INPUT', 'fee');
      if (shareExceeded(i.fee, i.amount, policy)) out.push('FEE_SHARE_ABOVE_CAP');
      destinationReasons(i.destination, i.token, i.chainId, policy, out);
      break;
    case 'permit_sig':
      if (!listed(i.token)) out.push('TOKEN_NOT_ALLOWLISTED');
      if (!eq(i.spender, router) && !eq(i.spender, sweepRelayer)) out.push('SPENDER_NOT_MANIFEST');
      require_(isUint256(i.value), 'INVALID_INPUT', 'value');
      if (eq(i.spender, router) && !eq(i.spender, sweepRelayer) && ctx.paymentGross === undefined) {
        out.push('APPROVE_WITHOUT_PAYMENT');
      } else if (ctx.paymentGross !== undefined && i.value > ctx.paymentGross) {
        out.push('APPROVE_EXCEEDS_GROSS');
      }
      deadlineReasons(i.deadline, now, policy, out);
      break;
  }
  return out;
}

/** Where swept funds go, for both sweep kinds: not to GhostPay (contracts or fee recipient), nor into a token contract. */
function destinationReasons(to: Address, token: Address | 'native', chainId: number, policy: ReviewPolicy, out: ReasonCode[]): void {
  const { router, sweepRelayer, announcer } = policy.contracts;
  if ([router, sweepRelayer, announcer].some((c) => eq(c, to))) out.push('DESTINATION_IS_PROTOCOL_CONTRACT');
  if (eq(policy.feeRecipient, to)) out.push('DESTINATION_IS_FEE_RECIPIENT');
  if ((token !== 'native' && eq(token, to)) || tokenListed(policy, chainId, to)) out.push('DESTINATION_IS_TOKEN_CONTRACT');
}

function directSweepReasons(i: DirectSweepIntent, policy: ReviewPolicy, tokenOk: boolean, out: ReasonCode[]): void {
  require_(isUint256(i.maxFeePerGas) && isUint256(i.gasLimit) && isUint256(i.amount), 'INVALID_INPUT', 'directSweep');
  if (!tokenOk) out.push('TOKEN_NOT_ALLOWLISTED');
  if (i.maxFeePerGas > policy.feeCaps.maxFeePerGasWei) out.push('FEE_PER_GAS_ABOVE_CAP');
  if (i.gasLimit > policy.feeCaps.maxGasLimit) out.push('GAS_LIMIT_ABOVE_CAP');
  if (i.token === 'native' && shareExceeded(i.maxFeePerGas * i.gasLimit, i.amount, policy)) out.push('FEE_SHARE_ABOVE_CAP');
}

/**
 * Compares a decoded intent with the intent the user reviewed and with the allowlist policy.
 *
 * @remarks Policy rules look only at the decoded `intent` (what will be signed); `expected` is used
 * only for the field-by-field comparison, so each rule and each field yields exactly its own reason
 * code. Reasons are de-duplicated, in a stable order. An `unknown` intent is always refused with
 * its decode reason. When the kinds differ only `MISMATCH_KIND` (plus policy reasons) is reported.
 * Rules: unknown `to`, token not allowlisted (native is judged by calldata shape only), spender not
 * the manifest router, approve above the payment gross (S3-19), `maxFeePerGas`/gas limit above cap,
 * fee share above cap, deadline expired or beyond policy, relayer `feeTo` not the policy recipient,
 * chain mismatch, any differing field.
 *
 * @security Fail-closed: `ok: true` is returned only when no reason applies. `now` must come from a
 * trustworthy clock (unix seconds). A compromised caller that supplies both `intent` and `expected`
 * from the same tampered source defeats the comparison (spec D7); the policy still applies.
 * @param intent Output of `decodeTx` / `decodeTypedData` for the bytes about to be signed.
 * @param expected Intent the user reviewed (built independently of the signed bytes).
 * @param policy Allowlists and caps from the authenticated manifest.
 * @param now Current unix time in seconds.
 * @param ctx Optional flow facts (the payment gross for approvals).
 * @returns `{ ok: true }` or the list of reasons.
 * @throws {TxReviewError} `INVALID_POLICY` or `INVALID_INPUT` for a malformed policy or clock.
 */
export function review(
  intent: Intent | UnknownIntent,
  expected: Intent,
  policy: ReviewPolicy,
  now: number,
  ctx: ReviewContext = {},
): ReviewResult {
  const safePolicy = snapshotPolicy(policy);
  require_(Number.isSafeInteger(now) && now >= 0, 'INVALID_INPUT', 'now');
  const safeCtx = snapshotContext(ctx);
  require_(isObjSafe(intent), 'INVALID_INPUT', 'intent');
  require_(isObjSafe(expected), 'INVALID_INPUT', 'expected');
  let intentKind: unknown;
  let expectedKind: unknown;
  try {
    intentKind = intent.kind;
    expectedKind = expected.kind;
  } catch {
    throw new TxReviewError('INVALID_INPUT', 'kind');
  }
  if (intentKind === 'unknown') {
    let reason: unknown;
    try {
      reason = (intent as UnknownIntent).reason;
    } catch {
      throw new TxReviewError('INVALID_INPUT', 'reason');
    }
    if (!isDecodeFailureCode(reason)) throw new TxReviewError('INVALID_INPUT', 'reason');
    return { ok: false, reasons: [reason] };
  }
  require_(typeof intentKind === 'string' && Object.hasOwn(KIND_FIELDS, intentKind), 'INVALID_INPUT', 'intent');
  require_(typeof expectedKind === 'string' && Object.hasOwn(KIND_FIELDS, expectedKind), 'INVALID_INPUT', 'expected');
  const kind = intentKind as Intent['kind'];
  const fields = KIND_FIELDS[kind];
  const a = snapshotFields(intent, 'intent', fields);
  a['kind'] = kind;
  const safeIntent = a as unknown as Intent;
  const reasons = new Set<ReasonCode>(policyReasons(safeIntent, safePolicy, now, safeCtx));
  if (kind !== expectedKind) {
    reasons.add('MISMATCH_KIND');
  } else {
    const e = snapshotFields(expected, 'expected', fields);
    for (const f of fields) {
      if (!same(a, e, f)) reasons.add(FIELD_REASON[f] as MismatchCode);
    }
  }
  return reasons.size === 0 ? { ok: true } : { ok: false, reasons: [...reasons] };
}

/**
 * Like {@link review} but throws when the verdict is not ok.
 *
 * @security Call this immediately before every signature or wallet prompt; do not catch and continue.
 * @param intent See {@link review}.
 * @param expected See {@link review}.
 * @param policy See {@link review}.
 * @param now See {@link review}.
 * @param ctx See {@link review}.
 * @throws {ReviewRefusedError} With every reason when the review fails.
 * @throws {TxReviewError} `INVALID_POLICY` or `INVALID_INPUT`.
 */
export function assertReviewed(
  intent: Intent | UnknownIntent,
  expected: Intent,
  policy: ReviewPolicy,
  now: number,
  ctx: ReviewContext = {},
): void {
  const r = review(intent, expected, policy, now, ctx);
  if (!r.ok) throw new ReviewRefusedError(r.reasons);
}
