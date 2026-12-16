import { createElement, useEffect, useRef, useSyncExternalStore, type ComponentType, type ReactNode, type Ref } from 'react';
import { Notice } from './components/Common';
import { SOURCE_TRANSLATOR, useI18nOptional } from './i18n/context';

/**
 * Views that load with a same-origin dynamic import() after the first screen, so the entry script stays small and
 * Home paints sooner on slow phones (GP-UX-DESIGN-SYSTEM-01, mobile LCP; docs/ux/QUALIFICATION.md).
 *
 * Invariants:
 * - A group loads once, whichever triggers it first: the shell's startup preload or a view rendered before it. The
 *   first view added is requested alone (the shell puts Pay there: an invoice link opens it, and it then gets the full
 *   bandwidth); when it settles, or after FIRST_VIEW_ALONE_MS if it stalls, all the others are requested together in
 *   add order. Every visitor requests the same view files in the same order, so loading views adds nothing to what the
 *   host's request log shows about which view someone opened (Home's release check makes a request of its own; see
 *   DEVIATIONS.md item 27). A view opened before its turn shows the loading state rather than jumping the queue.
 * - `load()` runs at most one import per view at a time and never rejects. An attempt that has not settled after
 *   VIEW_LOAD_DEADLINE_MS counts as failed (a stalled download never errors); if it succeeds later, the view still
 *   loads. A failed load is not retried on its own: the view shows "Try again", which starts a new attempt.
 * - Once loaded, a view renders synchronously, so later navigation shows no loading state.
 * - "Try again" keeps keyboard focus: on the status panel while the attempt runs, then on the enclosing <main>, where
 *   navigation puts it, once the view arrives.
 * - The import error is never shown or logged here (it can carry a URL). It is kept in memory only so the test setup
 *   can report why a view failed to import.
 */
export type LoadStatus = 'idle' | 'loading' | 'loaded' | 'failed';

/** A function component, and the props it takes (an optional props parameter counts as its props). */
type ViewComponent = (props: never) => ReactNode;
type PropsOf<C extends ViewComponent> = (C extends (props: infer P) => ReactNode ? P : never) & object;

export interface LazyView<P extends object> {
  (props: P): ReactNode;
  /** Starts this view's import, or joins the one in progress. Resolves true once the view can render, false if this attempt failed. */
  readonly load: () => Promise<boolean>;
  readonly status: () => LoadStatus;
  /** Why the last attempt failed, for test diagnostics only (see the invariants above). */
  readonly failure: () => unknown;
}

export interface ViewGroup {
  /** Adds a view. The add order is the order in which `start()` requests the views. */
  readonly add: <C extends ViewComponent>(importer: () => Promise<C>) => LazyView<PropsOf<C>>;
  /** Starts the group's one load run (see above). Later calls do nothing. Failed views wait for "Try again". */
  readonly start: () => void;
  /** Starts the group and resolves true once its run has loaded every view, false if any import failed. */
  readonly ready: () => Promise<boolean>;
  /** The reasons of the views that are currently failed, for test diagnostics only. */
  readonly failures: () => unknown[];
}

interface Member {
  readonly load: () => Promise<boolean>;
  readonly status: () => LoadStatus;
  readonly failure: () => unknown;
}

const GROUPS: ViewGroup[] = [];

/** If the first view's request stalls without failing, the others start after this long anyway (same for everyone). */
export const FIRST_VIEW_ALONE_MS = 3_000;
/** A view attempt still unsettled after this long shows the failure panel with "Try again" (same for everyone). */
export const VIEW_LOAD_DEADLINE_MS = 30_000;

/**
 * Starts every group created so far, waits for their runs, and returns why any view failed (empty when all loaded).
 * Production does not call it: the shared test setup does, so tests that render the shell begin with its views loaded
 * (src/test/setup.ts). viewLoader.test.tsx covers the loading and failure states with groups of its own.
 */
export async function readyAllViewGroups(): Promise<unknown[]> {
  await Promise.all(GROUPS.map((group) => group.ready()));
  return GROUPS.flatMap((group) => group.failures());
}

export function createViewGroup(): ViewGroup {
  const members: Member[] = [];
  let run: Promise<boolean> | undefined;
  // A view retried by hand may already be loading or loaded: join it. One that failed since stays failed.
  const settleMember = (member: Member): Promise<boolean> =>
    member.status() === 'failed' ? Promise.resolve(false) : member.load();
  const ready = (): Promise<boolean> => {
    run ??= (async (): Promise<boolean> => {
      const [first, ...rest] = members;
      const firstLoad = first === undefined ? Promise.resolve(true) : settleMember(first);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([firstLoad, new Promise<void>((resolve) => { timer = setTimeout(resolve, FIRST_VIEW_ALONE_MS); })]);
      clearTimeout(timer);
      const loaded = await Promise.all([firstLoad, ...rest.map(settleMember)]);
      return loaded.every(Boolean);
    })();
    return run;
  };
  const start = (): void => { void ready(); };
  const add = <C extends ViewComponent>(importer: () => Promise<C>): LazyView<PropsOf<C>> => {
    // A view added after the run began would never be requested by it.
    if (run !== undefined) throw new Error('views must be added before the group starts loading');
    // C takes exactly PropsOf<C>; the cast only restates that for createElement.
    const view = lazyView(importer as unknown as () => Promise<ComponentType<PropsOf<C>>>, start);
    members.push(view);
    return view;
  };
  const failures = (): unknown[] => members.filter((member) => member.status() === 'failed').map((member) => member.failure());
  const group: ViewGroup = Object.freeze({ add, start, ready, failures });
  GROUPS.push(group);
  return group;
}

