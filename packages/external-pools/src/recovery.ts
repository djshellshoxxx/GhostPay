import { SecretBox } from '@ghostpay/secret-box';
import { isAddress } from 'viem';
import { ExternalPoolError, fail } from './errors.js';
import { assertChainAllowed } from './guard.js';
import type { ExitRouteId, ExternalPoolAdapter, PoolNote, ScanContext } from './types.js';
import type { Vault } from './vault.js';

/** Result of {@link recoverNotes}. */
export interface RecoveryReport {
  readonly recovered: readonly PoolNote[];
  readonly errors: readonly { readonly routeId: ExitRouteId; readonly message: string }[];
}

/**
 * EP-VAULT-2 / EP-VAULT-4: rebuilds notes from chain data only (no GhostPay server) and stores them in the vault.
 *
 * Each adapter is scanned independently. When a scan throws, the scope `<route>:<chainId>` is marked
 * `incomplete` (blocking deposits) and the error is reported; a successful scan marks it `complete`.
 *
 * @param adapters Adapters to scan.
 * @param seed Root seed (same one used at entry).
 * @param scan Scan context (chain reader, S1 addresses, block range).
 * @param vault Destination vault.
 * @returns Notes found and per-route errors.
 * @throws ExternalPoolError CHAIN_NOT_ALLOWED, VAULT_LOCKED, VAULT_CORRUPT, or INVALID_INPUT on bad preconditions.
 * @security Existing notes keep their stored (possibly later) state: recovery never moves a note backwards.
 */
export async function recoverNotes(
  adapters: readonly ExternalPoolAdapter[],
  seed: SecretBox,
  scan: ScanContext,
  vault: Vault,
): Promise<RecoveryReport> {
  if (typeof scan !== 'object' || scan === null) fail('INVALID_INPUT', 'scan context must be an object');
  assertChainAllowed(scan.chainId);
  if (typeof vault !== 'object' || vault === null || !vault.unlocked) fail('VAULT_LOCKED', 'vault is locked');
  if (!SecretBox.isSecretBox(seed) || seed.disposed) fail('INVALID_INPUT', 'root seed is unavailable');
  if (typeof scan.fromBlock !== 'bigint' || scan.fromBlock < 0n) fail('INVALID_INPUT', 'invalid scan fromBlock');
  if (scan.toBlock !== undefined && (typeof scan.toBlock !== 'bigint' || scan.toBlock < scan.fromBlock)) {
    fail('INVALID_INPUT', 'invalid scan toBlock');
  }
  const rawAddrs: unknown = scan.stealthAddresses;
  if (!Array.isArray(rawAddrs)) fail('INVALID_INPUT', 'stealthAddresses must be an array');
  for (let i = 0; i < scan.stealthAddresses.length; i++) {
    const addr: unknown = scan.stealthAddresses[i];
    if (!Object.hasOwn(scan.stealthAddresses, i) || typeof addr !== 'string' || !isAddress(addr, { strict: false })) {
      fail('INVALID_INPUT', 'stealthAddresses contains an invalid address');
    }
  }
  const rawAdapters: unknown = adapters;
  if (!Array.isArray(rawAdapters)) fail('INVALID_INPUT', 'adapters must be an array');
  const allowedDepositors = new Set(scan.stealthAddresses.map((a) => a.toLowerCase()));

  const recovered: PoolNote[] = [];
  const errors: { routeId: ExitRouteId; message: string }[] = [];
  for (let idx = 0; idx < adapters.length; idx++) {
    if (!Object.hasOwn(adapters, idx)) fail('INVALID_INPUT', 'adapters array is sparse');
    const a = adapters[idx];
    if (typeof a !== 'object' || a === null) fail('INVALID_INPUT', 'invalid adapter');
    const scope = `${a.id}:${String(scan.chainId)}`;
    try {
      const found: PoolNote[] = [];
      for await (const n of a.recover(seed, scan)) {
        if (
          typeof n !== 'object' ||
          n === null ||
          n.routeId !== a.id ||
          n.chainId !== scan.chainId ||
          typeof n.depositor !== 'string' ||
          !isAddress(n.depositor, { strict: false }) ||
          !allowedDepositors.has(n.depositor.toLowerCase())
        ) {
          fail('INVALID_INPUT', 'adapter yielded a mismatched recovered note');
        }
        found.push(n);
      }
      for (const n of found) {
        const existing = await vault.getNote(n.noteId);
        if (existing === undefined) await vault.putNote(n);
        recovered.push(existing ?? n);
      }
      await vault.setScope(scope, 'complete');
    } catch (e) {
      if (e instanceof ExternalPoolError && (e.code === 'VAULT_LOCKED' || e.code === 'VAULT_CORRUPT')) throw e;
      const rawMessage = e instanceof Error ? e.message : 'scan failed';
      const message = rawMessage.replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
      errors.push({ routeId: a.id, message });
      await vault.setScope(scope, 'incomplete', message);
    }
  }
  return { recovered, errors };
}
