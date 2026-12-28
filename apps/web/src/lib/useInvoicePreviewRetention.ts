import { useLayoutEffect, useRef } from 'react';
import {
  isRetentionScope,
  readRetentionDelay,
  RETENTION_POLICIES,
  RETENTION_REGISTRIES,
  type RetentionReason,
  type RetentionScope,
} from './metadataRetention';

/** Register only a generated screen preview. This hook never receives a vault or a transaction journal. */
export function useInvoicePreviewRetention(identity: object | undefined, clear: (reason: RetentionReason) => void): void {
  usePresentationRetention(identity, clear, 'invoice');
}

/** The current presentation identity is the sole cleanup capability; no durable record handle enters the hook. */
export function usePresentationRetention(identity: object | undefined, clear: (reason: RetentionReason) => void, scope: RetentionScope): void {
  const latest = useRef({ identity, clear, scope });
  // A suspended render must not replace the cleanup target of the still-visible preview.
  useLayoutEffect(() => {
    latest.current = { identity, clear, scope };
  }, [identity, clear, scope]);
  const hasClear = typeof clear === 'function';
  useLayoutEffect(() => {
    if (identity === undefined || identity === null || typeof identity !== 'object' || !hasClear || !isRetentionScope(scope)) return;
    let active = true;
    const registry = RETENTION_REGISTRIES[scope];
    const policy = RETENTION_POLICIES[scope];
    const unregister = registry.register((reason) => {
      if (!active) return;
      if (latest.current.identity === identity && latest.current.scope === scope && typeof latest.current.clear === 'function') {
        latest.current.clear(reason);
      }
    });
    const expire = (): void => {
      if (!active) return;
      registry.expire(readRetentionDelay(undefined, scope));
    };
    const onStorage = (event: StorageEvent): void => {
      if (!active) return;
      if (event.key === policy.key || event.key === null) expire();
    };
    const timer = typeof window !== 'undefined' && typeof window.setInterval === 'function' ? window.setInterval(expire, 1_000) : undefined;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(policy.event, expire);
      window.addEventListener('storage', onStorage);
      window.addEventListener('focus', expire);
      // Reconcile wall time and current consent before a restored page waits for its suspended timer.
      window.addEventListener('pageshow', expire);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', expire);
      document.addEventListener('resume', expire);
    }
    return () => {
      active = false;
      unregister();
      if (timer !== undefined && typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
        window.clearInterval(timer);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(policy.event, expire);
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('focus', expire);
        window.removeEventListener('pageshow', expire);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', expire);
        document.removeEventListener('resume', expire);
      }
    };
  }, [identity, scope, hasClear]);
}
