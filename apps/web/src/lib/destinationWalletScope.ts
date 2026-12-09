import type { Eip1193Provider } from './wallet';

/**
 * Observe local signals only. For a request-only wallet, leaving the page (hidden or unloaded) ends the
 * connected-account snapshot. Window blur is deliberately not a signal: the wallet's own signing popup takes focus.
 */
export function watchDestinationWallet(provider: Eip1193Provider, invalidate: () => void): () => void {
  if (typeof invalidate !== 'function') {
    throw new TypeError('Expected invalidate callback to be a function.');
  }
  const events = ['accountsChanged', 'chainChanged', 'disconnect'] as const;
  let disposed = false;
  const onInvalidate = (): void => {
    if (!disposed) invalidate();
  };

  if (
    typeof provider === 'object'
    && provider !== null
    && typeof provider.on === 'function'
    && typeof provider.removeListener === 'function'
  ) {
    const registered: string[] = [];
    const unlinkRegistered = (): void => {
      for (const event of registered) {
        try { provider.removeListener?.(event, onInvalidate); } catch { /* Optional wallet interface. */ }
      }
    };
    try {
      for (const event of events) {
        provider.on(event, onInvalidate);
        registered.push(event);
      }
      return () => {
        if (disposed) return;
        disposed = true;
        unlinkRegistered();
      };
    } catch {
      unlinkRegistered();
    }
  }

  const win = typeof window !== 'undefined' ? window : undefined;
  const doc = typeof document !== 'undefined' ? document : undefined;
  const onVisibility = (): void => { if (doc?.hidden === true) onInvalidate(); };
  win?.addEventListener('pagehide', onInvalidate);
  doc?.addEventListener('visibilitychange', onVisibility);
  return () => {
    if (disposed) return;
    disposed = true;
    win?.removeEventListener('pagehide', onInvalidate);
    doc?.removeEventListener('visibilitychange', onVisibility);
  };
}
