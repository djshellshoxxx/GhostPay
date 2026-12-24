import { ANNOUNCEMENT_TOPIC, CHAINS, ChainAdapterError, type RpcClient } from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { FAKE_ANNOUNCER } from '../test/fakeManifest';
import { createIndexerScanClient, createWindowedScanClient, guardScanClient } from './scanPrivacy';

const chain = CHAINS.find((c) => c.chainId === 84532)!;
const SCHEME_TOPIC = `0x${'1'.padStart(64, '0')}` as const;
const filter = (fromBlock: bigint, toBlock: bigint) => ({ address: FAKE_ANNOUNCER, topics: [ANNOUNCEMENT_TOPIC, SCHEME_TOPIC], fromBlock, toBlock });

/**
 * An inner client that can scope itself to a signal, like `createClient`'s: the scoped view counts the requests it
 * really sends and refuses (ABORTED) once its signal has fired. `onSend` runs for each request that is sent.
 */
/** `client.withSignal(signal)`, failing the test when the wrapper dropped it. */
const scopeOf = (client: RpcClient, signal: AbortSignal): RpcClient => {
  if (client.withSignal === undefined) throw new Error('withSignal was dropped');
  return client.withSignal(signal);
};

function scopable(onSend?: (sent: number, abort: () => void) => void) {
  const state = { scopedWith: [] as AbortSignal[], sent: 0, afterAbort: 0 };
  const view = (signal?: AbortSignal): RpcClient => {
    const send = <T,>(value: T): Promise<T> => {
      if (signal?.aborted === true) { state.afterAbort++; return Promise.reject(new ChainAdapterError('ABORTED', 'request aborted')); }
      state.sent++;
      onSend?.(state.sent, () => { abortCtl?.abort(); });
      return Promise.resolve(value);
    };
    return {
      chainId: 84532,
      request: () => send(null),
      blockNumber: () => send(1000n),
      getBlock: (n) => send({ number: n, hash: `0x${n.toString(16).padStart(64, '0')}`, parentHash: `0x${'0'.repeat(64)}` }),
      getLogs: () => send([]),
      withSignal: (s) => { state.scopedWith.push(s); return view(s); },
    };
  };
  let abortCtl: AbortController | undefined;
  return { state, client: view(), bind: (c: AbortController) => { abortCtl = c; } };
}

describe('scan client wrappers keep withSignal (Cancel reaches the in-flight request)', () => {
  it('guardScanClient forwards the signal and keeps guarding the scoped client', async () => {
    const inner = scopable();
    const ctl = new AbortController();
    let allowed = true;
    const guarded = guardScanClient(inner.client, () => { if (!allowed) throw new Error('route changed'); });
    const scoped = scopeOf(guarded, ctl.signal);
    expect(inner.state.scopedWith).toEqual([ctl.signal]);
    await scoped.blockNumber();
    expect(inner.state.sent).toBe(1);
    allowed = false;
    await expect(scoped.blockNumber()).rejects.toThrow('route changed');
    expect(inner.state.sent).toBe(1);
  });

  it('guardScanClient scopes a plain inner client by wrapping it: no read is sent after Cancel', async () => {
    let sent = 0;
    const plain: RpcClient = { chainId: 84532, request: () => Promise.resolve(null), blockNumber: () => { sent++; return Promise.resolve(1n); }, getBlock: () => Promise.resolve(null), getLogs: () => Promise.resolve([]) };
    const ctl = new AbortController();
    const scoped = scopeOf(guardScanClient(plain, () => undefined), ctl.signal);
    await scoped.blockNumber();
    expect(sent).toBe(1);
    ctl.abort();
    await expect(scoped.blockNumber()).rejects.toBeInstanceOf(ChainAdapterError);
    expect(sent).toBe(1);
  });

  it('createWindowedScanClient forwards the signal, and with small windows sends no read after Cancel', async () => {
    const ctl = new AbortController();
    const inner = scopable((sent, abort) => { if (sent === 2) abort(); });
    inner.bind(ctl);
    const w = createWindowedScanClient(inner.client, { chain, announcer: FAKE_ANNOUNCER, policy: { windowBlocks: 10, jitterMs: [0, 0] }, sleep: () => Promise.resolve() });
    const scoped = scopeOf(w, ctl.signal);
    expect(inner.state.scopedWith).toEqual([ctl.signal]);
    await expect(scoped.getLogs(filter(0n, 99n))).rejects.toBeInstanceOf(ChainAdapterError);
    // Ten windows were due; the abort fired during the second read and no read was sent after it.
    expect(inner.state.sent).toBe(2);
  });

  it('createIndexerScanClient forwards the signal to its inner client', async () => {
    const inner = scopable();
    const ctl = new AbortController();
    const idx = createIndexerScanClient(inner.client, { chain, announcer: FAKE_ANNOUNCER, baseUrl: 'https://indexer.example.org', fetchImpl: () => Promise.reject(new Error('unused')), windowBlocks: 1000 });
    const scoped = scopeOf(idx, ctl.signal);
    expect(inner.state.scopedWith).toEqual([ctl.signal]);
    await scoped.blockNumber();
    expect(inner.state.sent).toBe(1);
  });
});
