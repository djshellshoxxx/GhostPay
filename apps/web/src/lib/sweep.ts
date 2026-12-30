import {
  addressOfSecret,
  assertSponsorFeeAcceptable,
  buildSweepTypedData,
  ChainAdapterError,
  erc20Abi,
  ghostPaySweepRelayerAbi,
  isSupportedBlockHeight,
  parseQuantity,
  signDigest,
  signPermit,
  signSweep,
  tokensForChain,
  type Address,
  type DeploymentManifest,
  type Hex,
  type PermitState,
  type RpcClient,
  type SweepOrder,
} from '@ghostpay/chain-adapters';
import { findLookalikes, parseStrictAddress, isReason, classifyDestination, type DestinationClass } from '@ghostpay/address-safety';
import { deriveStealthSecret, zeroize, type PublicAnnouncement, type SecretScalar } from '@ghostpay/core-crypto';
import type { TypedDataInput } from '@ghostpay/tx-review';
import { decodeFunctionResult, encodeFunctionData, getAddress, keccak256, parseTransaction, serializeTransaction } from 'viem/utils';
import { UserFacingError, type MessageDescriptor } from './errors';
import { sweepFeeFields, sweepFeeReserve } from './opStackFee';
import { TransactionOutcomeError } from './transactionOutcome';
import { buildPermit } from './pay';
import type { MessageKey } from '../i18n/catalog';
import { RelayerRefusedError, requestQuote, submitSweep, type FetchFn, type RelayerQuote } from './relayerClient';
import { captureSessionGuard, trackEphemeralSecret, untrackEphemeralSecret, withMasterKeys } from './session';
import { DIRECT_MAX_FEE_SHARE_BPS, guardTx, guardTypedData, reportsRevert, reviewPolicy, simulateCall, type Simulation } from './txGuard';

export interface SweepTarget {
  readonly chainId: number;
  readonly token: Address | 'native';
  /** Stealth address that holds the funds. */
  readonly owner: Address;
  readonly announcement: PublicAnnouncement;
}

type Rpc = Pick<RpcClient, 'request'> & { readonly chainId?: number };

function assertSweepChains(chainId: number, manifest: DeploymentManifest, rpc: Rpc): void {
  if (manifest.chainId !== chainId) {
    throw new UserFacingError({ key: 'error.txGuard.reviewFailed', values: { code: 'MANIFEST_CHAIN_MISMATCH' } });
  }
  if ('chainId' in rpc && rpc.chainId !== undefined && rpc.chainId !== chainId) {
    throw new UserFacingError({ key: 'error.txGuard.reviewFailed', values: { code: 'RPC_CHAIN_MISMATCH' } });
  }
}

/**
 * Derives the stealth key in memory and proves it controls `owner` before it is ever used.
 *
 * @remarks The announced view tag is not compared (L4-02): it is only a scan filter, and a payment the deep scan found
 * despite a payer-published wrong tag is still the seller's. Control is proven by the derived address alone, inside
 * `deriveStealthSecret` (against the announced address) and below (against the address being swept).
 */
export function deriveVerifiedSweepKey(target: SweepTarget): SecretScalar {
  const secret = withMasterKeys((keys) => deriveStealthSecret(target.announcement, keys, { ignoreViewTag: true }));
  try {
    if (addressOfSecret(secret) === target.owner) return secret;
    throw new UserFacingError({ key: 'error.sweep.blockedTheDerivedKeyDoesNotControlThatAddress' });
  } catch (error) {
    zeroize(secret);
    throw error;
  }
}

/**
 * Validates a sweep destination (S3-12/S3-22 address poisoning).
 *
 * @remarks Parsing is strict: `0x` + 40 hex, all-lowercase or a valid EIP-55 checksum. A destination that shares its
 * first and last four nibbles with the stealth address, a GhostPay contract or any address in `known` (saved
 * destinations) without being equal is refused as a probable lookalike. GhostPay's contracts, its fee recipient and the
 * chain's allowlisted token contracts are refused outright: swept funds could not come back from them.
 *
 * @param known Addresses the user already trusts (saved destinations).
 */
export function checkDestination(destination: string, owner: Address, manifest: DeploymentManifest, known: readonly Address[] = []): Address {
  const parsed = parseStrictAddress(destination.trim());
  if (isReason(parsed)) throw new UserFacingError({ key: 'error.sweep.enterAValidDestinationAddress0xMixedCaseAddressesMust' });
  const d = parsed;
  const dLower = d.toLowerCase();
  if (dLower === owner.toLowerCase()) throw new UserFacingError({ key: 'error.sweep.theDestinationMustDifferFromTheStealthAddress' });
  if (
    dLower === manifest.router.toLowerCase() ||
    dLower === manifest.sweepRelayer.toLowerCase() ||
    dLower === manifest.announcer.toLowerCase() ||
    dLower === manifest.feeRecipient.toLowerCase()
  ) {
    throw new UserFacingError({ key: 'error.sweep.theDestinationMustNotBeAGhostPayContractOrThe' });
  }
  if (tokensForChain(manifest.chainId).some((token) => token.address.toLowerCase() === dLower)) {
    throw new UserFacingError({ key: 'error.sweep.theDestinationMustNotBeATokenContract' });
  }
  const trusted = [owner, manifest.router, manifest.sweepRelayer, manifest.announcer, manifest.feeRecipient, ...known];
  if (findLookalikes(d, trusted).length > 0) {
    throw new UserFacingError({ key: 'error.sweep.blockedThisAddressLooksAlmostIdenticalToAnAddressYou' });
  }
  return d;
}

/** How the destination relates to what the user knows; the UI shows the linkability warning for `new`. */
export function describeDestination(destination: Address, owner: Address, saved: readonly Address[] = []): DestinationClass {
  return classifyDestination(destination, { saved, ownStealth: [owner], feeRecipients: [] });
}

export async function readBalance(rpc: Rpc, owner: Address, token: Address | 'native'): Promise<bigint> {
  if (token === 'native') return parseQuantity(await rpc.request('eth_getBalance', [owner, 'latest']));
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
  const r = await rpc.request('eth_call', [{ to: token, data }, 'latest']);
  if (typeof r !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(r)) throw new UserFacingError({ key: 'error.sweep.yourRPCReturnedAnUnexpectedBalance' });
  return BigInt(r);
}

export interface SweepQuoteView {
  readonly quote: RelayerQuote;
  readonly net: bigint;
}

/** Keep a quote from expiring while the local signatures are assembled or the relay request is posted. */
export const SWEEP_QUOTE_EXPIRY_SAFETY_SECONDS = 30;

