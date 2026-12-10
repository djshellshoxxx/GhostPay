/**
 * GP-P13-CV V-IP: input proof boundary (spec SETTLEMENT-VERIFICATION.md section 4, payer device only).
 * `parseInputProof` is a strict client-side layout rule; `verifyInputAttestation` recomputes the coprocessor EIP-712
 * digest and checks every signature against pinned signers. Both are stricter than `InputVerifier.sol`: a chain-valid
 * proof can be refused here (fail-closed). No message echoes bytes, handles, addresses or signatures.
 * Mock-fixture positives qualify the code path only; they prove nothing about live coprocessors.
 */
import { hashTypedData, recoverAddress } from 'viem';
import { check } from '../errors.js';
import { dataArray, intIn, matchString } from '../strict.js';
import { copyUint8, intrinsicUint8Length } from './bytes.js';
import { ownRecord } from './own-record.js';
import { LIMITS } from './model.js';
import type { SettlementPinsV1, Word } from './model.js';

/** Parsed, validated input proof; every field is an immutable string copy. */
export interface ParsedInputProof {
  /** Lowercase `0x` + 64 hex handles (exactly one on CT-1). */
  readonly handles: readonly Word[];
  /** 65-byte lowercase `0x` hex `r || s || v`. */
  readonly signatures: readonly string[];
  /**
   * Always `0x00`: what the real (non-cleartext) runtime emits. The installed SDK's cleartext runtime puts the plaintext
   * amount in extraData, which would reach calldata; such a proof is refused here (DEVIATIONS P13-34).
   */
  readonly extraData: string;
}

const CODE = 'P13_RECORD_INVALID' as const;
const WORD_RE = /^0x[0-9a-f]{64}$/;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const SIGNATURE_RE = /^0x[0-9a-f]{130}$/;
/** secp256k1 group order. */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;

/** `v` in {27, 28}, `0 < r < n`, `0 < s <= n/2` for a signature already matched by `SIGNATURE_RE`. */
function canonicalSignature(signature: string): boolean {
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  return (v === 27 || v === 28) && r > 0n && r < SECP256K1_N && s > 0n && s <= SECP256K1_HALF_N;
}
/** Exported for tests only (the settlement folder is not exported from the package): the v/r/s gate boundaries. */
export const canonicalSignatureForTest = canonicalSignature;
const HANDLE_BYTES = 32;
const SIGNATURE_BYTES = 65;
/** CT-1 encrypts exactly one value. */
const CT1_HANDLE_COUNT = 1;
/** FHE type byte of `euint64`. */
const EUINT64_TYPE_BYTE = 5;
/** Handle version byte. */
const HANDLE_VERSION = 0;

function toHex(bytes: Uint8Array, from: number, to: number): string {
  let out = '0x';
  for (let i = from; i < to; i++) out += (bytes[i] as number).toString(16).padStart(2, '0');
  return out;
}

function bigFrom(bytes: Uint8Array, from: number, to: number): bigint {
  return BigInt(toHex(bytes, from, to));
}

/**
 * Parses and validates `inputProof` bytes. Only a genuine Uint8Array is accepted: its intrinsic length is read and
 * bounded first (an oversize array is never duplicated), then the bytes are copied into an owned buffer before any byte
 * is inspected, so a caller mutating its buffer later cannot change the result. All failures are `P13_RECORD_INVALID`
 * with fixed text.
 */