function lazyView<P extends object>(importer: () => Promise<ComponentType<P>>, startGroup: () => void): LazyView<P> {
  let status: LoadStatus = 'idle';
  let component: ComponentType<P> | undefined;
  let pending: Promise<boolean> | undefined;
  let attempt = 0;
  let lastFailure: unknown;
  const listeners = new Set<() => void>();
  const getStatus = (): LoadStatus => status;
  const getFailure = (): unknown => lastFailure;
  const setStatus = (next: LoadStatus): void => {
    status = next;
    for (const listener of [...listeners]) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  /** Marks attempt `which` failed, unless the view loaded meanwhile or a newer attempt is running. */
  const fail = (which: number, reason: unknown): void => {
    if (status === 'loaded') return;
    lastFailure = reason;
    if (which !== attempt) return;
    pending = undefined;
    setStatus('failed');
  };
  const load = (): Promise<boolean> => {
    if (status === 'loaded') return Promise.resolve(true);
    if (pending !== undefined) return pending;
    attempt += 1;
    const which = attempt;
    let started: Promise<ComponentType<P>>;
    try {
      started = importer();
    } catch (error) {
      started = Promise.reject(error instanceof Error ? error : new Error('view import threw'));
    }
    // Promise and timer callbacks run after this function returns, so status is 'loading' before any of them.
    pending = new Promise<boolean>((resolve) => {
      const deadline = setTimeout(() => {
        if (status === 'loading' && which === attempt) fail(which, new Error('view import did not settle in time'));
        resolve(false);
      }, VIEW_LOAD_DEADLINE_MS);
      started.then(
        (loaded) => {
          clearTimeout(deadline);
          if (loaded === null || loaded === undefined) {
            fail(which, new Error('view module has no component'));
            resolve(false);
            return;
          }
          // Even a superseded or timed-out attempt delivers the code: the view is available now.
          component = loaded;
          pending = undefined;
          setStatus('loaded');
          resolve(true);
        },
        (error: unknown) => {
          clearTimeout(deadline);
          fail(which, error);
          resolve(false);
        },
      );
    });
    const current = pending;
    setStatus('loading');
    return current;
  };

  function LazyViewComponent(props: P): ReactNode {
    const current = useSyncExternalStore(subscribe, getStatus, getStatus);
    const panel = useRef<HTMLElement>(null);
    const focusAfterRetry = useRef<HTMLElement | null>(null);
    useEffect(() => {
      if (getStatus() === 'idle') startGroup();
    }, []);
    useEffect(() => {
      // The panel that held focus is gone once the view renders: focus the landmark navigation focuses.
      if (current !== 'loaded' || focusAfterRetry.current === null) return;
      focusAfterRetry.current.focus();
      focusAfterRetry.current = null;
    }, [current]);
    if (current === 'loaded' && component !== undefined) return createElement(component, props);
    const retry = (): void => {
      focusAfterRetry.current = panel.current?.closest('main') ?? null;
      // The button unmounts while the attempt runs; the panel around it stays, so it keeps focus.
      panel.current?.focus();
      void load();
    };
    return <ViewStatusPanel panelRef={panel} failed={current === 'failed'} onRetry={retry} />;
  }
  return Object.assign(LazyViewComponent, { load, status: getStatus, failure: getFailure });
}

function useT(): (key: 'app.view.loading' | 'app.view.loadFailed.title' | 'app.view.loadFailed.body' | 'app.view.loadFailed.retry') => string {
  return useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
}

/**
 * One element for the loading and failed states, so focus placed on it survives the switch between them. It reserves
 * most of the viewport so the footer does not jump when the view arrives (CLS).
 */
function ViewStatusPanel(props: { readonly panelRef: Ref<HTMLElement>; readonly failed: boolean; readonly onRetry: () => void }): ReactNode {
  const t = useT();
  return (
    <section ref={props.panelRef} className="panel view-loading" tabIndex={-1} aria-busy={props.failed ? undefined : true}>
      {props.failed ? (
        <>
          <Notice kind="error" title={t('app.view.loadFailed.title')}>{t('app.view.loadFailed.body')}</Notice>
          <div className="actions">
            <button type="button" className="btn btn-primary" onClick={props.onRetry}>{t('app.view.loadFailed.retry')}</button>
          </div>
        </>
      ) : (
        <p role="status">{t('app.view.loading')}</p>
      )}
    </section>
  );
}
