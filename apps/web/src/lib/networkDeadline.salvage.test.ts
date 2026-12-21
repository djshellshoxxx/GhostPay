/**
 * Salvaged from PR #906 (PR #251 cases): the indexer transport settles at its deadline even when the injected fetch
 * ignores abort, and refuses already-cancelled work before dispatch. Relayer and Esplora cases are not beta scope.
 */
import { ScanSourceError } from '@ghostpay/scan-source';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchHttpTransport } from './scanPrivacy';

const never = <T>(): Promise<T> => new Promise(() => undefined);

async function settle(p: Promise<unknown>, advanceMs: number): Promise<string> {
  let state = 'pending';
  void p.then(() => { state = 'resolved'; }, (e: unknown) => { state = e instanceof Error ? `${e.name}:${e.message}` : 'other'; });
  await vi.advanceTimersByTimeAsync(advanceMs);
  return state;
}

afterEach(() => { vi.useRealTimers(); });

describe('indexer transport cancellation', () => {
  it('does not dispatch an indexer request whose scan was already stopped', async () => {
    const fetchFn = vi.fn(() => Promise.resolve(new Response('[]')));
    const t = fetchHttpTransport(fetchFn);
    await expect(t.request({ url: 'https://indexer.test/logs', method: 'GET', timeoutMs: 1000, maxBytes: 64, signal: AbortSignal.abort('private') }))
      .rejects.toBeInstanceOf(ScanSourceError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('settles an indexer fetch that ignores both deadline and stop', async () => {
    vi.useFakeTimers();
    const t = fetchHttpTransport(() => never<Response>());
    const state = await settle(t.request({ url: 'https://indexer.test/logs', method: 'GET', timeoutMs: 50, maxBytes: 64 }), 60);
    expect(state).toBe('ScanSourceError:request failed or cancelled');
  });

  it('settles a stalled indexer body even if read and cancel ignore abort', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => never<void>());
    const reader = { read: () => never<ReadableStreamReadResult<Uint8Array>>(), cancel, releaseLock: () => undefined };
    const response = { ok: true, status: 200, headers: new Headers(), body: { getReader: () => reader } } as unknown as Response;
    const t = fetchHttpTransport(() => Promise.resolve(response));
    expect(await settle(t.request({ url: 'https://indexer.test/logs', method: 'GET', timeoutMs: 50, maxBytes: 64 }), 60)).toBe('ScanSourceError:request failed or cancelled');
    expect(cancel).toHaveBeenCalled();
  });
});
