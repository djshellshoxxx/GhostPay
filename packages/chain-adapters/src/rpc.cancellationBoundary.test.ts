import { describe, expect, it, vi } from 'vitest';
import { SEPOLIA } from './fixtures.testutil.js';
import { createClient, createReconciledClient } from './rpc.js';
import { fakeTransport, noSleep } from './rpc.testutil.js';

describe('RPC cancellation at asynchronous boundaries', () => {
  it('discards a successful response delivered in the same turn as cancellation', async () => {
    const controller = new AbortController();
    const rpc = await createClient(SEPOLIA, 'https://rpc.example.test', {
      transport: fakeTransport((method) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        controller.abort();
        return '0x2a';
      }),
    });
    const scoped = rpc.withSignal!(controller.signal);
    await expect(scoped.blockNumber()).rejects.toMatchObject({ code: 'ABORTED' });
    await expect(rpc.blockNumber()).resolves.toBe(42n);
  });

  it('does not dispatch a retry if cancellation follows successful chain revalidation', async () => {
    const controller = new AbortController();
    let handshakes = 0;
    let blockRequests = 0;
    const rpc = await createClient(SEPOLIA, 'https://rpc.example.test', {
      retries: 1,
      chainRecheckMs: 0,
      sleep: noSleep,
      now: () => {
        // Chain validation records its timestamp immediately before returning to the retry loop.
        if (handshakes === 2) queueMicrotask(() => controller.abort());
        return 0;
      },
      transport: fakeTransport((method) => {
        if (method === 'eth_chainId') {
          handshakes++;
          return '0xaa36a7';
        }
        blockRequests++;
        if (blockRequests === 1) throw new Error('temporary connection failure');
        return '0x2a';
      }),
    });
    const scoped = rpc.withSignal!(controller.signal);
    const outcome = scoped.blockNumber();
    await expect(outcome).rejects.toMatchObject({ code: 'ABORTED' });
    expect(handshakes).toBe(2);
    expect(blockRequests).toBe(1);
    await expect(rpc.blockNumber()).resolves.toBe(42n);
  });

  it('opens no connection if its opening operation has already been cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const transport = fakeTransport(() => '0xaa36a7');
    const send = vi.spyOn(transport, 'send');
    await expect(createClient(SEPOLIA, 'https://rpc.example.test', {
      transport, openSignal: controller.signal,
    })).rejects.toMatchObject({ code: 'ABORTED' });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the verified client usable after its opening operation ends', async () => {
    const controller = new AbortController();
    const rpc = await createClient(SEPOLIA, 'https://rpc.example.test', {
      openSignal: controller.signal,
      transport: fakeTransport((method) => method === 'eth_chainId' ? '0xaa36a7' : '0x2a'),
    });
    controller.abort();
    await expect(rpc.blockNumber()).resolves.toBe(42n);
  });

  it('does not start a backoff when cancellation precedes a provider disagreement', async () => {
    const controller = new AbortController();
    const open = (value: string) => createClient(SEPOLIA, 'https://rpc.example.test', {
      transport: fakeTransport((method) => method === 'eth_chainId' ? '0xaa36a7' : value),
    });
    // Legacy clients support requests but cannot cancel an answer already in flight.
    const primary = await open('0x01');
    const secondary = await open('0x02');
    delete primary.withSignal;
    delete secondary.withSignal;
    const sleep = vi.fn(noSleep);
    const pair = createReconciledClient(primary, secondary, { sleep });
    const result = pair.withSignal!(controller.signal).request('eth_call', []);
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: 'ABORTED' });
    expect(sleep).not.toHaveBeenCalled();
  });
});
