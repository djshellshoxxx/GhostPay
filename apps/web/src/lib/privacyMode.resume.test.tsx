// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  PRIVACY_MODE_KEY, PRIVACY_REVEAL_MS, PrivacyProvider, resetPrivacyModeForTests, savePrivacyMode,
  usePrivacy, usePrivacyModePreference, useTemporaryPrivacyReveal,
} from './privacyMode';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetPrivacyModeForTests();
  localStorage.clear();
});

function notifyStorage(key: string | null, newValue: string | null = null): void {
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage })); });
}

it.each([
  ['pageshow', window],
  ['focus', window],
  ['visibilitychange', document],
  ['resume', document],
] as const)('refreshes a missed masking preference change on %s', (event, target) => {
  const { result } = renderHook(usePrivacyModePreference);
  expect(result.current).toBe(false);
  // A suspended page may resume without receiving the other tab's storage event.
  localStorage.setItem(PRIVACY_MODE_KEY, '1');
  act(() => { target.dispatchEvent(new Event(event)); });
  expect(result.current).toBe(true);
  localStorage.removeItem(PRIVACY_MODE_KEY);
  act(() => { target.dispatchEvent(new Event(event)); });
  expect(result.current).toBe(true);
  localStorage.setItem(PRIVACY_MODE_KEY, '0');
  act(() => { target.dispatchEvent(new Event(event)); });
  expect(result.current).toBe(false);
});

it.each([PRIVACY_MODE_KEY, null])('keeps mounted consumers masked after storage loss (key %j) until peer Off', (key) => {
  localStorage.setItem(PRIVACY_MODE_KEY, '1');
  const first = renderHook(usePrivacyModePreference);
  const second = renderHook(usePrivacyModePreference);
  if (key === null) localStorage.clear();
  else localStorage.removeItem(key);
  notifyStorage(key);
  expect(first.result.current).toBe(true);
  expect(second.result.current).toBe(true);
  expect(localStorage.getItem(PRIVACY_MODE_KEY)).toBeNull();

  first.unmount();
  second.rerender();
  const joining = renderHook(usePrivacyModePreference);
  expect(second.result.current).toBe(true);
  expect(joining.result.current).toBe(true);
  localStorage.setItem(PRIVACY_MODE_KEY, '0');
  notifyStorage(PRIVACY_MODE_KEY, '0');
  expect(second.result.current).toBe(false);
  expect(joining.result.current).toBe(false);
});

it('starts a fresh visit Off when absent and On when saved', () => {
  localStorage.setItem(PRIVACY_MODE_KEY, '1');
  const previous = renderHook(usePrivacyModePreference, { reactStrictMode: true });
  localStorage.clear();
  notifyStorage(null);
  expect(previous.result.current).toBe(true);
  previous.unmount();
  const fresh = renderHook(usePrivacyModePreference);
  expect(fresh.result.current).toBe(false);
  fresh.unmount();
  localStorage.setItem(PRIVACY_MODE_KEY, '1');
  expect(renderHook(usePrivacyModePreference).result.current).toBe(true);
});

it('honors a deliberate local Off after a lost preference', () => {
  const { result } = renderHook(usePrivacyModePreference);
  act(() => { expect(savePrivacyMode(true)).toBe(true); });
  localStorage.removeItem(PRIVACY_MODE_KEY);
  notifyStorage(PRIVACY_MODE_KEY);
  expect(result.current).toBe(true);
  act(() => { expect(savePrivacyMode(false)).toBe(true); });
  expect(result.current).toBe(false);
  expect(localStorage.getItem(PRIVACY_MODE_KEY)).toBe('0');
});

it.each(['invalid', 'unreadable'])('stays masked when an %s preference becomes absent', (reason) => {
  const { result } = renderHook(usePrivacyModePreference);
  if (reason === 'invalid') localStorage.setItem(PRIVACY_MODE_KEY, ' 0');
  else vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  act(() => { window.dispatchEvent(new Event('focus')); });
  expect(result.current).toBe(true);
  vi.restoreAllMocks();
  localStorage.clear();
  act(() => { document.dispatchEvent(new Event('resume')); });
  expect(result.current).toBe(true);
});

it('keeps a tab-local masking choice when the previous write failed', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('denied'); });
  expect(savePrivacyMode(true)).toBe(false);
  const { result, unmount } = renderHook(usePrivacyModePreference);
  localStorage.setItem(PRIVACY_MODE_KEY, '0');
  act(() => { window.dispatchEvent(new Event('pageshow')); });
  expect(result.current).toBe(true);
  unmount();
  expect(renderHook(usePrivacyModePreference).result.current).toBe(true);
});

it('keeps a deliberate tab-local Off when the previous write failed', () => {
  localStorage.setItem(PRIVACY_MODE_KEY, '1');
  const { result } = renderHook(usePrivacyModePreference);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('denied'); });
  act(() => { expect(savePrivacyMode(false)).toBe(false); });
  act(() => { window.dispatchEvent(new Event('focus')); });
  expect(result.current).toBe(false);
});

it('returns to masked at the original reveal deadline after key loss', () => {
  vi.useFakeTimers();
  localStorage.setItem(PRIVACY_MODE_KEY, '1');
  function Wrapper({ children }: { children: React.ReactNode }): React.ReactNode {
    return <PrivacyProvider enabled={usePrivacyModePreference()} scope="invoice">{children}</PrivacyProvider>;
  }
  const { result } = renderHook(usePrivacy, { wrapper: Wrapper });
  expect(result.current.masked).toBe(true);
  act(result.current.reveal);
  act(() => { vi.advanceTimersByTime(PRIVACY_REVEAL_MS - 1); });
  expect(result.current.masked).toBe(false);
  localStorage.removeItem(PRIVACY_MODE_KEY);
  notifyStorage(PRIVACY_MODE_KEY);
  act(() => { vi.advanceTimersByTime(1); });
  expect(result.current.masked).toBe(true);
});

it.each(['resume', 'visibilitychange'])('rechecks an expired reveal on %s before suspended timers run', (event) => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useTemporaryPrivacyReveal('invoice', true));
  act(result.current.reveal);
  expect(result.current.revealed).toBe(true);
  const started = Date.now();
  const resume = (): void => { document.dispatchEvent(new Event(event)); };
  // Changing wall time alone does not run the suspended interval or timeout.
  vi.setSystemTime(started + PRIVACY_REVEAL_MS - 1);
  act(resume);
  expect(result.current.revealed).toBe(true);
  vi.setSystemTime(started + PRIVACY_REVEAL_MS);
  act(resume);
  expect(result.current.revealed).toBe(false);
});
