import { SecretBox } from '@ghostpay/secret-box';
import { isAddress } from 'viem';
import { ExternalPoolError, fail } from './errors.js';
import { assertChainAllowed } from './guard.js';
import { redactSensitiveText } from './provider-boundary.js';
import type { ExitRouteId, ExternalPoolAdapter, NoteState, PoolNote, ScanContext } from './types.js';
import type { Vault } from './vault.js';

/** Result of {@link recoverNotes}. */
export interface RecoveryReport {
  readonly recovered: readonly PoolNote[];
  readonly errors: readonly { readonly routeId: ExitRouteId; readonly message: string }[];
}

/** States a rescan may move a stored note to, by its stored state. Final states and `lost-sync` are left alone. */
const FORWARD: Partial<Record<NoteState, readonly NoteState[]>> = {
  pending: ['confirmed', 'exited', 'ragequit'],
  confirmed: ['exited', 'ragequit'],
  exiting: ['exited', 'ragequit'],
};

/** Stores a new note, or moves the stored one forward when the chain shows a later state of the same deposit. */
async function mergeNote(vault: Vault, found: PoolNote): Promise<PoolNote> {
  const stored = await vault.getNote(found.noteId);
  if (stored === undefined) {
    await vault.putNote(found);
    return found;
  }
  const sameDeposit = stored.depositedAmount === found.depositedAmount && stored.depositor.toLowerCase() === found.depositor.toLowerCase();
  if (!sameDeposit || FORWARD[stored.state]?.includes(found.state) !== true) return stored;
  return vault.setState(stored.noteId, found.state);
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
 * @security A stored note is only moved forward (for example `pending` to `confirmed`): recovery never moves a note
 *   backwards, out of a final state, or on a different amount. Error text is redacted before it is stored or returned.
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
        recovered.push(await mergeNote(vault, n));
      }
      await vault.setScope(scope, 'complete');
    } catch (e) {
      if (e instanceof ExternalPoolError && (e.code === 'VAULT_LOCKED' || e.code === 'VAULT_CORRUPT')) throw e;
      const message = (e instanceof Error ? redactSensitiveText(e.message) : '') || 'scan failed';
      errors.push({ routeId: a.id, message });
      await vault.setScope(scope, 'incomplete', message);
    }
  }
  return { recovered, errors };
}
