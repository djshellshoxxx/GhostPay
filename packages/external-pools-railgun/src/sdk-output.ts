import { ExternalPoolError, fail } from '@ghostpay/external-pools';
import { decodeFunctionData, encodeFunctionData, pad, zeroAddress, type Address, type Hex } from 'viem';
import { SNARK_SCALAR_FIELD, TOKEN_ERC20, UNSHIELD_NORMAL, railgunAbi } from './abi.js';
import type { PoiStatus, PopulatedTx } from './types.js';
import { isHexBytes, isNonZeroAddress } from './validate.js';

/** Checks on what the third-party SDK port returns. Nothing in here trusts the port. */

const POI_STATUSES: readonly PoiStatus[] = ['valid', 'pending', 'blocked', 'unsupported'];

export const sdkReject = (m: string): never => fail('SDK_OUTPUT_REJECTED', `Railgun SDK output rejected: ${m}`);

/**
 * Runs one call into the SDK port or the chain reader.
 *
 * @security The error text is dropped: SDK errors may quote key material and RPC errors may quote a URL with a key
 *   (EP-VAULT-1). Errors that already are an `ExternalPoolError` pass through.
 */
export async function guarded<T>(what: string, call: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof ExternalPoolError) throw e;
    return fail('STATE_UNAVAILABLE', `the Railgun ${what} call failed`);
  }
}

/**
 * Waits at most `ms` for a call. A late answer, a rejection and a throw all give `fallback`.
 * No timer and no unhandled rejection stay behind.
 */
