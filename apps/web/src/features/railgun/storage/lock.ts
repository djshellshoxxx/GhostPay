import { RailgunVaultError, vaultFail } from './errors';

const TAB_LOCK = 'ghostpay.railgun.v1.app';

/**
 * Runs `run` while this tab holds the RAILGUN lock; open the vault only inside it. `signal` aborts when the browser takes
 * the lock away: lock the session then. Another tab is never made to give it up.
 * @returns The result of `run`, or `open-elsewhere` at once when another tab holds the lock.
 * @throws RailgunVaultError `unavailable` without Web Locks or when the lock was lost. Errors of `run` pass through.
 */
export async function withRailgunTabLock<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T | 'open-elsewhere'> {
  let locks: LockManager | null | undefined;
  try { locks = globalThis.navigator.locks; } catch { locks = undefined; }
  if (typeof locks?.request !== 'function') return vaultFail('unavailable');
  const lost = new AbortController();
  let failed: { readonly error: unknown } | null = null;
  try {
    return await locks.request(TAB_LOCK, { mode: 'exclusive', ifAvailable: true }, async (lock): Promise<T | 'open-elsewhere'> => {
      if (lock === null) return 'open-elsewhere';
      try { return await run(lost.signal); } catch (error) { failed = { error }; throw error; }
    });
  } catch {
    throw failed === null ? new RailgunVaultError('unavailable') : (failed as { readonly error: unknown }).error;
  } finally {
    lost.abort();
  }
}