function assertQuoteExpiry(expiresAt: number, nowSeconds: number, phase: 'admission' | 'signing'): void {
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) throw new UserFacingError({ key: 'error.sweep.theLocalClockIsInvalidRefusingToSignASweep' });
  if (!Number.isSafeInteger(expiresAt)) throw new UserFacingError({ key: 'error.sweep.theRelayerQuoteHasExpiredOrIsAboutToRequest' });
  const exp = BigInt(expiresAt);
  const now = BigInt(nowSeconds);
  if (phase === 'admission' && exp <= now) throw new UserFacingError({ key: 'error.sweep.theRelayerQuoteHasAlreadyExpired' });
  if (exp <= now + BigInt(SWEEP_QUOTE_EXPIRY_SAFETY_SECONDS)) {
    throw new UserFacingError({ key: 'error.sweep.theRelayerQuoteHasExpiredOrIsAboutToRequest' });
  }
}

function assertRelayerQuote(
  quote: RelayerQuote,
  manifest: DeploymentManifest,
  amount: bigint,
  nowSeconds: number,
): void {
  assertQuoteExpiry(quote.expiresAt, nowSeconds, 'signing');
  if (getAddress(quote.feeTo) !== getAddress(manifest.feeRecipient)) {
    throw new UserFacingError({ key: 'error.sweep.theRelayerFeeAddressDoesNotMatchTheDeploymentFee' });
  }
  try {
    assertSponsorFeeAcceptable(amount, quote.fee);
  } catch {
    throw new UserFacingError({ key: 'error.sweep.theRelayerFeeIsAboveThePublishedCapForThis' });
  }
}

/** Relayer quote with the fee checked against the published cap (FEE_SCHEDULE) before anything is signed. */
export async function getSweepQuote(
  relayerUrl: string,
  target: SweepTarget & { token: Address },
  destination: Address,
  amount: bigint,
  nowSeconds: number | (() => number),
  feeRecipient: Address,
  fetchFn?: FetchFn,
): Promise<SweepQuoteView> {
  if (relayerUrl === '') throw new UserFacingError({ key: 'error.sweep.setARelayerURLInSettingsOrSweepDirectly' });
  const quote = await requestQuote(relayerUrl, { chainId: target.chainId, token: target.token, owner: target.owner, destination, amount }, fetchFn);
  try {
    assertSponsorFeeAcceptable(amount, quote.fee);
  } catch {
    throw new UserFacingError({ key: 'error.sweep.theRelayerAskedForAFeeAboveThePublishedCap' });
  }
  const now = typeof nowSeconds === 'function' ? nowSeconds() : nowSeconds;
  assertQuoteExpiry(quote.expiresAt, now, 'admission');
  const feeToLower = quote.feeTo.toLowerCase();
  if (feeToLower === target.owner.toLowerCase() || feeToLower === destination.toLowerCase()) throw new UserFacingError({ key: 'error.sweep.theRelayerFeeAddressIsUnacceptable' });
  if (quote.feeTo !== getAddress(feeRecipient)) throw new UserFacingError({ key: 'error.sweep.theRelayerFeeAddressDoesNotMatchTheDeploymentFee' });
  return { quote, net: amount - quote.fee };
}

export interface RelayedSweepInput {
  readonly target: SweepTarget & { token: Address };
  readonly manifest: DeploymentManifest;
  readonly destination: Address;
  readonly amount: bigint;
  readonly quote: RelayerQuote;
  readonly relayerUrl: string;
  readonly rpc: Rpc;
  /** Current wall-clock seconds, sampled again at each signing and submission boundary. */
  readonly nowSeconds: () => number;
  readonly fetchFn?: FetchFn;
  readonly randomNonce?: () => bigint;
  /** Revalidates the caller's live review before key derivation, signatures and pre-handoff continuations. */
  readonly assertReviewCurrent?: () => void;
  /**
   * Called with the signed order's on-chain identity immediately before it is posted to the relayer. It must persist
   * the lock (durably, before it resolves); if it throws or rejects, nothing is posted and the error propagates.
   */
  readonly onBeforeHandoff?: (order: RelayedOrderRef) => void | Promise<void>;
  /**
   * Called when the review or quote changed while `onBeforeHandoff` was awaited, so nothing is posted: releases the lock
   * the hook committed. Never called once the network call started (FABLE-P1 Ordering 7).
   */
  readonly onHandoffAbandoned?: () => Promise<void>;
}

function defaultNonce(): bigint {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return BigInt(`0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`);
}

/** Signs the EIP-712 Sweep and the ERC-2612 permit with the in-memory stealth key and hands them to the relayer. */
export async function relayedSweep(i: RelayedSweepInput): Promise<string> {
  assertSweepChains(i.target.chainId, i.manifest, i.rpc);
  if (i.relayerUrl === '') throw new UserFacingError({ key: 'error.sweep.setARelayerURLInSettingsOrSweepDirectly' });
  const readNow = (): number => i.nowSeconds();
  const checkQuote = (): void => assertRelayerQuote(i.quote, i.manifest, i.amount, readNow());
  // Validate before doing any RPC reads, key derivation, or signing work. The quote is rechecked after each await.
  checkQuote();
  const assertSessionUnchanged = captureSessionGuard();
  const assertCurrent = (): void => { assertSessionUnchanged(); i.assertReviewCurrent?.(); };
  // A loaded session does not authorize a review that the user has since changed or cancelled.
  assertCurrent();
  const deadline = BigInt(readNow() + 20 * 60);
  const order: SweepOrder = {
    token: i.target.token,
    owner: i.target.owner,
    destination: i.destination,
    feeTo: i.quote.feeTo,
    amount: i.amount,
    fee: i.quote.fee,
    deadline,
    nonce: (i.randomNonce ?? defaultNonce)(),
  };
  const td = buildSweepTypedData(i.target.chainId, i.manifest.sweepRelayer, order);
  const policy = reviewPolicy(i.manifest, i.target.chainId);
  // Decode the typed data that will be signed and compare it with the order the user reviewed (S3-09).
  guardTypedData(
    td as unknown as TypedDataInput,
    {
      kind: 'relayed_sweep_sig',
      chainId: i.target.chainId,
      verifyingContract: i.manifest.sweepRelayer,
      owner: i.target.owner,
      token: i.target.token,
      destination: i.destination,
      amount: i.amount,
      fee: i.quote.fee,
      feeTo: i.manifest.feeRecipient,
      deadline,
      nonce: order.nonce,
    },
    policy,
    readNow(),
  );
  checkQuote();
  assertCurrent();
  const ptd = await buildPermit(i.rpc, {
    chainId: i.target.chainId,
    token: i.target.token,
    owner: i.target.owner,
    spender: i.manifest.sweepRelayer,
    value: i.amount,
    deadline,
  });
  checkQuote();
  assertCurrent();
  guardTypedData(
    ptd,
    {
      kind: 'permit_sig',
      chainId: i.target.chainId,
      token: i.target.token,
      owner: i.target.owner,
      spender: i.manifest.sweepRelayer,
      value: i.amount,
      nonce: BigInt((ptd.message as { nonce: bigint }).nonce),
      deadline,
    },
    policy,
    readNow(),
  );
  checkQuote();
  assertCurrent();
  const secret = deriveVerifiedSweepKey(i.target);
  trackEphemeralSecret(secret);
  let sweepSig: Awaited<ReturnType<typeof signSweep>>;
  let permit: Awaited<ReturnType<typeof signPermit>>;
  try {
    checkQuote();
    assertCurrent();
    sweepSig = await signSweep(td, secret);
    checkQuote();
    assertCurrent();
    permit = await signPermit(ptd, secret);
    checkQuote();
    assertCurrent();
  } finally {
    zeroize(secret);
    untrackEphemeralSecret(secret);
  }
  // This is the last pre-broadcast checkpoint. Do not reject after submitSweep resolves: the relayer may
  // already have accepted the signed order even if the seller session was locked while the request was in flight.
  assertCurrent();
  checkQuote();
  await i.onBeforeHandoff?.({ relayer: i.manifest.sweepRelayer, nonce: order.nonce, deadline: Number(deadline) });
  // The awaited lock may have waited for another tab: recheck, and release the lock if this order is not posted.
  try {
    assertCurrent();
    checkQuote();
  } catch (error) {
    await i.onHandoffAbandoned?.().catch(() => undefined);
    throw error;
  }
  return await submitSweep(
    i.relayerUrl,
    {
      chainId: i.target.chainId,
      sweep: order,
      sweepSig: sweepSig.signature,
      permit: { value: i.amount, deadline, v: permit.v, r: permit.r, s: permit.s },
      quoteToken: i.quote.quoteToken,
    },
    i.fetchFn,
  );
}

