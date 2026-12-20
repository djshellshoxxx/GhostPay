// Salvaged from PR #249 (221cfa0d), adapted: main's window policy has no padBlocks (TM15 extra padding not ported).
import { ANNOUNCEMENT_TOPIC, CHAINS, ChainAdapterError, type LogFilter } from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { FAKE_ANNOUNCER } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import { createWindowedScanClient } from './scanPrivacy';

const chain = CHAINS.find((c) => c.chainId === 84532)!;
const filter = (fromBlock = 1000n, toBlock = 1999n): LogFilter => ({
  address: FAKE_ANNOUNCER,
  topics: [ANNOUNCEMENT_TOPIC, `0x${'1'.padStart(64, '0')}`],
  fromBlock,
  toBlock,
});
const fixedCrypto = { getRandomValues: <T extends ArrayBufferView | null>(a: T): T => {
  if (a !== null) new Uint32Array(a.buffer, a.byteOffset, a.byteLength / 4).fill(0);
  return a;
} };
const sleep = (): Promise<void> => Promise.resolve();

describe('window request budget', () => {
  it('rejects an excessive window count before allocation, shuffle or log dispatch', async () => {
    let draws = 0;
    const inner = mockRpc(chain.chainId, (method) => method === 'eth_blockNumber' ? '0xc350' : []);
    const client = createWindowedScanClient(inner, {
      chain, announcer: FAKE_ANNOUNCER, policy: { windowBlocks: 1, jitterMs: [0, 0] },
      sleep, cryptoApi: { getRandomValues: (a) => { draws++; return fixedCrypto.getRandomValues(a); } },
    });
    const requested = filter(0n, 4096n);
    await expect(client.getLogs(requested)).rejects.toMatchObject({ code: 'INVALID_INPUT', message: 'INVALID_INPUT: scan request budget exceeded' });
    expect(draws).toBe(0);
    expect(inner.calls.filter((c) => c.method === 'eth_getLogs')).toEqual([]);
  });

  it('allows exactly 4096 unsplit windows', async () => {
    const inner = mockRpc(chain.chainId, (method) => method === 'eth_blockNumber' ? '0x1388' : []);
    const client = createWindowedScanClient(inner, {
      chain, announcer: FAKE_ANNOUNCER, policy: { windowBlocks: 1, jitterMs: [0, 0] }, sleep, cryptoApi: fixedCrypto,
    });
    await expect(client.getLogs(filter(0n, 4095n))).resolves.toEqual([]);
    expect(inner.calls.filter((c) => c.method === 'eth_getLogs')).toHaveLength(4096);
  });

  it('includes provider-limit split attempts in the 4096-dispatch budget', async () => {
    const inner = mockRpc(chain.chainId, (method, params) => {
      if (method === 'eth_blockNumber') return '0x1388';
      const f = params[0] as LogFilter;
      if (f.toBlock > f.fromBlock) throw new ChainAdapterError('RESPONSE_TOO_LARGE', 'provider limit');
      return [];
    });
    const client = createWindowedScanClient(inner, {
      chain, announcer: FAKE_ANNOUNCER, policy: { windowBlocks: 1000, jitterMs: [0, 0] }, sleep, cryptoApi: fixedCrypto,
    });
    await expect(client.getLogs(filter(0n, 2999n))).rejects.toMatchObject({ code: 'INVALID_INPUT', message: 'INVALID_INPUT: scan request budget exceeded' });
    expect(inner.calls.filter((c) => c.method === 'eth_getLogs')).toHaveLength(4096);
  });

  it('bounds a MAX_SAFE_INTEGER-sized range before any window allocation or log request', async () => {
    // Post-fix acceptance only: the former implementation would try to allocate this entire grid.
    let draws = 0;
    const inner = mockRpc(chain.chainId, (method) => method === 'eth_blockNumber' ? `0x${Number.MAX_SAFE_INTEGER.toString(16)}` : []);
    const client = createWindowedScanClient(inner, {
      chain, announcer: FAKE_ANNOUNCER, policy: { windowBlocks: 1, jitterMs: [0, 0] }, sleep,
      cryptoApi: { getRandomValues: (a) => { draws++; return fixedCrypto.getRandomValues(a); } },
    });
    await expect(client.getLogs(filter(0n, BigInt(Number.MAX_SAFE_INTEGER) - 1n))).rejects.toMatchObject({ code: 'INVALID_INPUT', message: 'INVALID_INPUT: scan request budget exceeded' });
    expect(draws).toBe(0);
    expect(inner.calls.map((c) => c.method)).toEqual(['eth_blockNumber']);
  });

  it('keeps request budgets independent for concurrent queries on the same client', async () => {
    const inner = mockRpc(chain.chainId, (method) => method === 'eth_blockNumber' ? '0x1770' : []);
    const client = createWindowedScanClient(inner, {
      chain, announcer: FAKE_ANNOUNCER, policy: { windowBlocks: 1, jitterMs: [0, 0] }, sleep, cryptoApi: fixedCrypto,
    });
    await expect(Promise.all([client.getLogs(filter(0n, 2499n)), client.getLogs(filter(2500n, 4999n))])).resolves.toEqual([[], []]);
    expect(inner.calls.filter((c) => c.method === 'eth_getLogs')).toHaveLength(5000);
  });
});
