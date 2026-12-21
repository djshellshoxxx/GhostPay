// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRIVACY_MODE_KEY, PrivacyProvider, readPrivacyMode, resetPrivacyModeForTests, savePrivacyMode,
  usePrivacy, usePrivacyModePreference,
} from './privacyMode';

function PrivacyContent(): React.ReactNode {
  const { masked } = usePrivacy();
  return <output>{masked ? 'masked' : 'shown'}</output>;
}

function SavedPreferenceConsumer(): React.ReactNode {
  const enabled = usePrivacyModePreference();
  return <PrivacyProvider enabled={enabled} scope="storage-denial"><PrivacyContent /></PrivacyProvider>;
}

function denyStorage(): void {
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new DOMException('Storage access denied', 'SecurityError');
  });
}

beforeEach(() => { localStorage.clear(); resetPrivacyModeForTests(); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  cleanup();
  resetPrivacyModeForTests();
});

describe('privacy preference when the browser denies its storage property', () => {
  it('starts masked when the localStorage getter throws', () => {
    denyStorage();
    expect(readPrivacyMode()).toBe(true);
  });

  it('keeps a saved mask when access to localStorage is subsequently denied', () => {
    localStorage.setItem(PRIVACY_MODE_KEY, '1');
    expect(readPrivacyMode()).toBe(true);
    denyStorage();
    expect(readPrivacyMode()).toBe(true);
  });

  it('keeps the rendered privacy consumer masked when storage access is denied', () => {
    denyStorage();
    render(<SavedPreferenceConsumer />);
    expect(screen.getByText('masked')).toBeTruthy();
    expect(screen.queryByText('shown')).toBeNull();
  });

  it('applies deliberate in-memory choices and reports that neither could be saved', () => {
    denyStorage();
    render(<SavedPreferenceConsumer />);
    act(() => { expect(savePrivacyMode(true)).toBe(false); });
    expect(screen.getByText('masked')).toBeTruthy();
    act(() => { expect(savePrivacyMode(false)).toBe(false); });
    expect(screen.getByText('shown')).toBeTruthy();
    expect(readPrivacyMode()).toBe(false);
  });

  it('reads the saved off preference once storage access returns without an override', () => {
    localStorage.setItem(PRIVACY_MODE_KEY, '0');
    denyStorage();
    expect(readPrivacyMode()).toBe(true);
    vi.restoreAllMocks();
    expect(readPrivacyMode()).toBe(false);
  });

  it('keeps the no-window fallback off', () => {
    vi.stubGlobal('window', undefined);
    expect(readPrivacyMode()).toBe(false);
  });
});
