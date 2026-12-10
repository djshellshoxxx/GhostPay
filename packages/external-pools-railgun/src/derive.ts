import { fail } from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

/** HKDF info for the Railgun wallet root. Separate from the Privacy Pools and mock routes. */
export const RG_HKDF_INFO = 'ghostpay/ext-pools/railgun/v1';

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as PromiseLike<unknown>).then === 'function';

/**
 * Runs `fn` with 16 bytes of HKDF-SHA256 output of the root seed and wipes them afterwards.
 *
 * @param seed Root seed.
 * @param fn Synchronous callback; must not retain the buffer or return a Promise.
 * @param info Domain separation string.
 */
export function withEntropy<T>(seed: SecretBox, fn: (entropy: Uint8Array) => T, info: string = RG_HKDF_INFO): T {
  const e = seed.use((s) => hkdf(sha256, s, undefined, utf8ToBytes(info), 16));
  try {
    const out = fn(e);
    if (isThenable(out)) {
      try {
        out.then(undefined, () => undefined);
      } catch {
        /* ignore throwing thenable */
      }
      fail('INVALID_INPUT', 'withEntropy callback returned a promise; use withEntropyAsync');
    }
    return out;
  } finally {
    e.fill(0);
  }
}

/**
 * Runs an async `fn` with 16 bytes of HKDF-SHA256 output of the root seed and wipes them once settled.
 *
 * @param seed Root seed.
 * @param fn Async callback; must not retain the buffer.
 * @param info Domain separation string.
 */
export async function withEntropyAsync<T>(
  seed: SecretBox,
  fn: (entropy: Uint8Array) => Promise<T>,
  info: string = RG_HKDF_INFO,
): Promise<T> {
  const e = seed.use((s) => hkdf(sha256, s, undefined, utf8ToBytes(info), 16));
  try {
    return await fn(e);
  } finally {
    e.fill(0);
  }
}
