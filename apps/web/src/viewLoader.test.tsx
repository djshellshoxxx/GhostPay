// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createViewGroup, FIRST_VIEW_ALONE_MS } from './viewLoader';

interface Deferred<T> { readonly promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function Pay(props: { readonly invoice?: string }): ReactNode { return <h2>Pay view {props.invoice ?? ''}</h2>; }
function Settings(): ReactNode { return <h2>Settings view</h2>; }
function About(): ReactNode { return <h2>About view</h2>; }

/** A group of three views whose imports resolve only when the test says so; `calls` records request order. */
function controlledGroup() {
  const calls: string[] = [];
  const imports = { pay: deferred<typeof Pay>(), settings: deferred<typeof Settings>(), about: deferred<typeof About>() };
  const group = createViewGroup();
  const views = {
    pay: group.add(() => { calls.push('pay'); return imports.pay.promise; }),
    settings: group.add(() => { calls.push('settings'); return imports.settings.promise; }),
    about: group.add(() => { calls.push('about'); return imports.about.promise; }),
  };
  return { calls, imports, group, views };
}

const flush = (): Promise<void> => act(async () => { await Promise.resolve(); await Promise.resolve(); });

afterEach(() => { vi.useRealTimers(); });

describe('view group load order (same requests in the same order for every visitor)', () => {
  it('requests the first view alone, then all others together in add order', async () => {
    const { calls, imports, group } = controlledGroup();
    group.start();
    group.start();
    expect(calls).toEqual(['pay']);
    imports.pay.resolve(Pay);
    await flush();
    expect(calls).toEqual(['pay', 'settings', 'about']);
  });

  it('starts the others after a failed first view, and after a stalled one once the time limit passes', async () => {
    const failed = controlledGroup();
    failed.group.start();
    failed.imports.pay.reject(new Error('offline'));
    await flush();
    expect(failed.calls).toEqual(['pay', 'settings', 'about']);

    vi.useFakeTimers();
    const stalled = controlledGroup();
    stalled.group.start();
    await vi.advanceTimersByTimeAsync(FIRST_VIEW_ALONE_MS - 1);
    expect(stalled.calls).toEqual(['pay']);
    await vi.advanceTimersByTimeAsync(1);
    expect(stalled.calls).toEqual(['pay', 'settings', 'about']);
  });

  it('starts the group when a view renders first, without letting that view jump the queue', async () => {
    const { calls, imports, views } = controlledGroup();
    render(<views.about />);
    expect(screen.getByRole('status').textContent).toContain('Loading this page…');
    expect(calls).toEqual(['pay']);
    imports.pay.resolve(Pay);
    await flush();
    expect(calls).toEqual(['pay', 'settings', 'about']);
    imports.about.resolve(About);
    expect(await screen.findByRole('heading', { name: 'About view' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('reports readiness: true when every view loaded, false when any failed', async () => {
    const ok = controlledGroup();
    const okReady = ok.group.ready();
    ok.imports.pay.resolve(Pay);
    ok.imports.settings.resolve(Settings);
    ok.imports.about.resolve(About);
    await expect(okReady).resolves.toBe(true);

    const bad = controlledGroup();
    const badReady = bad.group.ready();
    bad.imports.pay.resolve(Pay);
    bad.imports.settings.reject(new Error('404'));
    bad.imports.about.resolve(About);
    await expect(badReady).resolves.toBe(false);
  });

  it('refuses a view added after the group started loading', () => {
    const { group } = controlledGroup();
    group.start();
    expect(() => group.add(() => Promise.resolve(About))).toThrow(/before the group starts/);
  });
});

describe('a lazily loaded view', () => {
  it('renders synchronously with its props once loaded', async () => {
    const group = createViewGroup();
    const PayView = group.add(() => Promise.resolve(Pay));
    await expect(group.ready()).resolves.toBe(true);
    render(<PayView invoice="#42" />);
    expect(screen.getByRole('heading', { name: 'Pay view #42' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('runs one import at a time and never rejects, even when the importer throws', async () => {
    const importer = vi.fn(() => Promise.resolve(Settings));
    const group = createViewGroup();
    const view = group.add(importer);
    const [a, b] = [view.load(), view.load()];
    expect(a).toBe(b);
    await expect(a).resolves.toBe(true);
    await expect(view.load()).resolves.toBe(true);
    expect(importer).toHaveBeenCalledTimes(1);
    expect(view.status()).toBe('loaded');

    const throwing = createViewGroup().add((): Promise<typeof Settings> => { throw new Error('sync'); });
    await expect(throwing.load()).resolves.toBe(false);
    expect(throwing.status()).toBe('failed');
    const empty = createViewGroup().add(() => Promise.resolve(undefined as unknown as typeof Settings));
    await expect(empty.load()).resolves.toBe(false);
  });

  it('shows a failure without the error details and loads again only when the user tries again', async () => {
    let attempt = 0;
    const group = createViewGroup();
    const SettingsView = group.add(() => {
      attempt += 1;
      return attempt === 1 ? Promise.reject(new Error('https://host.example/assets/Settings-secret.js')) : Promise.resolve(Settings);
    });
    render(<SettingsView />);
    expect((await screen.findByRole('alert')).textContent).toContain('This page could not be loaded');
    expect(screen.getByText(/nothing on this page has run/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('host.example');
    expect(attempt).toBe(1);
    await flush();
    expect(attempt).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Settings view' })).toBeTruthy();
    expect(attempt).toBe(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
