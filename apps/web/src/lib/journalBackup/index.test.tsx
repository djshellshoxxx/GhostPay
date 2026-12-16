// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ATTEMPT_JOURNAL_KEY } from '../duplicateAttemptJournal';
import { ensureJournalBackupStarted, getJournalBackupService, useJournalBackup } from './index';
import type { JournalBackupService, ServiceSnapshot } from './service';

const EMPTY: ServiceSnapshot = { backup: { phase: 'idle', fresh: false }, health: 'unknown', marker: 'unknown', persistence: undefined, live: undefined, ack: 'unknown' };

function fakeService(): { service: JournalBackupService; start: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn>; set: (next: ServiceSnapshot) => void } {
  let snapshot = EMPTY;
  const listeners = new Set<() => void>();
  const start = vi.fn(() => Promise.resolve());
  const refresh = vi.fn(() => Promise.resolve());
  const service = {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start,
    refresh,
  } as unknown as JournalBackupService;
  return { service, start, refresh, set: (next) => { snapshot = next; for (const listener of [...listeners]) listener(); } };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('journal backup wiring', () => {
  it('hands out one shared service', () => {
    expect(getJournalBackupService()).toBe(getJournalBackupService());
  });

  it('starts a service once, however many callers ask', async () => {
    const fake = fakeService();
    await Promise.all([ensureJournalBackupStarted(fake.service), ensureJournalBackupStarted(fake.service)]);
    await ensureJournalBackupStarted(fake.service);
    expect(fake.start).toHaveBeenCalledTimes(1);
  });

  it('starts on mount and re-renders when the service publishes', () => {
    const fake = fakeService();
    const { result } = renderHook(() => useJournalBackup(fake.service));
    expect(result.current.health).toBe('unknown');
    expect(fake.start).toHaveBeenCalledTimes(1);
    act(() => { fake.set({ ...EMPTY, health: 'readable' }); });
    expect(result.current.health).toBe('readable');
  });

  it('re-reads the journal when this tab or another tab changes it, and stops after unmount', () => {
    const fake = fakeService();
    const { unmount } = renderHook(() => useJournalBackup(fake.service));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: ATTEMPT_JOURNAL_KEY })); });
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' })); });
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    unmount();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: ATTEMPT_JOURNAL_KEY })); });
    expect(fake.refresh).toHaveBeenCalledTimes(1);
  });
});
