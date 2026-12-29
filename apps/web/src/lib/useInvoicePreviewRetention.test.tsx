// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { startTransition, Suspense, use, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RETENTION_REGISTRIES, type RetentionReason, type RetentionScope } from './metadataRetention';
import { usePresentationRetention } from './useInvoicePreviewRetention';

const waiting = new Promise<void>(() => {});

function Preview({ identity, scope, clear, pending }: {
  readonly identity: { readonly name: string };
  readonly scope: RetentionScope;
  readonly clear: (reason: RetentionReason) => void;
  readonly pending?: boolean;
}) {
  const [visible, setVisible] = useState(true);
  usePresentationRetention(visible ? identity : undefined, (reason) => {
    clear(reason);
    setVisible(false);
  }, scope);
  if (pending) use(waiting);
  return visible ? <span>{identity.name}</span> : null;
}

afterEach(cleanup);

describe('cleanup of committed presentations', () => {
  it.each([
    ['invoice', 'confirmed'],
    ['proof', 'expired'],
  ] as const)('clears the visible %s preview while a replacement is suspended', async (scope, reason) => {
    const shown = { name: 'Visible preview' };
    const replacement = { name: 'Pending preview' };
    const clearShown = vi.fn();
    const clearReplacement = vi.fn();
    const view = render(<Suspense fallback="Loading"><Preview identity={shown} scope={scope} clear={clearShown} /></Suspense>);
    const registry = RETENTION_REGISTRIES[scope];
    const plan = registry.preview();
    expect(plan.count).toBe(1);

    await act(() => Promise.resolve().then(() => startTransition(() => {
      view.rerender(<Suspense fallback="Loading"><Preview identity={replacement} scope={scope} clear={clearReplacement} pending /></Suspense>);
    })));
    expect(screen.getByText(shown.name)).toBeTruthy();
    await act(() => Promise.resolve().then(() => {
      if (reason === 'confirmed') expect(registry.confirm(plan)).toEqual({ kind: 'cleared', count: 1, failed: 0 });
      else expect(registry.expire(300_000, Date.now() + 300_001)).toBe(1);
    }));
    expect(clearShown).toHaveBeenCalledExactlyOnceWith(reason);
    expect(clearReplacement).not.toHaveBeenCalled();
    expect(screen.queryByText(shown.name)).toBeNull();
  });

  it('requires a new cleanup plan after a replacement commits', () => {
    const original = { name: 'Previous preview' };
    const replacement = { name: 'Replacement preview' };
    const clearOriginal = vi.fn();
    const clearReplacement = vi.fn();
    const registry = RETENTION_REGISTRIES.invoice;
    const view = render(<Preview identity={original} scope="invoice" clear={clearOriginal} />);
    const previousPlan = registry.preview();
    view.rerender(<Preview identity={replacement} scope="invoice" clear={clearReplacement} />);
    expect(registry.confirm(previousPlan)).toEqual({ kind: 'stale' });
    expect(screen.getByText(replacement.name)).toBeTruthy();
    act(() => { registry.confirm(registry.preview()); });
    expect(clearOriginal).not.toHaveBeenCalled();
    expect(clearReplacement).toHaveBeenCalledExactlyOnceWith('confirmed');
    expect(screen.queryByText(replacement.name)).toBeNull();
  });
});
