import { ANNOUNCEMENT_TOPIC, CHAINS, createClient, withSignal } from '@ghostpay/chain-adapters';
import { describe, expect, it, vi } from 'vitest';
import { TOKEN_84532 } from '../test/announcements';
import { FAKE_ANNOUNCER } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import { UserFacingError } from './errors';
import { isScanRouteChanged, openScanClients, openSettingsScanRpc, SCAN_ROUTE_CHANGED, type ScanPlan } from './scanPrivacy';
import { TRANSFER_TOPIC } from './scanSpam';

const chain = CHAINS.find((c) => c.chainId === 84532)!;
type Ready = Extract<ScanPlan, { kind: 'ready' }>;
const ready = (over: Partial<Ready> = {}): Ready => ({ kind: 'ready', endpoint: undefined, allowLoopbackHttp: false, useSecondary: true, indexerUrl: undefined, window: { windowBlocks: 1000, jitterMs: [0, 0] }, ...over });
const noFetch = (): Promise<Response> => Promise.reject(new Error('no network in this test'));
const sleep = (): Promise<void> => Promise.resolve();

describe('openScanClients', () => {
  it('uses the Settings RPC when no endpoint is set, and makes no request while opening', async () => {
    const app = mockRpc(84532, () => { throw new Error('unexpected'); });
    const r = await openScanClients({ plan: ready(), chain, announcer: FAKE_ANNOUNCER, appRpc: () => Promise.resolve(app), fetchImpl: noFetch, sleep });
    expect(r?.base).toBe(app);
    expect(app.calls).toEqual([]);
    expect(await openScanClients({ plan: ready(), chain, announcer: FAKE_ANNOUNCER, appRpc: () => Promise.resolve(undefined), fetchImpl: noFetch, sleep })).toBeUndefined();
  });

  it('stops the Settings transport before reconnecting when token estimates are revoked during retry backoff', async () => {
    const methods: string[] = [];
    const sent = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const { id, method } = JSON.parse(init?.body as string) as { id: number; method: string };
      methods.push(method);
      return Promise.resolve(method === 'eth_chainId'
        ? new Response(JSON.stringify({ jsonrpc: '2.0', id, result: '0x14a34' }))
        : new Response(null, { status: 503 }));
    });
    try {
      let optedIn = true;
      const assertCurrent = (): void => { if (!optedIn) throw new UserFacingError(SCAN_ROUTE_CHANGED); };
      const { signal } = new AbortController();
      const appRpc = () => openSettingsScanRpc(chain, 'https://rpc.test', (c, url, options) =>
        createClient(c, url, { ...options, sleep: () => { optedIn = false; return Promise.resolve(); } }), assertCurrent, signal);
      const clients = await openScanClients({ plan: ready(), chain, announcer: FAKE_ANNOUNCER, appRpc, fetchImpl: noFetch, sleep, assertCurrent, signal });
      const scan = withSignal(clients!.scan, signal);
      const filter = { address: TOKEN_84532, topics: [TRANSFER_TOPIC], fromBlock: 1n, toBlock: 50n } as const;
      await expect(scan.getLogs(filter)).rejects.toSatisfy(isScanRouteChanged);
      await expect(scan.getLogs(filter)).rejects.toSatisfy(isScanRouteChanged);
      expect(methods).toEqual(['eth_chainId', 'eth_getLogs']);
    } finally { sent.mockRestore(); }
  });

  it('talks only to the loopback proxy endpoint and fails closed, without falling back, when it is down', async () => {
    const seen: string[] = [];
    const fetchImpl = (url: string, init: RequestInit): Promise<Response> => {
      seen.push(url);
      const body = JSON.parse(init.body as string) as { id: number };
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x14a34' }), { status: 200 }));
    };
    let appAsked = false;
    const appRpc = () => { appAsked = true; return Promise.resolve(undefined); };
    const plan = ready({ endpoint: 'http://127.0.0.1:8545/', allowLoopbackHttp: true });
    expect(await openScanClients({ plan, chain, announcer: FAKE_ANNOUNCER, appRpc, fetchImpl, sleep })).toBeDefined();
    expect(seen).toEqual(['http://127.0.0.1:8545/']);
    await expect(openScanClients({ plan, chain, announcer: FAKE_ANNOUNCER, appRpc, fetchImpl: noFetch, sleep })).rejects.toThrow(/did not fall back/);
    expect(appAsked).toBe(false);
  });

  const noFallback = (): never => { throw new Error('unexpected Settings RPC fallback'); };

  it('refuses a stale private route before contacting either provider', async () => {
    const fetchImpl = vi.fn(noFetch);
    const appRpc = vi.fn(noFallback);
    await expect(openScanClients({
      plan: ready({ endpoint: 'https://rpc.example.test/' }), chain, announcer: FAKE_ANNOUNCER,
      appRpc, fetchImpl, sleep, assertCurrent: () => { throw new UserFacingError(SCAN_ROUTE_CHANGED); },
    })).rejects.toSatisfy(isScanRouteChanged);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(appRpc).not.toHaveBeenCalled();
  });

  it('stops before the next log request when the route changes during window jitter', async () => {
    let current = true;
    const app = mockRpc(chain.chainId, (method) => {
      if (method === 'eth_blockNumber') return '0x1000';
      if (method === 'eth_getLogs') return [];
      throw new Error('unexpected RPC method');
    });
    const clients = await openScanClients({
      plan: ready({ window: { windowBlocks: 100, jitterMs: [1, 1] } }), chain, announcer: FAKE_ANNOUNCER,
      appRpc: () => Promise.resolve(app), fetchImpl: noFetch,
      sleep: () => { current = false; return Promise.resolve(); },
      assertCurrent: () => { if (!current) throw new UserFacingError(SCAN_ROUTE_CHANGED); },
    });
    await expect(clients!.scan.getLogs({
      address: FAKE_ANNOUNCER, fromBlock: 0n, toBlock: 199n,
      topics: [ANNOUNCEMENT_TOPIC, `0x${'1'.padStart(64, '0')}`],
    })).rejects.toSatisfy(isScanRouteChanged);
    expect(app.calls.filter((call) => call.method === 'eth_getLogs')).toHaveLength(1);
  });

  it('does not send a custom chain handshake when the scan is already cancelled', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const fetchImpl = vi.fn(noFetch);
    await expect(openScanClients({
      plan: ready({ endpoint: 'https://rpc.example.test/' }), chain, announcer: FAKE_ANNOUNCER,
      appRpc: noFallback, fetchImpl, sleep, signal: ctl.signal,
    })).rejects.toMatchObject({ code: 'ABORTED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('cancels the pending loopback handshake before the proxy responds', async () => {
    const ctl = new AbortController();
    let requestSignal: AbortSignal | null | undefined;
    let reply!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { reply = resolve; });
    const fetchImpl = vi.fn((_url: string, init: RequestInit) => {
      requestSignal = init.signal;
      return pending;
    });
    const open = openScanClients({
      plan: ready({ endpoint: 'http://127.0.0.1:8545/', allowLoopbackHttp: true }), chain,
      announcer: FAKE_ANNOUNCER, appRpc: noFallback, fetchImpl, sleep, signal: ctl.signal,
    });
    try {
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(requestSignal?.aborted).toBe(false);
      ctl.abort();
      expect(requestSignal?.aborted).toBe(true);
      await expect(open).rejects.toMatchObject({ code: 'ABORTED' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      reply(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x14a34' })));
      await open.catch(() => undefined);
    }
  });

  it('cancels a pending code read on the verified base even when the endpoint ignores abort', async () => {
    const methods: string[] = [];
    let inFlight: AbortSignal | null | undefined;
    let reply!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => { reply = resolve; });
    const fetchImpl = (_url: string, init: RequestInit): Promise<Response> => {
      const { method, id } = JSON.parse(init.body as string) as { method: string; id: number };
      methods.push(method);
      if (method === 'eth_chainId') return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id, result: '0x14a34' })));
      inFlight = init.signal;
      return held;
    };
    const clients = await openScanClients({
      plan: ready({ endpoint: 'https://rpc.example.test/' }), chain, announcer: FAKE_ANNOUNCER,
      appRpc: noFallback, fetchImpl, sleep, assertCurrent: () => undefined,
    });
    const ctl = new AbortController();
    const pending = clients!.base.request('eth_getCode', [FAKE_ANNOUNCER, 'latest'], ctl.signal);
    try {
      expect(inFlight?.aborted).toBe(false);
      ctl.abort();
      expect(inFlight?.aborted).toBe(true);
      await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
      expect(methods).toEqual(['eth_chainId', 'eth_getCode']);
    } finally {
      reply(new Response(null, { status: 503 }));
      await pending.catch(() => undefined);
    }
  });

  it('allows the export code check on the verified base after the opening scan is cancelled', async () => {
    const ctl = new AbortController();
    const methods: string[] = [];
    const fetchImpl = (_url: string, init: RequestInit): Promise<Response> => {
      const { method, id } = JSON.parse(init.body as string) as { method: string; id: number };
      methods.push(method);
      const result = method === 'eth_chainId' ? '0x14a34' : '0x';
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id, result })));
    };
    const clients = await openScanClients({
      plan: ready({ endpoint: 'https://rpc.example.test/' }), chain, announcer: FAKE_ANNOUNCER,
      appRpc: noFallback, fetchImpl, sleep, signal: ctl.signal,
    });
    ctl.abort();
    await expect(clients?.base.request('eth_getCode', [FAKE_ANNOUNCER, 'latest'])).resolves.toBe('0x');
    expect(methods).toEqual(['eth_chainId', 'eth_getCode']);
  });
});
