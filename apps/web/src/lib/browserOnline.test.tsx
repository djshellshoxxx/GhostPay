// @vitest-environment jsdom
import { act, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppLean } from '../AppLean';
import { makeServices, renderWith } from '../test/render';
import { browserOnline, useBrowserOnline } from './browserOnline';

afterEach(() => { vi.restoreAllMocks(); });

describe('browser connectivity', () => {
  it('keeps the lean app available offline when the browser denies the connectivity read', () => {
    const read = vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => {
      throw new Error('blocked by browser policy');
    });
    const services = makeServices();
    const fetch = vi.spyOn(services, 'fetchFn');
    const createRpc = vi.spyOn(services, 'createRpc');
    renderWith(<AppLean />, services);
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy();
    expect(screen.getByText(/Your browser is offline/)).toBeTruthy();
    expect(browserOnline()).toBe(false);

    read.mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event('pageshow')); });
    expect(screen.queryByText(/Your browser is offline/)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(createRpc).not.toHaveBeenCalled();
  });

  it.each(['pageshow', 'focus', 'visibilitychange', 'resume'])(
    'refreshes on %s after missing a connectivity event while suspended', (event) => {
      const target = event === 'visibilitychange' || event === 'resume' ? document : window;
      const read = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      const { result, unmount } = renderHook(useBrowserOnline);
      expect(result.current).toBe(true);
      read.mockReturnValue(false);
      act(() => { target.dispatchEvent(new Event(event)); });
      expect(result.current).toBe(false);
      read.mockReturnValue(true);
      act(() => { target.dispatchEvent(new Event(event)); });
      expect(result.current).toBe(true);

      unmount();
      read.mockClear();
      target.dispatchEvent(new Event(event));
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('still follows ordinary online and offline events', () => {
    const read = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const { result } = renderHook(useBrowserOnline);
    read.mockReturnValue(false);
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(result.current).toBe(false);
    read.mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(result.current).toBe(true);
  });
});
