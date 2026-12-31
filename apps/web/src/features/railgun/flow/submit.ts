import { createChainReader, readAllowance, type AuthorizedSubmission } from '@ghostpay/settlement-railgun';
import { keccak256, zeroAddress, type Hex } from 'viem';
import type { WalletAttempt } from '../../../lib/duplicateAttemptJournal';
import { SubmissionMismatchError, WalletBroadcastError, WalletRequestRejectedError, type TxRequest, type WalletAttemptOptions, type WalletSession } from '../../../lib/wallet';
import { LOCAL_CHAIN } from '../config/local-config';
import type { JsonRpc, WalletDeps } from '../contract';
import type { StepKind } from './records';

/** A transaction is not the authorized one, or the wallet is not on its chain or not on the account that it was made for. Nothing was handed over. */
export class SubmitError extends Error {
  public override readonly name = 'SubmitError';
  public constructor() {
    super('the transaction does not match the authorized payment');
  }
}

export interface SendStep { readonly kind: StepKind; readonly tx: { readonly chainId: number; readonly to: Hex; readonly data: Hex; readonly value: bigint } }
/** The authorized transactions of one payment, in order. Only in memory: a lock or a reload drops it. */
export interface Sendable {
  readonly intentDigest: string;
  readonly proxy: Hex;
  readonly token: Hex;
  /** The account that the payment was authorized for. Another one would make a payment that the record does not know. */
  readonly from: string;
  /** The amount of the payment in base units. A deposit needs an allowance of this size. */
  readonly amount: bigint;
  /** keccak256 of every calldata that the journal recorded for this payment. */
  readonly txKeccak: readonly string[];
  readonly steps: readonly SendStep[];
  /** Unix seconds: the end of the quote. */
  readonly expiresAt: number;
}

function check(s: Omit<Sendable, 'steps'>, step: SendStep | undefined): asserts step is SendStep {
  if (step === undefined) throw new SubmitError();
  const { tx, kind } = step;
  if (tx.chainId !== LOCAL_CHAIN || tx.value !== 0n || tx.to.toLowerCase() !== (kind === 'approval' ? s.token : s.proxy) || !s.txKeccak.includes(keccak256(tx.data))) throw new SubmitError();
}

/**
 * Takes a copy of what `authorize` returned. At most one approval of the token and then one call of the proxy, both without value, on
 * the local chain, with calldata that the journal knows.
 * @throws SubmitError
 */
export function sendableOf(a: AuthorizedSubmission, rules: { readonly proxy: string; readonly token: string; readonly from: string; readonly amount: bigint; readonly txKeccak: readonly string[] }): Sendable {
  const n = a.transactions.length;
  if (n < 1 || n > 2) throw new SubmitError();
  const base = { intentDigest: a.intentDigest, proxy: rules.proxy.toLowerCase() as Hex, token: rules.token.toLowerCase() as Hex, from: rules.from.toLowerCase(), amount: rules.amount, txKeccak: rules.txKeccak, expiresAt: a.fees.expiresAt };
  const steps = a.transactions.map((t, i): SendStep => {
    const step: SendStep = Object.freeze({ kind: i === n - 1 ? 'settlement' : 'approval', tx: Object.freeze({ chainId: t.chainId, to: t.to, data: t.data, value: t.value }) });
    check(base, step);
    return step;
  });
  return Object.freeze({ ...base, steps: Object.freeze(steps) });
}

export const sendScope = (intentDigest: string, index: number): string => `railgun:${intentDigest}:${String(index)}`;
const options = (intentDigest: string, index: number): WalletAttemptOptions => ({ kind: 'transaction', logicalAction: true, scope: sendScope(intentDigest, index) });

/** The key of a logical action depends on the chain and the scope only, so it can be built again after a reload. */
export const attemptKeyOf = (wallet: Pick<WalletDeps, 'attemptKey'>, intentDigest: string, index: number): string =>
  wallet.attemptKey({ chainId: LOCAL_CHAIN, account: zeroAddress }, { to: zeroAddress, data: '0x', value: 0n }, options(intentDigest, index));

