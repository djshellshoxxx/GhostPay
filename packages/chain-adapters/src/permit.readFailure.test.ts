import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { ChainAdapterError } from './errors.js';
import { SEPOLIA } from './fixtures.testutil.js';
import { classifyPermit, type PermitPreflight, type PermitPreflightReader } from './permit.js';
import { createClient } from './rpc.js';
import { fakeTransport, noSleep } from './rpc.testutil.js';
import { PERMIT_TYPES, eip712DomainSeparator } from './sweep.js';
import type { Address, Hex } from './types.js';

/**
 * `DOMAIN_SEPARATOR()` read failures (spec 04). Only a read that proves the token has no ERC-2612 domain (a node-reported
 * revert, or an answer that is not the expected separator) is `unsupported_token`. An outage is not a permit state: it
 * rejects with the very error the reader threw, so the payer is not nudged onto a wrong fallback path.
 */
const owner = privateKeyToAccount(`0x${'ab'.repeat(32)}`);
const TOKEN: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SPENDER: Address = '0x5555555555555555555555555555555555555555';
const DOMAIN = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: TOKEN } as const;
const NOW = 1_800_000_000n;
const VALUE = 5_000_000n;
const DEADLINE = NOW + 1200n;

function input(signed?: PermitPreflight['signed']): PermitPreflight {
  return { token: TOKEN, permitCapable: true, owner: owner.address, spender: SPENDER, value: VALUE, domain: DOMAIN, now: NOW, ...(signed === undefined ? {} : { signed }) };
}

/** A reader whose `DOMAIN_SEPARATOR()` read does `domain`, counting the reads that follow it. */
function reader(domain: () => Promise<Hex>): PermitPreflightReader & { later: number } {
  const r = {
    later: 0,
    allowance: () => Promise.resolve(0n),
    nonce: (): Promise<bigint> => {
      r.later += 1;
      return Promise.resolve(0n);
    },
    domainSeparator: domain,
    simulatePermit: (): Promise<boolean> => {
      r.later += 1;
      return Promise.resolve(true);
    },
  };
  return r;
}

async function signedInput(): Promise<PermitPreflight> {
  const signature = await owner.signTypedData({
    domain: DOMAIN,
    types: PERMIT_TYPES,
    primaryType: 'Permit',
    message: { owner: owner.address, spender: SPENDER, value: VALUE, nonce: 0n, deadline: DEADLINE },
  });
  return input({ nonce: 0n, deadline: DEADLINE, signature });
}

/** What `rpc.ts` throws for a JSON-RPC revert / for an outage. */
const revert = (): ChainAdapterError => new ChainAdapterError('RPC_FAILURE', 'json-rpc error 3', { reverted: true, executionReverted: true });
const haltedRevert = (): ChainAdapterError => new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000', { reverted: true });

describe('classifyPermit: a DOMAIN_SEPARATOR read that proves "no domain"', () => {
  it('maps a node-reported revert (ChainAdapterError.reverted) to unsupported_token', async () => {
    expect(await classifyPermit(input(), reader(() => Promise.reject(revert())))).toBe('unsupported_token');
  });

  it('maps a reverted halt (out of gas, invalid opcode) to unsupported_token too', async () => {
    expect(await classifyPermit(input(), reader(() => Promise.reject(haltedRevert())))).toBe('unsupported_token');
  });

  it('keeps the signed path closed: a revert never reaches the nonce read or the static permit call', async () => {
    const r = reader(() => Promise.reject(revert()));
    expect(await classifyPermit(await signedInput(), r)).toBe('unsupported_token');
    expect(r.later).toBe(0);
  });

  it('maps an empty return or any other answer that is not the expected separator to unsupported_token', async () => {
    expect(await classifyPermit(input(), reader(() => Promise.resolve('0x')))).toBe('unsupported_token');
    expect(await classifyPermit(input(), reader(() => Promise.resolve<Hex>(`0x${'11'.repeat(32)}`)))).toBe('unsupported_token');
    expect(await classifyPermit(input(), reader(() => Promise.resolve<unknown>(undefined) as Promise<Hex>))).toBe('unsupported_token');
  });

  it('still accepts the matching separator', async () => {
    expect(await classifyPermit(input(), reader(() => Promise.resolve(eip712DomainSeparator(DOMAIN))))).toBe('ok_to_permit');
  });

  it('treats a non-ChainAdapterError whose text says it reverted as a revert (EIP-1193 providers, test doubles)', async () => {
    expect(await classifyPermit(input(), reader(() => Promise.reject(new Error('execution reverted'))))).toBe('unsupported_token');
  });
});