export const DIRECT_SWEEP_REVIEW_TTL_SECONDS = 120;

/** Public terms bound to the exact unsigned transaction. OP Stack fees are outside the signed gas cap. */
export interface DirectSweepReview {
  readonly digest: Hex;
  readonly owner: Address;
  readonly destination: Address;
  readonly sent: bigint;
  /** Gas limit and highest price per unit of gas (wei) in the transaction; `maxGasCost` is their product. */
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxGasCost: bigint;
  readonly feeBudget: bigint;
  readonly simulation: Simulation;
  /** Unix seconds when the review was started, before its first RPC read. */
  readonly reviewedAt: number;
}

/** Start and last check of one review: device clock in seconds, and a page clock in milliseconds that never runs back. */
interface ReviewClock {
  readonly startedWall: number;
  readonly startedMonotonic: number;
  wall: number;
  monotonic: number;
}

/** Reviews built here and not used yet. A copied, edited or already used review is not listed and authorizes nothing. */
const openReviews = new WeakMap<DirectSweepReview, ReviewClock>();

export interface DirectSweepInput {
  readonly target: SweepTarget;
  /** Authenticated manifest: the review policy (allowlist, protocol contracts) is built from it. */
  readonly manifest: DeploymentManifest;
  /** Unix seconds. The view supplies a live clock for every signing checkpoint. */
  readonly nowSeconds?: number | (() => number);
  /** Milliseconds on a clock that cannot be set back. Defaults to `performance.now`. */
  readonly monotonicNow?: () => number;
  /** The terms shown by the direct sweep or same-nonce replacement review, exactly as returned. Good for one call. */
  readonly review?: DirectSweepReview;
  readonly destination: Address;
  /**
   * For ERC-20 the amount to move; for native the whole balance minus every fee (gas, and on OP Stack the L1 data fee)
   * is moved and this is the balance.
   */
  readonly amount: bigint;
  readonly rpc: Rpc;
  /**
   * Re-sign a direct sweep whose handoff outcome is unknown (L2-F2, B-R5): sign with exactly this owner nonce, the
   * locked one, instead of the pending count. Only one transaction per nonce can ever be mined, so the new one can
   * replace the recorded one but never add a second transfer. Refused once a transaction with this nonce is mined.
   */
  readonly replaceNonce?: number;
  /** Revalidates the caller's live review before key derivation, signatures and pre-handoff continuations. */
  readonly assertReviewCurrent?: () => void;
  /**
   * Called with the `unknown-after-handoff` attempt immediately before the signed bytes are handed to the RPC. It must
   * persist the lock (durably, before it resolves); if it throws or rejects, nothing is broadcast and the error propagates.
   */
  readonly onBeforeHandoff?: (attempt: DirectSweepAttempt) => void | Promise<void>;
  /**
   * Called when the review changed while `onBeforeHandoff` was awaited, so nothing is broadcast: releases the lock the
   * hook committed. Never called once the network call started (FABLE-P1 Ordering 7).
   */
  readonly onHandoffAbandoned?: () => Promise<void>;
}

/**
 * Public record of one direct-sweep transaction handed to the RPC (GP-SWEEP-OUTCOME-01). It holds no key material.
 *
 * @remarks `expectedHash` is keccak256 of the exact signed bytes, computed before handoff. `unknown-after-handoff`
 * means the bytes may already be on the network: it is neither success nor proof that nothing was sent.
 */
export interface DirectSweepAttempt {
  readonly chainId: number;
  readonly owner: Address;
  /** Owner nonce of a direct sweep; absent for a relayed sweep (the relayer's account sends it). */
  readonly nonce?: number;
  readonly destination: Address;
  readonly asset: Address | 'native';
  readonly amount: bigint;
  readonly expectedHash: Hex;
  readonly status: 'submitted' | 'unknown-after-handoff' | 'included' | 'reverted';
}

/** On-chain identity of a signed relayed-sweep order: the sweep contract it was signed for, its nonce and deadline. */
export interface RelayedOrderRef {
  readonly relayer: Address;
  readonly nonce: bigint;
  /** Unix seconds; the contract rejects the order once `block.timestamp > deadline`. */
  readonly deadline: number;
}

/**
 * `expired`: a relayed order whose nonce was still unused in a block more than {@link RELAYED_EXPIRY_MARGIN_SECONDS}
 * past its deadline; it can no longer execute. `refused`: the relayer answered with a client error (4xx other than
 * 409), which by its API contract happens before anything is broadcast. `replaced`: a direct sweep none of whose
 * recorded transactions (with a same-nonce re-sign, every attempt) has a receipt while the owner's nonce is already used
 * at the finalized block, so none of them can ever be mined: a transaction this lock does not record was.
 */
export type SweepLockStatus = DirectSweepAttempt['status'] | 'expired' | 'refused' | 'replaced';

/**
 * The fields a signing lock needs; the persisted journal keeps only these (no destination or amount). A direct sweep
 * carries `expectedHash`; a relayed sweep carries `order` and, once the relayer answers, the hash it reported.
 */
