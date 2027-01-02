/**
 * The only place this feature signs and broadcasts. The depositing (stealth) key is derived just before signing from the
 * public announcement and wiped right after (D10); it is never stored, shown or posted to a worker.
 */
import { signDigest, type RpcClient } from '@ghostpay/chain-adapters';
import { zeroize, type PublicAnnouncement } from '@ghostpay/core-crypto';
import type { PreparedTx, TxReceiptLike, Vault } from '@ghostpay/external-pools';
import { TxNotSentError, type TxSender } from '@ghostpay/external-pools-privacypools';
import { keccak256, parseTransaction, serializeTransaction, type Address, type Hex } from 'viem';
import { UserFacingError, type MessageDescriptor } from '../../lib/errors';
import type { ScanMatch } from '../../lib/scanClient';
import { sweepFeeFields, sweepFeeReserve } from '../../lib/opStackFee';
import { captureSessionGuard, trackEphemeralSecret, untrackEphemeralSecret } from '../../lib/session';
import { deriveVerifiedSweepKey, isUnresolvedAttempt } from '../../lib/sweep';
import { simulateCall } from '../../lib/txGuard';
import { getSweepAttempt, isSweepJournalBroken } from '../../state';
import { SEPOLIA, assertSameTx, type TxFields } from './review';

/** Nothing was broadcast, so the deposit or ragequit can simply be tried again. */
export class NotSentError extends TxNotSentError {
  public constructor(public readonly translation: MessageDescriptor) {
    super(new UserFacingError(translation).message);
    this.name = 'NotSentError';
  }
}

export interface SenderOptions {
  readonly rpc: Pick<RpcClient, 'chainId' | 'request'>;
  /** S1, the depositing address. */
  readonly owner: Address;
  readonly announcement: PublicAnnouncement;
  /** Exactly what the user approved, in send order. */
  readonly reviewed: readonly TxFields[];
  /** The fee per gas the review showed as the maximum. Nothing that offers more is signed. */
  readonly maxFeePerGas: bigint;
  /** Seller vault step-up, when the loaded keys require it. */
  readonly assertAuthorized?: () => void;
  /** Called right before a transaction goes to the node: from here on it may be mined. */
  readonly onSending?: (tx: PreparedTx) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly maxPolls?: number;
}

let poolVault: Pick<Vault, 'unlocked'> | undefined;

/**
 * The pool vault the workspace runs on. A sender keeps the one bound when it was made and broadcasts nothing once that
 * is locked, also for a transaction no session journals.
 */
export function bindPoolVault(vault: Pick<Vault, 'unlocked'>): void {
  poolVault = vault;
}

const POLL_MS = 4000;
const POLLS = 75;
const CONFIRMATIONS = 2;
/**
 * Gas set aside for each transaction that follows in the same plan. A token deposit cannot be estimated before its
 * approval is mined; the Sepolia fork qualification measured about 750,000.
 */
export const FOLLOW_UP_GAS = 1_200_000n;

interface RawReceipt {
  readonly transactionHash: Hex;
  readonly status: Hex;
  readonly blockNumber: Hex;
  readonly from: Address;
  readonly to: Address;
  readonly logs: readonly { address: Address; topics: Hex[]; data: Hex; logIndex: Hex; blockNumber: Hex; transactionHash: Hex }[];
}

/** The bound a review shows: what a signature would offer now, and half as much again for the price to move. */
export async function feeCeiling(rpc: Pick<RpcClient, 'request' | 'chainId'>): Promise<bigint> {
  const price = BigInt(await rpc.request('eth_gasPrice', []) as Hex);
  return (sweepFeeFields(price, rpc.chainId).maxFeePerGas * 3n) / 2n;
}

