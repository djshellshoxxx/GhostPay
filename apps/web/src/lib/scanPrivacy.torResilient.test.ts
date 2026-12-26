import { CHAINS, type ClientOptions, type RpcClient } from '@ghostpay/chain-adapters';
import { describe, expect, it, vi } from 'vitest';
import { mockRpc } from '../test/mockRpc';
import { openSettingsScanRpc, TOR_RPC_BASE_DELAY_MS, TOR_RPC_RETRIES, TOR_RPC_TIMEOUT_MS } from './scanPrivacy';

const chain = CHAINS.find((c) => c.chainId === 84532)!;

describe('openSettingsScanRpc Tor-resilient timeouts', () => {
  it('forwards Tor timeout, retry, and backoff options when torResilient is true', async () => {
    const createRpc = vi.fn<(c: typeof chain, url: string, options?: ClientOptions) => Promise<RpcClient>>(
      () => Promise.resolve(mockRpc(84532, () => '0x')),
    );
    const { signal } = new AbortController();
    await openSettingsScanRpc(chain, 'https://rpc.test', createRpc, () => undefined, signal, true);
    expect(createRpc).toHaveBeenCalledTimes(1);
    expect(createRpc.mock.calls[0]?.[2]).toMatchObject({
      openSignal: signal,
      timeoutMs: TOR_RPC_TIMEOUT_MS,
      retries: TOR_RPC_RETRIES,
      baseDelayMs: TOR_RPC_BASE_DELAY_MS,
    });
  });

  it('omits Tor timeout overrides when torResilient is false or omitted', async () => {
    const createRpc = vi.fn<(c: typeof chain, url: string, options?: ClientOptions) => Promise<RpcClient>>(
      () => Promise.resolve(mockRpc(84532, () => '0x')),
    );
    const { signal } = new AbortController();
    await openSettingsScanRpc(chain, 'https://rpc.test', createRpc, () => undefined, signal, false);
    await openSettingsScanRpc(chain, 'https://rpc.test', createRpc, () => undefined, signal);
    expect(createRpc).toHaveBeenCalledTimes(2);
    for (const call of createRpc.mock.calls) {
      expect(call[2]).not.toHaveProperty('timeoutMs');
      expect(call[2]).not.toHaveProperty('retries');
      expect(call[2]).not.toHaveProperty('baseDelayMs');
    }
  });
});
