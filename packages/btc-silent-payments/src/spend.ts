import { schnorr } from '@noble/curves/secp256k1.js';
import { Address, NETWORK, OutScript, TEST_NETWORK, Transaction } from '@scure/btc-signer';
import { decodeSilentPaymentAddress, type SilentPaymentNetwork } from './address.js';
import { pointFromCompressed, toHex, xOnly } from './ecc.js';
import { fail, SilentPaymentError } from './errors.js';
import { publicKeyOf } from './keys.js';
import { spendPrivateKey } from './receiver.js';
import { buildSenderContext, createSilentPaymentOutputs, senderEcdhSharedSecret, silentPaymentOutputsFromShares } from './sender.js';
import { parseCompressedPoint, secretScalarFromBytes, zeroize, type CompressedPoint, type SecretScalar } from './secret.js';

const TYPED_ARRAY_PROTO = Reflect.getPrototypeOf(Uint8Array.prototype) as object;
const TA_TAG = (Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, Symbol.toStringTag) as { readonly get: (this: unknown) => string | undefined }).get;
const TA_LEN = (Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'length') as { readonly get: (this: unknown) => number }).get;
const TA_BUF = (Reflect.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'buffer') as { readonly get: (this: unknown) => ArrayBufferLike }).get;
const AB_LEN = (Reflect.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength') as { readonly get: (this: unknown) => number }).get;

function isUnsharedUint8Array(v: unknown, expectedLen?: number): v is Uint8Array {
  if (!ArrayBuffer.isView(v)) return false;
  try {
    if (TA_TAG.call(v) !== 'Uint8Array') return false;
    const buf = TA_BUF.call(v);
    AB_LEN.call(buf);
    if ((buf as { readonly detached?: boolean }).detached === true) return false;
    const len = TA_LEN.call(v);
    return expectedLen === undefined ? true : len === expectedLen;
  } catch {
    return false;
  }
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/** A detected silent-payment output the wallet can spend (key-path, BIP-341/BIP-352). */
export interface SpendableOutput {
  /** Funding txid, display (RPC / explorer) order hex. */
  readonly txid: string;
  readonly vout: number;
  readonly amountSats: bigint;
  /** 32-byte x-only output key (the scanner's `FoundOutput.xOnlyPublicKey`). */
  readonly xOnlyPublicKey: Uint8Array;
  /** `FoundOutput.spendTweak`; already includes the label tweak for labeled outputs (incl. change, m = 0). */
  readonly spendTweak: SecretScalar;
}

/** A payment: a regular bitcoin address or a silent payment address (`sp1` / `tsp1`). */
export interface SpendDestination {
  readonly address: string;
  /** Amount in satoshis. Omit on the single destination of a sweep. */
  readonly amountSats?: bigint;
}

/** Parameters of {@link buildSpendTransaction}. */
export interface BuildSpendParams {
  /** Outputs to sweep, at least one; all are spent. */
  readonly outputs: readonly SpendableOutput[];
  /** `b_spend`. */
  readonly spendSecret: SecretScalar;
  /** Payments. One destination with no `amountSats` = sweep everything (minus fee) to it, with no change. */
  readonly destinations: readonly SpendDestination[];
  /**
   * Fresh change address supplied by the caller: a regular address, or the wallet's own
   * silent payment change address (label 0, see `changeAddress()`), which is derived per transaction.
   * Required unless sweeping.
   */
  readonly changeAddress?: string;
  /** Fee rate in sat/vB (fractional allowed, e.g. 1.5). Caller-supplied; this package has no fee oracle. */
  readonly feeRate: number;
  readonly network: SilentPaymentNetwork;
  /** With `network: 'testnet'`: use `bcrt` instead of `tb` for regular addresses (bitcoind regtest). Default false. */
  readonly regtest?: boolean;
  /**
   * Outputs and change below this are rejected / folded into the fee. Default {@link DUST_LIMIT_SATS} (546),
   * which is also the hard minimum: a lower value is raised to it.
   */
  readonly dustLimitSats?: bigint;
  /** Signal BIP-125 replaceability. Default true. */
  readonly rbf?: boolean;
  /**
   * Spec 11 fee guard: a fee above 50% of the inputs is refused (`FEE_TOO_HIGH`) unless this is `true`.
   * {@link MAX_FEE_RATE_SAT_PER_VB} stays enforced either way. Default false.
   */
  readonly forceHighFee?: boolean;
}

/** Result of {@link buildSpendTransaction}. */
export interface SpendResult {
  /** Signed, not finalized PSBT (BIP-174) with `tapKeySig` set on every input. */
  readonly psbt: Uint8Array;
  /** Final network-serialized transaction. */
  readonly rawTx: Uint8Array;
  readonly txid: string;
  readonly feeSats: bigint;
  readonly vsize: number;
  /** Change amount, or 0n when there is no change output. */
  readonly changeSats: bigint;
  /** Output index of the change output, or `null`. */
  readonly changeIndex: number | null;
}

/** Consensus-style dust floor (Core's 546 sat): the hard minimum for every output this package creates. */
export const DUST_LIMIT_SATS = 546n;
/**
 * Wallet-policy dust threshold (spec 11, default 1000 sat): detected outputs below it are hidden from sweeps by
 * `selectOutputsForSweep` unless the caller overrides. The scanner still reports them.
 */
export const DEFAULT_WALLET_DUST_SATS = 1000n;
/** Safety cap against fat-finger fee rates; `forceHighFee` does not lift it. */
export const MAX_FEE_RATE_SAT_PER_VB = 10_000;
const MAX_INPUTS = 5_000;
const P2TR_SCRIPT_LEN = 34;
const SATS_MAX = 21_000_000n * 100_000_000n;

function varintLen(n: number): number {
  return n < 0xfd ? 1 : n <= 0xffff ? 3 : 5;
}

/**
 * Virtual size of a transaction that spends `nInputs` P2TR key-path outputs with 64-byte
 * (SIGHASH_DEFAULT) signatures to outputs with the given scriptPubKey lengths. Exact, not an upper bound.
 */
export function estimateKeyPathVsize(nInputs: number, outputScriptLengths: readonly number[]): number {
  const nOut = outputScriptLengths.length;
  let weight = 4 * (4 + varintLen(nInputs) + varintLen(nOut) + 4) + 2; // version, counts, locktime; marker+flag
  weight += nInputs * (4 * 41 + 66); // outpoint 36 + empty scriptSig 1 + sequence 4; witness: count 1 + len 1 + sig 64
  for (const len of outputScriptLengths) weight += 4 * (8 + varintLen(len) + len);
  return Math.ceil(weight / 4);
}

function feeFor(feeRate: number, vsize: number): bigint {
  const milli = BigInt(Math.round(feeRate * 1000));
  if (milli === 0n) return fail('INVALID_INPUT');
  return (milli * BigInt(vsize) + 999n) / 1000n;
}

/** Effective output dust limit: the caller's value, never below {@link DUST_LIMIT_SATS}. */
function dustLimit(v: bigint | undefined): bigint {
  if (v === undefined) return DUST_LIMIT_SATS;
  if (typeof v !== 'bigint' || v < 0n) return fail('INVALID_INPUT');
  return v > DUST_LIMIT_SATS ? v : DUST_LIMIT_SATS;
}

/** Spec 11: a fee above half of the inputs needs an explicit `forceHighFee`. Exactly half is allowed. */
function checkFeeShare(fee: bigint, total: bigint, forceHighFee: boolean | undefined): void {
  if (fee * 2n > total && forceHighFee !== true) return fail('FEE_TOO_HIGH');
}

function isSilentPaymentAddress(address: string): boolean {
  return /^t?sp1/i.test(address);
}

const REGTEST_NETWORK: typeof NETWORK = { ...TEST_NETWORK, bech32: 'bcrt' };

function btcNetwork(n: SilentPaymentNetwork, regtest = false): typeof NETWORK {
  if (n === 'mainnet') return NETWORK;
  return regtest ? REGTEST_NETWORK : TEST_NETWORK;
}

const SPENDABLE_DEST_TYPES = new Set(['wpkh', 'wsh', 'tr', 'pkh', 'sh']);

function scriptOf(address: string, network: SilentPaymentNetwork, regtest: boolean): Uint8Array {
  try {
    const decoded = Address(btcNetwork(network, regtest)).decode(address);
    if (!SPENDABLE_DEST_TYPES.has(decoded.type)) return fail('INVALID_ADDRESS');
    return OutScript.encode(decoded);
  } catch {
    return fail('INVALID_ADDRESS');
  }
}

function amount(v: unknown): bigint {
  if (typeof v !== 'bigint' || v <= 0n || v > SATS_MAX) return fail('INVALID_AMOUNT');
  return v;
}

/** @internal Validates a satoshi amount: a `bigint` in [1, 21e6 BTC]; throws `INVALID_AMOUNT`. */
export const checkAmountSats: (v: unknown) => bigint = amount;

interface PlannedOutput {
  readonly address: string;
  readonly isSp: boolean;
  readonly amountSats: bigint;
}

/**
 * Verifies the BIP-340 signature of every input of a finalized or PSBT-derived transaction
 * against the BIP-341 key-path sighash, using noble directly (independent of the signer's own check).
 *
 * @param rawTx Network-serialized transaction.
 * @param prevouts scriptPubKey (P2TR) and amount of every input, in input order.
 * @returns `true` when every input carries exactly one valid 64-byte signature for its output key.
 */
export function verifyKeyPathSpend(
  rawTx: Uint8Array,
  prevouts: readonly { readonly script: Uint8Array; readonly amountSats: bigint }[],
): boolean {
  const tx = Transaction.fromRaw(rawTx, { allowUnknownOutputs: true, allowUnknownInputs: true });
  if (tx.inputsLength !== prevouts.length) return false;
  const scripts = prevouts.map((p) => p.script);
  const amounts = prevouts.map((p) => p.amountSats);
  for (let i = 0; i < prevouts.length; i++) {
    const script = scripts[i];
    const witness = tx.getInput(i).finalScriptWitness;
    if (
      script === undefined ||
      script.length !== P2TR_SCRIPT_LEN ||
      script[0] !== 0x51 ||
      script[1] !== 0x20 ||
      witness?.length !== 1
    ) {
      return false;
    }
    const sig = witness[0];
    if (sig?.length !== 64) return false;
    const digest = tx.preimageWitnessV1(i, scripts, 0, amounts);
    if (!schnorr.verify(sig, digest, script.subarray(2))) return false;
  }
  return true;
}

/** Parameters of {@link previewSweep}: everything {@link buildSpendTransaction} needs except secrets and outpoints. */
export interface PreviewSweepParams {
  /** Amounts of the outputs to sweep. */
  readonly inputAmountsSats: readonly bigint[];
  /** Regular address or silent payment address. */
  readonly address: string;
  readonly feeRate: number;
  readonly network: SilentPaymentNetwork;
  readonly regtest?: boolean;
  readonly dustLimitSats?: bigint;
  /** As {@link BuildSpendParams.forceHighFee}. */
  readonly forceHighFee?: boolean;
}

/** Result of {@link previewSweep}. */
export interface SweepPreview {
  readonly vsize: number;
  readonly feeSats: bigint;
  /** Amount the destination receives. */
  readonly sendSats: bigint;
  readonly destinationIsSilentPayment: boolean;
}

/**
 * Pure, secret-free preview of a sweep (single destination, no change): the fee and amount that
 * {@link buildSpendTransaction} will produce for the same inputs, so a UI can show them BEFORE any
 * key is touched. Uses the same vsize and fee math and the same checks.
 *
 * @throws {SilentPaymentError} `INVALID_INPUT`, `INVALID_AMOUNT`, `INVALID_ADDRESS`, `FEE_TOO_HIGH`,
 * `INSUFFICIENT_FUNDS`, `DUST_OUTPUT`.
 * @security Public data only.
 */
export function previewSweep(p: PreviewSweepParams): SweepPreview {
  const n = p.inputAmountsSats.length;
  if (n === 0 || n > MAX_INPUTS) return fail('INVALID_INPUT');
  if (!Number.isFinite(p.feeRate) || p.feeRate <= 0) return fail('INVALID_INPUT');
  if (p.feeRate > MAX_FEE_RATE_SAT_PER_VB) return fail('FEE_TOO_HIGH');
  const dust = dustLimit(p.dustLimitSats);
  let total = 0n;
  for (const a of p.inputAmountsSats) {
    total += amount(a);
    if (total > SATS_MAX) return fail('INVALID_AMOUNT');
  }
  const isSp = isSilentPaymentAddress(p.address);
  // Prefix recognition is not validation: the signing path decodes against this network.
  if (isSp) decodeSilentPaymentAddress(p.address, p.network);
  const len = isSp ? P2TR_SCRIPT_LEN : scriptOf(p.address, p.network, p.regtest === true).length;
  const vsize = estimateKeyPathVsize(n, [len]);
  const feeSats = feeFor(p.feeRate, vsize);
  const sendSats = total - feeSats;
  if (sendSats <= 0n) return fail('INSUFFICIENT_FUNDS');
  if (sendSats < dust) return fail('DUST_OUTPUT');
  checkFeeShare(feeSats, total, p.forceHighFee);
  return { vsize, feeSats, sendSats, destinationIsSilentPayment: isSp };
}

/**
 * Builds, signs and verifies a transaction that sweeps detected silent-payment outputs by
 * BIP-341 key-path spends.
 *
 * @remarks
 * Per input the private key is `b_spend + tweak` (the scanner's tweak already contains the label
 * tweak, so labeled and change outputs spend identically), negated when its public key has odd y
 * ({@link spendPrivateKey}), and used WITHOUT any further BIP-341 taproot tweak: the output key
 * of a silent payment is final. Sighash is SIGHASH_DEFAULT (64-byte signatures). Silent-payment
 * destinations and change are derived with BIP-352 over the spent inputs (all P2TR, hence eligible).
 * Fees: `ceil(feeRate * vsize)` with an exact vsize ({@link estimateKeyPathVsize}); change below the
 * dust limit is folded into the fee; a fee above half of the inputs is refused unless `forceHighFee` is set
 * (spec 11). After signing, every signature is verified with noble schnorr
 * and the vsize is checked against the estimate; any mismatch throws and nothing is returned.
 * Output order is destinations then change (callers wanting shuffling must build their own).
 * Hardware-wallet signing is out of scope. Regular addresses are `tb` for `testnet`, or `bcrt` when `regtest` is set.
 *
 * @param params See {@link BuildSpendParams}.
 * @returns Signed PSBT and final transaction.
 * @throws {SilentPaymentError} `INVALID_INPUT`, `INVALID_ADDRESS`, `INVALID_AMOUNT`, `DUST_OUTPUT`,
 * `INSUFFICIENT_FUNDS`, `FEE_TOO_HIGH`, `DERIVED_KEY_INVALID`, `SIGNATURE_INVALID`, and those of
 * {@link createSilentPaymentOutputs}.
 * @security Handles spending secrets; not constant-time; zeroization best-effort.
 */
export function buildSpendTransaction(params: BuildSpendParams): SpendResult {
  const plan = planSpend(params);
  const { outputs, network } = params;
  // Signing keys, one per input, validated against the claimed output keys.
  const keys: SecretScalar[] = [];
  const cleanup: Uint8Array[] = [];
  try {
    for (const o of outputs) {
      const k = spendPrivateKey(params.spendSecret, o.spendTweak);
      cleanup.push(k.privateKey);
      if (toHex(k.xOnlyPublicKey) !== toHex(o.xOnlyPublicKey)) return fail('INVALID_INPUT');
      keys.push(k.privateKey);
    }
    const spAddrs = plan.order.filter((p) => p.isSp).map((p) => p.address);
    const spKeys =
      spAddrs.length === 0
        ? []
        : createSilentPaymentOutputs({
            inputs: keys.map((privateKey) => ({ privateKey, isTaproot: true })),
            outpoints: outputs.map((o) => ({ txid: o.txid, vout: o.vout })),
            recipients: spAddrs,
            network,
          });
    const { tx, prevouts } = assembleUnsigned(params, plan, spKeys);
    const scripts = prevouts.map((p) => p.script);
    const amounts = prevouts.map((p) => p.amountSats);
    keys.forEach((key, i) => {
      const digest = tx.preimageWitnessV1(i, scripts, 0, amounts);
      tx.updateInput(i, { tapKeySig: schnorr.sign(digest, key) });
    });
    return finishSigned(tx, prevouts, plan, outputs.length);
  } finally {
    zeroize(...cleanup);
  }
}

interface SpendPlan {
  readonly order: readonly PlannedOutput[];
  readonly fee: bigint;
  readonly change: bigint;
  readonly lenOf: (p: { address: string; isSp: boolean }) => number;
}

/** Validation and fee math shared by the software and the external-signer path (no secrets involved). */
function planSpend(params: Omit<BuildSpendParams, 'spendSecret'>): SpendPlan {
  const { outputs, destinations, network } = params;
  if (outputs.length === 0 || outputs.length > MAX_INPUTS || destinations.length === 0)
    return fail('INVALID_INPUT');
  if (!Number.isFinite(params.feeRate) || params.feeRate <= 0) return fail('INVALID_INPUT');
  if (params.feeRate > MAX_FEE_RATE_SAT_PER_VB) return fail('FEE_TOO_HIGH');
  const dust = dustLimit(params.dustLimitSats);

  const seen = new Set<string>();
  let total = 0n;
  for (const o of outputs) {
    const id = `${o.txid.toLowerCase()}:${String(o.vout)}`;
    if (seen.has(id) || !/^[0-9a-fA-F]{64}$/.test(o.txid)) return fail('INVALID_INPUT');
    if (!Number.isInteger(o.vout) || o.vout < 0 || o.vout > 0xffffffff || o.xOnlyPublicKey.length !== 32) {
      return fail('INVALID_INPUT');
    }
    seen.add(id);
    total += amount(o.amountSats);
    if (total > SATS_MAX) return fail('INVALID_AMOUNT');
  }

  const sweep = destinations.length === 1 && destinations[0]?.amountSats === undefined;
  const planned: PlannedOutput[] = destinations.map((d) => ({
    address: d.address,
    isSp: isSilentPaymentAddress(d.address),
    amountSats: sweep ? 0n : amount(d.amountSats),
  }));
  const hasChangeSlot = !sweep && params.changeAddress !== undefined;
  const lenOf = (p: { address: string; isSp: boolean }): number => {
    if (p.isSp) {
      decodeSilentPaymentAddress(p.address, network);
      return P2TR_SCRIPT_LEN;
    }
    return scriptOf(p.address, network, params.regtest === true).length;
  };
  const destLens = planned.map(lenOf);
  const changeLen =
    params.changeAddress === undefined
      ? 0
      : lenOf({
          address: params.changeAddress,
          isSp: isSilentPaymentAddress(params.changeAddress),
        });

  const paid = planned.reduce((a, p) => a + p.amountSats, 0n);
  const vNoChange = estimateKeyPathVsize(outputs.length, destLens);
  const feeNoChange = feeFor(params.feeRate, vNoChange);
  let fee: bigint;
  let change = 0n;
  if (sweep) {
    fee = feeNoChange;
    const net = total - fee;
    if (net <= 0n) return fail('INSUFFICIENT_FUNDS');
    if (net < dust) return fail('DUST_OUTPUT');
    (planned[0] as { amountSats: bigint }).amountSats = net;
  } else {
    for (const p of planned) if (p.amountSats < dust) return fail('DUST_OUTPUT');
    if (total < paid + feeNoChange) return fail('INSUFFICIENT_FUNDS');
    const vChange = estimateKeyPathVsize(outputs.length, [...destLens, changeLen]);
    const feeChange = feeFor(params.feeRate, vChange);
    const candidate = total - paid - feeChange;
    if (hasChangeSlot && candidate >= dust && candidate > 0n) {
      fee = feeChange;
      change = candidate;
    } else {
      fee = total - paid; // leftover (< dust or no change address) goes to the miners
      if (fee > feeNoChange + dust) return fail('INSUFFICIENT_FUNDS'); // refuse to burn a large leftover: need a change address
    }
  }
  checkFeeShare(fee, total, params.forceHighFee);

  const order: PlannedOutput[] = [...planned];
  if (change > 0n) {
    order.push({
      address: params.changeAddress as string,
      isSp: isSilentPaymentAddress(params.changeAddress as string),
      amountSats: change,
    });
  }
  return { order, fee, change, lenOf };
}

interface Prevout {
  readonly script: Uint8Array;
  readonly amountSats: bigint;
}

/** Unsigned transaction: inputs in the given order, outputs = destinations then change. */
function assembleUnsigned(
  params: Omit<BuildSpendParams, 'spendSecret'>,
  plan: SpendPlan,
  spKeys: readonly { readonly xOnlyPublicKey: Uint8Array }[],
): { tx: Transaction; prevouts: Prevout[] } {
  const { outputs, network } = params;
  const tx = new Transaction({ version: 2, allowUnknownOutputs: false });
  const prevouts = outputs.map((o) => ({
    script: Uint8Array.of(0x51, 0x20, ...o.xOnlyPublicKey),
    amountSats: o.amountSats,
  }));
  outputs.forEach((o, i) => {
    tx.addInput({
      txid: o.txid.toLowerCase(),
      index: o.vout,
      sequence: params.rbf === false ? 0xfffffffe : 0xfffffffd,
      witnessUtxo: { script: (prevouts[i] as Prevout).script, amount: o.amountSats },
    });
  });
  let spIdx = 0;
  for (const p of plan.order) {
    if (p.isSp) {
      const d = spKeys[spIdx++];
      if (d === undefined) return fail('INVALID_INPUT');
      tx.addOutput({ script: Uint8Array.of(0x51, 0x20, ...d.xOnlyPublicKey), amount: p.amountSats });
    } else {
      tx.addOutputAddress(p.address, p.amountSats, btcNetwork(network, params.regtest === true));
    }
  }
  return { tx, prevouts };
}

/** Finalizes a transaction whose inputs all carry `tapKeySig`, then verifies signatures and vsize independently. */
function finishSigned(tx: Transaction, prevouts: readonly Prevout[], plan: SpendPlan, nInputs: number): SpendResult {
  const psbt = tx.toPSBT();
  tx.finalize();
  const rawTx = tx.extract();
  if (!verifyKeyPathSpend(rawTx, prevouts)) return fail('SIGNATURE_INVALID');
  if (tx.vsize !== estimateKeyPathVsize(nInputs, plan.order.map(plan.lenOf))) return fail('SIGNATURE_INVALID');
  const changeIndex = plan.change > 0n ? plan.order.length - 1 : null;
  return { psbt, rawTx, txid: tx.id, feeSats: plan.fee, vsize: tx.vsize, changeSats: plan.change, changeIndex };
}

/** An input as the external signer sees it. */
export interface SignerInput {
  /** Display-order hex. */
  readonly txid: string;
  readonly vout: number;
  readonly amountSats: bigint;
  /** 32-byte x-only output key being spent. */
  readonly xOnlyPublicKey: Uint8Array;
  /** Scanner tweak (includes the label tweak); with `b_spend` it gives the input key. */
  readonly spendTweak: SecretScalar;
}

/** What the host asks the signer to sign. */
export interface SignSpendRequest {
  /** Unsigned PSBT (BIP-174) with `witnessUtxo` on every input; inputs in the same order as `inputs`. */
  readonly psbt: Uint8Array;
  readonly inputs: readonly SignerInput[];
  /** Outputs that pay silent payment addresses, in derivation order (that order fixes `k`). */
  readonly silentPaymentOutputs: readonly { readonly outputIndex: number; readonly address: string }[];
  readonly network: SilentPaymentNetwork;
  readonly regtest?: boolean;
}

/**
 * Spend-key holder for BIP-352 spends: a hardware wallet driver or {@link SoftwareSilentPaymentSigner}.
 *
 * The host never sees `b_spend`. The signer must, before signing: check every input key equals
 * `b_spend + tweak` (parity-normalized) for the claimed output key and amount, refuse any sighash other than
 * SIGHASH_DEFAULT (so ANYONECANPAY / collaborative transactions are impossible) and any foreign input,
 * re-derive every silent-payment output itself from its own keys and the transaction's outpoints, and show
 * the user what is being paid before signing.
 */
export interface SilentPaymentSigner {
  readonly kind: 'software' | 'hardware';
  /** `B_spend`. */
  getSpendPublicKey(signal?: AbortSignal): Promise<CompressedPoint>;
  /**
   * `input_hash * a * B_scan` for a transaction spending exactly `inputs` (all of them; `a` is the sum of
   * the parity-normalized input keys and `input_hash` is computed by the signer from the inputs' outpoints).
   */
  computeEcdhShare(req: { readonly inputs: readonly SignerInput[]; readonly scanPublicKey: Uint8Array }, signal?: AbortSignal): Promise<Uint8Array>;
  /** One 64-byte BIP-340 signature per input (SIGHASH_DEFAULT), in input order. */
  signSpend(req: SignSpendRequest, signal?: AbortSignal): Promise<readonly Uint8Array[]>;
}

/**
 * {@link buildSpendTransaction} with an external {@link SilentPaymentSigner} holding `b_spend`.
 *
 * The host derives no private key: it checks the claimed output keys against `B_spend + tweak * G`, derives
 * silent-payment destinations from ECDH shares the signer computes, builds the unsigned PSBT, and verifies the
 * returned signatures independently (noble BIP-340 over the BIP-341 sighash) before returning anything.
 *
 * @throws {SilentPaymentError} as {@link buildSpendTransaction}, plus `SIGNER_REFUSED` (the signer declined or
 * returned malformed data) and `TRANSPORT_FAILURE` (the signer threw a non-package error).
 */
export async function buildSpendTransactionWithSigner(
  params: Omit<BuildSpendParams, 'spendSecret'>,
  signer: SilentPaymentSigner,
  signal?: AbortSignal,
): Promise<SpendResult> {
  const plan = planSpend(params);
  const { outputs, network } = params;
  const spendPub = parseSignerPoint(await callSigner(() => signer.getSpendPublicKey(signal)));
  for (const o of outputs) {
    const p = pointFromCompressed(spendPub).add(pointFromCompressed(publicKeyOf(o.spendTweak)));
    if (p.is0() || toHex(xOnly(p)) !== toHex(o.xOnlyPublicKey)) return fail('INVALID_INPUT');
  }
  const inputs: SignerInput[] = outputs.map((o) => ({ txid: o.txid, vout: o.vout, amountSats: o.amountSats, xOnlyPublicKey: o.xOnlyPublicKey, spendTweak: o.spendTweak }));
  const spEntries = plan.order.map((p, outputIndex) => ({ ...p, outputIndex })).filter((p) => p.isSp);
  const spAddrs = spEntries.map((p) => p.address);
  const shares = new Map<string, CompressedPoint>();
  for (const a of spAddrs) {
    const scan = decodeSilentPaymentAddress(a, network).scanPublicKey;
    if (!shares.has(toHex(scan))) {
      shares.set(toHex(scan), parseSignerPoint(await callSigner(() => signer.computeEcdhShare({ inputs, scanPublicKey: scan }, signal))));
    }
  }
  const spKeys = spAddrs.length === 0 ? [] : silentPaymentOutputsFromShares(spAddrs, network, (scan) => shares.get(toHex(scan)) as CompressedPoint);
  const { tx, prevouts } = assembleUnsigned(params, plan, spKeys);
  const sigs: unknown = await callSigner(() =>
    signer.signSpend(
      {
        psbt: tx.toPSBT(),
        inputs,
        silentPaymentOutputs: spEntries.map((p) => ({ outputIndex: p.outputIndex, address: p.address })),
        network,
        ...(params.regtest === undefined ? {} : { regtest: params.regtest }),
      },
      signal,
    ),
  );
  if (!Array.isArray(sigs) || sigs.length !== outputs.length) return fail('SIGNER_REFUSED');
  for (let i = 0; i < outputs.length; i++) {
    if (!Object.hasOwn(sigs, i)) return fail('SIGNER_REFUSED');
    const sig: unknown = sigs[i];
    if (!isUnsharedUint8Array(sig, 64)) return fail('SIGNER_REFUSED');
    tx.updateInput(i, { tapKeySig: sig instanceof Uint8Array ? sig : new Uint8Array(sig) });
  }
  return finishSigned(tx, prevouts, plan, outputs.length);
}

async function callSigner<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof SilentPaymentError) throw e;
    return fail('TRANSPORT_FAILURE');
  }
}

