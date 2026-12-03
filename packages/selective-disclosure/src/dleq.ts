/**
 * Chaum-Pedersen DLEQ proof (Fiat-Shamir, secp256k1, SHA-512) for S1. Normative: docs/DESIGN.md section 3 (S1).
 * Proves knowledge of p with P_view = p*G and S = p*R without revealing p. Pure; no I/O.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { CURVE_ORDER, wipe, type Point } from './encoding.js';
import { SelectiveDisclosureError } from './types.js';

const NONCE_TAG = utf8ToBytes('GhostPay/sd/stealth-receipt/nonce/v1\0');
const CHALLENGE_TAG = utf8ToBytes('GhostPay/sd/stealth-receipt/dleq/v1\0');
const MAX_TRIES = 8;
const G = secp256k1.Point.BASE;

export interface DleqProof {
  /** 32-byte big-endian challenge in [1, n-1]. */
  readonly c: Uint8Array;
  /** 32-byte big-endian response in [1, n-1]. */
  readonly s: Uint8Array;
}

const enc = (p: Point): Uint8Array => p.toBytes(true);

function challenge(pView: Point, r: Point, s: Point, a1: Point, a2: Point, factsDigest: Uint8Array): bigint {
  const h = sha512(
    concatBytes(CHALLENGE_TAG, enc(G), enc(pView), enc(r), enc(s), enc(a1), enc(a2), factsDigest),
  );
  return bytesToNumberBE(h) % CURVE_ORDER;
}

/** Proves `S = p*R` for `P_view = p*G`. Throws SelectiveDisclosureError (BAD_SECRET, BAD_INPUT, RNG_FAILURE). */
export function proveDleq(
  secret: Uint8Array,
  R: Point,
  factsDigest: Uint8Array,
  aux?: Uint8Array,
): DleqProof {
  if (!(secret instanceof Uint8Array) || secret.length !== 32)
    throw new SelectiveDisclosureError('BAD_SECRET');
  if (!(factsDigest instanceof Uint8Array) || factsDigest.length !== 32)
    throw new SelectiveDisclosureError('BAD_INPUT');
  if (aux !== undefined && (!(aux instanceof Uint8Array) || aux.length !== 32)) {
    throw new SelectiveDisclosureError('BAD_INPUT');
  }
  const p = bytesToNumberBE(secret);
  if (p < 1n || p >= CURVE_ORDER) throw new SelectiveDisclosureError('BAD_SECRET');
  if (R.is0()) throw new SelectiveDisclosureError('BAD_INPUT');
  const pView = G.multiply(p);
  const S = R.multiply(p);
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const auxBytes =
      attempt === 0 && aux !== undefined ? Uint8Array.from(aux) : crypto.getRandomValues(new Uint8Array(32));
    const nonceInput = concatBytes(NONCE_TAG, secret, auxBytes, enc(pView), enc(R), enc(S), factsDigest);
    const nonceHash = sha512(nonceInput);
    wipe(nonceInput);
    wipe(auxBytes);
    const k = bytesToNumberBE(nonceHash) % CURVE_ORDER;
    wipe(nonceHash);
    if (k === 0n) continue;
    const a1 = G.multiply(k);
    const a2 = R.multiply(k);
    const c = challenge(pView, R, S, a1, a2, factsDigest);
    if (c === 0n) continue;
    const s = (((k - c * p) % CURVE_ORDER) + CURVE_ORDER) % CURVE_ORDER;
    // s = 0 has probability ~2^-256 and is rejected by the verifier (noble multiply(0) throws); retry with fresh aux.
    if (s === 0n) continue;
    return { c: numberToBytesBE(c, 32), s: numberToBytesBE(s, 32) };
  }
  throw new SelectiveDisclosureError('RNG_FAILURE');
}

/** Verifies a DLEQ proof. Public data only (variable-time). Never throws. */
export function verifyDleq(
  pView: Point,
  R: Point,
  S: Point,
  factsDigest: Uint8Array,
  c: Uint8Array,
  s: Uint8Array,
): boolean {
  try {
    if (c.length !== 32 || s.length !== 32 || factsDigest.length !== 32) return false;
    const cn = bytesToNumberBE(c);
    const sn = bytesToNumberBE(s);
    if (cn < 1n || cn >= CURVE_ORDER || sn < 1n || sn >= CURVE_ORDER) return false;
    if (pView.is0() || R.is0() || S.is0()) return false;
    const a1 = G.multiplyUnsafe(sn).add(pView.multiplyUnsafe(cn));
    const a2 = R.multiplyUnsafe(sn).add(S.multiplyUnsafe(cn));
    if (a1.is0() || a2.is0()) return false;
    return challenge(pView, R, S, a1, a2, factsDigest) === cn;
  } catch {
    return false;
  }
}
