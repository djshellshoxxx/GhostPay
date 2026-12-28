import { useCallback, useEffect, useRef, useState } from 'react';
import type { ViewId } from '../state';
import { clearFragment, readInvoiceFragment } from './fragment';
import { isSessionSuspended } from './session';

// A history entry holds a view identifier and nothing else of ours: never an invoice, key, account or form value.
function viewFrom(state: unknown, allowed: readonly ViewId[]): ViewId | undefined {
  if (typeof state !== 'object' || state === null || !('ghostPayView' in state)) return undefined;
  return allowed.find((id) => id === state.ghostPayView) ?? 'home';
}

/** Marks the current entry, keeping its URL and any metadata already on it. */
function markEntry(view: ViewId): boolean {
  try {
    const previous: unknown = window.history.state;
    window.history.replaceState({ ...(typeof previous === 'object' ? previous : {}), ghostPayView: view }, '');
    return true;
  } catch {
    // A browser may block or throttle History API writes. Keep the in-memory view usable.
    return false;
  }
}

function dropInvoiceFromAddress(): void {
  if (readInvoiceFragment(window.location) !== undefined) clearFragment(window.location, window.history);
}

/** The selected view, mirrored in browser history so Back and Forward move between views without reloading. */
export function useViewHistory(allowed: readonly ViewId[]) {
  const allowedRef = useRef(allowed);
  allowedRef.current = allowed;
  const [view, selectView] = useState<ViewId>(() => (readInvoiceFragment(window.location) === undefined ? 'home' : 'pay'));
  const current = useRef(view);

  const show = useCallback((next: ViewId): void => {
    current.current = next;
    selectView(next);
  }, []);

  /** For an entry the browser already made (an incoming invoice link): no new one is added. */
  const replaceView = useCallback((next: ViewId): void => {
    markEntry(next);
    show(next);
  }, [show]);

  const setView = useCallback((requested: ViewId): void => {
    const next = allowedRef.current.includes(requested) ? requested : 'home';
    if (next === current.current) return;
    // Neither the entry being left nor the new one keeps an invoice link.
    dropInvoiceFromAddress();
    if (markEntry(current.current)) {
      // Absolute, so a pathname beginning "//" still names this origin.
      const url = new URL(window.location.href);
      url.search = '';
      url.hash = '';
      try {
        window.history.pushState({ ghostPayView: next }, '', url.href);
      } catch {
        // Keep navigating locally. Never fall back to a reload or to copying the original URL.
      }
    }
    show(next);
  }, [show]);

  useEffect(() => {
    markEntry(current.current);
    const onPop = (event: PopStateEvent): void => {
      const target = viewFrom(event.state, allowedRef.current);
      if (target === undefined) return; // A new link or anchor, not a visited view: hashchange handles it.
      // popstate precedes the traversal's hashchange, so a visited entry never delivers its old invoice again.
      dropInvoiceFromAddress();
      if (isSessionSuspended()) replaceView('seller');
      else show(target);
    };
    window.addEventListener('popstate', onPop);
    return () => { window.removeEventListener('popstate', onPop); };
  }, [replaceView, show]);

  return { view, setView, replaceView };
}
