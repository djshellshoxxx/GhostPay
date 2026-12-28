import { ChainAdapterError, FEE_SCHEDULE, decodePaymentCalldata, tokensForChain, type Address, type DeploymentManifest, type Hex, type PermitTypedData, type RpcClient } from '@ghostpay/chain-adapters';
import {
  ReviewRefusedError,
  TxReviewError,
  assertReviewed,
  decodeTx,
  decodeTypedData,
  type Intent,
  type ReasonCode,
  type ReviewContext,
  type ReviewPolicy,
  type TxInput,
  type TypedDataInput,
} from '@ghostpay/tx-review';
import { UserFacingError } from './errors';

/** Absolute ceiling for a self-paid sweep's `maxFeePerGas` (1000 gwei). A lying RPC cannot push the signed value above it (S3-09). */
export const MAX_DIRECT_FEE_PER_GAS_WEI = 1_000n * 10n ** 9n;
/** Ceiling for the gas limit of a self-paid sweep (a plain transfer needs about 21 000 to 65 000). */
export const MAX_DIRECT_GAS_LIMIT = 300_000n;
/** A self-paid native sweep is refused when its worst-case fee exceeds this share of the amount moved (10 %). */
export const DIRECT_MAX_FEE_SHARE_BPS = 1000;
/** Longest signature deadline the app ever creates (seconds). */
export const MAX_REVIEW_DEADLINE_SECONDS = 30 * 60;

/** Options that differ between flows. */
export interface PolicyOptions {
  /** Relayed sweeps: the relayer's quoted `feeTo`; default the manifest fee recipient. */
  readonly feeRecipient?: Address;
  readonly maxFeeShareBps?: number;
}

/**
 * Review policy built only from the authenticated manifest and the compiled token allowlist.
 *
 * @param manifest Loaded deployment manifest of the chain.
 * @param chainId Chain being used.
 * @param o Flow-specific options.
 */
export function reviewPolicy(manifest: DeploymentManifest, chainId: number, o: PolicyOptions = {}): ReviewPolicy {
  if (manifest.chainId !== chainId) {
    throw new UserFacingError({ key: 'error.txGuard.reviewFailed', values: { code: 'CHAIN_MISMATCH' } });
  }
  return {
    tokens: new Map([[chainId, new Set(tokensForChain(chainId).map((t) => t.address))]]),
    contracts: { router: manifest.router, sweepRelayer: manifest.sweepRelayer, announcer: manifest.announcer },
    feeCaps: {
      maxFeePerGasWei: MAX_DIRECT_FEE_PER_GAS_WEI,
      maxGasLimit: MAX_DIRECT_GAS_LIMIT,
      maxFeeShareBps: o.maxFeeShareBps ?? Number(FEE_SCHEDULE.SPONSOR_CAP_BPS),
    },
    feeRecipient: o.feeRecipient ?? manifest.feeRecipient,
    maxDeadlineSeconds: MAX_REVIEW_DEADLINE_SECONDS,
  };
}

function refuse(e: unknown): never {
  if (e instanceof ReviewRefusedError) throw new UserFacingError({ key: 'error.txGuard.reviewRefused', values: { reasons: e.reasons.join(', ') } });
  if (e instanceof TxReviewError) throw new UserFacingError({ key: 'error.txGuard.reviewFailed', values: { code: e.code } });
  throw e;
}

/**
 * Decodes the exact transaction fields about to be signed and compares them with what the user reviewed.
 *
 * @param tx Unsigned transaction fields (parsed from the serialized bytes, not from UI state).
 * @param expected Intent built from the user's inputs.
 * @param policy See {@link reviewPolicy}.
 * @param now Unix seconds.
 * @param ctx Optional flow facts (payment gross for approvals, S3-19).
 * @throws {UserFacingError} listing every refusal code.
 */
export function guardTx(tx: TxInput, expected: Intent, policy: ReviewPolicy, now: number, ctx?: ReviewContext): void {
  try {
    assertReviewed(decodeTx(tx), expected, policy, now, ctx);
  } catch (e) {
    refuse(e);
  }
}

/** Same as {@link guardTx} for EIP-712 payloads (sweep order, permit). */
export function guardTypedData(td: TypedDataInput, expected: Intent, policy: ReviewPolicy, now: number, ctx?: ReviewContext): void {
  try {
    assertReviewed(decodeTypedData(td), expected, policy, now, ctx);
  } catch (e) {
    refuse(e);
  }
}

/** Outcome of {@link simulateCall}. `unavailable` is not a refusal: callers show it as a warning. */
export type Simulation = 'ok' | 'unavailable';

/** Only for errors that carry the node's text (EIP-1193 wallet providers, test doubles). */
const REVERT_TEXT = /revert|execution failed|invalid opcode|out of gas/i;

