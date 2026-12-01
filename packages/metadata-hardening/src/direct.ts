import { parseCompressedPoint } from '@ghostpay/core-crypto';
import { encodeFunctionData, isAddress, parseAbi } from 'viem';
import { assertTestnetChain, MetadataHardeningError, requireInput } from './guard.js';
import { fail, isBytes, requireBigint, requireRecord, UINT256_MAX } from './validate.js';

const ANNOUNCER_ABI = parseAbi(['function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)']);
const ERC20_ABI = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);
/** Router metadata is 57 bytes; this bounds a direct announcement's calldata, not a protocol rule. */
const MAX_METADATA_BYTES = 1024;

/** One transaction request produced by {@link buildDirectPayment}. */
export interface DirectCall {
  readonly label: 'transfer' | 'announce';
  readonly to: string;
  readonly data: string;
  readonly value: bigint;
}

/** Input for {@link buildDirectPayment}. */
export interface DirectPaymentInput {
  readonly chainId: number;
  /** Standard ERC-5564 announcer from the manifest; never the router. */
  readonly announcer: string;
  /** The router address, so it can be refused as a target. */
  readonly routerAddress: string;
  readonly stealthAddress: string;
  readonly asset: { readonly kind: 'native' } | { readonly kind: 'erc20'; readonly token: string };
  readonly amount: bigint;
  /** 33-byte compressed ephemeral key. */
  readonly ephemeralPublicKey: Uint8Array;
  /** Metadata whose first byte is the view tag (1 byte for MH-ANN-3), at most 1024 bytes. */
  readonly metadata: Uint8Array;
}

/** Result of {@link buildDirectPayment}. */
export interface DirectPayment {
  /**
   * Exactly the announce call, then the transfer call: two separate transactions, sent in this order
   * (see the caller contract on {@link buildDirectPayment}).
   */
  readonly calls: readonly [DirectCall, DirectCall];
  /** Pre-signing warning (MH-FEE-1 R2). */
  readonly warning: string;
}

const WARNING =
  'No GhostPay fee, no router protection (no minimum-received or deadline check), and the amount is unverified by the receiver until read from the chain. ' +
  'Your wallet address, the amount, the token and the time stay public.';

const TYPED_ARRAY_LENGTH: (this: Uint8Array) => number = (() => {
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype) as object, 'length');
  const get: unknown = desc === undefined ? undefined : Reflect.get(desc, 'get');
  return get as (this: Uint8Array) => number;
})();

/**
 * Copies a (possibly cross-realm) `Uint8Array` through its internal slots only: the intrinsic
 * `length` getter and integer indexing, which an own property, iterator or subclass cannot change.
 */
function snapshot(b: Uint8Array): Uint8Array {
  const len = TYPED_ARRAY_LENGTH.call(b);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = b[i] as number;
  return out;
}

function bytesToHexString(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += (b[i] as number).toString(16).padStart(2, '0');
  return s;
}

function addr(a: unknown): string {
  // `isAddress` tests a regex, which would coerce an object with a `toString` to a string.
  if (typeof a !== 'string' || !isAddress(a, { strict: true }) || /^0x0{40}$/.test(a)) {
    throw new MetadataHardeningError('INVALID_INPUT', 'invalid address');
  }
  return a;
}

/**
 * MH-FEE-1: builds the two calls of a direct (no router) payment: `announce(1, stealth,
 * ephemeralPubKey, metadata)` on the standard announcer, then the asset transfer to the stealth
 * address.
 *
 * @remarks Hides: the fee transfer/`FeeCollected` and router-topic enumeration (the log `caller` is
 * the payer). Does NOT hide payer, amount, token or time. Two txs can be separated in time.
 * Nothing is signed or sent here (pure calldata). Every field is re-checked at runtime: an unknown
 * `asset.kind` is rejected (it must never fall through to a native-value transfer), `amount` is a
 * bigint in 1..2^256-1, key and metadata are `Uint8Array`s.
 *
 * Caller contract: the two calls are separate transactions and never atomic. Funds without their
 * announcement sit at an address the receiver never finds; an announcement without funds is
 * harmless (the receiver's balance read decides "paid"). So:
 * 1. Persist `stealthAddress`, `ephemeralPublicKey` and `metadata` before sending anything: they
 *    are the only way to find or re-announce the payment.
 * 2. Check that `eth_getCode(announcer)` is not `0x`: a call to an address without code succeeds
 *    and emits nothing.
 * 3. Send `calls[0]` (announce); send `calls[1]` (transfer) only after the announce receipt shows
 *    success.
 *
 * @throws {MetadataHardeningError} `UNSUPPORTED_CHAIN`, `INVALID_INPUT` (also when the stealth
 * address, token and announcer are not three different addresses), `LIMIT_EXCEEDED` (metadata over
 * 1024 bytes), `POLICY_REJECTED` if the announcer or any target equals the router.
 * @security Testnet only. Builder output goes to the user's wallet for explicit approval.
 */
