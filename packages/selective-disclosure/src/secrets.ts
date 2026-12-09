/**
 * Secret handling shared by the issuer-side APIs (DESIGN.md section 8, L1). Secrets arrive only as
 * `SecretBox` and are read only inside `box.use(...)`, which lends a fresh copy and wipes it afterwards.
 * The box itself is never consumed or disposed here: the caller keeps ownership.
 *
 * @security JavaScript `bigint` temporaries derived from secret bytes (scalars) cannot be wiped; that is a
 *   documented residual. Derived `Uint8Array` temporaries are tracked in a `SecretScope` and wiped.
 */
import { SecretBox, SecretBoxError, assertNoSecretBox } from '@ghostpay/secret-box';
import { SelectiveDisclosureError } from './types.js';

/**
 * Lends the bytes of `box` to `fn`. Rejects anything that is not a live `SecretBox` (raw `Uint8Array`,
 * strings, disposed boxes) with `BAD_SECRET` and never echoes the offending value.
 */
export function useSecret<T>(box: unknown, fn: (bytes: Uint8Array) => T): T {
  if (!SecretBox.isSecretBox(box) || box.disposed) throw new SelectiveDisclosureError('BAD_SECRET');
  try {
    return box.use(fn);
  } catch (e) {
    if (e instanceof SecretBoxError) throw new SelectiveDisclosureError('BAD_SECRET');
    throw e;
  }
}

/** Defense: issuer outputs must never contain a `SecretBox`. Failure maps to a fixed code. */
export function assertNoSecrets(output: unknown): void {
  try {
    assertNoSecretBox(output);
  } catch {
    throw new SelectiveDisclosureError('BAD_INPUT');
  }
}