/**
 * Whether an RPC failure says the call reverted (or ran out of gas, or hit an invalid opcode). The verified client
 * (`createClient`) drops the node's text and reports that only as `ChainAdapterError.reverted`, so its fixed-form
 * message is never matched.
 */
export function reportsRevert(e: unknown): boolean {
  if (e instanceof ChainAdapterError) return e.reverted;
  return e instanceof Error && REVERT_TEXT.test(e.message);
}

/**
 * Dry-runs a call with `eth_call` before it is signed (S3-09, S3-19).
 *
 * @param rpc User's RPC.
 * @param call Sender, target, calldata, value and, when known, the gas limit that will be signed.
 * @returns `ok`, or `unavailable` when the node cannot run it (not a revert). A revert, or an ERC-20 style
 *   `false` return, throws.
 * @throws {UserFacingError} when the simulation shows the call would fail.
 */
export async function simulateCall(
  rpc: Pick<RpcClient, 'request'>,
  call: { readonly from: Address; readonly to: Address; readonly data: Hex; readonly value: bigint; readonly gas?: bigint },
  expectBool = false,
): Promise<Simulation> {
  let r: unknown;
  const gas = call.gas === undefined ? {} : { gas: `0x${call.gas.toString(16)}` };
  try {
    r = await rpc.request('eth_call', [{ from: call.from, to: call.to, data: call.data, value: `0x${call.value.toString(16)}`, ...gas }, 'latest']);
  } catch (e) {
    if (reportsRevert(e)) throw new UserFacingError({ key: 'error.txGuard.blockedADryRunOfThisTransactionFailsItWould' });
    return 'unavailable';
  }
  if (typeof r !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(r)) return 'unavailable';
  if (expectBool && r !== '0x') {
    // Legacy ERC-20 calls may return no data. A nonempty ABI bool must be one 32-byte
    // word containing exactly 0 or 1; do not treat malformed nonzero words as success.
    if (r.length !== 66) return 'unavailable';
    const answer = BigInt(r);
    if (answer === 0n) {
      throw new UserFacingError({ key: 'error.txGuard.blockedADryRunSaysTheTokenRefusesThisTransfer' });
    }
    if (answer !== 1n) return 'unavailable';
  }
  return 'ok';
}

/**
 * Reviews an ERC-20 approval before the wallet prompt: spender must be the manifest router, token allowlisted, and the
 * amount no more than this payment's gross (S3-19).
 */
export function guardApprove(
  tx: { readonly to: Address; readonly data: Hex; readonly value: bigint },
  chainId: number,
  expected: { readonly token: Address; readonly spender: Address; readonly amount: bigint },
  manifest: DeploymentManifest,
  now: number,
): void {
  guardTx(
    { chainId, to: tx.to, data: tx.data, value: tx.value },
    { kind: 'erc20_approve', chainId, ...expected },
    reviewPolicy(manifest, chainId),
    now,
    { paymentGross: expected.amount },
  );
}

/**
 * Reviews EIP-2612 permit typed data before signing: spender must be the manifest router, token allowlisted,
 * shape canonical (exact keys), and domain/owner/amount/nonce/deadline match the reviewed checkout.
 */
export function guardPermit(
  td: PermitTypedData,
  expected: {
    readonly chainId: number;
    readonly token: Address;
    readonly owner: Address;
    readonly spender: Address;
    readonly value: bigint;
    readonly nonce: bigint;
    readonly deadline: bigint;
  },
  manifest: DeploymentManifest,
  now: number,
): void {
  if (expected.spender.toLowerCase() !== manifest.router.toLowerCase()) {
    throw new UserFacingError({ key: 'error.txGuard.reviewRefused', values: { reasons: 'SPENDER_NOT_ROUTER' } });
  }
  guardTypedData(
    td,
    { kind: 'permit_sig', ...expected },
    reviewPolicy(manifest, expected.chainId),
    now,
    { paymentGross: expected.value },
  );
}

/** Hard cap on any gas buffer (0.01 native unit), matching pay.ts MAX_BUFFER_WEI without a circular import. */
const MAX_BUFFER_WEI_CAP = 10n ** 16n;

/** The subset of a built payment the reviewer needs (matches chain-adapters' `PaymentPreview`). */
export interface ReviewablePayment {
  readonly method: string;
  readonly chainId: number;
  readonly router: Address;
  readonly token: Address | 'native';
  readonly stealth: Address;
  readonly gross: bigint;
  readonly fee: bigint;
  readonly minNet: bigint;
  readonly deadline: bigint;
  readonly ephemeralPublicKey: Hex;
  readonly metadata: Hex;
  readonly value?: bigint;
  readonly maxBufferWei?: bigint;
}

