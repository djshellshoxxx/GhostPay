import { fail } from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { cloneRegularUint8Array, wipeBytes } from './validate.js';

/** HKDF info string for the Privacy Pools key root (EP-PP-10). Separate from the Railgun and mock routes. */
export const PP_HKDF_INFO = 'ghostpay/ext-pools/privacy-pools/v1';

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as PromiseLike<unknown>).then === 'function';

function deriveEntropy(seed: SecretBox, info: string): Uint8Array {
  if (typeof seed !== 'object' || seed === null || typeof seed.use !== 'function') {
    return fail('INVALID_INPUT', 'seed must be a SecretBox');
  }
  if (typeof info !== 'string' || info.length === 0) {
    return fail('INVALID_INPUT', 'HKDF info must be a non-empty string');
  }
  return seed.use((s) => {
    const clean = cloneRegularUint8Array(s, 'root seed bytes');
    try {
      return hkdf(sha256, clean, undefined, utf8ToBytes(info), 16);
    } finally {
      wipeBytes(clean);
    }
  });
}

/**
 * Runs synchronous `fn` with 16 bytes of entropy derived from the root seed (HKDF-SHA256) and wipes the entropy afterwards.
 *
 * @param seed Root seed.
 * @param fn Synchronous callback; must not retain the buffer or return a Promise/thenable.
 * @param info Domain-separation string (tests use another one to prove separation).
 * @security The 16 bytes become a BIP-39 mnemonic inside the SDK glue; they never equal or directly expose the seed.
 */
export function withEntropy<T>(seed: SecretBox, fn: (entropy: Uint8Array) => T, info: string = PP_HKDF_INFO): T {
  const e = deriveEntropy(seed, info);
  try {
    const out = fn(e);
    if (isThenable(out)) {
      try {
        out.then(undefined, () => undefined);
      } catch {
        /* ignore throwing thenable */
      }
      return fail('INVALID_INPUT', 'withEntropy callback returned a promise; use withEntropyAsync');
    }
    return out;
  } finally {
    wipeBytes(e);
  }
}

/**
 * Runs asynchronous `fn` with 16 bytes of entropy derived from the root seed (HKDF-SHA256) and wipes the entropy once settled.
 *
 * @param seed Root seed.
 * @param fn Async callback; must not retain the buffer.
 * @param info Domain-separation string.
 */
export async function withEntropyAsync<T>(
  seed: SecretBox,
  fn: (entropy: Uint8Array) => Promise<T>,
  info: string = PP_HKDF_INFO,
): Promise<T> {
  const e = deriveEntropy(seed, info);
  try {
    return await fn(e);
  } finally {
    wipeBytes(e);
  }
}
