import { useCallback, useEffect, useRef, useState } from 'react';
import type { ViewId } from '../state';
import { clearFragment, readInvoiceFragment } from './fragment';
import { isSessionSuspended } from './session';

/** A view change that would unmount the shown view: `leave` completes it, `stay` undoes what the browser already did. */
export interface ViewChange { readonly leave: () => void; readonly stay: () => void }
/** Receives each view change to decide on; `undefined` when the browser is back at the shown view, with nothing to ask. */
export type LeaveGuard = (change: ViewChange | undefined) => void;

let leaveGuard: LeaveGuard | undefined;

/** The shown view decides about view changes until the returned function is called (Settings with unsaved edits). */
export function guardViewChanges(guard: LeaveGuard): () => void {
  leaveGuard = guard;
  return () => { if (leaveGuard === guard) leaveGuard = undefined; };
}

function requestViewChange(change: ViewChange): void {
  // A locked session shows Seller keys at once, whatever is unsaved.
  if (leaveGuard === undefined || isSessionSuspended()) change.leave();
  else leaveGuard(change);
}

// A history entry holds a view identifier and its place in this tab's history, and nothing else of ours: never an
// invoice, key, account or form value.
function viewFrom(state: unknown, allowed: readonly ViewId[]): ViewId | undefined {
  if (typeof state !== 'object' || state === null || !('ghostPayView' in state)) return undefined;
  return allowed.find((id) => id === state.ghostPayView) ?? 'home';
}

/** Counts up along the history of this tab. Unknown for an entry that this app has not marked. */
function stepFrom(state: unknown): number | undefined {
  if (typeof state !== 'object' || state === null || !('ghostPayStep' in state)) return undefined;
  return typeof state.ghostPayStep === 'number' && Number.isSafeInteger(state.ghostPayStep) ? state.ghostPayStep : undefined;
}

/** Marks the current entry, keeping its URL and any metadata already on it. */
function markEntry(view: ViewId, step: number): boolean {
  try {
    const previous: unknown = window.history.state;
    window.history.replaceState({ ...(typeof previous === 'object' ? previous : {}), ghostPayView: view, ghostPayStep: step }, '');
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
  // The entry of the shown view, and the entry the browser is at. They differ only while a view change is undecided.
  const shownStep = useRef(stepFrom(window.history.state) ?? 0);
  const step = useRef(shownStep.current);

  const show = useCallback((next: ViewId): void => {
    current.current = next;
    shownStep.current = step.current;
    selectView(next);
  }, []);

  const replaceView = useCallback((next: ViewId): void => {
    markEntry(next, step.current);
    show(next);
  }, [show]);

  /** After a refused change: back to the entry of the shown view. */
  const returnToShown = useCallback((): void => {
    dropInvoiceFromAddress();
    // An entry marked by an earlier version does not say which way the shown view lies: name the shown view here.
    if (stepFrom(window.history.state) === undefined) replaceView(current.current);
    else if (step.current !== shownStep.current) window.history.go(shownStep.current - step.current);
  }, [replaceView]);

  /** For an entry the browser already made (an incoming invoice link): no new one is added. `open` runs unless refused. */
  const openLinkedView = useCallback((next: ViewId, open: () => void): void => {
    requestViewChange({ leave: () => { open(); replaceView(next); }, stay: returnToShown });
  }, [replaceView, returnToShown]);

  const setView = useCallback((requested: ViewId): void => {
    const next = allowedRef.current.includes(requested) ? requested : 'home';
    if (next === current.current) return;
    const leave = (): void => {
      // Neither the entry being left nor the new one keeps an invoice link.
      dropInvoiceFromAddress();
      if (markEntry(current.current, step.current)) {
        // Absolute, so a pathname beginning "//" still names this origin.
        const url = new URL(window.location.href);
        url.search = '';
        url.hash = '';
        try {
          window.history.pushState({ ghostPayView: next, ghostPayStep: step.current + 1 }, '', url.href);
          step.current += 1;
        } catch {
          // Keep navigating locally. Never fall back to a reload or to copying the original URL.
        }
      }
      show(next);
    };
    requestViewChange({ leave, stay: returnToShown });
  }, [returnToShown, show]);

  useEffect(() => {
    markEntry(current.current, step.current);
    const onPop = (event: PopStateEvent): void => {
      const target = viewFrom(event.state, allowedRef.current);
      if (target === undefined) {
        // A new link or anchor, not a visited view: hashchange handles it. Its entry follows the one it was opened from.
        step.current += 1;
        markEntry(current.current, step.current);
        if (readInvoiceFragment(window.location) !== undefined) return;
        shownStep.current = step.current;
        leaveGuard?.(undefined);
        return;
      }
      // popstate precedes the traversal's hashchange, so a visited entry never delivers its old invoice again.
      dropInvoiceFromAddress();
      const visited = stepFrom(event.state);
      step.current = visited ?? step.current;
      if (visited === shownStep.current && target === current.current) leaveGuard?.(undefined);
      else if (isSessionSuspended()) replaceView('seller');
      else if (target === current.current) {
        // Another entry of the shown view, reached past an undecided one: that question no longer applies.
        leaveGuard?.(undefined);
        show(target);
      }
      else requestViewChange({ leave: () => { show(target); }, stay: returnToShown });
    };
    window.addEventListener('popstate', onPop);
    return () => { window.removeEventListener('popstate', onPop); };
  }, [replaceView, returnToShown, show]);

  return { view, setView, openLinkedView };
}
