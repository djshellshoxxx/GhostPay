/**
 * The vault has no transactions, and its indexes are read-modify-write. These locks keep one JavaScript context from
 * interleaving its own writes. They do not span browser tabs: the application must hold one session per vault.
 */
import { fail, type Vault } from '@ghostpay/external-pools';

const tails = new WeakMap<Vault, Promise<unknown>>();
const busy = new WeakMap<Vault, Set<string>>();

/** Queues `fn` behind every earlier write of this vault. Not reentrant: never call it from inside `fn`. */
export function withVault<T>(vault: Vault, fn: () => Promise<T>): Promise<T> {
  const next = (tails.get(vault) ?? Promise.resolve()).then(fn, fn);
  tails.set(vault, next.catch(() => undefined));
  return next;
}

/** Whether {@link exclusive} is running something under `key` on this vault. */
export const isBusy = (vault: Vault, key: string): boolean => busy.get(vault)?.has(key) === true;

/**
 * Refuses, rather than queues, a second flow on the same note or pool: a queued one would send again right after the
 * first one did.
 */
export async function exclusive<T>(vault: Vault, key: string, fn: () => Promise<T>): Promise<T> {
  const keys = busy.get(vault) ?? new Set<string>();
  busy.set(vault, keys);
  if (keys.has(key)) return fail('NOTE_STATE', 'this operation is already in progress');
  keys.add(key);
  try {
    return await fn();
  } finally {
    keys.delete(key);
  }
}