export interface SweepLock {
  readonly chainId: number;
  readonly owner: Address;
  readonly nonce?: number;
  readonly expectedHash?: Hex;
  /**
   * A direct lock re-signed with the same nonce (L2-F2): the hashes of the other transactions signed for that nonce.
   * Any one of them, or `expectedHash`, may be the transaction that is mined, so a status check looks for all of them.
   */
  readonly otherHashes?: readonly Hex[];
  readonly order?: RelayedOrderRef;
  readonly status: SweepLockStatus;
}

/** Margin past the order deadline, measured on the finalized block, before an unused nonce counts as expired (clock skew). */
export const RELAYED_EXPIRY_MARGIN_SECONDS = 600;

/** True while an attempt may still land; signing a new transaction from the same address must stay disarmed. */
export function isUnresolvedAttempt(a: { readonly status: SweepLockStatus }): boolean {
  return a.status === 'unknown-after-handoff' || a.status === 'submitted';
}

/** Thrown when the signed bytes were handed to the RPC but the outcome could not be confirmed. */
export class DirectSweepOutcomeUnknownError extends TransactionOutcomeError {
  public readonly attempt: DirectSweepAttempt;
  /** As on {@link DirectSweepResult}: `unavailable` means the bytes were handed off without a dry run; show the warning. */
  public readonly simulation: Simulation;

  public constructor(message: string | MessageDescriptor, attempt: DirectSweepAttempt, simulation: Simulation, code = 'BROADCAST_UNKNOWN') {
    super({
      phase: 'broadcast-unknown', hash: attempt.expectedHash, code,
      message: typeof message === 'string' ? { key: 'transaction.sweep.legacy', values: { detail: message } } : message,
    });
    this.name = 'DirectSweepOutcomeUnknownError';
    this.attempt = attempt;
    this.simulation = simulation;
  }
}

export interface DirectSweepResult {
  readonly hash: Hex;
  readonly sent: bigint;
  readonly maxGasCost: bigint;
  readonly attempt: DirectSweepAttempt;
  /** `unavailable`: the node could not run the dry run, so the transaction was sent without it; show a warning. */
  readonly simulation: Simulation;
}

/**
 * A mined receipt must name the selected RPC's current block at that height. A cancelled check or contradictory
 * evidence stops reconciliation. Only a transient receipt lookup failure may be retried after the nonce is final.
 */
async function readReceipt(rpc: Rpc, hash: Hex): Promise<'included' | 'reverted' | 'absent' | 'unknown' | 'unverified'> {
  let receipt: unknown;
  try {
    receipt = await rpc.request('eth_getTransactionReceipt', [hash]);
  } catch (error) {
    if (error instanceof UserFacingError || (error instanceof ChainAdapterError && error.code === 'ABORTED')) return 'unverified';
    return 'unknown';
  }
  if (receipt === null) return 'absent';
  if (typeof receipt !== 'object' || Array.isArray(receipt)) return 'unverified';
  const r = receipt as { transactionHash?: unknown; status?: unknown; blockNumber?: unknown; blockHash?: unknown };
  if (typeof r.transactionHash !== 'string' || r.transactionHash.toLowerCase() !== hash.toLowerCase() ||
    (r.status !== '0x1' && r.status !== '0x0') ||
    typeof r.blockHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(r.blockHash)) return 'unverified';
  try {
    const height = parseQuantity(r.blockNumber);
    if (!isSupportedBlockHeight(height)) return 'unverified';
    const block = await rpc.request('eth_getBlockByNumber', [`0x${height.toString(16)}`, false]);
    if (block === null || typeof block !== 'object' || Array.isArray(block)) return 'unverified';
    const header = block as { number?: unknown; hash?: unknown };
    if (parseQuantity(header.number) !== height || typeof header.hash !== 'string' ||
      header.hash.toLowerCase() !== r.blockHash.toLowerCase()) return 'unverified';
  } catch {
    return 'unverified';
  }
  return r.status === '0x1' ? 'included' : 'reverted';
}

/**
 * Read-only receipt lookup by the exact expected hash through the configured RPC. A missing receipt, an RPC error or a
 * receipt for another hash leaves the attempt unchanged: absence is never proof that the transaction was not sent.
 */
export async function reconcileDirectSweep<T extends { readonly expectedHash: Hex; readonly status: SweepLockStatus; readonly chainId?: number }>(rpc: Rpc, attempt: T): Promise<T> {
  if (rpc.chainId !== undefined && attempt.chainId !== undefined && rpc.chainId !== attempt.chainId) return attempt;
  const look = await readReceipt(rpc, attempt.expectedHash);
  return look === 'included' || look === 'reverted' ? { ...attempt, status: look } : attempt;
}

