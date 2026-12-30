import { SettlementError, UINT120_MAX, assertChainAllowed, type SettlementErrorCode } from '@ghostpay/settlement-provider';
import { keccak256, recoverPublicKey, stringToBytes, toHex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { decodeRailgunAddressFor } from '../address.js';
import { ZERO_ADDRESS, type Hex } from '../util.js';

/** Signed in front of the body text. It differs from every other GhostPay domain, so no other signature fits here. */
export const RAILGUN_REQUEST_DOMAIN = 'GhostPay.RailgunRequest.v1\0';
/** Longest text the decoder looks at. A canonical request is ASCII and under 1 KiB. */
export const MAX_RAILGUN_REQUEST_BYTES = 2048;

/** What the payee signs. The key order is the order of the canonical text. */
export interface RailgunRequestBody {
  readonly v: 1;
  /** `invoiceDigest` of `@ghostpay/invoice-schema`: 0x + 64 lowercase hex. */
  readonly invoiceDigest: Hex;
  /** Allowlisted test network. */
  readonly chainId: number;
  /** ERC-20 token, 0x + 40 lowercase hex. */
  readonly token: Hex;
  /** Base units, decimal, 1 to 2^120 - 1 (the limit of a RAILGUN note). */
  readonly amount: string;
  /** 0zk address for all chains or for exactly `chainId`. */
  readonly railgunAddress: string;
  /** Unix seconds. */
  readonly issuedAt: number;
  /** Unix seconds. The request is expired at and after this instant, like an invoice. */
  readonly expiresAt: number;
  /** Invoice-signing key: 33-byte compressed point, 66 lowercase hex, no 0x. */
  readonly signer: string;
}
export interface SignedRailgunRequest extends RailgunRequestBody {
  /** r || s, 128 lowercase hex, low s. */
  readonly signature: string;
}

const REASON_CODES = Object.freeze({
  malformed: 'INVALID_INPUT',
  'too-large': 'INVALID_INPUT',
  'not-canonical': 'INVALID_INPUT',
  signature: 'INVALID_INPUT',
  'invoice-mismatch': 'INVALID_INPUT',
  'invoice-unsigned': 'INVALID_INPUT',
  'signer-mismatch': 'INVALID_INPUT',
  'chain-mismatch': 'CHAIN_NOT_ALLOWED',
  'token-mismatch': 'ASSET_INVALID',
  'amount-mismatch': 'AMOUNT_INVALID',
  'amount-not-fixed': 'CAPABILITY_UNSUPPORTED',
  'native-token': 'CAPABILITY_UNSUPPORTED',
  expired: 'INVALID_INPUT',
  'not-yet-valid': 'INVALID_INPUT',
  'address-invalid': 'RECIPIENT_INVALID',
} as const satisfies Record<string, SettlementErrorCode>);

export type RailgunRequestReason = keyof typeof REASON_CODES;

/**
 * A refused request. A `SettlementError`, so a caller that knows only the provider codes still fails closed.
 *
 * @security Messages are fixed text. They never repeat an address, an amount, a digest, a signature or a key.
 */
export class RailgunRequestError extends SettlementError {
  public readonly reason: RailgunRequestReason;

  public constructor(reason: RailgunRequestReason, message: string) {
    super(REASON_CODES[reason], message);
    this.name = 'RailgunRequestError';
    this.reason = reason;
  }
}

/** @internal */
export function requestFail(reason: RailgunRequestReason, message: string): never {
  throw new RailgunRequestError(reason, message);
}

const BODY_KEYS = ['v', 'invoiceDigest', 'chainId', 'token', 'amount', 'railgunAddress', 'issuedAt', 'expiresAt', 'signer'] as const;
const SIGNED_KEYS = [...BODY_KEYS, 'signature'] as const;
const INPUT_KEYS = ['invoiceDigest', 'chainId', 'token', 'amount', 'railgunAddress', 'issuedAt', 'expiresAt'] as const;

const DIGEST_RE = /^0x[0-9a-f]{64}$/;
const TOKEN_RE = /^0x[0-9a-f]{40}$/;
/** At most 37 digits: 2^120 - 1 has 37. */
const AMOUNT_RE = /^[1-9][0-9]{0,36}$/;
const SIGNER_RE = /^0[23][0-9a-f]{64}$/;
const SIGNATURE_RE = /^[0-9a-f]{128}$/;
/** 9999-12-31T23:59:59Z, the latest time an invoice can carry (`MAX_INVOICE_TIME` in invoice-schema). */
const MAX_TIME = 253_402_300_799;
/** Half the secp256k1 group order (SEC 2, 2.4.1), rounded down. A larger s is the second form of the same signature. */
const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Values of own, enumerable data properties. Each one is read once through its descriptor, so no getter runs and a
 * proxy cannot show one value to the check and another to the use. With `exact`, any other own key is refused.
 *
 * @internal
 */
export function dataFields(v: unknown, keys: readonly string[], exact: boolean): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  let ok = false;
  try {
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const proto: unknown = Object.getPrototypeOf(v);
      ok = (proto === Object.prototype || proto === null) && (!exact || Reflect.ownKeys(v).length === keys.length);
      for (const k of keys) {
        const d = ok ? Object.getOwnPropertyDescriptor(v, k) : undefined;
        if (d?.enumerable === true && Object.hasOwn(d, 'value')) out[k] = d.value;
        else ok = false;
      }
    }
  } catch {
    // A throwing trap can carry caller data in its error.
    ok = false;
  }
  return ok ? out : requestFail('malformed', 'expected a plain object with exactly the documented data fields');
}