function parseSignerPoint(v: unknown): CompressedPoint {
  if (!isUnsharedUint8Array(v, 33)) return fail('SIGNER_REFUSED');
  try {
    return parseCompressedPoint(v instanceof Uint8Array ? v : new Uint8Array(v));
  } catch {
    return fail('SIGNER_REFUSED');
  }
}

/** What a signer shows the user before signing (a hardware device would render this on its screen). */
export interface SpendSummary {
  readonly inputsSats: bigint;
  readonly feeSats: bigint;
  readonly outputs: readonly {
    readonly index: number;
    readonly amountSats: bigint;
    /** Regular address, or the silent payment address this output was verified to pay. */
    readonly address: string;
    readonly silentPayment: boolean;
  }[];
}

export interface SoftwareSignerOptions {
  /**
   * Confirmation step (stand-in for a device screen). Must resolve to exactly `true` to sign. Default: approve.
   */
  readonly confirm?: (summary: SpendSummary) => boolean | Promise<boolean>;
}

/**
 * Reference {@link SilentPaymentSigner} in software: holds `b_spend` in memory and enforces every check a
 * hardware signer must. Not a hardware wallet: the key lives in this JavaScript process (no secure element,
 * no trusted display, no constant-time guarantee). It keeps its own copy of `b_spend`: call {@link dispose}
 * once signing is done.
 */
