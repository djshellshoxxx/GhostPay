// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadBlob } from './Common';

/**
 * ST-OBS-1 (Tor Browser): a page cannot tell whether the person saved, cancelled or never saw a download. These tests pin
 * what that means for the shared helper, so no caller can build a "saved" state on its return. jsdom performs no real
 * download, so this proves the contract of the helper, not Tor Browser's download behaviour.
 */
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('downloadBlob when the person cancels or the browser ignores the click', () => {
  it('returns no value, so there is nothing a caller could read as "saved"', () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unobserved');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.useFakeTimers();
    const result: unknown = downloadBlob('receipt.json', new Blob(['{}']));
    expect(result).toBeUndefined();
  });

  it('treats a prevented click (a blocked or cancelled download) like any other: no error, URL revoked after the delay', () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:prevented');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    document.addEventListener('click', (event) => { event.preventDefault(); }, { once: true });
    vi.useFakeTimers();

    expect(() => { downloadBlob('receipt.json', new Blob(['{}'])); }).not.toThrow();
    expect(document.querySelector('a[download]')).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:prevented');
  });
});