export function buildDirectPayment(input: DirectPaymentInput): DirectPayment {
  requireRecord(input, 'payment input');
  assertTestnetChain(input.chainId);
  const announcer = addr(input.announcer);
  const router = addr(input.routerAddress);
  const stealth = addr(input.stealthAddress);
  // Each member is read exactly once into a local: a getter cannot answer the check and the encoder differently.
  const amount: unknown = input.amount;
  requireBigint(amount, 'amount');
  requireInput(amount > 0n && amount <= UINT256_MAX, 'amount out of range');
  const asset: unknown = input.asset;
  requireRecord(asset, 'asset');
  const kind: unknown = asset.kind;
  if (kind !== 'native' && kind !== 'erc20') fail('unsupported asset kind');
  const token = kind === 'erc20' ? addr(asset.token) : undefined;
  if (!isBytes(input.ephemeralPublicKey)) fail('ephemeral key must be a Uint8Array');
  // Snapshot both byte inputs once (no iterator, getter or later mutation): the bytes checked are
  // exactly the bytes encoded.
  const ephemeralKey = snapshot(input.ephemeralPublicKey);
  try {
    parseCompressedPoint(ephemeralKey);
  } catch {
    throw new MetadataHardeningError('INVALID_INPUT', 'ephemeral key is not a valid compressed point');
  }
  if (!isBytes(input.metadata)) fail('metadata needs the view tag byte');
  const metadata = snapshot(input.metadata);
  if (metadata.length < 1) fail('metadata needs the view tag byte');
  if (metadata.length > MAX_METADATA_BYTES) throw new MetadataHardeningError('LIMIT_EXCEEDED', 'metadata is too long');
  const lower = (s: string): string => s.toLowerCase();
  if ([announcer, stealth, token].some((t) => t !== undefined && lower(t) === lower(router))) {
    throw new MetadataHardeningError('POLICY_REJECTED', 'direct payment must not target the router');
  }
  // The announcer must be a distinct contract: an announce sent to the stealth address or the token
  // succeeds without emitting the event, so the payment is never found.
  if (lower(announcer) === lower(stealth) || (token !== undefined && (lower(announcer) === lower(token) || lower(stealth) === lower(token)))) {
    throw new MetadataHardeningError('POLICY_REJECTED', 'announcer, stealth address and token must be distinct');
  }
  const hex = (b: Uint8Array): `0x${string}` => `0x${bytesToHexString(b)}`;
  try {
    const transfer: DirectCall =
      token === undefined
        ? { label: 'transfer', to: stealth, data: '0x', value: amount }
        : {
            label: 'transfer',
            to: token,
            data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [stealth as `0x${string}`, amount] }),
            value: 0n,
          };
    const announce: DirectCall = {
      label: 'announce',
      to: announcer,
      data: encodeFunctionData({
        abi: ANNOUNCER_ABI,
        functionName: 'announce',
        args: [1n, stealth as `0x${string}`, hex(ephemeralKey), hex(metadata)],
      }),
      value: 0n,
    };
    // Announcement first: if the second transaction never lands, no funds are stranded (EV-1).
    return { calls: [announce, transfer], warning: WARNING };
  } catch {
    // viem error text embeds the encoded arguments; never forward it.
    throw new MetadataHardeningError('INVALID_INPUT', 'could not encode the payment calls');
  }
}
