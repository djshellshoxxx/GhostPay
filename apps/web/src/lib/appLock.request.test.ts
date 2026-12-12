// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_LOCK_CHANNEL, APP_LOCK_SIGNAL_KEY, onAppLockRequest, requestAppLock } from './appLock';

// #286 item 3: a deliberate lock in one GhostPay tab reaches every other tab of this browser profile.

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});
function handle(handler: Parameters<typeof onAppLockRequest>[0]): void {
  cleanups.push(onAppLockRequest(handler));
}
function storageSignal(newValue: string | null, key: string | null = APP_LOCK_SIGNAL_KEY): void {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
}
/** Another tab's channel object: BroadcastChannel never delivers to the instance that posted. */
function otherTab(): BroadcastChannel {
  const channel = new BroadcastChannel(APP_LOCK_CHANNEL);
  cleanups.push(() => { channel.close(); });
  return channel;
}
const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 20); });

describe('requestAppLock', () => {
  it('locks this tab synchronously and records a fresh signal for other tabs', () => {
    const handler = vi.fn();
    handle(handler);
    requestAppLock();
    expect(handler).toHaveBeenCalledExactlyOnceWith('local');
    const first = window.localStorage.getItem(APP_LOCK_SIGNAL_KEY);
    expect(first).toMatch(/^[0-9a-z-]{16,64}$/);
    requestAppLock();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem(APP_LOCK_SIGNAL_KEY)).not.toBe(first);
  });

  it('posts a data-free lock message to other tabs', async () => {
    handle(vi.fn());
    const received: unknown[] = [];
    otherTab().onmessage = (event: MessageEvent) => { received.push(event.data); };
    requestAppLock();
    await settle();
    expect(received).toEqual([{ type: 'ghostpay-app-lock', signal: window.localStorage.getItem(APP_LOCK_SIGNAL_KEY) }]);
  });

  it('still locks this tab when storage and the channel are unavailable', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError'); });
    const handler = vi.fn();
    handle(handler);
    expect(() => { requestAppLock(); }).not.toThrow();
    expect(handler).toHaveBeenCalledExactlyOnceWith('local');
    vi.restoreAllMocks();
  });

  it('keeps locking the other handlers when one throws', () => {
    const after = vi.fn();
    handle(() => { throw new Error('one view failed'); });
    handle(after);
    expect(() => { requestAppLock(); }).not.toThrow();
    expect(after).toHaveBeenCalledWith('local');
  });
});

describe('a lock from another tab', () => {
  it('arrives once over the channel even when storage repeats it', async () => {
    const handler = vi.fn();
    handle(handler);
    otherTab().postMessage({ type: 'ghostpay-app-lock', signal: 'remote-signal-0001' });
    await settle();
    storageSignal('remote-signal-0001');
    expect(handler).toHaveBeenCalledExactlyOnceWith('remote');
  });

  it('arrives through the storage event when the channel is missing', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const handler = vi.fn();
    handle(handler);
    storageSignal('remote-signal-0002');
    expect(handler).toHaveBeenCalledExactlyOnceWith('remote');
  });

  it('ignores removals, clears, other keys and malformed messages', async () => {
    const handler = vi.fn();
    handle(handler);
    storageSignal(null);
    storageSignal('remote-signal-0003', null);
    storageSignal('remote-signal-0004', 'ghostpay.settings.v1');
    storageSignal('');
    storageSignal('x'.repeat(200));
    const tab = otherTab();
    for (const data of [undefined, null, 'lock', { type: 'other', signal: 'remote-signal-0005' }, { type: 'ghostpay-app-lock' },
      { type: 'ghostpay-app-lock', signal: 7 }, { type: 'ghostpay-app-lock', signal: '' }]) tab.postMessage(data);
    await settle();
    expect(handler).not.toHaveBeenCalled();
  });

  it('is noticed when a frozen or cached tab returns, but a signal from before the tab started is not', () => {
    window.localStorage.setItem(APP_LOCK_SIGNAL_KEY, 'before-this-tab-0001');
    const handler = vi.fn();
    handle(handler);
    window.dispatchEvent(new Event('pageshow'));
    expect(handler).not.toHaveBeenCalled();
    // Written while this tab could run no script (frozen, discarded or in the back/forward cache): no event arrived.
    window.localStorage.setItem(APP_LOCK_SIGNAL_KEY, 'while-frozen-000001');
    document.dispatchEvent(new Event('resume'));
    expect(handler).toHaveBeenCalledExactlyOnceWith('remote');
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not lock again when this tab sees its own signal come back', () => {
    const handler = vi.fn();
    handle(handler);
    requestAppLock();
    storageSignal(window.localStorage.getItem(APP_LOCK_SIGNAL_KEY));
    window.dispatchEvent(new Event('focus'));
    expect(handler).toHaveBeenCalledExactlyOnceWith('local');
  });

  it('acts once per request even when deliveries of two requests interleave', async () => {
    const handler = vi.fn();
    handle(handler);
    const tab = otherTab();
    tab.postMessage({ type: 'ghostpay-app-lock', signal: 'interleaved-000001' });
    tab.postMessage({ type: 'ghostpay-app-lock', signal: 'interleaved-000002' });
    await settle();
    storageSignal('interleaved-000001');
    storageSignal('interleaved-000002');
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('does not lock again on return when this tab could not store its own request', () => {
    window.localStorage.setItem(APP_LOCK_SIGNAL_KEY, 'stored-before-00001');
    const handler = vi.fn();
    handle(handler);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    requestAppLock();
    vi.restoreAllMocks();
    window.dispatchEvent(new Event('focus'));
    expect(handler).toHaveBeenCalledExactlyOnceWith('local');
  });

  it('stops listening once the last handler unsubscribes', async () => {
    const handler = vi.fn();
    const off = onAppLockRequest(handler);
    off();
    off();
    storageSignal('remote-signal-0006');
    otherTab().postMessage({ type: 'ghostpay-app-lock', signal: 'remote-signal-0007' });
    await settle();
    expect(handler).not.toHaveBeenCalled();
  });
});
