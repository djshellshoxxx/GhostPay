// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PRIVACY_MODE_KEY, resetPrivacyModeForTests, savePrivacyMode, usePrivacyModePreference, useTemporaryPrivacyReveal, PRIVACY_REVEAL_MS } from './privacyMode';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetPrivacyModeForTests();
  localStorage.clear();
});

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
  expect(result.current).toBe(false);
});

it('keeps a tab-local masking choice when the previous write failed', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('denied'); });
  expect(savePrivacyMode(true)).toBe(false);
  const { result } = renderHook(usePrivacyModePreference);
  localStorage.setItem(PRIVACY_MODE_KEY, '0');
  act(() => { window.dispatchEvent(new Event('pageshow')); });
  expect(result.current).toBe(true);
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
