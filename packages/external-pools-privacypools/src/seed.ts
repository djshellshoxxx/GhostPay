/**
 * D5: the root seed of every Privacy Pools note is 32 bytes from the platform CSPRNG, stored only as an encrypted vault
 * record. It is not derived from the seller's keys, so an exported vault is the only way to get it back.
 */
import { fail, type Vault } from '@ghostpay/external-pools';
import { SecretBox, wipe } from '@ghostpay/secret-box';
import { withVault } from './locks.js';

/** Vault cache id of the root seed. */
export const ROOT_SEED_ID = 'ppv1-seed';
const SEED_BYTES = 32;

/**
 * @returns The stored seed, or `undefined` when none was created.
 * @throws ExternalPoolError VAULT_CORRUPT when the stored record is not a 32-byte seed; vault errors.
 */
export async function loadRootSeed(vault: Vault): Promise<SecretBox | undefined> {
  const bytes = await vault.getCache(ROOT_SEED_ID);
  if (bytes === undefined) return undefined;
  try {
    if (bytes.length !== SEED_BYTES) return fail('VAULT_CORRUPT', 'the stored root seed is damaged');
    return SecretBox.copyOf(bytes, { label: 'ppv1-root-seed' });
  } finally {
    wipe(bytes);
  }
}

/** Returns the stored seed, creating it on first use. An existing seed is never replaced: notes depend on it. */
export function ensureRootSeed(vault: Vault): Promise<SecretBox> {
  return withVault(vault, async () => {
    const existing = await loadRootSeed(vault);
    if (existing !== undefined) return existing;
    const bytes = crypto.getRandomValues(new Uint8Array(SEED_BYTES));
    try {
      await vault.putCache(ROOT_SEED_ID, bytes);
    } finally {
      wipe(bytes);
    }
    return (await loadRootSeed(vault)) ?? fail('VAULT_CORRUPT', 'the root seed could not be stored');
  });
}
