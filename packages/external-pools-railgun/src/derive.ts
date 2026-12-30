import { fail } from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { assertRegularSecretBox, cloneRegularUint8Array, wipeBytes } from './validate.js';

/** HKDF info for the Railgun wallet root. Separate from the Privacy Pools and mock routes. */
export const RG_HKDF_INFO = 'ghostpay/ext-pools/railgun/v1';

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as PromiseLike<unknown>).then === 'function';

function assertInfo(info: unknown): asserts info is string {
  if (typeof info !== 'string' || info.length === 0) {
    fail('INVALID_INPUT', 'HKDF info must be a non-empty string');
  }
}

function deriveEntropy(seed: SecretBox, info: string): Uint8Array {
  assertRegularSecretBox(seed);
  assertInfo(info);
  try {
    return seed.use((s) => {
      const clean = cloneRegularUint8Array(s, 'rootSeed');
      try {
        return hkdf(sha256, clean, undefined, utf8ToBytes(info), 16);
      } finally {
        wipeBytes(clean);
      }
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ExternalPoolError') throw err;
    return fail('INVALID_INPUT', 'failed to access rootSeed');
  }
}

/**
 * Runs `fn` with 16 bytes of HKDF-SHA256 output of the root seed and wipes them afterwards.
 *
 * @param seed Root seed.
 * @param fn Synchronous callback; must not retain the buffer or return a Promise.
 * @param info Domain separation string.
 */
export function withEntropy<T>(seed: SecretBox, fn: (entropy: Uint8Array) => T, info: string = RG_HKDF_INFO): T {
  if (typeof fn !== 'function') fail('INVALID_INPUT', 'withEntropy callback must be a function');
  const e = deriveEntropy(seed, info);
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
    wipeBytes(e);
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
  if (typeof fn !== 'function') fail('INVALID_INPUT', 'withEntropyAsync callback must be a function');
  const e = deriveEntropy(seed, info);
  try {
    return await fn(e);
  } finally {
    wipeBytes(e);
  }
}