async function nonceUsedAt(rpc: Rpc, owner: Address, order: RelayedOrderRef, block: string | { readonly blockHash: Hex; readonly requireCanonical: true }): Promise<boolean> {
  const data = encodeFunctionData({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', args: [owner, order.nonce] });
  const raw = await rpc.request('eth_call', [{ to: order.relayer, data }, block]);
  if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]*$/.test(raw)) throw new Error('invalid eth_call result');
  return decodeFunctionResult({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', data: raw as Hex });
}

/**
 * Read-only resolution of a relayed order from chain state alone (no relayer trust):
 * - executed (`included`) when the sweep contract reports the order's nonce used at `latest`;
 * - `expired` only when the **finalized** block is more than {@link RELAYED_EXPIRY_MARGIN_SECONDS} past the deadline
 *   and the nonce is still unused at that exact canonical block (EIP-1898 `blockHash` + `requireCanonical`), so a
 *   reorg cannot later include the order;
 * - `unknown-after-handoff` when a previously `included` order is no longer used at `latest` before finalized expiry
 *   (for example after a reorg);
 * - otherwise unchanged.
 * @throws {UserFacingError} when the RPC fails or answers malformed data (including no `finalized` support): the
 *   outcome is then unknown and must not be reported as "not executed".
 */
export async function reconcileRelayedOrder<T extends { readonly owner: Address; readonly order?: RelayedOrderRef; readonly status: SweepLockStatus; readonly chainId?: number }>(rpc: Rpc, lock: T): Promise<T> {
  if (rpc.chainId !== undefined && lock.chainId !== undefined && rpc.chainId !== lock.chainId) return lock;
  const order = lock.order;
  if (order === undefined) return lock;
  try {
    if (await nonceUsedAt(rpc, lock.owner, order, 'latest')) return lock.status === 'included' ? lock : { ...lock, status: 'included' };
    const block = (await rpc.request('eth_getBlockByNumber', ['finalized', false])) as { hash?: unknown; timestamp?: unknown } | null;
    if (block === null || typeof block.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(block.hash) || typeof block.timestamp !== 'string') {
      throw new Error('no finalized block');
    }
    if (parseQuantity(block.timestamp) <= BigInt(order.deadline) + BigInt(RELAYED_EXPIRY_MARGIN_SECONDS)) {
      return lock.status === 'included' ? { ...lock, status: 'unknown-after-handoff' } : lock;
    }
    const used = await nonceUsedAt(rpc, lock.owner, order, { blockHash: block.hash as Hex, requireCanonical: true });
    return { ...lock, status: used ? 'included' : 'expired' };
  } catch {
    throw new UserFacingError({ key: 'error.sweep.couldNotCheckTheOrderOnChainTheRPCFailed' });
  }
}

/**
 * Resolves any sweep lock: relayed orders by nonce/deadline (errors propagate), direct sweeps by the exact expected
 * hash's receipt. A legacy hash-only lock without an owner nonce is a relayed sweep recorded before order tracking: a
 * reverted relayer transaction does not consume its order, so `reverted` does not release it. If a previously
 * successful receipt disappears or reverts, restore the lock without offering direct replacement.
 *
 * A direct lock re-signed with the same nonce is looked up by every hash it records: only one transaction per nonce can
 * be mined, so the first one with a receipt settles the lock and becomes its `expectedHash`.
 *
 * A direct lock none of whose hashes has a receipt resolves as `replaced` once the owner's nonce is used at the
 * finalized block: another transaction with that nonce was mined, and none can follow it. That takes an explicit "no
 * receipt" answer for every hash, read after the nonce check; a failed nonce read, or a failed or malformed receipt
 * read, keeps signing locked and reports uncertainty. A submitted or previously `included` transaction that the RPC no
 * longer knows (for example after a reorg) returns to `unknown-after-handoff` and may be re-signed only with its
 * original nonce; a previously `included` transaction still known to the RPC (unmined) returns to `submitted`.
 */
export async function reconcileSweepLock<T extends SweepLock>(rpc: Rpc, lock: T): Promise<T> {
  if (rpc.chainId !== undefined && rpc.chainId !== lock.chainId) {
    throw new UserFacingError({ key: 'error.txGuard.reviewFailed', values: { code: 'RPC_CHAIN_MISMATCH' } });
  }
  if (lock.order !== undefined) return reconcileRelayedOrder(rpc, lock);
  const expectedHash = lock.expectedHash;
  if (expectedHash === undefined) return lock;
  const hashes = [expectedHash, ...(lock.otherHashes ?? [])];
  const first = await readReceipts(rpc, hashes);
  if (lock.nonce === undefined && first.mined?.status !== 'included') {
    if (first.mined === undefined && !first.allAbsent) throw uncertainReceipt();
    // A legacy relay has no order details to prove expiry, and no owner nonce to safely replace.
    return lock.status === 'included' ? { ...lock, status: 'unknown-after-handoff' } : lock;
  }
  if (first.mined !== undefined) {
    return first.mined.status === lock.status && first.mined.hash === expectedHash ? lock : settled(lock, first.mined);
  }
  if (lock.nonce === undefined || !(isUnresolvedAttempt(lock) || lock.status === 'included') || !(await nonceFinal(rpc, lock.owner, lock.nonce))) {
    if (!first.allAbsent) throw uncertainReceipt();
    if (lock.nonce !== undefined && (lock.status === 'submitted' || lock.status === 'included')) {
      if (await transactionsAbsent(rpc, hashes)) {
        // The configured RPC may have forgotten them, but another node may still include one. Keep the same nonce lock.
        return { ...lock, status: 'unknown-after-handoff' };
      }
      if (lock.status === 'included') {
        // Reorged back to unmined while still known to the RPC (or unconfirmed): re-lock signing as submitted.
        return { ...lock, status: 'submitted' };
      }
    }
    return lock;
  }
  // Look once more now that the nonce is final: a receipt for a recorded hash still wins, and an RPC error or a
  // malformed answer proves nothing (B-R1).
  const again = await readReceipts(rpc, hashes);
  if (again.mined !== undefined) return settled(lock, again.mined);
  if (!again.allAbsent) throw uncertainReceipt();
  return { ...lock, status: 'replaced' };
}

function uncertainReceipt(): UserFacingError {
  return new UserFacingError({ key: 'error.sweep.couldNotCheckEveryTransactionReceiptTheOutcomeIsStill' });
}

/** Only explicit null for every recorded hash permits same-nonce recovery; errors and all other answers prove nothing. */
async function transactionsAbsent(rpc: Rpc, hashes: readonly Hex[]): Promise<boolean> {
  try {
    for (const hash of hashes) {
      if (await rpc.request('eth_getTransactionByHash', [hash]) !== null) return false;
    }
    return true;
  } catch {
    return false;
  }
}

interface MinedTx { readonly hash: Hex; readonly status: 'included' | 'reverted' }

/** Receipt reads for every hash, stopping at the first one with a receipt; `allAbsent` only when each answered null. */
async function readReceipts(rpc: Rpc, hashes: readonly Hex[]): Promise<{ readonly mined?: MinedTx; readonly allAbsent: boolean }> {
  let allAbsent = true;
  for (const hash of hashes) {
    const look = await readReceipt(rpc, hash);
    if (look === 'unverified') throw uncertainReceipt();
    if (look === 'included' || look === 'reverted') return { mined: { hash, status: look }, allAbsent: false };
    if (look === 'unknown') allAbsent = false;
  }
  return { allAbsent };
}

/** The lock settled by the transaction that was mined; an earlier attempt's hash becomes `expectedHash`, the rest stay. */
function settled<T extends SweepLock>(lock: T, mined: MinedTx): T {
  if (mined.hash === lock.expectedHash) return { ...lock, status: mined.status };
  const otherHashes = [lock.expectedHash, ...(lock.otherHashes ?? [])].filter((h): h is Hex => h !== undefined && h !== mined.hash);
  return { ...lock, expectedHash: mined.hash, otherHashes, status: mined.status };
}

/** True only when the RPC reports the owner's nonce above `nonce` at the finalized block; a failed read means "not known". */
async function nonceFinal(rpc: Rpc, owner: Address, nonce: number): Promise<boolean> {
  try {
    return parseQuantity(await rpc.request('eth_getTransactionCount', [owner, 'finalized'])) > BigInt(nonce);
  } catch {
    return false;
  }
}

/** Gas of a plain value transfer to an account without code: the intrinsic minimum of every transaction. */
const TRANSFER_GAS = 21_000n;

// The L1 data / operator fee reserve lives in opStackFee.ts so the gas buffer quote (pay.ts) sizes it the same way.
export { OP_STACK_FEE_RESERVE_MULTIPLIER, OP_STACK_GAS_PRICE_ORACLE } from './opStackFee';

/** `eth_estimateGas`; a call the node reports as reverting is refused here, before anything is signed. */
async function estimateGas(rpc: Rpc, call: { readonly from: Address; readonly to: Address; readonly data?: Hex; readonly value?: bigint }): Promise<bigint> {
  const value = call.value === undefined ? {} : { value: `0x${call.value.toString(16)}` };
  let raw: unknown;
  try {
    raw = await rpc.request('eth_estimateGas', [{ from: call.from, to: call.to, ...(call.data === undefined ? {} : { data: call.data }), ...value }]);
  } catch (e) {
    if (reportsRevert(e)) throw new UserFacingError({ key: 'error.sweep.blockedADryRunOfThisTransferFailsItWould' });
    throw e;
  }
  return parseQuantity(raw);
}

/**
 * The owner nonce to sign with: the next one while no transaction from the owner is pending, or for a same-nonce re-sign
 * exactly the locked nonce while unused.
 */
async function sweepNonce(i: DirectSweepInput): Promise<number> {
  const owner = i.target.owner;
  if (i.replaceNonce === undefined) {
    const pending = parseQuantity(await i.rpc.request('eth_getTransactionCount', [owner, 'pending']));
    if (pending > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new UserFacingError({ key: 'error.txGuard.reviewFailed', values: { code: 'RPC_NONCE_OUT_OF_RANGE' } });
    }
    // Only this one-time key can have sent a transaction that is still pending, so another browser (or this one, before
    // its record was lost) already swept. A second sweep of the same funds behind it must not be signed.
    const mined = parseQuantity(await i.rpc.request('eth_getTransactionCount', [owner, 'latest']));
    if (pending > mined) throw new UserFacingError({ key: 'error.sweepState.pending' });
    // The reverse is an inconsistent RPC. The sweep lock would keep a nonce that can never be mined.
    if (pending < mined) throw new UserFacingError({ key: 'error.txGuard.reviewFailed', values: { code: 'RPC_NONCE_BEHIND' } });
    return Number(pending);
  }
  if (!Number.isSafeInteger(i.replaceNonce) || i.replaceNonce < 0) throw new UserFacingError({ key: 'error.sweep.invalidNonceForAReplacementTransaction' });
  const mined = parseQuantity(await i.rpc.request('eth_getTransactionCount', [owner, 'latest']));
  if (mined > BigInt(i.replaceNonce)) {
    throw new UserFacingError({ key: 'error.sweep.aTransactionWithThisNonceIsAlreadyOnChainSo' });
  }
  return i.replaceNonce;
}

function sweepNow(clock: DirectSweepInput['nowSeconds']): number {
  const now = typeof clock === 'function' ? clock() : clock ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 0) throw new UserFacingError({ key: 'error.sweep.theLocalClockIsInvalidRefusingToSignASweep' });
  return now;
}

function sampleReviewClock(i: DirectSweepInput): { readonly wall: number; readonly monotonic: number } {
  return { wall: sweepNow(i.nowSeconds), monotonic: (i.monotonicNow ?? (() => performance.now()))() };
}

/** The limit holds on both clocks, and neither may have gone back since the last check. */
function assertReviewInTime(clock: ReviewClock, i: DirectSweepInput): void {
  const { wall, monotonic } = sampleReviewClock(i);
  const inTime = wall >= clock.wall && monotonic >= clock.monotonic &&
    wall - clock.startedWall <= DIRECT_SWEEP_REVIEW_TTL_SECONDS &&
    monotonic - clock.startedMonotonic <= DIRECT_SWEEP_REVIEW_TTL_SECONDS * 1000;
  if (!inTime) throw new UserFacingError({ key: 'error.sweep.directReviewExpired' });
  clock.wall = wall;
  clock.monotonic = monotonic;
}

async function prepareDirectSweep(i: DirectSweepInput, assertCurrent: () => void) {
  assertSweepChains(i.target.chainId, i.manifest, i.rpc);
  assertCurrent();
  const reviewedAt = sweepNow(i.nowSeconds);
  const { owner, chainId, token } = i.target;
  const gasPrice = parseQuantity(await i.rpc.request('eth_gasPrice', []));
  assertCurrent();
  const { maxFeePerGas, maxPriorityFeePerGas: priority } = sweepFeeFields(gasPrice, chainId);
  const nonce = await sweepNonce(i);
  assertCurrent();
  const nativeBalance = parseQuantity(await i.rpc.request('eth_getBalance', [owner, 'latest']));
  assertCurrent();
  // The native amount is the balance the user explicitly reviewed. A new deposit or withdrawal must require a
  // fresh balance read and consent instead of silently changing the amount this signing action will sweep.
  if (token === 'native' && nativeBalance !== i.amount) {
    throw new UserFacingError({ key: 'error.sweep.yourRPCReturnedAnUnexpectedBalance' });
  }
  let to: Address;
  let data: Hex = '0x';
  let value: bigint;
  let gas: bigint;
  let reserve: bigint;
  if (token === 'native') {
    to = i.destination;
    if (nativeBalance <= TRANSFER_GAS * maxFeePerGas) throw new UserFacingError({ key: 'error.sweep.theBalanceDoesNotCoverTheNetworkFee' });
    // A contract or EIP-7702 destination needs more than 21 000 gas, and Arbitrum's estimate includes its L1 cost.
    // Estimated with the largest value this sweep could send.
    const est = await estimateGas(i.rpc, { from: owner, to, value: nativeBalance - TRANSFER_GAS * maxFeePerGas });
    assertCurrent();
    gas = est <= TRANSFER_GAS ? TRANSFER_GAS : (est * 12n) / 10n;
    const gasCost = gas * maxFeePerGas;
    if (nativeBalance <= gasCost) throw new UserFacingError({ key: 'error.sweep.theBalanceDoesNotCoverTheNetworkFee' });
    // An OP Stack node also charges an L1 data fee (and an operator fee) outside gas * price and refuses a transaction
    // whose total cost exceeds the balance (L2-F2). They are priced on this transaction's unsigned bytes with the
    // largest value it can carry: the value only shrinks, so the encoding never grows.
    reserve = await sweepFeeReserve(i.rpc, { chainId, nonce, maxFeePerGas, maxPriorityFeePerGas: priority, gas, to, value: nativeBalance - gasCost, data });
    assertCurrent();
    if (nativeBalance <= gasCost + reserve) throw new UserFacingError({ key: 'error.sweep.theBalanceDoesNotCoverTheNetworkFeeIncludingThe' });
    value = nativeBalance - gasCost - reserve;
    // The review below caps gas * fee at a share of the amount moved; the L1 data fee counts towards that share too.
    if (reserve > 0n && (gasCost + reserve) * 10_000n > value * BigInt(DIRECT_MAX_FEE_SHARE_BPS)) {
      throw new UserFacingError({ key: 'error.sweep.excessiveFee', values: { maximum: String(DIRECT_MAX_FEE_SHARE_BPS / 100) } });
    }
  } else {
    to = token;
    value = 0n;
    data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [i.destination, i.amount] });
    const est = await estimateGas(i.rpc, { from: owner, to, data });
    assertCurrent();
    const buffered = (est * 12n) / 10n;
    gas = buffered < TRANSFER_GAS ? TRANSFER_GAS : buffered;
    if (nativeBalance < gas * maxFeePerGas) {
      throw new UserFacingError({ key: 'error.sweep.theStealthAddressHasNoNativeCoinForGasUse' });
    }
    // On OP Stack the native coin must also cover the L1 data fee and operator fee of this transfer, priced on its
    // exact unsigned bytes; the node refuses a transaction it cannot pay for, and the sweep lock would jam.
    reserve = await sweepFeeReserve(i.rpc, { chainId, nonce, maxFeePerGas, maxPriorityFeePerGas: priority, gas, to, value, data });
    assertCurrent();
    if (nativeBalance < gas * maxFeePerGas + reserve) {
      throw new UserFacingError({ key: 'error.sweep.theStealthAddressDoesNotHoldEnoughNativeCoinFor' });
    }
  }
  const unsigned = { type: 'eip1559' as const, chainId, nonce, maxFeePerGas, maxPriorityFeePerGas: priority, gas, to, value, data };
  // Review the exact serialized bytes that will be hashed (S3-09): allowlisted token only, capped fee fields.
  const reviewed = parseTransaction(serializeTransaction(unsigned));
  guardTx(
    {
      chainId,
      to: reviewed.to ?? '',
      data: reviewed.data ?? '0x',
      value: reviewed.value ?? 0n,
      from: owner,
      maxFeePerGas: reviewed.maxFeePerGas ?? 0n,
      maxPriorityFeePerGas: reviewed.maxPriorityFeePerGas ?? 0n,
      gasLimit: reviewed.gas ?? 0n,
    },
    {
      kind: 'direct_sweep',
      chainId,
      from: owner,
      token,
      to: i.destination,
      amount: token === 'native' ? value : i.amount,
      maxFeePerGas,
      maxPriorityFeePerGas: priority,
      gasLimit: gas,
    },
    reviewPolicy(i.manifest, chainId, { maxFeeShareBps: DIRECT_MAX_FEE_SHARE_BPS }),
    sweepNow(i.nowSeconds),
  );
  // Dry run with the gas limit that is signed, where the node supports it: a transfer that would revert is never signed
  // (S3-09, S3-19). A node that cannot run it is reported to the caller as a warning, not a refusal (L2-F1).
  const simulation = await simulateCall(i.rpc, { from: owner, to, data, value, gas }, token !== 'native');
  assertCurrent();
  const maxGasCost = gas * maxFeePerGas;
  const review: DirectSweepReview = Object.freeze({
    digest: keccak256(serializeTransaction(unsigned)), owner, destination: i.destination,
    sent: token === 'native' ? value : i.amount, gas, maxFeePerGas, maxGasCost, feeBudget: maxGasCost + reserve,
    simulation, reviewedAt,
  });
  return { unsigned, review };
}

