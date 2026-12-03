import type { SecretScalar } from '@ghostpay/core-crypto';
import type { SecretRole } from './roles.js';

/** Temporary secret copies lent for one synchronous operation. Only the requested roles are present. */
export type LentSecrets = Partial<Readonly<Record<SecretRole, SecretScalar>>>;

/**
 * Integration contract between the P06 provider and whatever holds the seller keys.
 *
 * The provider never stores secrets. It asks the port for exactly the roles an operation needs (see
 * `ROLE_SECRET_NEEDS`). The intended production adapter is a role-narrowed variant of apps/web
 * `withSessionSecrets` (see docs/future/modules/P06-key-role-separation/INTEGRATION.md); that file is NOT changed by
 * this package. `createBoxedKeyMaterial` is the reference implementation used by tests.
 *
 * Port obligations (each is checked by the reference port tests):
 * 1. `lend(roles, fn)` passes temporary copies of exactly `roles` and no other secret, then wipes them after `fn`
 *    returns or throws. A lent copy must not be retained by the port.
 * 2. `epoch()` changes whenever keys are installed, replaced, cleared, locked or suspended, and never returns to a
 *    previous value for the life of the page.
 * 3. `lend` throws (any error) when keys are unavailable or locked. The provider maps that to KEY_UNAVAILABLE.
 * 4. `publicKey(role)` returns a 33-byte compressed public key (public data) or `undefined` when unloaded.
 */
export interface KeyMaterialPort {
  /** Non-secret local profile scope, matching {@link SCOPE_ID_RE}. Fixed for the life of the port. */
  readonly profileScope: string;
  epoch(): number;
  publicKey(role: SecretRole): Uint8Array | undefined;
  lend<T>(roles: readonly SecretRole[], fn: (secrets: LentSecrets) => T): T;
}