export class SoftwareSilentPaymentSigner implements SilentPaymentSigner {
  public readonly kind = 'software' as const;
  readonly #spendSecret: SecretScalar;
  readonly #confirm: NonNullable<SoftwareSignerOptions['confirm']>;
  #disposed = false;

  public constructor(spendSecret: SecretScalar, o: SoftwareSignerOptions = {}) {
    this.#spendSecret = secretScalarFromBytes(spendSecret);
    this.#confirm = o.confirm ?? (() => true);
  }

  /**
   * Wipes this signer's own copy of `b_spend` (best effort, as {@link zeroize}) and refuses every later request with
   * `SIGNER_REFUSED`. The `spendSecret` passed to the constructor is the caller's to wipe. Safe to call again.
   */
  public dispose(): void {
    this.#disposed = true;
    zeroize(this.#spendSecret);
  }

  public getSpendPublicKey(signal?: AbortSignal): Promise<CompressedPoint> {
    if (signal?.aborted === true) return Promise.reject(new SilentPaymentError('ABORTED'));
    if (this.#disposed) return Promise.reject(new SilentPaymentError('SIGNER_REFUSED'));
    return Promise.resolve(publicKeyOf(this.#spendSecret));
  }

  /** Derives and checks every input key; the caller must zeroize the result. */
  #keys(inputs: readonly SignerInput[]): readonly {
    readonly key: SecretScalar;
    readonly txid: string;
    readonly vout: number;
    readonly amountSats: bigint;
    readonly xOnlyPublicKey: Uint8Array;
  }[] {
    const list: readonly SignerInput[] = Array.isArray(inputs) ? inputs : [];
    if (list.length === 0 || list.length > MAX_INPUTS) return fail('SIGNER_REFUSED');
    const derived: {
      readonly key: SecretScalar;
      readonly txid: string;
      readonly vout: number;
      readonly amountSats: bigint;
      readonly xOnlyPublicKey: Uint8Array;
    }[] = [];
    const seenOutpoints = new Set<string>();
    let totalSats = 0n;
    try {
      for (let idx = 0; idx < list.length; idx++) {
        if (!Object.hasOwn(list, idx)) return fail('SIGNER_REFUSED');
        const i = list[idx];
        if (typeof i !== 'object' || i === null) return fail('SIGNER_REFUSED');
        const txid = i.txid;
        const vout = i.vout;
        const amountSats = i.amountSats;
        const spendTweak = i.spendTweak;
        const xOnlyPublicKey = i.xOnlyPublicKey;
        if (
          typeof txid !== 'string' ||
          !/^[0-9a-fA-F]{64}$/.test(txid) ||
          typeof vout !== 'number' ||
          !Number.isInteger(vout) ||
          vout < 0 ||
          vout > 0xffffffff ||
          typeof amountSats !== 'bigint' ||
          amountSats <= 0n ||
          amountSats > SATS_MAX
        ) {
          return fail('SIGNER_REFUSED');
        }
        if (!isUnsharedUint8Array(spendTweak, 32) || !isUnsharedUint8Array(xOnlyPublicKey, 32)) {
          return fail('SIGNER_REFUSED');
        }
        totalSats += amountSats;
        if (totalSats > SATS_MAX) return fail('SIGNER_REFUSED');
        const normTxid = txid.toLowerCase();
        const outpoint = `${normTxid}:${String(vout)}`;
        if (seenOutpoints.has(outpoint)) return fail('SIGNER_REFUSED');
        seenOutpoints.add(outpoint);
        const xOnlyCopy = Uint8Array.from(xOnlyPublicKey);
        let validatedTweak: SecretScalar;
        try {
          validatedTweak = secretScalarFromBytes(spendTweak instanceof Uint8Array ? spendTweak : new Uint8Array(spendTweak));
        } catch {
          return fail('SIGNER_REFUSED');
        }
        try {
          const k = spendPrivateKey(this.#spendSecret, validatedTweak);
          derived.push({ key: k.privateKey, txid: normTxid, vout, amountSats, xOnlyPublicKey: xOnlyCopy });
          if (toHex(k.xOnlyPublicKey) !== toHex(xOnlyCopy)) {
            return fail('SIGNER_REFUSED');
          }
        } finally {
          zeroize(validatedTweak);
        }
      }
      return derived;
    } catch (e) {
      zeroize(...derived.map((d) => d.key));
      throw e;
    }
  }

  public computeEcdhShare(req: { readonly inputs: readonly SignerInput[]; readonly scanPublicKey: Uint8Array }, signal?: AbortSignal): Promise<Uint8Array> {
    try {
      if (isAborted(signal)) return fail('ABORTED');
      if (this.#disposed) return fail('SIGNER_REFUSED');
      if (typeof req !== 'object' || req === null || !isUnsharedUint8Array(req.scanPublicKey)) {
        return fail('SIGNER_REFUSED');
      }
      const derived = this.#keys(req.inputs);
      try {
        const ctx = buildSenderContext(
          derived.map((d) => ({ privateKey: d.key, isTaproot: true })),
          derived.map((d) => ({ txid: d.txid, vout: d.vout })),
        );
        try {
          return Promise.resolve(senderEcdhSharedSecret(ctx, req.scanPublicKey instanceof Uint8Array ? req.scanPublicKey : new Uint8Array(req.scanPublicKey)));
        } finally {
          zeroize(ctx.inputPrivateKeySum, ctx.inputHash);
        }
      } finally {
        zeroize(...derived.map((d) => d.key));
      }
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new SilentPaymentError('SIGNER_REFUSED'));
    }
  }

  public async signSpend(req: SignSpendRequest, signal?: AbortSignal): Promise<readonly Uint8Array[]> {
    if (isAborted(signal)) return fail('ABORTED');
    if (this.#disposed) return fail('SIGNER_REFUSED');
    if (typeof req !== 'object' || req === null || !isUnsharedUint8Array(req.psbt)) return fail('SIGNER_REFUSED');
    let tx: Transaction;
    try {
      tx = Transaction.fromPSBT(req.psbt instanceof Uint8Array ? req.psbt : new Uint8Array(req.psbt), { allowUnknownOutputs: true });
    } catch {
      return fail('SIGNER_REFUSED');
    }
    const derived = this.#keys(req.inputs);
    try {
      if (tx.inputsLength !== derived.length) return fail('SIGNER_REFUSED');
      const scripts: Uint8Array[] = [];
      const amounts: bigint[] = [];
      let inputsSats = 0n;
      derived.forEach((want, i) => {
        const got = tx.getInput(i);
        const script = Uint8Array.of(0x51, 0x20, ...want.xOnlyPublicKey);
        const utxo = got.witnessUtxo;
        if (
          got.txid === undefined || toHex(got.txid) !== want.txid || got.index !== want.vout ||
          utxo === undefined || toHex(utxo.script) !== toHex(script) || utxo.amount !== want.amountSats ||
          (got.sighashType !== undefined && got.sighashType !== 0) || got.tapKeySig !== undefined
        ) {
          return fail('SIGNER_REFUSED');
        }
        scripts.push(script);
        amounts.push(want.amountSats);
        inputsSats += want.amountSats;
      });

      // Re-derive every silent-payment output from this signer's own keys.
      const rawSp = req.silentPaymentOutputs;
      if (!Array.isArray(rawSp)) return fail('SIGNER_REFUSED');
      const sp: { readonly outputIndex: number; readonly address: string }[] = [];
      const indices = new Set<number>();
      for (let j = 0; j < rawSp.length; j++) {
        if (!Object.hasOwn(rawSp, j)) return fail('SIGNER_REFUSED');
        const entry = rawSp[j] as unknown;
        if (typeof entry !== 'object' || entry === null) return fail('SIGNER_REFUSED');
        const { outputIndex, address } = entry as Record<string, unknown>;
        if (
          typeof outputIndex !== 'number' ||
          !Number.isInteger(outputIndex) ||
          outputIndex < 0 ||
          outputIndex >= tx.outputsLength ||
          typeof address !== 'string' ||
          indices.has(outputIndex)
        ) {
          return fail('SIGNER_REFUSED');
        }
        indices.add(outputIndex);
        sp.push({ outputIndex, address });
      }
      if (sp.length > 0) {
        const derivedSp = createSilentPaymentOutputs({
          inputs: derived.map((d) => ({ privateKey: d.key, isTaproot: true })),
          outpoints: derived.map((d) => ({ txid: d.txid, vout: d.vout })),
          recipients: sp.map((s) => s.address),
          network: req.network,
        });
        sp.forEach((s, j) => {
          const script = tx.getOutput(s.outputIndex).script;
          const d = derivedSp[j] as { xOnlyPublicKey: Uint8Array };
          if (script === undefined || toHex(script) !== toHex(Uint8Array.of(0x51, 0x20, ...d.xOnlyPublicKey))) return fail('SIGNER_REFUSED');
        });
      }

      const net = btcNetwork(req.network, req.regtest === true);
      let outSats = 0n;
      const outputs: SpendSummary['outputs'][number][] = [];
      for (let i = 0; i < tx.outputsLength; i++) {
        const o = tx.getOutput(i);
        if (o.script === undefined || o.amount === undefined) return fail('SIGNER_REFUSED');
        outSats += o.amount;
        const spEntry = sp.find((s) => s.outputIndex === i);
        let address: string;
        if (spEntry !== undefined) address = spEntry.address;
        else {
          try {
            const decoded = OutScript.decode(o.script);
            if (!SPENDABLE_DEST_TYPES.has(decoded.type)) return fail('SIGNER_REFUSED');
            address = Address(net).encode(decoded);
          } catch {
            return fail('SIGNER_REFUSED'); // never sign an output the user cannot be shown
          }
        }
        outputs.push({ index: i, amountSats: o.amount, address, silentPayment: spEntry !== undefined });
      }
      if (outSats > inputsSats) return fail('SIGNER_REFUSED');
      const summary: SpendSummary = { inputsSats, feeSats: inputsSats - outSats, outputs };
      let ok: unknown;
      try {
        ok = await this.#confirm(summary);
      } catch {
        ok = false;
      }
      if (isAborted(signal)) return fail('ABORTED');
      if (this.#disposed || ok !== true) return fail('SIGNER_REFUSED');

      return derived.map((d, i) => schnorr.sign(tx.preimageWitnessV1(i, scripts, 0, amounts), d.key));
    } finally {
      zeroize(...derived.map((d) => d.key));
    }
  }
}
