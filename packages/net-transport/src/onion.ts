import { isValidV3OnionHost } from '@ghostpay/chain-adapters';
import { NetTransportError } from './errors.js';

/**
 * Verifies a v3 onion service hostname.
 *
 * @remarks Re-exported from `@ghostpay/chain-adapters`, which holds the ONE implementation (it also backs
 * `validateRpcUrl`). Construction per Tor rend-spec, "Encoding onion addresses"
 * (https://spec.torproject.org/rend-spec/encoding-onion-addresses.html): 56 lowercase base32 chars decoding
 * to `PUBKEY(32) | CHECKSUM(2) | VERSION(1)` with `VERSION = 3` and
 * `CHECKSUM = SHA3-256(".onion checksum" | PUBKEY | VERSION)[:2]`. `onion.parity.test.ts` pins it against an
 * independent encoder and against `validateRpcUrl`.
 */
export { isValidV3OnionHost };

/** Options for {@link validateOnionUrl}. */
export interface OnionUrlOptions {
  /** Permit `http:` (the `onion` profile only; the onion layer already authenticates the service). */
  readonly allowHttp?: boolean;
}

/**
 * Validates an onion-service URL for the `onion` profile.
 *
 * @remarks Accepts `https:` always and `http:` only with `allowHttp`. Host must be a canonical
 * (lowercase) valid v3 address; v2 (16 chars), uppercase, userinfo and fragments are rejected. The
 * check is performed on the RAW string first because `URL` silently lower-cases hosts, which would
 * hide non-canonical input (NP-T-7).
 * @param raw URL string.
 * @param o Options.
 * @returns The normalized URL (no trailing path changes beyond `URL` normalization).
 * @throws {NetTransportError} `ONION_URL`; messages never echo the URL (NP-T-6).
 */
export function validateOnionUrl(raw: string, o: OnionUrlOptions = {}): string {
  const bad = (): never => {
    throw new NetTransportError('ONION_URL', 'not a valid v3 onion URL');
  };
  if (typeof raw !== 'string') return bad();
  const m = /^(https?):\/\/([^/?#]*)/.exec(raw);
  if (m === null) return bad();
  const authority = m[2] as string;
  // Reject escaped hostname bytes before URL percent-decoding can hide noncanonical input.
  if (authority.includes('@') || authority.includes('%') || authority !== authority.toLowerCase()) return bad();
  if (m[1] === 'http' && o.allowHttp !== true) return bad();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return bad();
  }
  if (u.username !== '' || u.password !== '' || u.hash !== '') return bad();
  if (!isValidV3OnionHost(u.hostname)) return bad();
  return u.toString();
}
