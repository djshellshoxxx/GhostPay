import { readFileSync } from 'node:fs';
import { encodeAbiParameters } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from './types.js';

const WHO: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const RESOLVER: Address = '0x1111111111111111111111111111111111111111';
const answer = (who: Address): Hex =>
  encodeAbiParameters(
    [{ type: 'bytes' }, { type: 'address' }],
    [encodeAbiParameters([{ type: 'address' }], [who]), RESOLVER],
  );

const makeClient = (chainId = 1, result: unknown = answer(WHO), code: unknown = '0x6001') => ({
  chainId,
  request: vi.fn((...args: [method: string, params: readonly unknown[]]) =>
    Promise.resolve(args[0] === 'eth_getCode' ? code : result),
  ),
});

afterEach(() => {
  vi.doUnmock('viem/ens');
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('registryEns lazy loading', () => {
  it('contains no static runtime import of viem/ens or @adraffy/ens-normalize', () => {
    const src = readFileSync(new URL('./registryEns.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/^\s*import\s+(?!type\b).*['"](?:viem\/ens|@adraffy\/ens-normalize)['"]/m);
  });

  it('does not load viem/ens on module import, ordinary 0x addresses, or pre-normalization invalid inputs', async () => {
    vi.resetModules();
    const onEnsEvaluated = vi.fn();
    vi.doMock('viem/ens', async (importOriginal) => {
      onEnsEvaluated();
      return importOriginal();
    });

    const { resolveRegistryRegistrant } = await import('./registryEns.js');
    expect(onEnsEvaluated).not.toHaveBeenCalled();

    const rpc = makeClient(1);
    await expect(resolveRegistryRegistrant(rpc, WHO.toLowerCase())).resolves.toEqual({ registrant: WHO });
    expect(onEnsEvaluated).not.toHaveBeenCalled();

    for (const invalid of ['', 'plain', `${WHO}.eth`, 'a'.repeat(1025)]) {
      await expect(resolveRegistryRegistrant(rpc, invalid)).rejects.toThrow(/INVALID_INPUT/);
    }
    expect(onEnsEvaluated).not.toHaveBeenCalled();

    // First real ENS lookup loads viem/ens on demand and resolves accurately
    await expect(resolveRegistryRegistrant(rpc, 'RaFFY.eth')).resolves.toEqual({
      registrant: WHO,
      name: 'raffy.eth',
    });
    expect(onEnsEvaluated).toHaveBeenCalledTimes(1);
    expect(rpc.request).toHaveBeenCalledTimes(2);
  });

  it('fails closed when dynamic viem/ens import fails and allows retry on subsequent calls', async () => {
    vi.resetModules();
    let shouldFail = true;
    vi.doMock('viem/ens', async (importOriginal) => {
      if (shouldFail) throw new Error('chunk unavailable');
      return importOriginal();
    });

    const { resolveRegistryRegistrant } = await import('./registryEns.js');
    const rpc = makeClient(1);

    await expect(resolveRegistryRegistrant(rpc, 'alice.eth')).rejects.toThrow(/RPC_FAILURE/);
    expect(rpc.request).not.toHaveBeenCalled();

    // Clearing the rejected promise lets a later lookup succeed once the chunk loads
    shouldFail = false;
    vi.resetModules();
    vi.doUnmock('viem/ens');
    const fresh = await import('./registryEns.js');
    await expect(fresh.resolveRegistryRegistrant(rpc, 'alice.eth')).resolves.toEqual({
      registrant: WHO,
      name: 'alice.eth',
    });
  });
});