/** The hash that the wallet returned for this step, also when it came after a lock. */
export function recordedHash(wallet: Pick<WalletDeps, 'attemptKey'>, attempts: readonly WalletAttempt[], intentDigest: string, index: number): string | null {
  const key = attemptKeyOf(wallet, intentDigest, index);
  return attempts.find((a) => a.key === key && a.hash !== undefined)?.hash?.toLowerCase() ?? null;
}

export type StepOutcome =
  | { readonly k: 'sent'; readonly hash: string }
  /** `refused`: the wallet had the request and the user said no. The attempt record stays until a retry clears it. */
  | { readonly k: 'not-sent'; readonly refused: boolean; readonly error: unknown }
  /** The wallet had the request and nobody knows the end. Never "failed". */
  | { readonly k: 'unknown'; readonly error: unknown };

/**
 * Checks one step again and gives it to the wallet through the disclosure and the attempt journal of the app. `beforeRequest` runs after
 * the disclosure, which can stay open for a long time, and before the request; the rules are checked once more after it. Never rejects.
 */
export async function sendStep(wallet: Pick<WalletDeps, 'send'>, session: WalletSession, s: Sendable, index: number, assertCurrent: () => void, beforeRequest: () => Promise<void>): Promise<StepOutcome> {
  let handedOver = false;
  try {
    const step = s.steps[index];
    check(s, step);
    if (session.chainId !== LOCAL_CHAIN || session.account.toLowerCase() !== s.from) throw new SubmitError();
    const request: TxRequest = { to: step.tx.to, data: step.tx.data, value: step.tx.value };
    const hash = await wallet.send(session, request, assertCurrent, { ...options(s.intentDigest, index), beforeAttemptReservation: beforeRequest, onWalletRequest: () => { handedOver = true; } });
    return { k: 'sent', hash: hash.toLowerCase() };
  } catch (error) {
    if (error instanceof WalletBroadcastError) return { k: 'sent', hash: error.hash.toLowerCase() };
    if (error instanceof WalletRequestRejectedError) return { k: 'not-sent', refused: handedOver, error };
    return handedOver ? { k: 'unknown', error } : { k: 'not-sent', refused: false, error };
  }
}

/**
 * Whether the approval of `s` is on the chain. The shield is sent only after `confirmed`.
 *
 * The wallet can replace the approval that it named (a speed-up), or name the hash of another transaction. The named hash then never
 * gets a receipt of this approval. So the token is always asked: an allowance that covers the amount is all that the shield needs
 * (V5-FIX-1). The wallet also lets the user lower the amount. Then the approval is on the chain, and the shield would fail there and
 * cost its fee: `too-low` (W6-APPROVAL-1). `unknown`: neither of the two in time, or the chain could not be read.
 */
export async function approvalState(
  poll: WalletDeps['pollReceipt'], rpc: Pick<JsonRpc, 'request'>, hash: string, s: Pick<Sendable, 'token' | 'from' | 'proxy' | 'amount'>, sleep: (ms: number) => Promise<void>, attempts?: number,
): Promise<'confirmed' | 'reverted' | 'too-low' | 'unknown'> {
  const from = s.from as Hex;
  try {
    const r = await poll(rpc, hash as Hex, s.token, sleep, attempts, { standardApproval: true, expectedFrom: from }).catch((e: unknown) => {
      if (e instanceof SubmissionMismatchError) return undefined;
      throw e;
    });
    if (r !== undefined && r.status !== 'success') return 'reverted';
    if ((await readAllowance(createChainReader(rpc), s.token, from, s.proxy)) >= s.amount) return 'confirmed';
    return r === undefined ? 'unknown' : 'too-low';
  } catch {
    return 'unknown';
  }
}
