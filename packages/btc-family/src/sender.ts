import { bytesToNumberBE } from '@noble/curves/utils.js';
import { decodeAddress } from './address.js';
import {
  compress,
  hasEvenY,
  K_MAX,
  modN,
  mulG,
  pointFromCompressed,
  scalarBytes,
  ser32,
  strictScalar,
  taggedHash,
  toHex,
  xOnly,
} from './ecc.js';
import { fail } from './errors.js';
import { isRecord, requireOwnProp, snapshotArray, snapshotScalar } from './guards.js';
import {
  assertFundsAllowed,
  defineChainParams,
  type ChainParams,
  type InputType,
} from './params.js';
import { CURVE_ORDER, wrapSecret, zeroize, type CompressedPoint, type SecretScalar } from './secret.js';
import { smallestOutpoint, type Outpoint } from './tx.js';

/** A private key of an input that is eligible for shared secret derivation. */
export interface SenderKey {
  /**
   * For P2WPKH, P2SH-P2WPKH and P2PKH: the key behind the spent key hash. For P2TR: the
   * private key of the taproot OUTPUT key (the tweaked key), not the internal key.
   */
  readonly privateKey: SecretScalar;
  /**
   * Script type of the spent output. `p2tr` keys are negated here if their public key has odd y.
   * Must be listed in the chain's `eligibleInputTypes`.
   */
  readonly type: InputType;
}

/** Per-transaction sender values shared by every recipient group. */
export interface SenderContext {
  /** `a = a_1 + ... + a_n` after taproot negation. */
  readonly inputPrivateKeySum: SecretScalar;
  /** `A = a * G`. */
  readonly inputPublicKey: CompressedPoint;
  /** `input_hash = hash_BIP0352/Inputs(outpoint_L || A)`. */
  readonly inputHash: SecretScalar;
}

/**
 * Builds the sender context: key sum with taproot parity handling and `input_hash`.
 *
 * @param params Chain parameters (input eligibility).
 * @param keys Private keys of the transaction inputs that are eligible (at least one).
 * @param outpoints ALL inputs of the transaction (eligible or not): `outpoint_L` is the smallest of these.
 * @returns The context.
 * @throws {BtcFamilyError} `NO_ELIGIBLE_INPUTS`, `INELIGIBLE_INPUT_TYPE`, `INPUT_SUM_ZERO`, `INPUT_HASH_INVALID`, `INVALID_INPUT`, `INVALID_SCALAR`, `INVALID_PARAMS`.
 * @security Returns the summed input private key. No constant-time guarantee in JavaScript;
 * intermediates are zeroized best-effort.
 */
export function buildSenderContext(
  params: ChainParams,
  keys: readonly SenderKey[],
  outpoints: readonly Outpoint[],
): SenderContext {
  const chain = defineChainParams(params);
  const snappedKeys: { privateKey: Uint8Array; type: InputType }[] = [];
  let sumBytes: Uint8Array | undefined;
  let h: Uint8Array | undefined;
  try {
    const rawKeys = snapshotArray(
      keys,
      (item) => {
        if (!isRecord(item)) return fail('INVALID_INPUT');
        const type = requireOwnProp(item, 'type', 'INVALID_INPUT');
        const privateKey = requireOwnProp(item, 'privateKey', 'INVALID_INPUT');
        if (typeof type !== 'string' || !chain.eligibleInputTypes.includes(type as InputType)) {
          return fail('INELIGIBLE_INPUT_TYPE');
        }
        return { type: type as InputType, rawKey: privateKey };
      },
      Number.MAX_SAFE_INTEGER,
      'INVALID_INPUT',
    );
    if (rawKeys.length === 0) return fail('NO_ELIGIBLE_INPUTS');
    for (const k of rawKeys) {
      snappedKeys.push({ privateKey: snapshotScalar(k.rawKey, 'INVALID_SCALAR'), type: k.type });
    }
    const outpointL = smallestOutpoint(outpoints);
    let sum = 0n;
    for (const k of snappedKeys) {
      let d = bytesToNumberBE(k.privateKey);
      if (k.type === 'p2tr' && !hasEvenY(mulG(d))) d = CURVE_ORDER - d;
      sum = modN(sum + d);
    }
    if (sum === 0n) return fail('INPUT_SUM_ZERO');
    sumBytes = scalarBytes(sum);
    const pub = compress(mulG(sum));
    h = taggedHash('BIP0352/Inputs', outpointL, pub);
    if (strictScalar(h) === null) return fail('INPUT_HASH_INVALID');
    return { inputPrivateKeySum: wrapSecret(sumBytes), inputPublicKey: pub, inputHash: wrapSecret(h) };
  } finally {
    if (h !== undefined) zeroize(h);
    if (sumBytes !== undefined) zeroize(sumBytes);
    for (const k of snappedKeys) zeroize(k.privateKey);
  }
}

/**
 * `ecdh_shared_secret = input_hash * a * B_scan`, compressed.
 *
 * @security Anyone holding this value can find the payment outputs of this transaction for this
 * recipient; treat as confidential. Not constant-time.
 */
