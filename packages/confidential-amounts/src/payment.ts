import { decodeEventLog, getAddress, isAddress, type Address, type Hex } from 'viem';
import { ROUTER_ABI, TOKEN_ABI } from './abi.js';

/** Seller-side verdict on a confidential payment after (or before) decryption (CT-PAY-6). */
export type PaymentStatus = 'unconfirmed' | 'confirmed' | 'underpaid' | 'failed_insufficient_balance';

/**
 * Classifies a confidential payment.
 * @param expectedNet Invoice net amount in base units.
 * @param decrypted Decrypted amount, or `undefined` while the seller has not decrypted yet.
 * @returns `unconfirmed` until decrypted; `failed_insufficient_balance` for a decrypted 0 (silent zero
 * transfer); `confirmed` for `>= expectedNet`; `underpaid` otherwise.
 * @security Never mark a payment paid from the announcement alone: the handle may decrypt to 0, and a handle that
 * decrypts to any value may not belong to a real payment. Classify only handles that passed
 * {@link verifyPaymentProvenance}.
 */
export function classifyPayment(expectedNet: bigint, decrypted: bigint | undefined): PaymentStatus {
  if (decrypted === undefined) return 'unconfirmed';
  if (decrypted === 0n) return 'failed_insufficient_balance';
  return decrypted >= expectedNet ? 'confirmed' : 'underpaid';
}

/** Warning keys for a public wrap amount (CT-UX-2, CT-UX-4). */
export type WrapWarning = 'CT_WRAP_PUBLIC' | 'CT_WRAP_EQUALS_GROSS' | 'CT_WRAP_NOT_ROUND';

/**
 * Warnings to show before a wrap, whose amount is public on-chain.
 * @param wrapAmount Amount to wrap (base units).
 * @param invoiceGross Gross amount of the invoice about to be paid, if known.
 * @param roundUnit Denomination considered "round" (default 10^6 = 1 whole 6-decimal token).
 */
export function wrapWarnings(wrapAmount: bigint, invoiceGross?: bigint, roundUnit = 1_000_000n): WrapWarning[] {
  const out: WrapWarning[] = ['CT_WRAP_PUBLIC'];
  if (invoiceGross !== undefined && wrapAmount === invoiceGross) out.push('CT_WRAP_EQUALS_GROSS');
  if (roundUnit > 0n && wrapAmount % roundUnit !== 0n) out.push('CT_WRAP_NOT_ROUND');
  return out;
}

/** A raw receipt log (`eth_getTransactionReceipt` shape, address + topics + data). */
export interface PaymentLog {
  readonly address: string;
  readonly topics: readonly Hex[];
  readonly data: Hex;
}

/** Pinned identities a confidential payment must come from. */
export interface PinnedPayment {
  /** Pinned `GhostPayConfidentialRouter`. */
  readonly router: string;
  /** Pinned confidential (ERC-7984) token. */
  readonly token: string;
  /** Seller's one-time stealth address. */
  readonly stealth: string;
  /** Net-amount handle named by the announcement. */
  readonly handle: Hex;
}

/** Outcome of {@link verifyPaymentProvenance}. */
export type ProvenanceResult = 'verified' | 'missing-router-event' | 'missing-token-transfer' | 'invalid-input';

/** Most logs one receipt may present (bounds work on hostile input). */
export const MAX_RECEIPT_LOGS = 1024;
const HANDLE_RE = /^0x[0-9a-fA-F]{64}$/;

// Read only required own data fields: receipt/pin objects may have accessors or proxy traps.
// Callers contain descriptor failures at the input or individual-log boundary.
function ownData(value: unknown, key: PropertyKey): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function boundedArrayLength(value: unknown, maximum: number): number | undefined {
  if (!Array.isArray(value)) return undefined;
  const length = ownData(value, 'length');
  return typeof length === 'number' && Number.isInteger(length) && length >= 0 && length <= maximum
    ? length : undefined;
}

function isWord(value: unknown): value is Hex {
  return typeof value === 'string' && value.length === 66 && HANDLE_RE.test(value);
}

