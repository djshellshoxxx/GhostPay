/**
 * App-wide lock signal. The tag vault and the EVM session are locked directly by the app; views that hold keys of
 * their own (the Bitcoin, Solana and TRON views) subscribe here and run their own lock: wipe the keys and scan
 * secrets, hide any backup and drop results that are still in flight. The backup component subscribes too, so that a
 * backup copied to the clipboard is emptied also after the view that showed it was left.
 */
export type AppLockReason = 'idle' | 'manual';

type Listener = (reason: AppLockReason) => void;

const listeners = new Set<Listener>();
const MAX_LOCK_DEPTH = 8;
let activeLockDepth = 0;

/** Runs `listener` on every app lock until the returned function is called. */
export function subscribeAppLock(listener: Listener): () => void {
  if (typeof listener !== 'function') throw new TypeError('App lock listener must be a function');
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Locks every subscribed view. A listener that throws does not keep the others unlocked. */
export function notifyAppLock(reason: AppLockReason): void {
  if (reason !== 'idle' && reason !== 'manual') throw new TypeError('Invalid app lock reason');
  if (activeLockDepth >= MAX_LOCK_DEPTH) return;
  activeLockDepth += 1;
  try {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        listener(reason);
      } catch {
        // Best effort per view; the remaining views still lock.
      }
    }
  } finally {
    activeLockDepth -= 1;
  }
}