export function senderEcdhSharedSecret(ctx: SenderContext, scanPublicKey: Uint8Array): CompressedPoint {
  if (!isRecord(ctx)) return fail('INVALID_INPUT');
  const rawHash = requireOwnProp(ctx, 'inputHash', 'INVALID_INPUT');
  const rawSum = requireOwnProp(ctx, 'inputPrivateKeySum', 'INVALID_INPUT');
  const hashCopy = snapshotScalar(rawHash, 'INVALID_SCALAR');
  let sumCopy: Uint8Array | undefined;
  try {
    sumCopy = snapshotScalar(rawSum, 'INVALID_SCALAR');
    const scalar = modN(bytesToNumberBE(hashCopy) * bytesToNumberBE(sumCopy));
    return compress(pointFromCompressed(scanPublicKey).multiply(scalar));
  } finally {
    if (sumCopy !== undefined) zeroize(sumCopy);
    zeroize(hashCopy);
  }
}

/** A derived taproot output for one requested recipient. */
export interface SilentPaymentOutput {
  /** Index into the `recipients` list given to {@link createSilentPaymentOutputs}. */
  readonly recipientIndex: number;
  /** 32-byte x-only output key `P = B_m + t_k * G`. */
  readonly xOnlyPublicKey: Uint8Array;
  /** Counter `k` used within the recipient's `B_scan` group. */
  readonly k: number;
}

/** Parameters of {@link createSilentPaymentOutputs}. */
export interface CreateOutputsParams {
  /** Chain parameters: HRP every recipient must carry, eligible input types. */
  readonly chain: ChainParams;
  /** Eligible input keys (see {@link SenderKey}). */
  readonly inputs: readonly SenderKey[];
  /** Every outpoint spent by the transaction, eligible or not. */
  readonly outpoints: readonly Outpoint[];
  /** Silent payment addresses; repeat an address to create several outputs for it. */
  readonly recipients: readonly string[];
}

/**
 * Sender-side output derivation (BIP-352 "Creating outputs").
 *
 * @remarks Recipients are grouped by `B_scan`; inside a group the counter `k` increases in the
 * order the recipients were given (so labeled addresses of one receiver get distinct outputs).
 * All returned outputs MUST be present in the final transaction or the receiver cannot find the
 * later ones. A fresh derivation is required if inputs change (RBF). Fails closed: a group above
 * `K_max` (2323), a zero key sum, or an invalid hash/tweak aborts everything.
 *
 * @param params Chain, inputs, outpoints and recipients.
 * @returns One output per recipient entry, in recipient order.
 * @throws {BtcFamilyError} `INVALID_ADDRESS`, `NETWORK_MISMATCH`, `UNSUPPORTED_VERSION`,
 * `GROUP_LIMIT_EXCEEDED`, `EXPERIMENTAL_CHAIN`, `TWEAK_INVALID`, `DERIVED_KEY_INVALID`, plus those of {@link buildSenderContext}.
 * @security Handles the summed input private key; JavaScript offers no constant-time or
 * guaranteed-erasure behaviour. Run only in the sender's own signing environment.
 */
export function createSilentPaymentOutputs(params: CreateOutputsParams): SilentPaymentOutput[] {
  if (!isRecord(params)) return fail('INVALID_INPUT');
  const rawChain = requireOwnProp(params, 'chain', 'INVALID_INPUT') as ChainParams;
  const rawInputs = requireOwnProp(params, 'inputs', 'INVALID_INPUT') as readonly SenderKey[];
  const rawOutpoints = requireOwnProp(params, 'outpoints', 'INVALID_INPUT') as readonly Outpoint[];
  const rawRecipients = requireOwnProp(params, 'recipients', 'INVALID_INPUT');

  const chain = defineChainParams(rawChain);
  assertFundsAllowed(chain);
  const recipients = snapshotArray(rawRecipients, (r) => r as string, Number.MAX_SAFE_INTEGER, 'INVALID_ADDRESS');
  const decoded = recipients.map((r) => decodeAddress(chain, r));
  const ctx = buildSenderContext(chain, rawInputs, rawOutpoints);
  try {
    const groups = new Map<string, number[]>();
    decoded.forEach((d, i) => {
      const key = toHex(d.scanPublicKey);
      const g = groups.get(key);
      if (g === undefined) groups.set(key, [i]);
      else g.push(i);
    });
    for (const g of groups.values()) if (g.length > K_MAX) return fail('GROUP_LIMIT_EXCEEDED');

    const result: SilentPaymentOutput[] = new Array<SilentPaymentOutput>(decoded.length);
    for (const indices of groups.values()) {
      const first = decoded[indices[0] as number];
      if (first === undefined) return fail('INVALID_INPUT');
      const shared = senderEcdhSharedSecret(ctx, first.scanPublicKey);
      try {
        indices.forEach((recipientIndex, k) => {
          const t = taggedHash('BIP0352/SharedSecret', shared, ser32(k));
          let tk: bigint | null;
          try {
            tk = strictScalar(t);
          } finally {
            zeroize(t);
          }
          if (tk === null) return fail('TWEAK_INVALID');
          const dest = decoded[recipientIndex];
          if (dest === undefined) return fail('INVALID_INPUT');
          const p = pointFromCompressed(dest.spendPublicKey).add(mulG(tk));
          if (p.is0()) return fail('DERIVED_KEY_INVALID');
          result[recipientIndex] = { recipientIndex, xOnlyPublicKey: xOnly(p), k };
        });
      } finally {
        zeroize(shared);
      }
    }
    return result;
  } finally {
    zeroize(ctx.inputPrivateKeySum, ctx.inputHash);
  }
}
