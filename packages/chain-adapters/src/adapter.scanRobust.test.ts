import { deriveStealthPayment, generateKeySet, encodeMetaAddress } from '@ghostpay/core-crypto';
import { encodeAbiParameters } from 'viem/utils';
import { describe, expect, it } from 'vitest';
import { createEvmAdapter } from './adapter.js';
import { FAKE, SEPOLIA, USDC_SEPOLIA, manifestJson } from './fixtures.testutil.js';
import { validateManifest } from './deployments.js';
import { ANNOUNCEMENT_TOPIC } from './logs.js';
import { createClient, fetchTransport, type RpcTransport } from './rpc.js';
import { vi } from 'vitest';
import { fakeTransport, noSleep } from './rpc.testutil.js';
import type { Hex } from './types.js';

const deployment = validateManifest(manifestJson(), 11155111);

function announcementLog(meta: string, block: number) {
  const p = deriveStealthPayment(meta);
  const metaHex = `0x${Buffer.from(p.metadataPrefix).toString('hex')}a9059cbb${USDC_SEPOLIA.slice(2).toLowerCase()}${(9_975_000n).toString(16).padStart(64, '0')}`;
  return {
    address: FAKE.announcer,
    topics: [ANNOUNCEMENT_TOPIC, `0x${'0'.repeat(63)}1`, `0x${p.stealthAddress.slice(2).toLowerCase().padStart(64, '0')}`, `0x${FAKE.router.slice(2).toLowerCase().padStart(64, '0')}`],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [`0x${Buffer.from(p.ephemeralPublicKey).toString('hex')}`, metaHex as Hex]),
    blockNumber: `0x${block.toString(16)}`,
    blockHash: `0x${block.toString(16).padStart(64, '0')}`,
    logIndex: '0x0',
  };
}

const blockOf = (p: unknown[]) => {
  const number = BigInt(p[0] as string);
  return { number: p[0], hash: `0x${number.toString(16).padStart(64, '0')}`, parentHash: `0x${(number > 0n ? number - 1n : 0n).toString(16).padStart(64, '0')}` };
};

/** `heads[i]` answers the i-th eth_blockNumber call (the last one repeats). */
function chain(heads: readonly number[], logs: readonly { blockNumber: string }[], onLogs?: () => void, calls: string[] = []) {
  let headCalls = 0;
  return {
    calls,
    transport: fakeTransport((m, p) => {
      calls.push(m);
      if (m === 'eth_chainId') return '0xaa36a7';
      if (m === 'eth_blockNumber') return `0x${(heads[Math.min(headCalls++, heads.length - 1)] as number).toString(16)}`;
      if (m === 'eth_getBlockByNumber') return blockOf(p);
      onLogs?.();
      const f = p[0] as { fromBlock: string; toBlock: string };
      return logs.filter((l) => BigInt(l.blockNumber) >= BigInt(f.fromBlock) && BigInt(l.blockNumber) <= BigInt(f.toBlock));
    }),
  };
}

async function adapterOver(transport: RpcTransport) {
  const client = await createClient(SEPOLIA, 'https://rpc.example.test', { sleep: noSleep, transport, retries: 0 });
  return createEvmAdapter({ chain: SEPOLIA, deployment, client });
}

async function run(a: Awaited<ReturnType<typeof adapterOver>>, keys: ReturnType<typeof generateKeySet>, range: { fromBlock: bigint; toBlock?: bigint }, signal = new AbortController().signal) {
  const out = [];
  for await (const d of a.scan(range, { viewingSecret: keys.viewingSecret, spendingPublicKey: keys.spendingPublicKey }, signal)) out.push(d);
  return out;
}

