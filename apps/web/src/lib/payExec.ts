import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encodeAbiParameters } from 'viem/utils';
import { ChainAdapterError, classifyPermit, eip712DomainSeparator, parseQuantity, type Address, type BuiltPayment, type Hex, type PermitState, type PermitTypedData, type RpcClient } from '@ghostpay/chain-adapters';
import { PreparedPaymentStaleError, UserFacingError, type MessageDescriptor } from './errors';
import { TransactionOutcomeError, reportTransactionStatus, type TransactionStatusFn } from './transactionOutcome';
import { formatUnits } from './format';
import { FUNDS_REFUSAL_KEYS, answer, assertFundsSufficient, fundsNoteStatus, type FundsPlan, type FundsTx, type FundsVerification } from './payFunds';
import { guardApprove, guardPermit, guardRouterPayment, simulateCall } from './txGuard';
import {
  assertApproveTx,
  assertInvoiceStillPayable,
  assertPermitSigner,
  assertPreparedBufferFresh,
  assertBufferStillSufficient,
  assertReadyToSend,
  buildApproveTx,
  buildFinal,
  boundedDeadline,
  buildPermit,
  permitPreflightReader,
  permitStateDescriptor,
  readAllowance,
  typedDataJson,
  type BufferQuote,
  type PayContext,
} from './pay';
import { DUPLICATE_ATTEMPT_MESSAGE, assertPermitPaymentAdmission, attemptTxDigest, browserAttemptStorage, readAttempts, recordAttemptNonce, withAttemptJournal, type AttemptStorage } from './duplicateAttemptJournal';
import { approvalGenerationKey, readApprovalGeneration } from './approvalGeneration';
import {
  WalletBroadcastError,
  assertSubmissionMatches,
  parseWalletReceipt,
  pollReceipt,
  sendViaWallet,
  signTypedDataViaWallet,
  verifySubmission,
  type ReceiptInfo,
  type SubmissionCheck,
  type TxRequest,
  type WalletSession,
  type SeenTx,
  paymentAttemptKey, walletAttemptKey, type WalletAttemptOptions,
} from './wallet';