function snapshotTopics(value: unknown, count: 2 | 4): [Hex, ...Hex[]] | undefined {
  if (boundedArrayLength(value, count) !== count) return undefined;
  const topics: Hex[] = [];
  for (let i = 0; i < count; i += 1) {
    const topic = ownData(value, String(i));
    if (!isWord(topic)) return undefined;
    topics.push(topic);
  }
  return topics as [Hex, ...Hex[]];
}

function pinnedAddress(value: unknown): Address | undefined {
  // Same rules as the manifest parser: EIP-55 or all-lowercase, and never zero.
  return typeof value === 'string' && value.length === 42 && isAddress(value, { strict: true }) && !/^0x0{40}$/i.test(value)
    ? getAddress(value) : undefined;
}

function sameAddress(a: unknown, b: Address): boolean {
  return typeof a === 'string' && a.length === 42 && isAddress(a, { strict: false }) && getAddress(a) === b;
}

/**
 * Checks that a receipt really carries a GhostPay confidential payment of `handle` to `stealth`: the pinned router's
 * `ConfidentialPayment(token, handle)` AND the pinned token's `ConfidentialTransfer(router, stealth, handle)`.
 * Decrypting an announced handle proves nothing by itself: anyone who owns a ciphertext can `FHE.allow` it to the
 * stealth address and the token, and anyone can call the ERC-5564 announcer. Only handles that pass this check may be
 * decrypted and classified with {@link classifyPayment}.
 * @security Never throws on hostile logs; malformed entries are ignored.
 */
export function verifyPaymentProvenance(logs: readonly PaymentLog[], pinned: PinnedPayment): ProvenanceResult {
  let logCount: number;
  let router: Address;
  let token: Address;
  let stealth: Address;
  let handle: string;
  try {
    const length = boundedArrayLength(logs, MAX_RECEIPT_LOGS);
    if (length === undefined) return 'invalid-input';
    const rawHandle = ownData(pinned, 'handle');
    const rawRouter = ownData(pinned, 'router');
    const rawToken = ownData(pinned, 'token');
    const rawStealth = ownData(pinned, 'stealth');
    if (!isWord(rawHandle) || /^0x0{64}$/.test(rawHandle)) return 'invalid-input';
    const pinnedRouter = pinnedAddress(rawRouter);
    const pinnedToken = pinnedAddress(rawToken);
    const pinnedStealth = pinnedAddress(rawStealth);
    if (!pinnedRouter || !pinnedToken || !pinnedStealth) return 'invalid-input';
    logCount = length;
    router = pinnedRouter;
    token = pinnedToken;
    stealth = pinnedStealth;
    handle = rawHandle.toLowerCase();
  } catch {
    return 'invalid-input';
  }
  let routerEvent = false;
  let tokenTransfer = false;
  for (let i = 0; i < logCount; i += 1) {
    try {
      const log = ownData(logs, String(i));
      const address = ownData(log, 'address');
      if (sameAddress(address, router)) {
        // ConfidentialPayment has one indexed address and one non-indexed bytes32.
        const data = ownData(log, 'data');
        if (!isWord(data)) continue;
        const topics = snapshotTopics(ownData(log, 'topics'), 2);
        if (!topics) continue;
        const ev = decodeEventLog({ abi: ROUTER_ABI, topics, data, strict: true });
        if (ev.eventName === 'ConfidentialPayment' && getAddress(ev.args.token) === token && ev.args.netHandle.toLowerCase() === handle) {
          routerEvent = true;
        }
      } else if (sameAddress(address, token)) {
        // ConfidentialTransfer has three indexed fields and no non-indexed data.
        const data = ownData(log, 'data');
        if (data !== '0x') continue;
        const topics = snapshotTopics(ownData(log, 'topics'), 4);
        if (!topics) continue;
        const ev = decodeEventLog({ abi: TOKEN_ABI, topics, data, strict: true });
        if (
          ev.eventName === 'ConfidentialTransfer' &&
          getAddress(ev.args.from) === router &&
          getAddress(ev.args.to) === stealth &&
          ev.args.amount.toLowerCase() === handle
        ) {
          tokenTransfer = true;
        }
      }
    } catch {
      // unrelated or malformed log: ignore
    }
  }
  if (!routerEvent) return 'missing-router-event';
  if (!tokenTransfer) return 'missing-token-transfer';
  return 'verified';
}