describe('classifyPermit: a DOMAIN_SEPARATOR read that fails for any other reason rejects with that error', () => {
  const abort = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');
  const failures: readonly (readonly [string, () => unknown])[] = [
    ['transport failure', () => new ChainAdapterError('RPC_FAILURE', 'transport failure')],
    ['timeout', () => new DOMException('The operation timed out.', 'TimeoutError')],
    ['http status', () => new ChainAdapterError('RPC_FAILURE', 'http status 503')],
    ['json-rpc error that is not a revert', () => new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32005')],
    ['response too large', () => new ChainAdapterError('RESPONSE_TOO_LARGE', 'response exceeds cap')],
    ['ChainAdapterError ABORTED', () => new ChainAdapterError('ABORTED', 'request aborted')],
    ['DOMException AbortError', abort],
    ['a ChainAdapterError message that mentions a revert but is not flagged', () => new ChainAdapterError('RPC_FAILURE', 'revert mentioned in a fixed-form message')],
    ['a plain Error', () => new Error('socket hang up')],
    ['a TypeError', () => new TypeError('fetch failed')],
    ['a thrown string', () => 'boom'],
    ['a thrown plain object', () => ({ reverted: false })],
    ['undefined', () => undefined],
  ];

  it.each(failures)('rethrows %s unchanged (same object)', async (_name, make) => {
    const thrown = make();
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the cases include non-Error throws on purpose
    const outcome: unknown = await classifyPermit(input(), reader(() => Promise.reject(thrown))).then(
      (state) => ({ state }),
      (e: unknown) => ({ e }),
    );
    expect(outcome).not.toHaveProperty('state');
    expect((outcome as { e: unknown }).e).toBe(thrown);
  });

  it('rethrows on the signed path as well, before the nonce read and the static permit call', async () => {
    const thrown = new ChainAdapterError('RPC_FAILURE', 'transport failure');
    const r = reader(() => Promise.reject(thrown));
    const outcome: unknown = await classifyPermit(await signedInput(), r).then(
      (state) => ({ state }),
      (e: unknown) => ({ e }),
    );
    expect((outcome as { e?: unknown }).e).toBe(thrown);
    expect(r.later).toBe(0);
  });

  it('rethrows a synchronous throw from the reader the same way', async () => {
    const thrown = new Error('reader exploded');
    const r = reader(() => {
      throw thrown;
    });
    const outcome: unknown = await classifyPermit(input(), r).then(
      (state) => ({ state }),
      (e: unknown) => ({ e }),
    );
    expect((outcome as { e?: unknown }).e).toBe(thrown);
  });

  it('does not let the capability, allowance or deadline gates swallow anything: they run before the read', async () => {
    const thrown = new ChainAdapterError('RPC_FAILURE', 'transport failure');
    const r = reader(() => Promise.reject(thrown));
    expect(await classifyPermit({ ...input(), permitCapable: false }, r)).toBe('unsupported_token');
    const noDomain: PermitPreflight = { token: TOKEN, permitCapable: true, owner: owner.address, spender: SPENDER, value: VALUE, now: NOW };
    expect(await classifyPermit(noDomain, r)).toBe('unsupported_token');
    expect(await classifyPermit(input(), { ...r, allowance: () => Promise.resolve(VALUE) })).toBe('already_allowed');
  });
});

describe('classifyPermit over a real createClient reader (JSON-RPC end to end)', () => {
  const URL_OK = 'https://rpc.example.test/v1';
  const call = async (answer: (id: number) => unknown): Promise<PermitPreflightReader> => {
    const client = await createClient(SEPOLIA, URL_OK, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((m, _p, id) => (m === 'eth_chainId' ? '0xaa36a7' : `RAW:${JSON.stringify({ jsonrpc: '2.0', id, ...(answer(id) as object) })}`)),
    });
    return {
      allowance: () => Promise.resolve(0n),
      nonce: () => Promise.resolve(0n),
      domainSeparator: async (token) => (await client.request('eth_call', [{ to: token, data: '0x3644e515' }, 'latest'])) as Hex,
    };
  };

  it('a node that reports a revert is unsupported_token', async () => {
    const r = await call(() => ({ error: { code: 3, message: 'execution reverted', data: '0x' } }));
    expect(await classifyPermit(input(), r)).toBe('unsupported_token');
  });

  it('a node that answers 0x (no such function, fallback contract) is unsupported_token', async () => {
    const r = await call(() => ({ result: '0x' }));
    expect(await classifyPermit(input(), r)).toBe('unsupported_token');
  });

  it('a node that answers a JSON-RPC rate limit rejects with RPC_FAILURE, not a permit state', async () => {
    const r = await call(() => ({ error: { code: -32005, message: 'limit exceeded' } }));
    const e: unknown = await classifyPermit(input(), r).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ChainAdapterError);
    expect((e as ChainAdapterError).code).toBe('RPC_FAILURE');
    expect((e as ChainAdapterError).reverted).toBe(false);
  });

  it('a transport outage rejects with RPC_FAILURE, not a permit state', async () => {
    const client = await createClient(SEPOLIA, URL_OK, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((m) => {
        if (m === 'eth_chainId') return '0xaa36a7';
        throw new Error('connection reset');
      }),
    });
    const r: PermitPreflightReader = {
      allowance: () => Promise.resolve(0n),
      nonce: () => Promise.resolve(0n),
      domainSeparator: async (token) => (await client.request('eth_call', [{ to: token, data: '0x3644e515' }, 'latest'])) as Hex,
    };
    const e: unknown = await classifyPermit(input(), r).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ChainAdapterError);
    expect((e as ChainAdapterError).code).toBe('RPC_FAILURE');
    expect((e as ChainAdapterError).reverted).toBe(false);
  });

  it('a caller abort rejects with ABORTED, not a permit state', async () => {
    const client = await createClient(SEPOLIA, URL_OK, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((m) => (m === 'eth_chainId' ? '0xaa36a7' : '0x')),
    });
    const ctl = new AbortController();
    ctl.abort();
    const r: PermitPreflightReader = {
      allowance: () => Promise.resolve(0n),
      nonce: () => Promise.resolve(0n),
      domainSeparator: async (token) => (await client.request('eth_call', [{ to: token, data: '0x3644e515' }, 'latest'], ctl.signal)) as Hex,
    };
    const e: unknown = await classifyPermit(input(), r).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ChainAdapterError);
    expect((e as ChainAdapterError).code).toBe('ABORTED');
  });
});