export interface Runtime {
  /** Verified RPC for the invoice chain, if the user configured one. */
  readonly rpc: RpcClient | undefined;
  readonly nowSeconds: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SubmitResult {
  readonly hash: Hex;
  /**
   * `verified`: the user's RPC returned exactly the previewed transaction. `not-visible-yet`: it returned none and no
   * receipt appeared in time. `unverified`: a receipt exists, but the RPC never returned the transaction to compare.
   */
  readonly verification: SubmissionCheck | 'unverified' | 'no-rpc';
  readonly receipt: ReceiptInfo | undefined;
}

// i18n-use: transaction.code
/**
 * Thrown when the wallet already broadcast the transaction (a hash exists) but the follow-up checks failed. The UI must
 * never offer to send again: the payment may be on its way.
 */
export class PostBroadcastError extends TransactionOutcomeError {
  public constructor(
    public readonly hash: Hex,
    detail: string | MessageDescriptor,
    cause?: unknown,
  ) {
    // Only typed, public diagnostics cross the boundary; arbitrary RPC error properties may contain private data.
    const code = cause instanceof TransactionOutcomeError ? cause.outcome.code
      : cause instanceof ChainAdapterError ? cause.code : undefined;
    super({
      phase: 'verification-incomplete', hash,
      ...(code === undefined ? {} : { code }),
      message: { key: 'transaction.postBroadcast', values: {
        detail,
        diagnostic: code === undefined ? '' : { key: 'transaction.code', values: { code: String(code) } },
      } },
    });
    this.name = 'PostBroadcastError';
    this.cause = cause;
  }
}

/** A permit the pre-flight (spec 04) refused. The UI must not downgrade or retry it silently. */
export class PermitRejectedError extends UserFacingError {
  public constructor(public readonly state: Exclude<PermitState, 'ok_to_permit'> | 'partial_allowance') {
    super(state === 'partial_allowance' ? { key: 'pay.error.reviewChanged' } : permitStateDescriptor(state));
    this.name = 'PermitRejectedError';
  }
}

/** The reviewed allowance increased before reservation. Return to review with the new value. */
export class ApprovalAllowanceChangedError extends UserFacingError {
  public constructor(public readonly have: bigint) {
    super({ key: 'pay.error.reviewChanged' });
    this.name = 'ApprovalAllowanceChangedError';
  }
}

export type StatusFn = TransactionStatusFn;
export type BroadcastFn = (hash: Hex) => void;

/** Only known post-submission diagnostics can be nested here; pre-sign refusals may claim that nothing was sent. */
function postBroadcastDetail(error: unknown, fallback: 'rpc' | 'allowance'): MessageDescriptor {
  if (error instanceof UserFacingError && error.translation !== undefined) {
    switch (error.translation.key) {
      case 'transaction.submissionMismatch':
      case 'error.wallet.yourRPCReturnedAnUnexpectedTransactionShape':
      case 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape':
      case 'error.payExec.theApprovalWasNotConfirmedNothingWasPaid':
      case 'error.payExec.yourRPCReportsAReceiptForTheApprovalButDid':
      case 'error.payExec.theApprovalDidNotTakeEffectNothingWasPaid':
      case 'error.payExec.theRevokeWasNotConfirmedCheckYourAllowancesInYour':
      case 'error.payExec.yourRPCReportsAReceiptForTheRevokeButDid':
      case 'error.payExec.theAllowanceIsStillNotZeroCheckYourAllowancesIn':
        return error.translation;
      default: break;
    }
  }
  return { key: fallback === 'rpc' ? 'transaction.detail.rpcFailed' : 'transaction.detail.allowanceFailed' };
}

/**
 * Saves the nonce of a transaction already compared with the preview, so a later replacement (speed-up or cancel) can be
 * verified from the attempt journal. Best effort: it never changes the outcome of a returned hash.
 */
async function saveObservedNonce(session: WalletSession, tx: TxRequest, hash: Hex, seen: SeenTx | undefined, attempt: WalletAttemptOptions | undefined): Promise<void> {
  const nonce = seen?.nonce;
  if (nonce === undefined || nonce > BigInt(Number.MAX_SAFE_INTEGER) || attempt?.journalLockHeld === true) return;
  if (attempt?.storage === undefined && browserAttemptStorage() === undefined) return;
  try {
    await recordAttemptNonce(hash, Number(nonce), {
      chainId: session.chainId, account: session.account.toLowerCase(), key: walletAttemptKey(session, tx, attempt),
      txDigest: attemptTxDigest(session.chainId, session.account, tx.to, tx.data, tx.value),
    }, {
      ...(attempt?.storage === undefined ? {} : { storage: attempt.storage }),
      ...(attempt?.lockManager === undefined ? {} : { lockManager: attempt.lockManager }),
    });
  } catch { /* The attempt status check reads the nonce from the RPC again. */ }
}

export interface SubmitReceiptExpectation {
  readonly expectedAnnouncer: Address;
  readonly expectedStealth: Address;
  readonly expectedAnnouncementData: Hex;
}

/** A configured client can keep its original chainId after the endpoint switches networks. */
async function assertBuyerChain(rpc: RpcClient, chainId: number): Promise<void> {
  if (rpc.chainId !== chainId || parseQuantity(await rpc.request('eth_chainId', [])) !== BigInt(chainId)) {
    throw new UserFacingError({ key: 'error.pay.blockedChainDiffersFromTheInvoice' });
  }
}

/** Do not consume even a negative permit or allowance answer from a different chain.
 * A rejection changes the next checkout path. A transport or authority failure simply propagates. */
async function readOnBuyerChain<T>(
  rpc: RpcClient, chainId: number, read: () => Promise<T>, check?: () => void,
): Promise<T> {
  await assertBuyerChain(rpc, chainId);
  check?.();
  let value: T;
  try {
    value = await read();
  } catch (e) {
    if (e instanceof PermitRejectedError) {
      check?.();
      await assertBuyerChain(rpc, chainId);
      check?.();
    }
    throw e;
  }
  check?.();
  await assertBuyerChain(rpc, chainId);
  check?.();
  return value;
}

/** Sends one transaction, cross-checks it on the user's own RPC and waits for a receipt when an RPC exists. */
export async function submitTx(
  session: WalletSession,
  tx: TxRequest,
  rt: Runtime,
  status: StatusFn,
  assertCurrent?: () => void,
  onBroadcast?: BroadcastFn,
  attempt?: WalletAttemptOptions,
  receiptExpectation?: SubmitReceiptExpectation | { readonly standardApproval: true },
): Promise<SubmitResult> {
  assertCurrent?.();
  reportTransactionStatus(status, { phase: 'awaiting-authorization', message: { key: 'transaction.phase.authorization' } });
  let hash: Hex;
  try {
    // Standard checkout only. Recheck after disclosure and any token read, outside the
    // journal lock. sendViaWallet checks wallet authority again before reserving the attempt.
    const rpc = receiptExpectation === undefined ? undefined : rt.rpc;
    if (rpc !== undefined) {
      await assertBuyerChain(rpc, session.chainId);
      assertCurrent?.();
    }
    const guarded = rpc === undefined ? attempt : {
      kind: 'transaction' as const,
      ...attempt,
      beforeAttemptReservation: async () => {
        if (attempt?.beforeAttemptReservation !== undefined) {
          await attempt.beforeAttemptReservation();
          assertCurrent?.();
        }
        await assertBuyerChain(rpc, session.chainId);
      },
    };
    hash = await sendViaWallet(session, tx, assertCurrent, guarded);
  } catch (e) {
    if (!(e instanceof WalletBroadcastError)) throw e;
    // A notification failure cannot erase a hash already returned by the wallet.
    try { onBroadcast?.(e.hash); } catch { /* The typed error below still carries the exact hash. */ }
    throw new PostBroadcastError(e.hash, { key: 'transaction.detail.saveHash' }, e);
  }
  try {
    // Preserve the hash before any RPC request or application-session check can fail.
    onBroadcast?.(hash);
  } catch (e) {
    throw new PostBroadcastError(hash, postBroadcastDetail(e, 'rpc'), e);
  }
  return followBroadcast(session, tx, hash, rt, status, attempt, receiptExpectation);
}

/**
 * Cross-checks a hash the wallet already returned on the user's own RPC and waits for its receipt. Sends nothing, and
 * every failure is a {@link PostBroadcastError} for that hash. {@link recheckApproval} uses it for a recorded approval.
 */
async function followBroadcast(
  session: WalletSession,
  tx: TxRequest,
  hash: Hex,
  rt: Runtime,
  status: StatusFn,
  attempt: WalletAttemptOptions | undefined,
  receiptExpectation: SubmitReceiptExpectation | { readonly standardApproval: true } | undefined,
  receiptPolls?: number,
): Promise<SubmitResult> {
  try {
    if (rt.rpc === undefined) {
      reportTransactionStatus(status, { phase: 'verification-incomplete', hash, message: { key: 'transaction.status.noRpc' } });
      return { hash, verification: 'no-rpc', receipt: undefined };
    }
    reportTransactionStatus(status, { phase: 'broadcast-attempted', hash, message: { key: 'transaction.status.verifying' } });
    const expected = { from: session.account, to: tx.to, data: tx.data, value: tx.value, chainId: session.chainId };
    const rpc = rt.rpc;
    const compare = async (): Promise<SubmissionCheck> => {
      let observed: SeenTx | undefined;
      const seen = await verifySubmission(rpc, hash, expected, rt.sleep, undefined, (match) => { observed = match; });
      if (receiptExpectation !== undefined) await assertBuyerChain(rpc, session.chainId);
      if (observed?.nonce !== undefined) {
        await saveObservedNonce(session, tx, hash, observed, attempt);
        // Another tab can hold the journal lock through a network switch.
        if (receiptExpectation !== undefined) await assertBuyerChain(rpc, session.chainId);
      }
      return seen;
    };
    const readReceipt = async (attempts?: number): Promise<ReceiptInfo | undefined> => {
      const receipt = await pollReceipt(rpc, hash, tx.to, rt.sleep, attempts, {
        expectedFrom: session.account,
        ...(receiptExpectation ?? {}),
      });
      if (receiptExpectation !== undefined) await assertBuyerChain(rpc, session.chainId);
      return receipt;
    };
    // The wallet prompt may have outlived the RPC network. Never disclose the hash to a
    // known wrong endpoint or commit a nonce solely on the strength of a cached transaction.
    if (receiptExpectation !== undefined) await assertBuyerChain(rpc, session.chainId);
    const seen = await compare();
    reportTransactionStatus(status, { phase: 'pending-confirmation', hash, message: { key: 'transaction.phase.pending' } });
    const receipt = await readReceipt(receiptPolls);
    if (seen === 'verified' || receipt === undefined) return { hash, verification: seen, receipt };
    // L2-F3: the wallet decides when to broadcast and can outwait the first check. A mined transaction is fetched and
    // compared again (a mismatch still throws), so a receipt is never reported without that comparison.
    reportTransactionStatus(status, { phase: 'verification-incomplete', hash, message: { key: 'transaction.status.lateReceipt' } });
    const late = await compare();
    if (late !== 'verified') return { hash, verification: 'unverified', receipt };
    // The first receipt can be orphaned while waiting for the exact transaction. Use only
    // the current, independently validated receipt for standard checkout and allowance changes.
    const current = receiptExpectation === undefined ? receipt : await readReceipt(1);
    return { hash, verification: late, receipt: current };
  } catch (e) {
    throw new PostBroadcastError(hash, postBroadcastDetail(e, 'rpc'), e);
  }
}

export interface ApprovalPlan {
  readonly token: Address;
  readonly spender: Address;
  readonly need: bigint;
  readonly have: bigint;
  readonly required: boolean;
  /**
   * Approval generation: the hash of the last revoke of this plan that {@link revokeApproval} verified on-chain
   * (allowance 0). Absent until then. Set only from that verified result, never from user input.
   */
  readonly generation?: Hex;
}

/** An approval plan retained by the Pay view for one wallet connection and invoice. */
export interface CheckoutApproval extends ApprovalPlan {
  readonly wallet: WalletSession;
  readonly invoice: PayContext['review']['invoice'];
}

export function previousCheckoutApproval(
  previous: CheckoutApproval | undefined,
  wallet: WalletSession,
  ctx: PayContext,
  token: Address | 'native' | undefined,
): CheckoutApproval | undefined {
  if (
    previous === undefined ||
    previous.wallet !== wallet ||
    previous.wallet.account.toLowerCase() !== wallet.account.toLowerCase() ||
    previous.wallet.chainId !== wallet.chainId ||
    previous.wallet.chainId !== ctx.chain.chainId ||
    previous.invoice !== ctx.review.invoice ||
    token === undefined ||
    token === 'native' ||
    previous.token.toLowerCase() !== token.toLowerCase() ||
    previous.spender.toLowerCase() !== ctx.manifest.router.toLowerCase()
  ) {
    return undefined;
  }
  return previous;
}

const HASH_WORD_RE = /^0x[0-9a-fA-F]{64}$/;

/** Fail closed whenever the connected wallet session's chain differs from the reviewed invoice chain. */
function assertWalletChainMatches(session: WalletSession, ctx: PayContext, rt: Runtime): void {
  if (ctx.review.invoice.chainId !== ctx.chain.chainId || ctx.manifest.chainId !== ctx.chain.chainId ||
      (rt.rpc !== undefined && rt.rpc.chainId !== ctx.chain.chainId)) {
    throw new UserFacingError({ key: 'error.pay.blockedChainDiffersFromTheInvoice' });
  }
  if (session.chainId !== ctx.chain.chainId) {
    throw new UserFacingError({
      key: 'error.wallet.invoiceChainMismatch',
      values: { chain: String(session.chainId), expected: String(ctx.chain.chainId) },
    });
  }
}

/**
 * Attempt-journal scope of an approval or revoke. L2-I3: scoped to the invoice, so the identical approval for a later
 * invoice is not refused as a duplicate, while a repeat within one invoice is. A verified revoke starts a new
 * generation, so the approval it makes necessary again is a new logical action (bug hunt 2026-12-03 #5).
 */
export function approvalScope(ctx: PayContext, plan: Pick<ApprovalPlan, 'generation'>): string {
  const digest = bytesToHex(invoiceDigest(ctx.review.invoice));
  if (plan.generation === undefined) return digest;
  if (!HASH_WORD_RE.test(plan.generation)) {
    throw new UserFacingError('Invalid approval generation.');
  }
  return `${digest}:approval:${plan.generation.toLowerCase()}`;
}

export function paymentAttemptRecorded(invoice: PayContext['review']['invoice'], storage: AttemptStorage): boolean {
  const key = paymentAttemptKey(invoice.chainId, bytesToHex(invoiceDigest(invoice)));
  return readAttempts(storage).some((attempt) => attempt.key === key);
}

function assertApprovalMatches(ctx: PayContext, plan: Pick<ApprovalPlan, 'token' | 'spender' | 'need'>): void {
  if (
    plan.token.toLowerCase() !== ctx.review.invoice.token.toLowerCase() ||
    plan.spender.toLowerCase() !== ctx.manifest.router.toLowerCase() ||
    plan.need !== ctx.request.grossAmount
  ) throw new UserFacingError({ key: 'pay.error.reviewChanged' });
}

export type AllowanceState = 'zero' | 'partial' | 'exact' | 'excessive';

/**
 * Classifies an exact base-unit ERC-20 allowance against the required gross amount.
 * Rejects negative values fail closed.
 */
export function classifyAllowance(have: bigint, need: bigint): AllowanceState {
  if (have < 0n || need < 0n) {
    throw new UserFacingError({ key: 'error.pay.yourRPCReturnedAnUnexpectedAllowance' });
  }
  if (need === 0n) return have === 0n ? 'exact' : 'excessive';
  if (have === 0n) return 'zero';
  if (have < need) return 'partial';
  if (have === need) return 'exact';
  return 'excessive';
}

/**
 * Re-reads live on-chain allowance for the active account/chain/token/spender and classifies it.
 * Fails closed on chain mismatch, missing RPC, RPC failure, or non-canonical allowance responses.
 */
export async function revalidateAllowance(
  ctx: PayContext,
  session: WalletSession,
  plan: Pick<ApprovalPlan, 'token' | 'spender' | 'need'>,
  rt: Runtime,
): Promise<{ readonly have: bigint; readonly state: AllowanceState }> {
  assertWalletChainMatches(session, ctx, rt);
  assertApprovalMatches(ctx, plan);
  if (rt.rpc === undefined) {
    throw new UserFacingError({ key: 'error.payExec.approvingATokenNeedsAnRPCForThisChainConfigure' });
  }
  const rpc = rt.rpc;
  const have = await readOnBuyerChain(rpc, ctx.chain.chainId, () => readAllowance(rpc, plan.token, session.account, plan.spender));
  return { have, state: classifyAllowance(have, plan.need) };
}

/** Spec 04 payer-side subset of `PermitState`; nonce/signature states are caught by the send-time `eth_call` simulation. */
export type PayerPermitState = 'ok_to_permit' | 'already_allowed' | 'unsupported_token' | 'partial_allowance';

/** A partial allowance must be revoked before either approval method can replace it. */
function checkoutPermitReader(rpc: RpcClient, need: bigint, check?: () => void): ReturnType<typeof permitPreflightReader> {
  const reader = permitPreflightReader(rpc);
  return {
    ...reader,
    async simulatePermit(token, args) {
      // A token read or signature recovery may have outlived the network. Check again
      // before sending the signed permit to the already selected endpoint.
      check?.();
      await assertBuyerChain(rpc, rpc.chainId);
      check?.();
      return reader.simulatePermit!(token, args);
    },
    async allowance(token, owner, spender) {
      const have = await reader.allowance(token, owner, spender);
      if (classifyAllowance(have, need) === 'partial') throw new PermitRejectedError('partial_allowance');
      return have;
    },
  };
}

/**
 * Pre-flight before any permit signing prompt (spec 04). `already_allowed`: the router may already pull the gross
 * amount, so no signature is requested. `unsupported_token`: the on-chain permit domain could not be read or did not
 * match (DAI-style or non-standard token); the caller falls back to the exact-approval path the user reviews. Never
 * sends anything and never falls back silently: the caller shows which path is used.
 */
export async function classifyPayerPermit(ctx: PayContext, session: WalletSession, rt: Runtime): Promise<PayerPermitState> {
  assertWalletChainMatches(session, ctx, rt);
  const token = ctx.review.token;
  if (rt.rpc === undefined) throw new UserFacingError({ key: 'error.payExec.aPermitPaymentNeedsAnRPCToReadTheToken' });
  if (token === undefined || token.address === 'native' || token.config?.permit !== true) return 'unsupported_token';
  const address = token.address;
  const rpc = rt.rpc;
  return readOnBuyerChain(rpc, ctx.chain.chainId, async () => {
    const have = await readAllowance(rpc, address, session.account, ctx.manifest.router);
    if (have >= ctx.request.grossAmount) return 'already_allowed';
    if (have > 0n) return 'partial_allowance';
    try {
      await buildPermit(rpc, {
        chainId: ctx.chain.chainId, token: address, owner: session.account, spender: ctx.manifest.router,
        value: ctx.request.grossAmount, deadline: BigInt(rt.nowSeconds() + 20 * 60),
      });
      return 'ok_to_permit';
    } catch {
      return 'unsupported_token';
    }
  });
}

/** Reads the current allowance and produces the exact approval preview; sends nothing. */
export async function planApproval(ctx: PayContext, session: WalletSession, token: Address, rt: Runtime): Promise<ApprovalPlan> {
  assertWalletChainMatches(session, ctx, rt);
  if (rt.rpc === undefined) throw new UserFacingError({ key: 'error.payExec.approvingATokenNeedsAnRPCForThisChainConfigure' });
  const spender = ctx.manifest.router;
  const need = ctx.request.grossAmount;
  assertApprovalMatches(ctx, { token, spender, need });
  const rpc = rt.rpc;
  const have = await readOnBuyerChain(rpc, ctx.chain.chainId, () => readAllowance(rpc, token, session.account, spender));
  return { token, spender, need, have, required: have < need };
}

const ALLOWANCE_READ_ATTEMPTS = 6;
const ALLOWANCE_READ_DELAY_MS = 1500;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function readAllowanceWithRetry(
  rpc: RpcClient,
  sleep: Runtime['sleep'],
  token: Address,
  account: Address,
  spender: Address,
  chainId: number,
  ok: (allowance: bigint) => boolean,
  assertCurrent?: () => void,
): Promise<bigint> {
  const wait = sleep ?? defaultSleep;
  let after = 0n;
  for (let i = 0; i < ALLOWANCE_READ_ATTEMPTS; i++) {
    assertCurrent?.();
    after = await readAllowance(rpc, token, account, spender);
    await assertBuyerChain(rpc, chainId);
    if (ok(after)) return after;
    if (i + 1 < ALLOWANCE_READ_ATTEMPTS) await wait(ALLOWANCE_READ_DELAY_MS);
  }
  return after;
}

/** Sends only the exact allowance shown in the final preview and reads back what the wallet actually granted. */
export async function grantApproval(session: WalletSession, ctx: PayContext, plan: ApprovalPlan, rt: Runtime, status: StatusFn, assertCurrent?: () => void, onBroadcast?: BroadcastFn, onWalletRequest?: () => void): Promise<bigint> {
  assertWalletChainMatches(session, ctx, rt);
  assertApprovalMatches(ctx, plan);
  if (rt.rpc === undefined) throw new UserFacingError({ key: 'error.payExec.approvingATokenNeedsAnRPCForThisChainConfigure' });
  if (!plan.required) return plan.have;
  if (plan.have !== 0n) throw new UserFacingError({ key: 'pay.error.reviewChanged' });
  const tx = buildApproveTx(plan.token, plan.spender, plan.need);
  assertApproveTx(tx, plan.token, plan.spender, plan.need);
  guardApprove(tx, ctx.chain.chainId, { token: plan.token, spender: plan.spender, amount: plan.need }, ctx.manifest, rt.nowSeconds());
  reportTransactionStatus(status, { phase: 'awaiting-authorization', message: { key: 'transaction.status.approve', values: { amount: formatUnits(plan.need, ctx.review.token?.decimals ?? 18), symbol: ctx.review.token?.symbol ?? '' } } });
  assertCurrent?.();
  // GP-1230-S7-FUNDS: never approve for a payment the account cannot then send, as far as a lower bound can tell.
  // Counts the approval (estimated) and the prepared payment's value and gas buffer, with its fee at intrinsic gas only:
  // its estimate can only revert until this approval is mined. Rechecked after disclosure, when the balance may have
  // moved; the payment is checked again, estimated, before its own wallet request.
  const fundsTxs = [tx, ...checkoutPaymentTxs(ctx, true)];
  const fundsOptions = { attemptKey: walletAttemptKey(session, tx, { kind: 'approval', scope: approvalScope(ctx, plan) }) };
  let funds = await checkFunds(session, ctx, rt, fundsTxs, assertCurrent, fundsOptions);
  // L2-I3: scoped to this invoice, so the identical approval for a later invoice is not refused as a duplicate.
  const res = await submitTx(session, tx, rt, fundsNoteStatus(status, () => funds), assertCurrent, onBroadcast, {
    kind: 'approval',
    scope: approvalScope(ctx, plan),
    // Disclosure can stay open while another transaction changes the allowance. Never overwrite a nonzero value.
    beforeAttemptReservation: async () => {
      const live = await revalidateAllowance(ctx, session, plan, rt);
      if (live.state !== 'zero') throw new ApprovalAllowanceChangedError(live.have);
      funds = await checkFunds(session, ctx, rt, fundsTxs, assertCurrent, fundsOptions);
    },
    // Another tab can pay during disclosure. Check the authoritative snapshot under the same lock as the reservation.
    beforeAttemptStart: (_key, store) => {
      if (paymentAttemptRecorded(ctx.review.invoice, store)) throw new UserFacingError({ key: DUPLICATE_ATTEMPT_MESSAGE });
    },
    ...(onWalletRequest === undefined ? {} : { onWalletRequest }),
  }, { standardApproval: true });
  try {
    if (res.receipt === undefined || res.receipt.status !== 'success') throw new UserFacingError({ key: 'error.payExec.theApprovalWasNotConfirmedNothingWasPaid' });
    // B2-R2: uncompared, the mined approve may be another one (a larger one to this spender passes the readback below).
    if (res.verification !== 'verified') throw new UserFacingError({ key: 'error.payExec.yourRPCReportsAReceiptForTheApprovalButDid' });
    const after = await readAllowanceWithRetry(rt.rpc, rt.sleep, plan.token, session.account, plan.spender, ctx.chain.chainId, (value) => value >= plan.need);
    if (after < plan.need) throw new UserFacingError({ key: 'error.payExec.theApprovalDidNotTakeEffectNothingWasPaid' });
    return after;
  } catch (e) {
    throw new PostBroadcastError(res.hash, postBroadcastDetail(e, 'allowance'), e);
  }
}

/**
 * Revokes a router allowance with approve(spender, 0), then verifies it on-chain.
 * @returns The verified revoke's hash: the caller's next approval {@link ApprovalPlan.generation}.
 */
export async function revokeApproval(session: WalletSession, ctx: PayContext, plan: ApprovalPlan, rt: Runtime, status: StatusFn, assertCurrent?: () => void, onBroadcast?: BroadcastFn): Promise<Hex> {
  assertWalletChainMatches(session, ctx, rt);
  assertApprovalMatches(ctx, plan);
  if (rt.rpc === undefined) throw new UserFacingError({ key: 'error.payExec.revokingNeedsAnRPCForThisChainConfigureOneIn' });
  const tx = buildApproveTx(plan.token, plan.spender, 0n);
  assertApproveTx(tx, plan.token, plan.spender, 0n);
  guardApprove(tx, ctx.chain.chainId, { token: plan.token, spender: plan.spender, amount: 0n }, ctx.manifest, rt.nowSeconds());
  reportTransactionStatus(status, { phase: 'awaiting-authorization', message: { key: 'transaction.status.revoke', values: { spender: plan.spender } } });
  assertCurrent?.();
  // GP-1230-S7-FUNDS: a revocation needs only gas, checked before and after its disclosure.
  const fundsOptions = { withToken: false, attemptKey: walletAttemptKey(session, tx, { kind: 'approval', scope: approvalScope(ctx, plan) }) };
  let funds = await checkFunds(session, ctx, rt, [tx], assertCurrent, fundsOptions);
  const beforeAttemptReservation = async (): Promise<void> => { funds = await checkFunds(session, ctx, rt, [tx], assertCurrent, fundsOptions); };
  const res = await submitTx(session, tx, rt, fundsNoteStatus(status, () => funds), assertCurrent, onBroadcast,
    { kind: 'approval', scope: approvalScope(ctx, plan), beforeAttemptReservation }, { standardApproval: true });
  try {
    if (res.receipt === undefined || res.receipt.status !== 'success') throw new UserFacingError({ key: 'error.payExec.theRevokeWasNotConfirmedCheckYourAllowancesInYour' });
    if (res.verification !== 'verified') throw new UserFacingError({ key: 'error.payExec.yourRPCReportsAReceiptForTheRevokeButDid' });
    const after = await readAllowanceWithRetry(rt.rpc, rt.sleep, plan.token, session.account, plan.spender, ctx.chain.chainId, (value) => value === 0n);
    if (after !== 0n) throw new UserFacingError({ key: 'error.payExec.theAllowanceIsStillNotZeroCheckYourAllowancesIn' });
  } catch (e) {
    throw new PostBroadcastError(res.hash, postBroadcastDetail(e, 'allowance'), e);
  }
  if (!HASH_WORD_RE.test(res.hash)) throw new UserFacingError('Invalid revoke transaction hash.');
  return res.hash.toLowerCase() as Hex;
}

/** Outcome of {@link recheckApproval}. Only `confirmed` lets the payment follow. */
export type ApprovalRecheck =
  | { readonly state: 'pending' }
  | { readonly state: 'reverted' }
  | { readonly state: 'confirmed'; readonly allowance: bigint };

/** One explicit recheck: about 10 s of receipt polls, enough for a lagging block read, then back to the payer. */
const RECHECK_RECEIPT_POLLS = 5;

/**
 * Checks again the approval this checkout already broadcast, by its recorded hash, when its receipt outlasted the wait
 * in {@link grantApproval}. Sends nothing and starts no attempt. `confirmed` needs the evidence {@link grantApproval}
 * needs: the compared transaction, a canonical success receipt and the allowance read back. `pending` has no receipt
 * yet. `reverted` changed no allowance. Any other answer is a {@link PostBroadcastError}.
 */
export async function recheckApproval(session: WalletSession, ctx: PayContext, plan: ApprovalPlan, hash: string, rt: Runtime, status: StatusFn, assertCurrent?: () => void): Promise<ApprovalRecheck> {
  assertWalletChainMatches(session, ctx, rt);
  assertApprovalMatches(ctx, plan);
  if (rt.rpc === undefined) throw new UserFacingError({ key: 'error.payExec.approvingATokenNeedsAnRPCForThisChainConfigure' });
  if (!plan.required || plan.have !== 0n || !HASH_WORD_RE.test(hash)) throw new UserFacingError({ key: 'pay.error.reviewChanged' });
  const recorded = hash.toLowerCase() as Hex;
  const tx = buildApproveTx(plan.token, plan.spender, plan.need);
  assertApproveTx(tx, plan.token, plan.spender, plan.need);
  assertCurrent?.();
  const res = await followBroadcast(session, tx, recorded, rt, status,
    { kind: 'approval', scope: approvalScope(ctx, plan) }, { standardApproval: true }, RECHECK_RECEIPT_POLLS);
  if (res.receipt === undefined) return { state: 'pending' };
  // A reverted transaction changes no allowance, whatever its calldata was.
  if (res.receipt.status !== 'success') return { state: 'reverted' };
  try {
    assertCurrent?.();
    if (res.verification !== 'verified') throw new UserFacingError({ key: 'error.payExec.yourRPCReportsAReceiptForTheApprovalButDid' });
    const after = await readAllowanceWithRetry(rt.rpc, rt.sleep, plan.token, session.account, plan.spender, ctx.chain.chainId, (value) => value >= plan.need, assertCurrent);
    if (after < plan.need) throw new UserFacingError({ key: 'error.payExec.theApprovalDidNotTakeEffectNothingWasPaid' });
    return { state: 'confirmed', allowance: after };
  } catch (e) {
    throw new PostBroadcastError(recorded, postBroadcastDetail(e, 'allowance'), e);
  }
}

interface PreparedPermitMeta {
  readonly token: Address;
  readonly permitCapable: boolean;
  readonly chainId: number;
  readonly owner: Address;
  readonly spender: Address;
  readonly value: bigint;
  readonly domain: PermitTypedData['domain'];
  readonly signed: {
    readonly nonce: bigint;
    readonly deadline: bigint;
    readonly signature: Hex;
  };
}

const preparedPermits = new WeakMap<BuiltPayment, PreparedPermitMeta>();

/** Check the exact typed data the payer reviewed. Never rebuild it silently after disclosure. */
async function assertLivePermitTerms(td: PermitTypedData, reader: ReturnType<typeof checkoutPermitReader>, check: () => void): Promise<void> {
  const token = td.domain.verifyingContract;
  const { owner, spender, value, nonce } = td.message;
  const have = await reader.allowance(token, owner, spender);
  check();
  if (have >= value) throw new PermitRejectedError('already_allowed');
  const separator = await reader.domainSeparator(token);
  check();
  if (separator.toLowerCase() !== eip712DomainSeparator(td.domain).toLowerCase()) throw new PermitRejectedError('unsupported_token');
  const liveNonce = await reader.nonce(token, owner);
  check();
  if (liveNonce > nonce) throw new PermitRejectedError('nonce_consumed');
  if (liveNonce !== nonce) throw new UserFacingError({ key: 'pay.error.reviewChanged' });
}

/**
 * GP-1230-S7-FUNDS: the payment last prepared for a checkout context, so the approval step can count that payment's
 * fee and gas buffer. Weakly held, like the other prepared-payment maps; never persisted.
 */
const preparedCheckoutPayments = new WeakMap<PayContext, BuiltPayment>();

function rememberCheckoutPayment(ctx: PayContext, built: BuiltPayment): BuiltPayment {
  preparedCheckoutPayments.set(ctx, built);
  return built;
}

/** `afterUnminedStep`: the payment runs after a transaction not yet mined (its approval), so it is priced at its floor. */
function checkoutPaymentTxs(ctx: PayContext, afterUnminedStep = false): FundsTx[] {
  const built = preparedCheckoutPayments.get(ctx);
  if (built === undefined) return [];
  return [{ to: built.tx.to, data: built.tx.data, value: built.tx.value, ...(afterUnminedStep ? { estimate: false } : {}) }];
}

/** The affordability plan for the remaining `txs` of this checkout; `withToken: false` for a step that pulls no token. */
function fundsPlanFor(session: WalletSession, ctx: PayContext, txs: readonly FundsTx[], withToken: boolean): FundsPlan {
  const token = ctx.review.token;
  return {
    account: session.account,
    chainId: ctx.chain.chainId,
    native: { symbol: ctx.chain.nativeSymbol, decimals: ctx.chain.nativeDecimals },
    ...(withToken && token !== undefined && token.address !== 'native'
      ? { token: { address: token.address, symbol: token.symbol, decimals: token.decimals, amount: ctx.request.grossAmount } }
      : {}),
    txs,
  };
}

/**
 * Read-only affordability check on the user's RPC, inside the buyer-chain and session guard. Throws the localized
 * refusal on a proven shortfall, so the wallet is never asked; otherwise reports how complete the check was.
 */
interface CheckFundsOptions {
  /** False for a step that pulls no token (a revocation). Only a step that pulls one is a payment step. */
  readonly withToken?: boolean;
  /** The journal key of this step's own wallet attempt (approval or revocation), checked like the payment attempt. */
  readonly attemptKey?: string;
}

async function checkFunds(
  session: WalletSession, ctx: PayContext, rt: Runtime, txs: readonly FundsTx[], check?: () => void, options: CheckFundsOptions = {},
): Promise<FundsVerification> {
  const withToken = options.withToken ?? true;
  const rpc = rt.rpc;
  if (rpc === undefined) return 'unavailable';
  // A chain pin with no usable answer (transport failure, malformed eth_chainId) leaves the check incomplete, like any
  // other unread value: the step's own guards still fail closed. A proven chain change, an abort or a refusal propagates.
  const guard = currencyGuard(check);
  let checked: FundsVerification | undefined;
  try {
    checked = await answer(() => assertFundsSufficient(rpc, fundsPlanFor(session, ctx, txs, withToken), (read) => readOnBuyerChain(rpc, ctx.chain.chainId, read, guard.check)));
  } catch (e) {
    guard.rethrow();
    // A step already attempted (a payment attempt for this invoice on a payment step, or this step's own approval or
    // revocation attempt): the duplicate guard, its advice and the unknown-outcome warning come first. Never ask for
    // funds for an attempt that may already be on its way.
    if (isFundsRefusal(e)) await assertNotAttempted(ctx, withToken, options.attemptKey);
    throw e;
  }
  guard.rethrow();
  return checked ?? 'unavailable';
}

function isFundsRefusal(e: unknown): boolean {
  return e instanceof UserFacingError && e.translation !== undefined && FUNDS_REFUSAL_KEYS.includes(e.translation.key);
}

/**
 * Throws the duplicate-attempt refusal when the journal holds the payment attempt (payment steps) or this step's own
 * attempt. With no journal in this runtime nothing is journaled, so nothing can be recorded (as sendViaWallet). A
 * journal that exists but cannot be read throws its own refusal: the funds refusal must not hide that state, and the
 * wallet request would be refused for it anyway.
 */
async function assertNotAttempted(ctx: PayContext, payment: boolean, attemptKey: string | undefined): Promise<void> {
  if (browserAttemptStorage() === undefined) return;
  const recorded = await withAttemptJournal((store) =>
    (payment && paymentAttemptRecorded(ctx.review.invoice, store))
    || (attemptKey !== undefined && readAttempts(store).some((attempt) => attempt.key === attemptKey)));
  if (recorded) throw new UserFacingError({ key: DUPLICATE_ATTEMPT_MESSAGE });
}

/**
 * The caller's currency guard may throw a plain Error (the Pay view's stale-session refusals), which `answer` would
 * read as an RPC non-answer. Its first refusal is kept and rethrown, so a stale checkout never reports 'unavailable'.
 */
function currencyGuard(check?: () => void): { readonly check: () => void; readonly rethrow: () => void } {
  let refusal: { readonly error: unknown } | undefined;
  return {
    check: () => {
      try {
        check?.();
      } catch (error) {
        refusal ??= { error };
        throw error;
      }
    },
    rethrow: () => { if (refusal !== undefined) throw refusal.error; },
  };
}

/**
 * Before the payer is offered any wallet request: the prepared payment, plus the approval it still needs. With a
 * partial or larger allowance already in place nothing is refused here: the preview must still offer to revoke it, and
 * each later step (revoke, approve, pay) is checked before its own wallet request. An exact allowance checks the payment
 * alone. An unreadable allowance adds no step: the bound stays a lower bound.
 */
async function checkPreparedFunds(session: WalletSession, ctx: PayContext, built: BuiltPayment, rt: Runtime, check?: () => void): Promise<void> {
  const txs: FundsTx[] = [{ to: built.tx.to, data: built.tx.data, value: built.tx.value }];
  let attemptKey: string | undefined;
  const token = ctx.review.token;
  const rpc = rt.rpc;
  if (rpc !== undefined && token !== undefined && token.address !== 'native' && built.preview.method !== 'payERC20WithPermit') {
    const address = token.address;
    const spender = ctx.manifest.router;
    // As planApproval reads it, but a chain pin or transport with no answer only leaves the step out (lower bound).
    const guard = currencyGuard(check);
    const have = await answer(() => readOnBuyerChain(rpc, ctx.chain.chainId, () => readAllowance(rpc, address, session.account, spender), guard.check));
    guard.rethrow();
    // A partial or larger allowance is offered for revocation in the preview: nothing is refused here.
    if (have !== undefined && have > 0n && have !== ctx.request.grossAmount) return;
    if (have === 0n) {
      // The payment can only revert in an estimate until its approval is mined: price it at its floor.
      txs.splice(0, 1, { to: built.tx.to, data: built.tx.data, value: built.tx.value, estimate: false });
      const approve = buildApproveTx(address, spender, ctx.request.grossAmount);
      txs.unshift(approve);
      // The approval grantApproval would send next: its generation is the last verified revoke the view recorded for
      // this payer, invoice, token and spender (none before the first). An earlier attempt at that same approval, with
      // an unknown outcome, makes this a duplicate, as grantApproval would say; an older generation's attempt does not.
      const generation = readApprovalGeneration(approvalGenerationKey(ctx.chain.chainId, session.account, bytesToHex(invoiceDigest(ctx.review.invoice)), address, spender));
      attemptKey = walletAttemptKey(session, approve, { kind: 'approval', scope: approvalScope(ctx, generation === undefined ? {} : { generation }) });
    }
  }
  await checkFunds(session, ctx, rt, txs, check, attemptKey === undefined ? {} : { attemptKey });
}

/** Stands in for the permit payment before its signature exists: priced at intrinsic gas, never estimated. */
function permitPaymentStandIn(ctx: PayContext): FundsTx {
  return { to: ctx.manifest.router, data: '0x', value: 0n, estimate: false };
}

export interface PrepareOptions {
  readonly usePermit: boolean;
  readonly buffer?: BufferQuote;
}

/**
 * Prepares the final payment: optional permit signature (verified to recover to the payer), then the transaction and
 * its preview from one build call. Nothing is sent here.
 */
export async function preparePayment(session: WalletSession, ctx: PayContext, opts: PrepareOptions, rt: Runtime, status: StatusFn, assertCurrent?: () => void): Promise<BuiltPayment> {
  assertWalletChainMatches(session, ctx, rt);
  const now = rt.nowSeconds();
  const token = ctx.review.token;
  if (opts.usePermit && opts.buffer !== undefined) throw new UserFacingError({ key: 'error.payExec.aGasBufferCannotBeCombinedWithAPermitPayment' });
  if (!opts.usePermit || token === undefined || token.address === 'native') {
    const built = buildFinal(ctx, { nowSeconds: now, ...(opts.buffer === undefined ? {} : { buffer: opts.buffer }) });
    await checkPreparedFunds(session, ctx, built, rt, assertCurrent);
    return rememberCheckoutPayment(ctx, built);
  }
  if (rt.rpc === undefined) throw new UserFacingError({ key: 'error.payExec.aPermitPaymentNeedsAnRPCToReadTheToken' });
  if (token.config?.permit !== true) throw new PermitRejectedError('unsupported_token');
  // One deadline for the signed permit and the router calldata, bounded by invoice/fiat validity (never clamped later).
  const deadline = boundedDeadline(ctx.review.invoice, now);
  const address = token.address;
  const rpc = rt.rpc;
  const td = await readOnBuyerChain(rpc, ctx.chain.chainId, () => buildPermit(rpc, {
    chainId: ctx.chain.chainId,
    token: address,
    owner: session.account,
    spender: ctx.manifest.router,
    value: ctx.request.grossAmount,
    deadline: BigInt(deadline),
  }), assertCurrent);
  const reviewNow = rt.nowSeconds();
  if (reviewNow >= deadline) throw new PermitRejectedError('expired');
  guardPermit(
    td,
    {
      chainId: ctx.chain.chainId,
      token: address,
      owner: session.account,
      spender: ctx.manifest.router,
      value: ctx.request.grossAmount,
      nonce: td.message.nonce,
      deadline: BigInt(deadline),
    },
    ctx.manifest,
    reviewNow,
  );
  // GP-1230-S7-FUNDS: no permit signature for a token amount the account does not hold or a payment it cannot send.
  let funds = await checkFunds(session, ctx, rt, [permitPaymentStandIn(ctx)], assertCurrent);
  const noted = fundsNoteStatus(status, () => funds);
  reportTransactionStatus(noted, { phase: 'awaiting-authorization', message: { key: 'transaction.status.permit', values: { amount: formatUnits(ctx.request.grossAmount, token.decimals), symbol: token.symbol } } });
  assertCurrent?.();
  const reader = checkoutPermitReader(rpc, ctx.request.grossAmount, assertCurrent);
  const sig = await signTypedDataViaWallet(session, typedDataJson(td), () => {
    assertCurrent?.();
    assertInvoiceStillPayable(ctx.review.invoice, rt.nowSeconds());
  }, () => {
    if (rt.nowSeconds() >= deadline) throw new PermitRejectedError('expired');
  }, (store) => {
    assertPermitPaymentAdmission({
      key: paymentAttemptKey(ctx.chain.chainId, bytesToHex(invoiceDigest(ctx.review.invoice))),
      chainId: ctx.chain.chainId, account: session.account,
    }, store);
  }, async (check) => {
    await readOnBuyerChain(rpc, ctx.chain.chainId, () => assertLivePermitTerms(td, reader, check), check);
    funds = await checkFunds(session, ctx, rt, [permitPaymentStandIn(ctx)], check);
  });
  assertCurrent?.();
  // The wallet may have held the request open: re-read the clock before using the signature.
  assertInvoiceStillPayable(ctx.review.invoice, rt.nowSeconds());
  await assertPermitSigner(td, sig, session.account);
  assertCurrent?.();
  // Spec 04 post-sign pre-flight: nonce, recovery and a static permit call. A front-run permit (allowance now set)
  // takes the allowance path; any other refusal stops here with its own message and nothing is sent.
  const state = await readOnBuyerChain(rpc, ctx.chain.chainId, () => classifyPermit(
    {
      token: address,
      permitCapable: token.config?.permit === true,
      owner: session.account,
      spender: ctx.manifest.router,
      value: ctx.request.grossAmount,
      domain: td.domain,
      signed: { nonce: td.message.nonce, deadline: BigInt(deadline), signature: sig },
      now: BigInt(rt.nowSeconds()),
    },
    reader,
  ), assertCurrent);
  if (state === 'already_allowed') {
    reportTransactionStatus(status, { phase: 'signed', message: permitStateDescriptor('already_allowed') });
    // This build sets a new router deadline, and the prompt and reads above can take minutes: read the clock again.
    return rememberCheckoutPayment(ctx, buildFinal(ctx, { nowSeconds: rt.nowSeconds() }));
  }
  if (state !== 'ok_to_permit') throw new PermitRejectedError(state);
  const built = rememberCheckoutPayment(ctx, buildFinal(ctx, { nowSeconds: rt.nowSeconds(), deadlineSeconds: deadline, permitSignature: sig }));
  preparedPermits.set(built, {
    token: address,
    permitCapable: token.config?.permit === true,
    chainId: ctx.chain.chainId,
    owner: session.account,
    spender: ctx.manifest.router,
    value: ctx.request.grossAmount,
    domain: td.domain,
    signed: { nonce: td.message.nonce, deadline: BigInt(deadline), signature: sig },
  });
  return built;
}

/** Final gate and send. The assertion runs on exactly the object that is passed to the wallet. */
export async function sendPayment(
  session: WalletSession, ctx: PayContext, built: BuiltPayment, rt: Runtime, status: StatusFn,
  assertCurrent?: () => void, onWalletRequest?: () => void, recheckAllowance?: () => Promise<void>,
): Promise<SubmitResult> {
  // One clock reading per check, so the validity checks in it cannot disagree with each other.
  const guard = (now = rt.nowSeconds()): void => {
    assertCurrent?.();
    assertWalletChainMatches(session, ctx, rt);
    assertReadyToSend(built, ctx);
    assertInvoiceStillPayable(ctx.review.invoice, now);
    assertPreparedBufferFresh(built, now);
    if (BigInt(now) >= built.preview.deadline) throw new PreparedPaymentStaleError('deadline', { key: 'error.payExec.thePreparedPaymentHasExpiredReviewAgain' });
  };
  const first = rt.nowSeconds();
  guard(first);
  // Independent decode of the exact calldata + allowlist/fee/deadline policy before the wallet is asked.
  guardRouterPayment(built.tx, built.preview, ctx.manifest, first);
  let beforeAttemptReservation = recheckAllowance;
  if (built.preview.method === 'payERC20WithPermit') {
    const permitMeta = preparedPermits.get(built);
    const tokenAddr = ctx.review.token?.address;
    if (
      permitMeta === undefined ||
      tokenAddr === undefined ||
      tokenAddr === 'native' ||
      permitMeta.chainId !== ctx.chain.chainId ||
      permitMeta.token.toLowerCase() !== tokenAddr.toLowerCase() ||
      permitMeta.owner.toLowerCase() !== session.account.toLowerCase() ||
      permitMeta.spender.toLowerCase() !== ctx.manifest.router.toLowerCase() ||
      permitMeta.value !== ctx.request.grossAmount
    ) {
      throw new UserFacingError({ key: 'error.pay.blockedThePreparedPaymentBelongsToADifferentReviewedInvoice' });
    }
    if (rt.rpc === undefined) {
      throw new UserFacingError({ key: 'error.payExec.aPermitPaymentNeedsAnRPCToReadTheToken' });
    }
    // A signed nonce can be consumed while the payment disclosure is open. Use the same live
    // classification before showing it and after consent, before the payment journal is reserved.
    const rpc = rt.rpc;
    const reader = checkoutPermitReader(rpc, ctx.request.grossAmount, guard);
    beforeAttemptReservation = async () => {
      const permitState = await readOnBuyerChain(rpc, ctx.chain.chainId,
        () => classifyPermit({ ...permitMeta, now: BigInt(rt.nowSeconds()) }, reader), guard);
      if (permitState === 'expired') {
        throw new PreparedPaymentStaleError('deadline', { key: 'error.payExec.thePreparedPaymentHasExpiredReviewAgain' });
      }
      if (permitState !== 'ok_to_permit') throw new PermitRejectedError(permitState);
    };
    await beforeAttemptReservation();
  } else if (rt.rpc !== undefined) {
    await assertBuyerChain(rt.rpc, ctx.chain.chainId);
    guard();
  }
  await assertBufferStillSufficient(built, rt.rpc);
  guard();
  // GP-1230-S7-FUNDS: the payment's own amount, fee and buffer, before disclosure and again after it (after any
  // approval or permit recheck), never inside the journal lock.
  const paymentTxs: readonly FundsTx[] = [{ to: built.tx.to, data: built.tx.data, value: built.tx.value }];
  let funds = await checkFunds(session, ctx, rt, paymentTxs, guard);
  guard();
  const recheckBefore = beforeAttemptReservation;
  beforeAttemptReservation = async () => {
    await recheckBefore?.();
    funds = await checkFunds(session, ctx, rt, paymentTxs, guard);
  };
  const noted = fundsNoteStatus(status, () => funds);
  const dryRun = rt.rpc === undefined ? undefined : await simulateCall(rt.rpc, { from: session.account, to: built.tx.to, data: built.tx.data, value: built.tx.value });
  guard();
  // A node that cannot run the dry run is no refusal (a revert is), but the user sees it while the wallet asks.
  const report: StatusFn = dryRun === 'unavailable' ? (message, outcome) => {
    reportTransactionStatus(noted, {
      ...(outcome ?? { phase: 'verification-incomplete' }),
      message: { key: 'transaction.status.unsimulated', values: { status: outcome?.message ?? message } },
    });
  } : noted;
  return submitTx(session, { to: built.tx.to, data: built.tx.data, value: built.tx.value }, rt, report, guard, undefined, {
    kind: 'payment',
    scope: bytesToHex(invoiceDigest(ctx.review.invoice)),
    ...(beforeAttemptReservation === undefined ? {} : { beforeAttemptReservation }),
    ...(onWalletRequest === undefined ? {} : { onWalletRequest }),
  }, checkoutReceiptExpectation(ctx, built));
}

function checkoutReceiptExpectation(ctx: PayContext, built: BuiltPayment): SubmitReceiptExpectation {
  return {
    expectedAnnouncer: ctx.manifest.announcer,
    expectedStealth: built.preview.stealth,
    expectedAnnouncementData: encodeAbiParameters(
      [{ type: 'bytes' }, { type: 'bytes' }],
      [built.preview.ephemeralPublicKey, built.preview.metadata],
    ),
  };
}

/** Transient evidence of the original call, never part of the journal or a generic resolution. */
export interface CheckoutEvidence {
  readonly tx: SeenTx;
  readonly receipt: unknown;
}

/** An included transaction alone cannot prove that the reviewed standard payment executed. */
export function matchesCheckoutReceipt(
  ctx: PayContext, built: BuiltPayment, session: WalletSession, hash: Hex, evidence: CheckoutEvidence,
  outcome: { readonly state: 'confirmed' | 'reverted'; readonly blockNumber: bigint; readonly blockHash: Hex },
): boolean {
  if (ctx.chain.chainId !== session.chainId || ctx.manifest.chainId !== session.chainId) return false;
  try {
    assertSubmissionMatches(evidence.tx, hash, { ...built.tx, from: session.account, chainId: session.chainId });
    const parsed = parseWalletReceipt(evidence.receipt, hash, built.tx.to, {
      ...checkoutReceiptExpectation(ctx, built), expectedFrom: session.account,
    });
    return parsed.blockNumber === outcome.blockNumber && parsed.blockHash === outcome.blockHash &&
      (parsed.status === 'success') === (outcome.state === 'confirmed');
  } catch {
    return false;
  }
}

export interface LocalReceipt {
  readonly kind: 'ghostpay-local-receipt';
  readonly version: 1;
  readonly chainId: number;
  readonly txHash: Hex;
  readonly router: Address;
  readonly token: string;
  readonly gross: string;
  readonly fee: string;
  readonly net: string;
  readonly invoiceNonce: string;
  readonly fiat: string;
  readonly quote: { readonly source: string; readonly timestamp: number; readonly expiresAt: number };
  readonly status: 'included' | 'reverted' | 'unconfirmed';
  readonly createdAt: string;
}

/** Local-only receipt for export. It contains amounts and times; the UI warns before sharing. */
export function buildReceipt(ctx: PayContext, built: BuiltPayment, result: SubmitResult, now: Date): LocalReceipt {
  const inv = ctx.review.invoice;
  return {
    kind: 'ghostpay-local-receipt',
    version: 1,
    chainId: ctx.chain.chainId,
    txHash: result.hash,
    router: built.preview.router,
    token: built.preview.token,
    gross: built.preview.gross.toString(),
    fee: built.preview.fee.toString(),
    net: built.preview.net.toString(),
    invoiceNonce: inv.nonce,
    fiat: `${inv.fiat.currency} ${inv.fiat.minorUnits}`,
    quote: { source: inv.quote.source, timestamp: inv.quote.timestamp, expiresAt: inv.quote.expiresAt },
    // A receipt for an unmatched transaction cannot establish either outcome for this invoice.
    status: result.verification !== 'verified' || result.receipt === undefined ? 'unconfirmed'
      : result.receipt.status === 'success' ? 'included' : 'reverted',
    createdAt: now.toISOString(),
  };
}

// i18n-use: error.payExec.aGasBufferCannotBeCombinedWithAPermitPayment error.payExec.aPermitPaymentNeedsAnRPCToReadTheToken error.payExec.approvingATokenNeedsAnRPCForThisChainConfigure error.payExec.revokingNeedsAnRPCForThisChainConfigureOneIn error.payExec.theAllowanceIsStillNotZeroCheckYourAllowancesIn error.payExec.theApprovalDidNotTakeEffectNothingWasPaid error.payExec.theApprovalWasNotConfirmedNothingWasPaid error.payExec.thePreparedPaymentHasExpiredReviewAgain error.payExec.theRevokeWasNotConfirmedCheckYourAllowancesInYour error.payExec.yourRPCReportsAReceiptForTheApprovalButDid error.payExec.yourRPCReportsAReceiptForTheRevokeButDid error.wallet.yourRPCReturnedAnUnexpectedReceiptShape error.wallet.yourRPCReturnedAnUnexpectedTransactionShape transaction.detail.allowanceFailed transaction.detail.rpcFailed transaction.detail.saveHash transaction.phase.authorization transaction.phase.pending transaction.postBroadcast transaction.status.approve transaction.status.lateReceipt transaction.status.noRpc transaction.status.permit transaction.status.revoke transaction.status.unsimulated transaction.status.verifying transaction.submissionMismatch
