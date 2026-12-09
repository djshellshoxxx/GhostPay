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

  if (typeof provider === 'object' && provider !== null) {
    const registered: string[] = [];
    let unlinkRegistered = (): void => undefined;
    try {
      const on: unknown = provider.on;
      const removeListener: unknown = provider.removeListener;
      if (typeof on === 'function' && typeof removeListener === 'function') {
        unlinkRegistered = (): void => {
          for (const event of registered) {
            try { Reflect.apply(removeListener, provider, [event, onInvalidate]); } catch { /* Optional wallet interface. */ }
          }
        };
        for (const event of events) {
          Reflect.apply(on, provider, [event, onInvalidate]);
          registered.push(event);
        }
        return () => {
          if (disposed) return;
          disposed = true;
          unlinkRegistered();
        };
      }
    } catch {
      unlinkRegistered();
    }
  }

  const win = typeof window !== 'undefined' ? window : undefined;
  const doc = typeof document !== 'undefined' ? document : undefined;
  const onVisibility = (): void => { if (doc?.hidden === true) onInvalidate(); };
  if (typeof win?.addEventListener === 'function') win.addEventListener('pagehide', onInvalidate);
  if (typeof doc?.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility);
  return () => {
    if (disposed) return;
    disposed = true;
    if (typeof win?.removeEventListener === 'function') win.removeEventListener('pagehide', onInvalidate);
    if (typeof doc?.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibility);
  };
}