/**
 * Reviews the router payment about to be sent: the calldata bytes are decoded and compared with the preview the user
 * saw, then checked against the manifest router, the token allowlist, the fee cap and the deadline window.
 *
 * @remarks Dispatch follows the function decoded from the final calldata, never `preview.method`. Because
 * `@ghostpay/tx-review` intentionally refuses the buffer selector (`L-04`), decoded `payERC20WithBuffer` calls are
 * verified here against the same manifest/token/deadline/fee-cap/preview rules before reaching the wallet.
 *
 * @returns `'reviewed'` or `'reviewed-buffer'`.
 */
export function guardRouterPayment(
  tx: { readonly to: Address; readonly data: Hex; readonly value: bigint },
  preview: ReviewablePayment,
  manifest: DeploymentManifest,
  now: number,
): 'reviewed' | 'reviewed-buffer' {
  let d: ReturnType<typeof decodePaymentCalldata> | undefined;
  try {
    d = decodePaymentCalldata(tx, preview.chainId);
  } catch {
    d = undefined;
  }
  if (d?.method !== 'payERC20WithBuffer') {
    // Includes decode failure. tx-review refuses unknown selectors and the buffer selector (BUFFER_PAYMENT_UNSUPPORTED)
    // and reports a relabelled preview as MISMATCH_METHOD.
    guardTx(
      { chainId: preview.chainId, to: tx.to, data: tx.data, value: tx.value },
      {
        kind: 'router_payment',
        method: preview.method as 'payERC20' | 'payERC20WithPermit' | 'payNative',
        chainId: preview.chainId,
        router: preview.router,
        token: preview.token,
        stealth: preview.stealth,
        gross: preview.gross,
        minNet: preview.minNet,
        fee: preview.fee,
        deadline: preview.deadline,
        metadata: preview.metadata,
        ephemeralKey: preview.ephemeralPublicKey,
      },
      reviewPolicy(manifest, preview.chainId),
      now,
    );
    return 'reviewed';
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new UserFacingError({ key: 'error.txGuard.reviewFailed', values: { code: 'INVALID_INPUT' } });
  }
  const policy = reviewPolicy(manifest, preview.chainId);
  const eq = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const same = (a: unknown, b: unknown): boolean => (typeof a === 'string' && typeof b === 'string' ? eq(a, b) : a === b);
  const token = d.token;
  let listed = false;
  for (const t of policy.tokens.get(preview.chainId) ?? []) if (token !== 'native' && eq(t, token)) listed = true;
  const reasons: ReasonCode[] = [];
  if (!eq(tx.to, manifest.router) || !eq(preview.router, manifest.router)) reasons.push('UNKNOWN_TO');
  if (!listed) reasons.push('TOKEN_NOT_ALLOWLISTED');
  if (d.deadline <= BigInt(now)) reasons.push('DEADLINE_EXPIRED');
  else if (d.deadline > BigInt(now) + BigInt(policy.maxDeadlineSeconds)) reasons.push('DEADLINE_BEYOND_POLICY');
  if (d.fee * 10_000n > d.gross * BigInt(policy.feeCaps.maxFeeShareBps)) reasons.push('FEE_SHARE_ABOVE_CAP');
  if (tx.value > MAX_BUFFER_WEI_CAP || d.maxBufferWei === undefined || d.maxBufferWei > MAX_BUFFER_WEI_CAP) {
    reasons.push('FEE_PER_GAS_ABOVE_CAP');
  }
  if (preview.value !== undefined && tx.value !== preview.value) reasons.push('MISMATCH_VALUE');
  if (preview.maxBufferWei !== undefined && d.maxBufferWei !== preview.maxBufferWei) reasons.push('MISMATCH_VALUE');
  const FIELD = {
    method: 'MISMATCH_METHOD',
    token: 'MISMATCH_TOKEN',
    stealth: 'MISMATCH_STEALTH',
    gross: 'MISMATCH_GROSS',
    minNet: 'MISMATCH_MIN_NET',
    fee: 'MISMATCH_FEE',
    deadline: 'MISMATCH_DEADLINE',
    metadata: 'MISMATCH_METADATA',
    ephemeralPublicKey: 'MISMATCH_EPHEMERAL_KEY',
  } as const;
  for (const k of Object.keys(FIELD) as (keyof typeof FIELD)[]) if (!same(d[k], preview[k])) reasons.push(FIELD[k]);
  if (reasons.length > 0) refuse(new ReviewRefusedError(reasons));
  return 'reviewed-buffer';
}

// i18n-use: error.txGuard.blockedADryRunOfThisTransactionFailsItWould error.txGuard.blockedADryRunSaysTheTokenRefusesThisTransfer

// i18n-use: error.txGuard.reviewRefused

// i18n-use: error.txGuard.reviewFailed