export function depositorSender(o: SenderOptions): TxSender {
  const assertSession = captureSessionGuard();
  const vault = poolVault;
  const assertCurrent = (): void => {
    if (vault?.unlocked === false) throw new NotSentError({ key: 'privacyPools.error.notSent' });
    assertSession();
    o.assertAuthorized?.();
  };
  let next = 0;
  const quantity = async (method: string, params: unknown[]): Promise<bigint> => BigInt(await o.rpc.request(method, params) as Hex);

  async function sign(tx: PreparedTx): Promise<{ raw: Hex; hash: Hex }> {
    const approved = o.reviewed[next];
    if (approved === undefined) throw new NotSentError({ key: 'privacyPools.error.reviewMismatch' });
    assertSameTx(tx, approved);
    next += 1;
    assertCurrent();
    const chainId = o.rpc.chainId;
    const attempt = getSweepAttempt(chainId, o.owner);
    if (isSweepJournalBroken() || (attempt !== undefined && isUnresolvedAttempt(attempt))) {
      throw new NotSentError({ key: 'privacyPools.error.sweepBusy' });
    }
    const pending = await quantity('eth_getTransactionCount', [o.owner, 'pending']);
    if (pending !== await quantity('eth_getTransactionCount', [o.owner, 'latest'])) throw new NotSentError({ key: 'privacyPools.error.pendingTx' });
    const call = { from: o.owner, to: tx.to, data: tx.data, value: `0x${tx.value.toString(16)}` };
    const gas = (await quantity('eth_estimateGas', [call]) * 12n) / 10n;
    const { maxFeePerGas, maxPriorityFeePerGas } = sweepFeeFields(await quantity('eth_gasPrice', []), chainId);
    if (maxFeePerGas > o.maxFeePerGas) throw new NotSentError({ key: 'privacyPools.error.feeBound' });
    const unsigned = {
      type: 'eip1559' as const, chainId, nonce: Number(pending), maxFeePerGas, maxPriorityFeePerGas, gas, to: tx.to, value: tx.value, data: tx.data,
    };
    const reserve = await sweepFeeReserve(o.rpc, unsigned);
    // Checked for the whole plan before its first transaction, so an approval is not sent for a deposit that cannot follow.
    const later = BigInt(o.reviewed.length - next) * FOLLOW_UP_GAS * maxFeePerGas;
    if (await quantity('eth_getBalance', [o.owner, 'latest']) < tx.value + gas * maxFeePerGas + reserve + later) {
      throw new NotSentError({ key: later === 0n ? 'privacyPools.error.funds' : 'privacyPools.error.fundsBoth' });
    }
    await simulateCall(o.rpc, { from: o.owner, to: tx.to, data: tx.data, value: tx.value, gas });
    const serialized = serializeTransaction(unsigned);
    // What is signed must parse back to what was reviewed.
    const parsed = parseTransaction(serialized);
    assertSameTx({ from: o.owner, chainId: parsed.chainId ?? 0, to: parsed.to ?? '0x', data: parsed.data ?? '0x', value: parsed.value ?? 0n }, approved);
    assertCurrent();
    const secret = deriveVerifiedSweepKey({ chainId, token: 'native', owner: o.owner, announcement: o.announcement });
    trackEphemeralSecret(secret);
    try {
      const sig = await signDigest(keccak256(serialized), secret);
      assertCurrent();
      const raw = serializeTransaction(unsigned, { r: sig.r, s: sig.s, yParity: sig.v - 27 });
      return { raw, hash: keccak256(raw) };
    } finally {
      zeroize(secret);
      untrackEphemeralSecret(secret);
    }
  }

  async function receiptFor(hash: Hex): Promise<TxReceiptLike> {
    for (let poll = 0; poll < (o.maxPolls ?? POLLS); poll++) {
      const r = await o.rpc.request('eth_getTransactionReceipt', [hash]).catch(() => null) as RawReceipt | null;
      const isLogsArray = (value: unknown): boolean => Array.isArray(value);
      if (
        r !== null &&
        typeof r.transactionHash === 'string' &&
        r.transactionHash.toLowerCase() === hash.toLowerCase() &&
        (r.status === '0x0' || r.status === '0x1') &&
        typeof r.blockNumber === 'string' &&
        /^0x[0-9a-fA-F]+$/.test(r.blockNumber) &&
        isLogsArray(r.logs)
      ) {
        try {
          const blockNumber = BigInt(r.blockNumber);
          const head = await quantity('eth_blockNumber', []).catch(() => null);
          if (head !== null) {
            const confirmations = Number(head - blockNumber) + 1;
            if (confirmations >= CONFIRMATIONS) {
              const logs = r.logs.map((l) => {
                if (typeof l.logIndex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(l.logIndex) || typeof l.blockNumber !== 'string' || !/^0x[0-9a-fA-F]+$/.test(l.blockNumber)) {
                  throw new Error('malformed receipt log');
                }
                return { ...l, logIndex: Number(l.logIndex), blockNumber: BigInt(l.blockNumber) };
              });
              return {
                transactionHash: hash, blockNumber, from: r.from, to: r.to, status: r.status === '0x1' ? 'success' : 'reverted', confirmations,
                logs,
              };
            }
          }
        } catch {
          // Malformed receipt fields: keep polling and fail closed as unknownOutcome.
        }
      }
      await o.sleep(POLL_MS);
    }
    throw new UserFacingError({ key: 'privacyPools.error.unknownOutcome' });
  }

  return async (tx, onBroadcast) => {
    let signed: { raw: Hex; hash: Hex };
    try {
      signed = await sign(tx);
      await onBroadcast(signed.hash);
      assertCurrent();
    } catch (e) {
      if (e instanceof TxNotSentError) throw e;
      throw new NotSentError(e instanceof UserFacingError && e.translation !== undefined ? e.translation : { key: 'privacyPools.error.notSent' });
    }
    o.onSending?.(tx);
    try {
      const sent = await o.rpc.request('eth_sendRawTransaction', [signed.raw]);
      if (typeof sent !== 'string' || sent.toLowerCase() !== signed.hash.toLowerCase()) throw new Error('hash mismatch');
    } catch {
      throw new UserFacingError({ key: 'privacyPools.error.unknownOutcome' });
    }
    return receiptFor(signed.hash);
  };
}