export async function within<T, F>(ms: number, call: () => T | Promise<T>, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<F>((resolve) => {
    timer = setTimeout(() => { resolve(fallback); }, ms);
  });
  try {
    return await Promise.race([(async () => call())().catch(() => fallback), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads the named fields of an SDK object once each. A getter that throws gives a fixed text instead of its own. */
export function readFields<K extends string>(v: unknown, keys: readonly K[], what: string): Readonly<Record<K, unknown>> {
  if (typeof v !== 'object' || v === null) return sdkReject(`${what} is not an object`);
  try {
    return Object.fromEntries(keys.map((k) => [k, (v as Record<string, unknown>)[k]])) as Record<K, unknown>;
  } catch {
    return sdkReject(`${what} cannot be read`);
  }
}

/** Reads every field once, so the values that were checked are the values that are used. */
export function snapshotTx(tx: PopulatedTx, proxy: Address, what: 'shield' | 'unshield'): PopulatedTx {
  const { to, data, value } = readFields(tx, ['to', 'data', 'value'], `${what} transaction`);
  if (!isNonZeroAddress(to) || to.toLowerCase() !== proxy.toLowerCase()) {
    return fail('MANIFEST_MISMATCH', `the SDK ${what} transaction does not target the pinned Railgun proxy`);
  }
  if (value !== 0n) return sdkReject(`${what} transaction carries value`);
  if (!isHexBytes(data)) return sdkReject('calldata is not hex');
  return Object.freeze({ to: proxy, data, value });
}

/**
 * Decodes `data` as `name` and refuses everything but the canonical encoding. viem accepts trailing bytes and
 * out-of-range narrow integers; the contract would revert or read them differently.
 */
function decodeCanonical<N extends 'shield' | 'transact'>(data: Hex, name: N) {
  let f;
  let again: Hex;
  try {
    f = decodeFunctionData({ abi: railgunAbi, data });
    again = encodeFunctionData({ abi: railgunAbi, functionName: f.functionName, args: f.args });
  } catch {
    return sdkReject(`calldata does not decode as ${name}`);
  }
  if (again.toLowerCase() !== data.toLowerCase()) return sdkReject('calldata is not canonically encoded');
  if (f.functionName !== name) return sdkReject(`not a ${name} call`);
  return f as Extract<typeof f, { functionName: N }>;
}

/** EP-RG-2: the shield transaction targets the pinned proxy and shields exactly the requested token and amount. */
export function checkShieldTx(raw: PopulatedTx, proxy: Address, token: Address, amount: bigint): PopulatedTx {
  const tx = snapshotTx(raw, proxy, 'shield');
  const reqs = decodeCanonical(tx.data, 'shield').args[0];
  const only = reqs[0];
  if (reqs.length !== 1 || only === undefined) return sdkReject('expected exactly one shield request');
  const p = only.preimage;
  if (p.token.tokenType !== TOKEN_ERC20 || p.token.tokenSubID !== 0n) return sdkReject('not a plain ERC-20 shield');
  if (p.token.tokenAddress.toLowerCase() !== token.toLowerCase()) return sdkReject('token differs from the request');
  if (p.value !== amount) return sdkReject('amount differs from the request');
  const npk = BigInt(p.npk);
  if (npk === 0n || npk >= SNARK_SCALAR_FIELD) return sdkReject('note public key is out of range');
  return tx;
}

export interface UnshieldRules {
  readonly proxy: Address;
  readonly chainId: number;
  readonly token: Address;
  readonly destination: Address;
  /** Largest accepted unshield value (the note amount). */
  readonly maxValue: bigint;
  /** The user sends the transaction, so no broadcaster gas terms may be in it. */
  readonly selfSent: boolean;
}

/**
 * EP-RG-5: exactly one transaction, one plain unshield of the note token to the chosen address, on this chain.
 *
 * @security `REDIRECT` is refused: the proof then commits to `msg.sender`, so whoever submits the transaction can change
 *   the destination (RailgunLogic.sol `validateTransaction`). A second transaction is refused because its private outputs
 *   cannot be checked here. Private outputs of the one transaction (change, broadcaster fee) are not checked either:
 *   `@ghostpay/settlement-railgun` does that against the note preimages.
 * @returns `exactCoin` is false when the wallet spends more than one coin or makes a private output that nobody asked for,
 *   which is change. Then it did not use a coin of exactly the note amount.
 */
export function checkUnshieldTx(raw: PopulatedTx, r: UnshieldRules): { readonly tx: PopulatedTx; readonly value: bigint; readonly exactCoin: boolean } {
  const tx = snapshotTx(raw, r.proxy, 'unshield');
  const txs = decodeCanonical(tx.data, 'transact').args[0];
  const u = txs[0];
  if (txs.length !== 1 || u === undefined) return sdkReject('expected exactly one transaction');
  const bp = u.boundParams;
  if (bp.unshield !== UNSHIELD_NORMAL) return sdkReject('expected a plain unshield');
  if (bp.chainID !== BigInt(r.chainId)) return sdkReject('transaction is bound to another chain');
  if (bp.adaptContract !== zeroAddress || BigInt(bp.adaptParams) !== 0n) return sdkReject('relay adapt calls are not supported');
  if (r.selfSent && bp.minGasPrice !== 0n) return sdkReject('a self-sent transaction carries a minimum gas price');
  const p = u.unshieldPreimage;
  if (p.npk.toLowerCase() !== pad(r.destination.toLowerCase() as Hex, { size: 32 })) return sdkReject('the unshield destination is not the chosen address');
  if (p.token.tokenType !== TOKEN_ERC20 || p.token.tokenSubID !== 0n || p.token.tokenAddress.toLowerCase() !== r.token.toLowerCase()) {
    return sdkReject('the unshield token differs from the note token');
  }
  if (p.value > r.maxValue || p.value === 0n) return sdkReject('the unshield value is outside the note amount');
  // One nullifier per spent coin, one commitment per output. The unshield is the last output (RailgunLogic.sol).
  const [coins, outputs] = [u.nullifiers.length, u.commitments.length];
  if (coins === 0 || outputs === 0) return sdkReject('the transaction spends nothing or has no output');
  return { tx, value: p.value, exactCoin: coins === 1 && outputs <= (r.selfSent ? 1 : 2) };
}

/** EP-RG-7: a status this adapter does not know is refused, never read as "fine". */
export function checkPoiStatus(s: unknown): PoiStatus {
  return POI_STATUSES.find((x) => x === s) ?? sdkReject('unknown proof-of-innocence status');
}
