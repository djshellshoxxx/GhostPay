import { useCallback, useRef, type RefCallback } from 'react';
import { subscribeAppLock } from './appLock';
import '../styles/print.css';

type FinishPrint = (notify?: boolean) => void;
let finishActivePrint: FinishPrint | undefined;

/** Select one document for print media without copying its contents or exposing other mounted receipts. */
export function usePrintTarget(): {
  readonly printRef: RefCallback<HTMLElement>;
  readonly print: (onFinished?: () => void) => void;
} {
  const target = useRef<HTMLElement | null>(null);
  const finishCurrent = useRef<FinishPrint | undefined>(undefined);
  const printRef = useCallback((element: HTMLElement | null): void => {
    // Ref cleanup also revokes a selection when its document is removed or replaced during a print dialog.
    try { finishCurrent.current?.(false); } catch { /* Previous finish failure must not block ref updates. */ }
    target.current = element;
  }, []);

  const print = useCallback((onFinished?: () => void): void => {
    if (onFinished !== undefined && typeof onFinished !== 'function') {
      throw new TypeError('Invalid print completion callback.');
    }
    const element = target.current;
    if (element === null || !element.isConnected || finishCurrent.current !== undefined) return;
    try { finishActivePrint?.(); } catch { /* Previous print callback failure must not wedge new print requests. */ }
    if (
      target.current !== element ||
      !element.isConnected ||
      finishCurrent.current !== undefined ||
      finishActivePrint !== undefined
    ) {
      return;
    }

    let finished = false;
    const afterPrint = (): void => { finish(); };
    const pageHide = (): void => { finish(); };
    const finish: FinishPrint = (notify = true): void => {
      if (finished) return;
      finished = true;
      try { element.removeAttribute('data-print-target'); } catch { /* DOM teardown race should not break state reset. */ }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('afterprint', afterPrint);
        window.removeEventListener('pagehide', pageHide);
      }
      try { stopLock(); } catch { /* Lock unsubscribe failure should not prevent print reset. */ }
      finishCurrent.current = undefined;
      if (finishActivePrint === finish) finishActivePrint = undefined;
      if (notify && typeof onFinished === 'function') {
        try { onFinished(); } catch { /* Completion callback errors must not leak or block revocation. */ }
      }
    };

    finishCurrent.current = finish;
    finishActivePrint = finish;
    element.setAttribute('data-print-target', '');
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('afterprint', afterPrint);
      window.addEventListener('pagehide', pageHide);
    }
    const stopLock = subscribeAppLock(() => { finish(); });

    if (typeof window === 'undefined' || typeof window.print !== 'function') {
      finish(true);
      return;
    }

    try {
      // Some browsers return before the dialog closes: retain the selection until afterprint, pagehide, app lock, or ref cleanup.
      window.print();
    } catch (error) {
      try { finish(true); } catch { /* Ensure cleanup completes even if callback throws. */ }
      throw error;
    }
  }, []);

  return { printRef, print };
}