const text = (v: unknown, re: RegExp, what: string): string =>
  typeof v === 'string' && re.test(v) ? v : requestFail('malformed', `${what} is not in its canonical form`);

/** @internal Whole unix seconds that an invoice can carry. */
export const time = (v: unknown, what: string): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_TIME ? v : requestFail('malformed', `${what} is not a valid time`);

/** Checks every field on its own and returns a fresh frozen body. */
function checkBody(f: Record<string, unknown>): RailgunRequestBody {
  if (f['v'] !== 1) requestFail('malformed', 'unsupported request version');
  const invoiceDigest = text(f['invoiceDigest'], DIGEST_RE, 'invoice digest') as Hex;
  const chainId = f['chainId'];
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId < 1) return requestFail('malformed', 'chain id is not a positive integer');
  try {
    assertChainAllowed(chainId);
  } catch {
    requestFail('chain-mismatch', 'chain is not an allowlisted test network');
  }
  if (f['token'] === 'native' || f['token'] === ZERO_ADDRESS) requestFail('native-token', 'only ERC-20 tokens can be requested');
  const token = text(f['token'], TOKEN_RE, 'token') as Hex;
  const amount = text(f['amount'], AMOUNT_RE, 'amount');
  if (BigInt(amount) > UINT120_MAX) requestFail('malformed', 'amount is above the limit of a RAILGUN note');
  const railgunAddress = f['railgunAddress'] as string;
  try {
    decodeRailgunAddressFor(railgunAddress, chainId);
  } catch {
    requestFail('address-invalid', 'not a valid 0zk address for this chain');
  }
  const issuedAt = time(f['issuedAt'], 'issue time');
  const expiresAt = time(f['expiresAt'], 'expiry');
  if (expiresAt <= issuedAt) requestFail('malformed', 'expiry is not after the issue time');
  const signer = text(f['signer'], SIGNER_RE, 'signer');
  return Object.freeze({ v: 1, invoiceDigest, chainId, token, amount, railgunAddress, issuedAt, expiresAt, signer });
}

function checkSigned(v: unknown): SignedRailgunRequest {
  const f = dataFields(v, SIGNED_KEYS, true);
  const body = checkBody(f);
  const signature = text(f['signature'], SIGNATURE_RE, 'signature');
  if (BigInt(`0x${signature.slice(64)}`) > HALF_ORDER) requestFail('signature', 'signature is not in its low-s form');
  return Object.freeze({ ...body, signature });
}

/**
 * Equals `JSON.stringify` of an object built in key order. Written per field because the values are checked strings and
 * numbers: `JSON.stringify` of a primitive never looks up `toJSON`, so a polluted prototype cannot change the text.
 */
