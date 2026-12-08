import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChainAdapterError } from './errors.js';
import { SEPOLIA } from './fixtures.testutil.js';
import {
  RpcHttpError,
  createClient,
  createReconciledClient,
  fetchTransport,
  requestWithFallbackCheck,
  withSignal,
  type RpcClient,
  type RpcTransport,
} from './rpc.js';
import { fakeTransport, noSleep } from './rpc.testutil.js';

function spied(ac: AbortController): { added: number; removed: number } {
  const counts = { added: 0, removed: 0 };
  const add = ac.signal.addEventListener.bind(ac.signal);
  const rem = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: AddEventListenerOptions | boolean) => {
    if (t === 'abort') counts.added++;
    add(t, l, o);
  }) as typeof ac.signal.addEventListener;
  ac.signal.removeEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: EventListenerOptions | boolean) => {
    if (t === 'abort') counts.removed++;
    rem(t, l, o);
  }) as typeof ac.signal.removeEventListener;
  return counts;
}

describe('chain-adapters rpc AbortSignal & withSignal (C01)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('fetchTransport (chain-adapters)', () => {
    const init = { timeoutMs: 60_000, maxBytes: 1024 };

    it('rejects pre-aborted calls with ABORTED without invoking fetch', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const ac = new AbortController();
      ac.abort();
      await expect(fetchTransport.send('https://rpc.example.test', '{}', { ...init, signal: ac.signal })).rejects.toMatchObject({
        code: 'ABORTED',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('cancels in-flight fetch (including noncompliant fetch) with ABORTED and cleans up listeners', async () => {
      const ac = new AbortController();
      const counts = spied(ac);
      let seenSignal: AbortSignal | undefined;
      vi.stubGlobal('fetch', (_url: string, reqInit: { signal: AbortSignal }) => {
        seenSignal = reqInit.signal;
        return new Promise(() => undefined);
      });
      const pending = fetchTransport.send('https://rpc.example.test', '{}', { ...init, signal: ac.signal });
      setTimeout(() => {
        ac.abort();
      }, 5);
      await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
      expect(seenSignal?.aborted).toBe(true);
      expect(counts.added).toBe(1);
      expect(counts.removed).toBe(1);
    });

    it('cancels mid-stream body reads with ABORTED', async () => {
      const ac = new AbortController();
      const cancel = vi.fn(() => Promise.resolve());
      let reads = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads++;
          if (reads === 1) {
            controller.enqueue(new TextEncoder().encode('{"jsonrpc":'));
            return;
          }
          ac.abort();
          return new Promise(() => undefined);
        },
        cancel,
      });
      vi.stubGlobal('fetch', () => Promise.resolve({ ok: true, status: 200, body }));
      await expect(fetchTransport.send('https://rpc.example.test', '{}', { ...init, signal: ac.signal })).rejects.toMatchObject({
        code: 'ABORTED',
      });
      expect(cancel).toHaveBeenCalledTimes(1);
    });
  });

  describe('createClient + withSignal', () => {
    it('does not poison the base client when a scoped view is aborted, and supports nested signals', async () => {
      const base = await createClient(SEPOLIA, 'https://rpc.example.test', {
        transport: fakeTransport((m) => (m === 'eth_chainId' ? '0xaa36a7' : '0x2a')),
        sleep: noSleep,
      });
      const scanA = new AbortController();
      const scanB = new AbortController();
      const viewA = withSignal(base, scanA.signal);
      const nested = withSignal(viewA, scanB.signal);
      const countsA = spied(scanA);
      const countsB = spied(scanB);

      expect(await nested.blockNumber()).toBe(42n);
      expect(countsA.added).toBe(countsA.removed);
      expect(countsB.added).toBe(countsB.removed);

      scanA.abort();
      await expect(viewA.blockNumber()).rejects.toMatchObject({ code: 'ABORTED' });
      await expect(nested.blockNumber()).rejects.toMatchObject({ code: 'ABORTED' });
      // Base client remains clean and unaffected.
      await expect(base.blockNumber()).resolves.toBe(42n);
      await expect(base.request('eth_blockNumber', [], new AbortController().signal)).resolves.toBe('0x2a');
      expect(withSignal(base, undefined)).toBe(base);
    });

    it('threads per-call signal through RpcClient.request without mutating the client', async () => {
      let sawTransportSignal: AbortSignal | undefined;
      const client = await createClient(SEPOLIA, 'https://rpc.example.test', {
        transport: {
          send(_u, body, init) {
            const req = JSON.parse(body) as { id: number; method: string };
            if (req.method === 'eth_chainId') {
              return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' }));
            }
            sawTransportSignal = init.signal;
            return new Promise((_res, rej) => {
              init.signal?.addEventListener('abort', () => { rej(new Error('aborted')); }, { once: true });
            });
          },
        },
        retries: 0,
      });
      const ac = new AbortController();
      const pending = client.request('eth_blockNumber', [], ac.signal);
      setTimeout(() => {
        ac.abort();
      }, 5);
      await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
      expect(sawTransportSignal?.aborted).toBe(true);
    });

    it('cuts retry/backoff sleep short on abort and cleans up abort listeners', async () => {
      let calls = 0;
      const transport: RpcTransport = {
        send(_u, body) {
          const req = JSON.parse(body) as { id: number; method: string };
          if (req.method === 'eth_chainId') {
            return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' }));
          }
          calls++;
          return Promise.reject(new RpcHttpError(503));
        },
      };
      const client = await createClient(SEPOLIA, 'https://rpc.example.test', {
        transport,
        sleep: () => new Promise<void>(() => undefined),
        retries: 3,
      });
      const ac = new AbortController();
      const counts = spied(ac);
      const started = Date.now();
      const pending = withSignal(client, ac.signal).blockNumber();
      setTimeout(() => {
        ac.abort();
      }, 10);
      await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(calls).toBe(1);
      expect(counts.added).toBe(counts.removed);
    });

    it('aborts periodic and reconnect eth_chainId rechecks cleanly and preserves open client usability', async () => {
      const openAc = new AbortController();
      let handshakes = 0;
      let blockCalls = 0;
      const ac = new AbortController();
      const client = await createClient(SEPOLIA, 'https://rpc.example.test', {
        openSignal: openAc.signal,
        retries: 1,
        chainRecheckMs: 0,
        sleep: noSleep,
        now: () => {
          if (handshakes === 2) queueMicrotask(() => ac.abort());
          return 0;
        },
        transport: fakeTransport((m) => {
          if (m === 'eth_chainId') {
            handshakes++;
            return '0xaa36a7';
          }
          blockCalls++;
          if (blockCalls === 1) throw new Error('transient');
          return '0x10';
        }),
      });
      openAc.abort(); // must not poison verified client
      await expect(withSignal(client, ac.signal).blockNumber()).rejects.toMatchObject({ code: 'ABORTED' });
      expect(handshakes).toBe(2);
      expect(blockCalls).toBe(1);
      await expect(client.blockNumber()).resolves.toBe(16n);
    });

    it('rejects openSignal when already aborted before sending eth_chainId', async () => {
      const openAc = new AbortController();
      openAc.abort();
      const transport = fakeTransport(() => '0xaa36a7');
      const send = vi.spyOn(transport, 'send');
      await expect(
        createClient(SEPOLIA, 'https://rpc.example.test', { transport, openSignal: openAc.signal }),
      ).rejects.toMatchObject({ code: 'ABORTED' });
      expect(send).not.toHaveBeenCalled();
    });

    it('wraps hand-written clients without withSignal cleanly', async () => {
      let hung = 0;
      const plain: RpcClient = {
        chainId: SEPOLIA.chainId,
        request: () => new Promise(() => undefined),
        blockNumber: () => {
          hung++;
          return new Promise(() => undefined);
        },
        getBlock: () => new Promise(() => undefined),
        getLogs: () => new Promise(() => undefined),
      };
      const ac = new AbortController();
      const ac2 = new AbortController();
      const scoped = withSignal(plain, ac.signal);
      const chained = withSignal(scoped, ac2.signal);
      const pending = chained.blockNumber();
      setTimeout(() => {
        ac.abort();
      }, 5);
      await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
      expect(hung).toBe(1);
      await expect(scoped.request('eth_chainId', [])).rejects.toMatchObject({ code: 'ABORTED' });
      await expect(scoped.getBlock(1n)).rejects.toMatchObject({ code: 'ABORTED' });
      await expect(scoped.getLogs({ address: '0x0000000000000000000000000000000000000001', topics: [null], fromBlock: 0n, toBlock: 1n })).rejects.toMatchObject({
        code: 'ABORTED',
      });
    });

    it('cleans up earlier signal listeners when a later combined signal is already aborted and completes reconnect retries cleanly', async () => {
      let calls = 0;
      const client = await createClient(SEPOLIA, 'https://rpc.example.test', {
        sleep: noSleep,
        retries: 1,
        transport: fakeTransport((m) => {
          if (m === 'eth_chainId') return '0xaa36a7';
          calls++;
          if (calls === 1) throw new Error('transient');
          return '0x7';
        }),
      });
      await expect(client.blockNumber()).resolves.toBe(7n);
      expect(calls).toBe(2);

      const live = new AbortController();
      const dead = new AbortController();
      dead.abort();
      const counts = spied(live);
      await expect(withSignal(withSignal(client, live.signal), dead.signal).blockNumber()).rejects.toMatchObject({
        code: 'ABORTED',
      });
      expect(counts.added).toBe(counts.removed);
    });
  });

  describe('createReconciledClient & requestWithFallbackCheck', () => {
    it('propagates signal to both providers and cuts disagreement sleep short', async () => {
      const hang = (stats: { cancelled: number }): RpcTransport => ({
        send(_u, body, init) {
          const req = JSON.parse(body) as { id: number; method: string };
          if (req.method === 'eth_chainId') {
            return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x14a34' }));
          }
          return new Promise((_res, rej) => {
            init.signal?.addEventListener('abort', () => {
              stats.cancelled++;
              rej(new Error('aborted'));
            }, { once: true });
          });
        },
      });
      const aStats = { cancelled: 0 };
      const bStats = { cancelled: 0 };
      const chain = { ...SEPOLIA, chainId: 84532 };
      const p = await createClient(chain, 'https://a.test', { transport: hang(aStats), retries: 0 });
      const s = await createClient(chain, 'https://b.test', { transport: hang(bStats), retries: 0 });
      const reconciled = createReconciledClient(p, s, { sleep: noSleep });
      const ac = new AbortController();
      const pending = withSignal(reconciled, ac.signal).getBlock(1n);
      setTimeout(() => {
        ac.abort();
      }, 10);
      await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
      expect(aStats.cancelled).toBe(1);
      expect(bStats.cancelled).toBe(1);

      // Disagreement retry sleep cut short on abort
      const mk = (val: string) =>
        createClient(SEPOLIA, 'https://rpc.example.test', {
          transport: fakeTransport((m) => (m === 'eth_chainId' ? '0xaa36a7' : val)),
        });
      const p1 = await mk('0x01');
      const p2 = await mk('0x02');
      const ac2 = new AbortController();
      const r2 = createReconciledClient(p1, p2, { sleep: () => new Promise<void>(() => undefined) });
      const pending2 = withSignal(r2, ac2.signal).request('eth_call', []);
      setTimeout(() => {
        ac2.abort();
      }, 10);
      await expect(pending2).rejects.toMatchObject({ code: 'ABORTED' });
      await expect(requestWithFallbackCheck(p1, p2, 'eth_call', [], ac2.signal)).rejects.toMatchObject({ code: 'ABORTED' });
      expect(ChainAdapterError).toBeDefined();
    });
  });
});