/**
 * Public reads only. No spending key, journal lock or broadcast is needed to review a sweep. The time limit starts
 * before the first read, so fees read by a slow RPC are never older than the limit when they are signed.
 */
export async function reviewDirectSweep(i: DirectSweepInput): Promise<DirectSweepReview> {
  const { wall, monotonic } = sampleReviewClock(i);
  const clock: ReviewClock = { startedWall: wall, startedMonotonic: monotonic, wall, monotonic };
  const { review } = await prepareDirectSweep(i, () => {
    i.assertReviewCurrent?.();
    assertReviewInTime(clock, i);
  });
  openReviews.set(review, clock);
  return review;
}

/**
 * Rebuild the transaction before using its one-time key. A stale review cannot authorize a different handoff, and each
 * review is used up by its first call, whatever the result: a refused or repeated confirmation needs a new review.
 */
export async function directSweep(i: DirectSweepInput): Promise<DirectSweepResult> {
  const assertSessionUnchanged = captureSessionGuard();
  const shown = i.review;
  const clock = shown === undefined ? undefined : openReviews.get(shown);
  if (shown !== undefined) {
    if (clock === undefined) throw new UserFacingError({ key: 'error.sweep.directReviewExpired' });
    openReviews.delete(shown);
  }
  const assertCurrent = (): void => {
    assertSessionUnchanged();
    i.assertReviewCurrent?.();
    if (clock !== undefined) assertReviewInTime(clock, i);
  };
  const { unsigned, review } = await prepareDirectSweep(i, assertCurrent);
  const { chainId, nonce } = unsigned;
  const { digest, owner, destination, sent, maxGasCost, simulation } = review;
  if (shown !== undefined && (shown.digest !== digest || shown.owner !== owner || shown.destination !== destination ||
    shown.sent !== sent || shown.maxGasCost !== maxGasCost || shown.feeBudget !== review.feeBudget || shown.simulation !== simulation)) {
    throw new UserFacingError({ key: 'sweep.reviewChanged' });
  }
  assertCurrent();
  const secret = deriveVerifiedSweepKey(i.target);
  trackEphemeralSecret(secret);
  let raw: Hex;
  try {
    // Check immediately before using the secret to sign, and again before handing the raw transaction to the RPC.
    assertCurrent();
    const sig = await signDigest(digest, secret);
    assertCurrent();
    raw = serializeTransaction(unsigned, { r: sig.r, s: sig.s, yParity: sig.v - 27 });
  } finally {
    zeroize(secret);
    untrackEphemeralSecret(secret);
  }
  // Known before handoff, so an uncertain broadcast can still be tracked by its exact hash (GP-SWEEP-OUTCOME-01).
  const expectedHash = keccak256(raw);
  const attempt: DirectSweepAttempt = { chainId, owner, nonce, destination, asset: i.target.token, amount: sent, expectedHash, status: 'unknown-after-handoff' };
  // Last pre-handoff checkpoint: a failure up to here means the signed bytes never left this page.
  assertCurrent();
  await i.onBeforeHandoff?.(attempt);
  // The awaited lock may have waited for another tab: recheck, and release the lock if nothing is broadcast.
  try {
    assertCurrent();
  } catch (error) {
    await i.onHandoffAbandoned?.().catch(() => undefined);
    throw error;
  }
  let hash: unknown;
  try {
    hash = await i.rpc.request('eth_sendRawTransaction', [raw]);
  } catch (error) {
    // The alert names no hash (#286 item 5); the expected hash is shown with the recorded attempt.
    throw new DirectSweepOutcomeUnknownError(
      { key: 'transaction.sweep.unknown' },
      attempt,
      simulation,
      error instanceof ChainAdapterError ? error.code : 'RPC_HANDOFF_UNKNOWN',
    );
  }
  if (typeof hash !== 'string' || hash.toLowerCase() !== expectedHash) {
    throw new DirectSweepOutcomeUnknownError(
      { key: 'transaction.sweep.hashMismatch' },
      attempt,
      simulation,
      'RPC_HASH_MISMATCH',
    );
  }
  return { hash: expectedHash, sent, maxGasCost, attempt: { ...attempt, status: 'submitted' }, simulation };
}