export function parseInputProof(bytes: unknown, expect: { chainId: number; amountHandle: Word }): ParsedInputProof {
  const e = ownRecord(expect, ['chainId', 'amountHandle'], [], CODE);
  const chainId = intIn(e['chainId'], 1, Number.MAX_SAFE_INTEGER, CODE);
  const amountHandle = matchString(e['amountHandle'], WORD_RE, CODE);
  const length = intrinsicUint8Length(bytes);
  check(length >= 1 && length <= LIMITS.inputProofBytes, CODE, 'input proof length out of range');
  const buf = copyUint8(bytes, 1, LIMITS.inputProofBytes, CODE);
  const h = buf[0] as number;
  check(h === CT1_HANDLE_COUNT, CODE, 'unsupported handle count');
  check(buf.length >= 2, CODE, 'input proof truncated');
  const s = buf[1] as number;
  check(s >= 1 && s <= LIMITS.signers, CODE, 'unsupported signature count');
  const handlesEnd = 2 + HANDLE_BYTES * h;
  const sigsEnd = handlesEnd + SIGNATURE_BYTES * s;
  check(buf.length === sigsEnd + 1, CODE, 'input proof length mismatch');
  check(buf[sigsEnd] === 0, CODE, 'unsupported extra data');

  const handles: string[] = [];
  for (let i = 0; i < h; i++) {
    const o = 2 + HANDLE_BYTES * i;
    check(buf[o + 31] === HANDLE_VERSION, CODE, 'invalid handle');
    check(buf[o + 30] === EUINT64_TYPE_BYTE, CODE, 'invalid handle');
    check(bigFrom(buf, o + 22, o + 30) === BigInt(chainId), CODE, 'invalid handle');
    check((buf[o + 21] as number) < h, CODE, 'invalid handle');
    handles.push(toHex(buf, o, o + HANDLE_BYTES));
  }
  check(handles[0] === amountHandle, CODE, 'handle mismatch');

  const signatures: string[] = [];
  for (let i = 0; i < s; i++) {
    const o = handlesEnd + SIGNATURE_BYTES * i;
    const v = buf[o + 64] as number;
    check(v === 27 || v === 28, CODE, 'invalid signature');
    const r = bigFrom(buf, o, o + 32);
    const sv = bigFrom(buf, o + 32, o + 64);
    check(r > 0n && r < SECP256K1_N, CODE, 'invalid signature');
    check(sv > 0n && sv <= SECP256K1_HALF_N, CODE, 'invalid signature');
    signatures.push(toHex(buf, o, o + SIGNATURE_BYTES));
  }
  check(new Set(signatures).size === signatures.length, CODE, 'duplicate signature');
  return Object.freeze({
    handles: Object.freeze(handles),
    signatures: Object.freeze(signatures),
    extraData: '0x00',
  });
}

const EIP712_TYPES = {
  CiphertextVerification: [
    { name: 'ctHandles', type: 'bytes32[]' },
    { name: 'userAddress', type: 'address' },
    { name: 'contractAddress', type: 'address' },
    { name: 'contractChainId', type: 'uint256' },
    { name: 'extraData', type: 'bytes' },
  ],
} as const;

function ownData(obj: unknown, key: string): unknown {
  check(typeof obj === 'object' && obj !== null, CODE, 'expected an object');
  const d = Object.getOwnPropertyDescriptor(obj, key);
  check(d !== undefined && 'value' in d, CODE, 'missing or accessor field');
  return d.value;
}

/**
 * Recomputes the coprocessor attestation digest and checks the signatures against the pinned signer set.
 * Returns `unpinned` without pins, `pin-stale` when the pin source is older than `opts.minPinBlock`, `ok` when at
 * least `threshold` distinct pinned signers signed exactly these handles for `payer`/`router`/`chainId`, else
 * `failed`. Hostile signatures never throw; malformed arguments (including `opts` with any key other than an own data
 * `minPinBlock`) throw `P13_RECORD_INVALID`. As elsewhere in this folder, an exception thrown by a Proxy trap on a
 * caller-supplied object propagates unchanged.
 */