const canonical = (r: object, keys: readonly string[]): string =>
  `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify((r as Record<string, unknown>)[k])}`).join(',')}}`;

const digestOf = (body: RailgunRequestBody): Hex => keccak256(stringToBytes(RAILGUN_REQUEST_DOMAIN + canonical(body, BODY_KEYS)));

/** SEC 1 compressed form (no 0x) of an uncompressed `0x04 || x || y` key. */
const compress = (publicKey: Hex): string => (parseInt(publicKey.slice(-1), 16) % 2 === 0 ? '02' : '03') + publicKey.slice(4, 68);

/** Objects whose signature was checked in this process. */
const verified = new WeakSet<object>();

/** @returns Whether `v` is the exact object that {@link decodeRailgunRequest} or {@link signRailgunRequest} returned. */
export const isVerifiedRailgunRequest = (v: unknown): v is SignedRailgunRequest => typeof v === 'object' && v !== null && verified.has(v);

/**
 * The text has no recovery id, so both are tried. The signature is valid for `signer` exactly when one of the two
 * recovered keys is `signer` (the two further ids need r + n below the field size, about one in 2^128; they are refused).
 */
async function verify(request: SignedRailgunRequest): Promise<SignedRailgunRequest> {
  const hash = digestOf(request);
  const r: Hex = `0x${request.signature.slice(0, 64)}`;
  const s: Hex = `0x${request.signature.slice(64)}`;
  for (const yParity of [0, 1]) {
    // r or s outside 1..n-1, or an r that is no x coordinate, makes viem throw: no key, so no match.
    const key = await recoverPublicKey({ hash, signature: { r, s, yParity } }).catch(() => null);
    if (key !== null && compress(key) === request.signer) {
      verified.add(request);
      return request;
    }
  }
  return requestFail('signature', 'signature does not match the signer and the content');
}

/**
 * Signs a payment request with the key that signed the invoice. The result is verified before it is returned.
 *
 * The key is used only before the first `await`: a caller may overwrite its bytes as soon as this function returns the
 * promise (`withSigningKey` of apps/web does).
 *
 * @param body Exactly the documented fields. `v` and `signer` are filled in.
 * @param signingKey 32-byte secp256k1 invoice-signing key.
 * @throws RailgunRequestError (as a rejection).
 * @security viem takes the key as a hex string, which JavaScript cannot wipe. It lives until it is garbage collected.
 *   The signature proves control of the invoice key, not who the seller is.
 */
export async function signRailgunRequest(body: Omit<RailgunRequestBody, 'v' | 'signer'>, signingKey: Uint8Array): Promise<SignedRailgunRequest> {
  const fields = dataFields(body, INPUT_KEYS, true);
  if (!(signingKey instanceof Uint8Array) || signingKey.length !== 32) return requestFail('malformed', 'signing key must be 32 bytes');
  const privateKey = toHex(signingKey);
  let signer: string;
  try {
    signer = compress(privateKeyToAccount(privateKey).publicKey);
  } catch {
    // The upstream error can hold the key.
    return requestFail('malformed', 'signing key is not a valid secp256k1 key');
  }
  const full = checkBody({ ...fields, v: 1, signer });
  const { r, s } = await sign({ hash: digestOf(full), privateKey });
  return verify(checkSigned({ ...full, signature: r.slice(2) + s.slice(2) }));
}

/**
 * keccak256 over the domain and the body text without the signature. It identifies the request, whatever signature it
 * carries.
 * @throws RailgunRequestError when `r` is not a well-formed signed request.
 */
export const railgunRequestDigest = (r: SignedRailgunRequest): Hex => digestOf(checkSigned(r));

/**
 * The one canonical text of a request. Checks the form of every field, not the signature: the decoder does that.
 * @throws RailgunRequestError
 */
export const encodeRailgunRequest = (r: SignedRailgunRequest): string => canonical(checkSigned(r), SIGNED_KEYS);

/**
 * Reads untrusted text. It accepts only the canonical text of a well-formed request whose signature matches its signer.
 * Whether the signer is the invoice signer is decided by `matchRequestToInvoice`.
 * @throws RailgunRequestError (as a rejection).
 */
export async function decodeRailgunRequest(input: string): Promise<SignedRailgunRequest> {
  if (typeof input !== 'string') return requestFail('malformed', 'request must be text');
  // UTF-8 never has fewer bytes than the string has units, and a text with other than ASCII fails below.
  if (input.length > MAX_RAILGUN_REQUEST_BYTES) return requestFail('too-large', 'request text is too long');
  let raw: unknown;
  try {
    raw = JSON.parse(input);
  } catch {
    return requestFail('malformed', 'request text is not JSON');
  }
  const request = checkSigned(raw);
  if (canonical(request, SIGNED_KEYS) !== input) return requestFail('not-canonical', 'request text is not in its canonical form');
  return verify(request);
}
