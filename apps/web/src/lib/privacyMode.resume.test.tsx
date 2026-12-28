// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PRIVACY_MODE_KEY, resetPrivacyModeForTests, savePrivacyMode, usePrivacyModePreference } from './privacyMode';

afterEach(() => {
  cleanup();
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