/**
 * Spec 04: one catalog key per permit pre-flight state, as the Sweep screen words it. `ok_to_permit` and
 * `already_allowed` are not refusals (the relayer skips an already-covered permit and sweeps by allowance); they have
 * text so the table is exhaustive. None of the refusal texts retries automatically.
 */
// The relayed flow only renders the PERMIT_REFUSAL_KEYS subset below. ok_to_permit and already_allowed never arrive as
// relayer refusals (an already-covered permit is skipped and the sweep uses the allowance). nonce_consumed, sig_invalid
// and unsupported_token arrive as the relayer's diagnosed classes permit_nonce_consumed, permit_signature_invalid and
// permit_unsupported_token (it re-checks the signature after a failed permit-path simulation); the table stays
// exhaustive over PermitState (pinned by sweep.test.ts):
export const SWEEP_PERMIT_STATE_KEYS: Readonly<Record<PermitState, MessageKey>> = {
  ok_to_permit: 'sweep.permit.ok',
  already_allowed: 'sweep.permit.alreadyAllowed',
  nonce_consumed: 'sweep.permit.nonceConsumed',
  sig_invalid: 'sweep.permit.failed',
  expired: 'sweep.permit.expired',
  unsupported_token: 'sweep.permit.unsupported',
};

/**
 * Relayer refusal classes (apps/relayer service.ts) that concern the permit or the owner's failure budget. While a
 * permit is in use the relayer reports every `simulation_reverted` and `token_transfer_failed` (SafeERC20FailedOperation,
 * UnexpectedBalanceDelta, e.g. a fee-on-transfer token) as `permit_failed`. That class therefore proves only that the
 * pre-broadcast simulation failed with a permit in use: the permit (bad signature, spent nonce, non-standard token) or
 * the token transfer itself may be the cause. It gets its own text, which names both without claiming which, and not
 * the `sig_invalid` text, which says the token rejected the permit. When the relayer can diagnose the permit itself it
 * answers with one of the specific `permit_nonce_consumed` / `permit_signature_invalid` / `permit_unsupported_token`
 * classes instead, which reuse the matching PermitState texts.
 */