describe('adapter.scan: head that moves below the requested end (F2)', () => {
  it('never reports [from..end] as scanned when a later head read is lower', async () => {
    const mine = generateKeySet();
    const logs = [announcementLog(encodeMetaAddress(mine), 80)];
    // 1st eth_blockNumber (adapter) = 100, 2nd (fetchAnnouncements) = 50.
    const lagging = chain([100, 50], logs);
    const a = await adapterOver(lagging.transport);
    await expect(run(a, mine, { fromBlock: 0n, toBlock: 100n })).rejects.toMatchObject({ code: 'RPC_FAILURE' });
  });

  it('rejects when the later head is only one block below the end (boundary)', async () => {
    const mine = generateKeySet();
    const logs = [announcementLog(encodeMetaAddress(mine), 100)];
    const a = await adapterOver(chain([100, 99], logs).transport);
    await expect(run(a, mine, { fromBlock: 0n, toBlock: 100n })).rejects.toMatchObject({ code: 'RPC_FAILURE' });
  });

  it('finds the payment at block 80 on the next scan once the head is back', async () => {
    const mine = generateKeySet();
    const logs = [announcementLog(encodeMetaAddress(mine), 80)];
    const healthy = chain([100], logs);
    const found = await run(await adapterOver(healthy.transport), mine, { fromBlock: 0n, toBlock: 100n });
    expect(found.map((d) => d.announcement.blockNumber)).toEqual([80n]);
  });

  it('a head that stays at or above the end still completes normally', async () => {
    const mine = generateKeySet();
    const logs = [announcementLog(encodeMetaAddress(mine), 80)];
    const a = await adapterOver(chain([100, 120], logs).transport);
    expect((await run(a, mine, { fromBlock: 0n, toBlock: 100n })).length).toBe(1);
  });
});

