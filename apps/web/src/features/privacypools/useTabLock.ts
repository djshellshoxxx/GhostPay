/** One tab at a time: two tabs could each start the same deposit, since the vault's own locks are per tab. */
import { useEffect, useState } from 'react';

export type TabLock = 'waiting' | 'held' | 'blocked' | 'unsupported';

const NAME = 'ghostpay-privacy-pools-v1';
/** A free lock is granted at once; after this long another tab is holding it. */
const BLOCKED_AFTER_MS = 500;

export function useTabLock(active: boolean): TabLock {
  const [state, setState] = useState<TabLock>('waiting');
  useEffect(() => {
    if (!active) return undefined;
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (locks === undefined) {
      setState('unsupported');
      return undefined;
    }
    const controller = new AbortController();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const timer = setTimeout(() => { setState((s) => (s === 'waiting' ? 'blocked' : s)); }, BLOCKED_AFTER_MS);
    locks.request(NAME, { signal: controller.signal }, async () => {
      setState('held');
      await held;
    }).catch(() => undefined);
    return () => {
      clearTimeout(timer);
      controller.abort();
      release();
      setState('waiting');
    };
  }, [active]);
  return state;
}
