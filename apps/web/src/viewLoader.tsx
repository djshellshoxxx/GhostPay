import { createElement, useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { Notice } from './components/Common';
import { SOURCE_TRANSLATOR, useI18nOptional } from './i18n/context';

/**
 * Views that load with a same-origin dynamic import() after the first screen, so the entry script stays small and
 * Home paints sooner on slow phones (GP-UX-DESIGN-SYSTEM-01, mobile LCP; docs/ux/QUALIFICATION.md).
 *
 * Invariants:
 * - A group loads once, whichever triggers it first: the shell's startup preload or a view rendered before it. The
 *   first view added is requested alone (the shell puts Pay there: an invoice link opens it, and it then gets the full
 *   bandwidth); when it settles, or after FIRST_VIEW_ALONE_MS if it stalls, all the others are requested together in add order. Every visitor requests the same
 *   files in the same order, so the host's request log does not show which view someone opened first. A view opened
 *   before its turn shows the loading state rather than jumping the queue.
 * - `load()` runs at most one import per view at a time and never rejects. A failed load is not retried on its own:
 *   the view shows "Try again", which starts that view's import again.
 * - Once loaded, a view renders synchronously, so later navigation shows no loading state.
 * - The import error is dropped unread. It is never shown or logged (it can carry a URL).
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
}

export interface ViewGroup {
  /** Adds a view. The add order is the order in which `start()` requests the views. */
  readonly add: <C extends ViewComponent>(importer: () => Promise<C>) => LazyView<PropsOf<C>>;
  /** Starts the group's one load run (see above). Later calls do nothing. Failed views wait for "Try again". */
  readonly start: () => void;
  /** Starts the group and resolves true once its run has loaded every view, false if any import failed. */
  readonly ready: () => Promise<boolean>;
}

interface Member {
  readonly load: () => Promise<boolean>;
  readonly status: () => LoadStatus;
}

const GROUPS: ViewGroup[] = [];

/** If the first view's request stalls without failing, the others start after this long anyway (same for everyone). */
export const FIRST_VIEW_ALONE_MS = 3_000;

/**
 * Starts every group created so far and resolves true once all have loaded. Production does not call it: the shared
 * test setup does, so tests that render the shell begin with its views loaded (src/test/setup.ts). viewLoader.test.tsx
 * covers the loading and failure states with groups of its own.
 */
export async function readyAllViewGroups(): Promise<boolean> {
  const results = await Promise.all(GROUPS.map((group) => group.ready()));
  return results.every(Boolean);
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
  const group: ViewGroup = Object.freeze({ add, start, ready });
  GROUPS.push(group);
  return group;
}

function lazyView<P extends object>(importer: () => Promise<ComponentType<P>>, startGroup: () => void): LazyView<P> {
  let status: LoadStatus = 'idle';
  let component: ComponentType<P> | undefined;
  let pending: Promise<boolean> | undefined;
  const listeners = new Set<() => void>();
  const getStatus = (): LoadStatus => status;
  const setStatus = (next: LoadStatus): void => {
    status = next;
    for (const listener of [...listeners]) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const settle = (loaded: ComponentType<P> | null | undefined): boolean => {
    pending = undefined;
    if (loaded === null || loaded === undefined) {
      setStatus('failed');
      return false;
    }
    component = loaded;
    setStatus('loaded');
    return true;
  };
  const load = (): Promise<boolean> => {
    if (status === 'loaded') return Promise.resolve(true);
    if (pending !== undefined) return pending;
    let started: Promise<ComponentType<P>>;
    try {
      started = importer();
    } catch {
      started = Promise.reject(new Error('import failed'));
    }
    // Promise callbacks run after this function returns, so status is 'loading' before either settles.
    pending = started.then(settle, () => settle(undefined));
    setStatus('loading');
    return pending;
  };

  function LazyViewComponent(props: P): ReactNode {
    const current = useSyncExternalStore(subscribe, getStatus, getStatus);
    useEffect(() => {
      if (getStatus() === 'idle') startGroup();
    }, []);
    if (current === 'loaded' && component !== undefined) return createElement(component, props);
    if (current === 'failed') return <ViewLoadFailed onRetry={() => { void load(); }} />;
    return <ViewLoading />;
  }
  return Object.assign(LazyViewComponent, { load, status: getStatus });
}

function useT(): (key: 'app.view.loading' | 'app.view.loadFailed.title' | 'app.view.loadFailed.body' | 'app.view.loadFailed.retry') => string {
  return useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
}

/** Reserves most of the viewport so the footer does not jump when the view arrives (CLS). */
function ViewLoading(): ReactNode {
  const t = useT();
  return (
    <section className="panel view-loading" aria-busy="true">
      <p role="status">{t('app.view.loading')}</p>
    </section>
  );
}

function ViewLoadFailed(props: { readonly onRetry: () => void }): ReactNode {
  const t = useT();
  return (
    <section className="panel view-loading">
      <Notice kind="error" title={t('app.view.loadFailed.title')}>{t('app.view.loadFailed.body')}</Notice>
      <div className="actions">
        <button type="button" className="btn btn-primary" onClick={props.onRetry}>{t('app.view.loadFailed.retry')}</button>
      </div>
    </section>
  );
}