export async function verifyInputAttestation(
  parsed: ParsedInputProof,
  ctx: { payer: string; router: string; chainId: number },
  pins: SettlementPinsV1,
  opts?: { minPinBlock?: number },
): Promise<'ok' | 'failed' | 'unpinned' | 'pin-stale'> {
  // Snapshot every untrusted input once, before the first await.
  const c = ownRecord(ctx, ['payer', 'router', 'chainId'], [], CODE);
  const payer = matchString(c['payer'], ADDRESS_RE, CODE);
  const router = matchString(c['router'], ADDRESS_RE, CODE);
  const chainId = intIn(c['chainId'], 1, Number.MAX_SAFE_INTEGER, CODE);
  // Strict like every other argument (and like `verifyPayerEvidence`): an extra or misspelt key, an array, an inherited
  // `minPinBlock` or an accessor is refused rather than silently skipping the staleness check.
  const o = opts === undefined ? undefined : ownRecord(opts, [], ['minPinBlock'], CODE);
  const minPinBlockRaw: unknown = o === undefined || !Object.hasOwn(o, 'minPinBlock') ? undefined : o['minPinBlock'];
  const minPinBlock: number | undefined = minPinBlockRaw === undefined ? undefined : intIn(minPinBlockRaw, 0, Number.MAX_SAFE_INTEGER, CODE);
  const p = ownRecord(parsed, ['handles', 'signatures', 'extraData'], [], CODE);
  const handles = dataArray(p['handles'], CT1_HANDLE_COUNT, CODE).map((x) => matchString(x, WORD_RE, CODE));
  const signatures = dataArray(p['signatures'], LIMITS.signers, CODE).map((x) => matchString(x, SIGNATURE_RE, CODE));
  check(handles.length === CT1_HANDLE_COUNT && p['extraData'] === '0x00', CODE, 'malformed parsed proof');

  const ivRaw = ownData(pins, 'inputVerification');
  if (ivRaw === null) return 'unpinned';
  const iv = ownRecord(ivRaw, ['domain', 'signers', 'threshold', 'source'], [], CODE);
  const domain = ownRecord(iv['domain'], ['name', 'version', 'chainId', 'verifyingContract'], [], CODE);
  const source = ownRecord(iv['source'], ['kind', 'blockNumber'], [], CODE);
  const blockNumber = intIn(source['blockNumber'], 0, Number.MAX_SAFE_INTEGER, CODE);
  if (minPinBlock !== undefined && blockNumber < minPinBlock) return 'pin-stale';
  check(domain['name'] === 'InputVerification' && domain['version'] === '1', CODE, 'invalid pin domain');
  const domainChainId = intIn(domain['chainId'], 1, Number.MAX_SAFE_INTEGER, CODE);
  const verifyingContract = matchString(domain['verifyingContract'], ADDRESS_RE, CODE);
  const signers = dataArray(iv['signers'], LIMITS.signers, CODE).map((x) => matchString(x, ADDRESS_RE, CODE));
  const threshold = intIn(iv['threshold'], 1, signers.length, CODE);
  check(new Set(signers).size === signers.length, CODE, 'duplicate pinned signer');

  const hash = hashTypedData({
    domain: { name: 'InputVerification', version: '1', chainId: domainChainId, verifyingContract: verifyingContract as `0x${string}` },
    types: EIP712_TYPES,
    primaryType: 'CiphertextVerification',
    message: {
      ctHandles: handles as `0x${string}`[],
      userAddress: payer as `0x${string}`,
      contractAddress: router as `0x${string}`,
      contractChainId: BigInt(chainId),
      extraData: '0x00',
    },
  });

  const pinned = new Set(signers);
  const seen = new Set<string>();
  for (const signature of signatures) {
    // The same v/r/s rules as parseInputProof: a hand-built parsed value cannot bring a high-s twin or a v of 0/1.
    if (!canonicalSignature(signature)) return 'failed';
    let who: string;
    try {
      who = (await recoverAddress({ hash, signature: signature as `0x${string}` })).toLowerCase();
    } catch {
      return 'failed';
    }
    if (!pinned.has(who) || seen.has(who)) return 'failed';
    seen.add(who);
  }
  return seen.size >= threshold ? 'ok' : 'failed';
}