// Rendered by Sweep.tsx through sweepPermitRefusalKey:
const PERMIT_REFUSAL_KEYS: Readonly<Record<string, MessageKey>> = {
  permit_expired: 'sweep.permit.expired',
  permit_failed: 'sweep.permit.simulationFailed',
  permit_not_supported: 'sweep.permit.unsupported',
  permit_nonce_consumed: 'sweep.permit.nonceConsumed',
  permit_signature_invalid: 'sweep.permit.failed',
  permit_unsupported_token: 'sweep.permit.unsupported',
  permit_value_too_low: 'sweep.permit.valueTooLow',
  insufficient_allowance: 'sweep.permit.noAllowance',
  owner_failure_limit: 'sweep.permit.ownerFailureLimit',
};

/** The Sweep message key for a relayer permit/grief refusal, or `undefined` for anything else (shown generically). */
export function sweepPermitRefusalKey(e: unknown): MessageKey | undefined {
  if (!(e instanceof RelayerRefusedError) || e.code === undefined || !e.beforeBroadcast) return undefined;
  return Object.hasOwn(PERMIT_REFUSAL_KEYS, e.code) ? PERMIT_REFUSAL_KEYS[e.code] : undefined;
}

/**
 * Spec 04 section 2 step 3: only a bad/unsupported/missing permit offers the direct-sweep (owner pays gas) fallback.
 * A relayer `permit_failed` may be a bad permit, so it offers the fallback too; it never retries on its own.
 *
 * `sweep.permit.nonceConsumed` deliberately does not: the nonce was spent by the owner's own key (or a front-runner)
 * and no allowance covers the sweep, so its text is shown as is and the owner decides what to do next.
 */
export function sweepPermitSuggestsDirect(key: MessageKey): boolean {
  return key === 'sweep.permit.failed' || key === 'sweep.permit.simulationFailed' || key === 'sweep.permit.unsupported' || key === 'sweep.permit.noAllowance';
}

// i18n-use: error.sweep.directReviewExpired sweep.reviewChanged error.sweep.aTransactionWithThisNonceIsAlreadyOnChainSo error.sweep.blockedADryRunOfThisTransferFailsItWould error.sweep.blockedTheDerivedKeyDoesNotControlThatAddress error.sweep.blockedThisAddressLooksAlmostIdenticalToAnAddressYou error.sweep.couldNotCheckEveryTransactionReceiptTheOutcomeIsStill error.sweep.couldNotCheckTheOrderOnChainTheRPCFailed error.sweep.couldNotReadTheL1DataFeeFromThisChain error.sweep.enterAValidDestinationAddress0xMixedCaseAddressesMust error.sweep.excessiveFee error.sweep.invalidNonceForAReplacementTransaction error.sweep.setARelayerURLInSettingsOrSweepDirectly error.sweep.theBalanceDoesNotCoverTheNetworkFee error.sweep.theBalanceDoesNotCoverTheNetworkFeeIncludingThe error.sweep.theDestinationMustDifferFromTheStealthAddress error.sweep.theDestinationMustNotBeAGhostPayContractOrThe error.sweep.theDestinationMustNotBeATokenContract error.sweep.theLocalClockIsInvalidRefusingToSignASweep error.sweep.theRelayerAskedForAFeeAboveThePublishedCap error.sweep.theRelayerFeeAddressDoesNotMatchTheDeploymentFee error.sweep.theRelayerFeeAddressIsUnacceptable error.sweep.theRelayerFeeIsAboveThePublishedCapForThis error.sweep.theRelayerQuoteHasAlreadyExpired error.sweep.theRelayerQuoteHasExpiredOrIsAboutToRequest error.sweep.theStealthAddressDoesNotHoldEnoughNativeCoinFor error.sweep.theStealthAddressHasNoNativeCoinForGasUse error.sweep.yourRPCReturnedAnUnexpectedBalance sweep.permit.alreadyAllowed sweep.permit.expired sweep.permit.failed sweep.permit.noAllowance sweep.permit.nonceConsumed sweep.permit.ok sweep.permit.ownerFailureLimit sweep.permit.simulationFailed sweep.permit.unsupported sweep.permit.valueTooLow transaction.sweep.hashMismatch transaction.sweep.legacy transaction.sweep.unknown