describe('adapter.scan: abort stops the network work (F3)', () => {
  it('sends no further eth_getLogs after an abort fired inside the first one', async () => {
    const mine = generateKeySet();
    const ac = new AbortController();
    const calls: string[] = [];
    const c = chain([60_000], [], () => ac.abort(), calls);
    const a = await adapterOver(c.transport);
    const out = await run(a, mine, { fromBlock: 0n }, ac.signal);
    expect(out).toEqual([]);
    expect(calls.filter((m) => m === 'eth_getLogs').length).toBe(1);
  });

  it('still stops between windows for a hand-written client without withSignal', async () => {
    const mine = generateKeySet();
    const ac = new AbortController();
    const calls: string[] = [];
    const c = chain([60_000], [], () => ac.abort(), calls);
    const real = await createClient(SEPOLIA, 'https://rpc.example.test', { sleep: noSleep, transport: c.transport, retries: 0 });
    const plain: Partial<typeof real> = { ...real };
    delete plain.withSignal;
    const a = createEvmAdapter({ chain: SEPOLIA, deployment, client: plain as typeof real });
    expect(await run(a, mine, { fromBlock: 0n }, ac.signal)).toEqual([]);
    expect(calls.filter((m) => m === 'eth_getLogs').length).toBe(1);
  });

  it('passes the signal to the transport so an in-flight request is cancelled', async () => {
    const mine = generateKeySet();
    const ac = new AbortController();
    let sawSignal = false;
    let inFlight = 0;
    const inner = chain([60_000], []).transport;
    const transport: RpcTransport = {
      send(url, body, init) {
        const method = (JSON.parse(body) as { method: string }).method;
        if (method !== 'eth_getLogs') return inner.send(url, body, init);
        sawSignal = init.signal !== undefined;
        inFlight++;
        // A hostile node that never answers: only the signal can end this request.
        return new Promise<string>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => { reject(new Error('aborted')); }, { once: true });
          setTimeout(() => { ac.abort(); }, 5);
        });
      },
    };
    const a = await adapterOver(transport);
    const started = Date.now();
    const out = await run(a, mine, { fromBlock: 0n }, ac.signal);
    expect(out).toEqual([]);
    expect(sawSignal).toBe(true);
    expect(inFlight).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('fetchTransport: abort listener hygiene (F3)', () => {
  it('leaves no abort listener behind after a completed or an aborted call', async () => {
    const ac = new AbortController();
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const realAdd = ac.signal.addEventListener.bind(ac.signal);
    const realRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((t: string, l: unknown, o: unknown) => { if (t === 'abort') added.push(l); realAdd(t, l as EventListener, o as AddEventListenerOptions); }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((t: string, l: unknown, o: unknown) => { if (t === 'abort') removed.push(l); realRemove(t, l as EventListener, o as EventListenerOptions); }) as typeof ac.signal.removeEventListener;
    const init = { timeoutMs: 60_000, maxBytes: 1024, signal: ac.signal };
    try {
      // 1) a completed call
      vi.stubGlobal('fetch', () => Promise.resolve(new Response('{"ok":1}')));
      await expect(fetchTransport.send('https://rpc.example.test', '{}', init)).resolves.toContain('ok');
      expect(added.length).toBe(1);
      expect(removed).toEqual(added);
      // 2) an aborted call
      vi.stubGlobal('fetch', (_u: unknown, i: { signal: AbortSignal }) => new Promise((_res, rej) => { i.signal.addEventListener('abort', () => { rej(new Error('aborted')); }, { once: true }); }));
      const p = fetchTransport.send('https://rpc.example.test', '{}', init);
      setTimeout(() => { ac.abort(); }, 5);
      await expect(p).rejects.toMatchObject({ code: 'ABORTED' });
      expect(added.length).toBe(2);
      expect(removed.length).toBe(2);
      expect(removed).toEqual(added);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('createClient: a retry backoff sleep is cut short by abort (F3)', () => {
  it('rejects ABORTED promptly instead of waiting out the backoff', async () => {
    const { RpcHttpError } = await import('./rpc.js');
    const calls: string[] = [];
    const transport: RpcTransport = {
      send(_u, body) {
        const req = JSON.parse(body) as { id: number; method: string };
        calls.push(req.method);
        if (req.method === 'eth_chainId') return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' }));
        return Promise.reject(new RpcHttpError(503));
      },
    };
    // A backoff sleep that never ends on its own: only the abort can end the wait.
    const client = await createClient(SEPOLIA, 'https://rpc.example.test', { transport, sleep: () => new Promise<void>(() => undefined), retries: 3 });
    const ac = new AbortController();
    const scoped = client.withSignal!(ac.signal);
    const p = scoped.blockNumber();
    setTimeout(() => { ac.abort(); }, 10);
    const started = Date.now();
    await expect(p).rejects.toMatchObject({ code: 'ABORTED' });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(calls.filter((m) => m === 'eth_blockNumber').length).toBe(1);
  }, 5000);
});

describe('createClient: the backoff leaves no abort listener behind (F3)', () => {
  it('adds and removes the same number of abort listeners across a retried request', async () => {
    const { RpcHttpError } = await import('./rpc.js');
    let blockCalls = 0;
    const transport: RpcTransport = {
      send(_u, body) {
        const req = JSON.parse(body) as { id: number; method: string };
        if (req.method === 'eth_blockNumber' && blockCalls++ === 0) return Promise.reject(new RpcHttpError(503));
        return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: req.method === 'eth_chainId' ? '0xaa36a7' : '0x10' }));
      },
    };
    const client = await createClient(SEPOLIA, 'https://rpc.example.test', { transport, sleep: () => Promise.resolve(), retries: 2 });
    const ac = new AbortController();
    let added = 0;
    let removed = 0;
    const realAdd = ac.signal.addEventListener.bind(ac.signal);
    const realRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((t: string, l: unknown, o: unknown) => { if (t === 'abort') added++; realAdd(t, l as EventListener, o as AddEventListenerOptions); }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((t: string, l: unknown, o: unknown) => { if (t === 'abort') removed++; realRemove(t, l as EventListener, o as EventListenerOptions); }) as typeof ac.signal.removeEventListener;
    expect(await client.withSignal!(ac.signal).blockNumber()).toBe(16n);
    expect(blockCalls).toBe(2);
    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
  });
});

describe('fetchTransport: the caller signal is composed with the timeout (F3)', () => {
  const init = { timeoutMs: 60_000, maxBytes: 1024 };
  it('cancels the in-flight fetch with ABORTED when the signal fires', async () => {
    let fetchSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', (_u: unknown, i: { signal: AbortSignal }) => {
      fetchSignal = i.signal;
      return new Promise((_res, rej) => { i.signal.addEventListener('abort', () => { rej(new Error('aborted')); }, { once: true }); });
    });
    try {
      const ac = new AbortController();
      const p = fetchTransport.send('https://rpc.example.test', '{}', { ...init, signal: ac.signal });
      setTimeout(() => { ac.abort(); }, 5);
      await expect(p).rejects.toMatchObject({ code: 'ABORTED' });
      expect(fetchSignal?.aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('refuses to start when the signal is already aborted', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const ac = new AbortController();
      ac.abort();
      await expect(fetchTransport.send('https://rpc.example.test', '{}', { ...init, signal: ac.signal })).rejects.toMatchObject({ code: 'ABORTED' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
