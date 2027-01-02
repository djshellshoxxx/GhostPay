import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppContext, type AppState } from '../state';
import { getPendingAppLockReason, subscribeAppLock, type AppLockReason } from '../lib/appLock';
import { clearFragment, readInvoiceFragment } from '../lib/fragment';
import { subscribeSession } from '../lib/session';

const GenerationContext = createContext(0);

/** Remount route-local decrypted forms when the presentation authority changes. */
export function usePresentationGeneration(): number {
  return useContext(GenerationContext);
}

/** Revoke shell-owned transient values even while the route that produced them is unmounted. */
export function SessionPresentationBoundary({
  children,
  keepPlainFragmentOnIdle,
}: {
  readonly children: ReactNode;
  readonly keepPlainFragmentOnIdle?: () => boolean;
}): ReactNode {
  const app = useContext(AppContext);
  const current = useRef(app);
  current.current = app;
  const keepPlainRef = useRef(keepPlainFragmentOnIdle);
  keepPlainRef.current = keepPlainFragmentOnIdle;
  const revision = useRef(0);
  const [generation, setGeneration] = useState(0);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    const clear = (reason?: AppLockReason): void => {
      const state = current.current;
      if (state === undefined) return;
      ++revision.current;
      setGeneration(revision.current);
      state.setMatches([]);
      state.selectForSweep(undefined);
      state.announce('');
      const preserve = reason === 'idle' && keepPlainRef.current?.() === true;
      if (!preserve) {
        state.setFragment(undefined);
        if (readInvoiceFragment(window.location) !== undefined) clearFragment(window.location, window.history);
      }
    };
    const stopSession = subscribeSession(() => { clear(getPendingAppLockReason()); });
    const stopLock = subscribeAppLock(clear);
    return () => { mounted.current = false; stopSession(); stopLock(); };
  }, []);
  // Keep these setters stable across ordinary renders. A deferred view callback keeps its original generation,
  // including when identical keys are reinstalled before React renders the intermediate account.
  const writers = useMemo(() => {
    const live = (): AppState | undefined => mounted.current && revision.current === generation ? current.current : undefined;
    return {
      setMatches: (matches, snapshot) => live()?.setMatches(matches, snapshot),
      selectForSweep: (target) => live()?.selectForSweep(target),
      setFragment: (value) => live()?.setFragment(value),
      announce: (message) => live()?.announce(message),
    } satisfies Pick<AppState, 'setMatches' | 'selectForSweep' | 'setFragment' | 'announce'>;
  }, [generation]);
  const scoped = useMemo(() => app === undefined ? undefined : { ...app, ...writers }, [app, writers]);
  return <GenerationContext.Provider value={generation}><AppContext.Provider value={scoped}>{children}</AppContext.Provider></GenerationContext.Provider>;
}