/** The non-secret reference the vault keeps so S1 can be derived again for a ragequit: the public announcement. */
export function encodeSignerRef(a: PublicAnnouncement): string {
  return JSON.stringify({
    schemeId: String(a.schemeId ?? 1n), stealthAddress: a.stealthAddress, ephemeralPublicKey: a.ephemeralPublicKey, metadata: a.metadata,
  });
}

export function parseSignerRef(ref: string): PublicAnnouncement {
  const bad = (): never => { throw new UserFacingError({ key: 'privacyPools.error.signerRef' }); };
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(ref) as Record<string, unknown>;
  } catch {
    return bad();
  }
  const { schemeId, stealthAddress, ephemeralPublicKey, metadata } = v;
  const hex = (x: unknown): x is Hex => typeof x === 'string' && /^0x[0-9a-fA-F]*$/.test(x);
  if (typeof schemeId !== 'string' || !/^\d+$/.test(schemeId) || !hex(stealthAddress) || !hex(ephemeralPublicKey) || !hex(metadata)) return bad();
  return { schemeId: BigInt(schemeId), stealthAddress, ephemeralPublicKey, metadata };
}

/**
 * What S1 is derived from: the vault's reference, or the loaded scan match. A vault restored from a backup made before the
 * deposit has no reference and seed recovery cannot write one, so the scan is then the way to return the note (D9).
 */
export async function signerAnnouncement(
  vault: Pick<Vault, 'getSignerRef'>, matches: readonly ScanMatch[], depositor: Address,
): Promise<PublicAnnouncement> {
  const ref = await vault.getSignerRef(depositor);
  if (ref !== undefined) return parseSignerRef(ref);
  // Any asset: the key belongs to the address, not to what it received.
  const match = matches.find((m) => m.chainId === SEPOLIA && m.stealthAddress.toLowerCase() === depositor.toLowerCase());
  if (match === undefined) throw new UserFacingError({ key: 'privacyPools.error.needScan' });
  const { schemeId, ephemeralPublicKey, metadata } = match.announcement;
  return { schemeId, stealthAddress: match.stealthAddress, ephemeralPublicKey, metadata };
}
