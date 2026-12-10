import { describe, expect, it, vi } from 'vitest';
import {
  createWcProvider,
  type WcConnectResult,
  type WcRelayTransport,
} from './wcprovider.js';
import {
  allowedMethods,
  CURRENT_DISCLOSURE_VERSION,
  RpcCodes,
  type RelaySettings,
} from './wcsession.js';
import { ADDR_A, ADDR_B, KEY, SIG, TOPIC } from './fixtures.testutil.js';

const ORIGIN = 'https://pay.example';
const PAIR_TOPIC = '12'.repeat(32);
const PAIRING_URI = `wc:${PAIR_TOPIC}@2?relay-protocol=irn&symKey=${KEY}`;
const TX_HASH = '0x' + 'de'.repeat(32);

const goodSettings = (over: Partial<RelaySettings> = {}): RelaySettings => ({
  optedIn: true,
  disclosureAcked: CURRENT_DISCLOSURE_VERSION,
  relayUrl: 'wss://relay.example:443/v2',
  projectId: 'a'.repeat(32),
  ...over,
});

function makeConnectResult(over: Partial<WcConnectResult> = {}): WcConnectResult {
  return {
    uri: PAIRING_URI,
    topic: TOPIC,
    expirySec: 1_003_600,
    peerUrl: 'https://wallet.example/app',
    settled: {
      eip155: {
        chains: ['eip155:1'],
        methods: [...allowedMethods],
        events: ['chainChanged', 'accountsChanged'],
        accounts: [`eip155:1:${ADDR_A}`],
      },
    },
    ...over,
  };
}

function mockTransport(
  handlers: Partial<WcRelayTransport> = {},
): {
  transport: WcRelayTransport;
  connectSpy: ReturnType<typeof vi.fn<WcRelayTransport['connect']>>;
  sendSpy: ReturnType<typeof vi.fn<WcRelayTransport['send']>>;
  disconnectSpy: ReturnType<typeof vi.fn<WcRelayTransport['disconnect']>>;
} {
  const defaultSend: WcRelayTransport['send'] = ({ request }) => {
    switch (request.method) {
      case 'eth_chainId':
        return Promise.resolve({ response: { id: request.id, result: '0x1' }, peerUrl: 'https://wallet.example/app' });
      case 'eth_accounts':
        return Promise.resolve({ response: { id: request.id, result: [ADDR_A] } });
      case 'eth_sendTransaction':
        return Promise.resolve({ response: { id: request.id, result: TX_HASH } });
      case 'eth_signTypedData_v4':
        return Promise.resolve({ response: { id: request.id, result: SIG } });
      case 'wallet_switchEthereumChain':
        return Promise.resolve({ response: { id: request.id, result: null } });
    }
  };
  const connectSpy = vi.fn<WcRelayTransport['connect']>(
    handlers.connect ?? (() => Promise.resolve(makeConnectResult())),
  );
  const sendSpy = vi.fn<WcRelayTransport['send']>(handlers.send ?? defaultSend);
  const disconnectSpy = vi.fn<WcRelayTransport['disconnect']>(
    handlers.disconnect ?? (() => Promise.resolve(undefined)),
  );
  return {
    transport: { connect: connectSpy, send: sendSpy, disconnect: disconnectSpy },
    connectSpy,
    sendSpy,
    disconnectSpy,
  };
}

describe('createWcProvider (WALLE-1..WALLE-4, T-1..T-4)', () => {
  it('T-4: blocks relay connection with ZERO transport calls before opt-in, disclosure, or valid relay config', async () => {
    const { transport, connectSpy, sendSpy } = mockTransport();
    const cases: RelaySettings[] = [
      { optedIn: false, disclosureAcked: null, relayUrl: null, projectId: null },
      goodSettings({ optedIn: false }),
      goodSettings({ disclosureAcked: null }),
      goodSettings({ relayUrl: 'ws://insecure.example' }),
      goodSettings({ projectId: 'short' }),
    ];
    for (const settings of cases) {
      const res = await createWcProvider({
        settings,
        origin: ORIGIN,
        chainId: 1,
        transport,
        nowMs: () => 1_000_000_000,
      });
      expect(res.ok).toBe(false);
    }
    expect(connectSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('T-1: rejects non-allowlisted methods with code 4200 and ZERO transport calls', async () => {
    const { transport, sendSpy } = mockTransport();
    const created = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport,
      nowMs: () => 1_000_000_000,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    for (const method of ['eth_sign', 'personal_sign', 'eth_sendRawTransaction', 'wallet_addEthereumChain']) {
      await expect(created.value.request({ method, params: [] })).rejects.toMatchObject({
        code: RpcCodes.unsupportedMethod,
      });
    }
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('T-2: end-to-end mock relay handles all 5 allowlisted methods and redacts pairing secret', async () => {
    const { transport } = mockTransport();
    const created = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport,
      nowMs: () => 1_000_000_000,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const provider = created.value;

    expect(provider.uri).toBe(PAIRING_URI);
    expect(provider.redactedUri).not.toContain(KEY);
    expect(provider.redactedUri).toContain('symKey=REDACTED');
    expect(provider.activeChain).toBe('eip155:1');

    expect(await provider.request({ method: 'eth_chainId' })).toBe('0x1');
    expect(await provider.request({ method: 'eth_accounts' })).toEqual([ADDR_A]);
    expect(
      await provider.request({
        method: 'eth_sendTransaction',
        params: [{ from: ADDR_A, to: ADDR_B, value: '0x10', chainId: '0x1' }],
      }),
    ).toBe(TX_HASH);
    expect(
      await provider.request({
        method: 'eth_signTypedData_v4',
        params: [
          ADDR_A,
          JSON.stringify({ domain: { chainId: 1 }, primaryType: 'Permit', types: { Permit: [] }, message: {} }),
        ],
      }),
    ).toBe(SIG);

    const switched: unknown[] = [];
    provider.on('chainChanged', (c) => switched.push(c));
    expect(await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] })).toBeNull();
    expect(switched).toEqual(['0x1']);
    expect(provider.pendingCount()).toBe(0);
  });

  it('T-3: chain mismatch, peer origin spoofing, and malformed responses fail closed without leaking pending slots', async () => {
    const { transport } = mockTransport({
      send: ({ request }) => {
        if (request.method === 'eth_chainId') {
          return Promise.resolve({ response: { id: request.id, result: '0x89' } });
        }
        return Promise.resolve({
          response: { id: request.id, result: [ADDR_A] },
          peerUrl: 'https://evil-wallet.example',
        });
      },
    });
    const created = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport,
      nowMs: () => 1_000_000_000,
    });
    if (!created.ok) throw new Error(created.error.message);

    await expect(created.value.request({ method: 'eth_chainId' })).rejects.toMatchObject({
      code: RpcCodes.wcUnsupportedChains,
      message: 'chain-mismatch',
    });
    await expect(created.value.request({ method: 'eth_accounts' })).rejects.toMatchObject({
      code: RpcCodes.invalidParams,
      message: 'peer origin changed',
    });
    expect(created.value.pendingCount()).toBe(0);
  });

  it('handles AbortSignal cancellation, request expiry, close() secret wiping, and listener isolation', async () => {
    let now = 1_000_000_000;
    let resolveInFlight!: (v: { response: unknown }) => void;
    let entered!: () => void;
    const inFlightEntered = new Promise<void>((r) => { entered = r; });

    const { transport, disconnectSpy } = mockTransport({
      send: ({ request }) => {
        if (request.id === 1) {
          entered();
          return new Promise((r) => { resolveInFlight = r; });
        }
        now += 600_000; // advance past request TTL
        return Promise.resolve({ response: { id: request.id, result: '0x1' } });
      },
    });
    const created = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport,
      nowMs: () => now,
      requestTtlMs: 30_000,
    });
    if (!created.ok) throw new Error(created.error.message);
    const provider = created.value;

    const ac = new AbortController();
    const p1 = provider.request({ method: 'eth_chainId', signal: ac.signal });
    await inFlightEntered;
    expect(provider.pendingCount()).toBe(1);
    ac.abort();
    await expect(p1).rejects.toMatchObject({ code: RpcCodes.userRejected });
    expect(provider.pendingCount()).toBe(0);
    // Late response after abort is cleanly ignored.
    resolveInFlight({ response: { id: 1, result: '0x1' } });
    await Promise.resolve();

    // Expired response rejected.
    await expect(provider.request({ method: 'eth_chainId' })).rejects.toMatchObject({
      code: RpcCodes.invalidParams,
      message: 'request expired',
    });

    // Throwing listener does not break other listeners or close().
    let sawDisconnect = false;
    provider.on('disconnect', () => { throw new Error('listener boom'); });
    provider.on('disconnect', () => { sawDisconnect = true; });
    await provider.close();
    await provider.close(); // idempotent
    expect(sawDisconnect).toBe(true);
    expect(provider.closed).toBe(true);
    expect(provider.uri).toBe('');
    expect(provider.redactedUri).toBe('');
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Requests after close fail closed.
    await expect(provider.request({ method: 'eth_chainId' })).rejects.toMatchObject({
      code: RpcCodes.disconnected,
    });
  });

  it('rejects bad pairing URI or invalid settled session and cleans up transport', async () => {
    const badUriMock = mockTransport({
      connect: () => Promise.resolve(makeConnectResult({ uri: 'https://evil.example' })),
    });
    const r1 = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport: badUriMock.transport,
      nowMs: () => 1_000_000_000,
    });
    expect(r1.ok).toBe(false);
    expect(badUriMock.disconnectSpy).toHaveBeenCalledWith(TOPIC);

    const wrongChainMock = mockTransport({
      connect: () =>
        Promise.resolve(
          makeConnectResult({
            settled: {
              eip155: { chains: ['eip155:137'], methods: [...allowedMethods], events: [], accounts: [`eip155:137:${ADDR_A}`] },
            },
          }),
        ),
    });
    const r2 = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport: wrongChainMock.transport,
      nowMs: () => 1_000_000_000,
    });
    expect(r2.ok).toBe(false);
    expect(wrongChainMock.disconnectSpy).toHaveBeenCalledWith(TOPIC);
  });

  it('validates factory options, connect cancellation/errors, send errors, listener bounds, sweepExpired, and concurrent out-of-order responses', async () => {
    const { transport } = mockTransport();
    expect((await createWcProvider(null as unknown as Parameters<typeof createWcProvider>[0])).ok).toBe(false);
    expect((await createWcProvider({ settings: goodSettings(), origin: 'http://evil.example', chainId: 1, transport })).ok).toBe(false);
    expect((await createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 0, transport })).ok).toBe(false);
    expect(
      (await createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 1, transport: {} as WcRelayTransport })).ok,
    ).toBe(false);
    expect((await createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 1, transport, requestTtlMs: 0 })).ok).toBe(false);
    expect(
      (await createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 1, transport, nowMs: 'bad' as unknown as () => number })).ok,
    ).toBe(false);

    // Pre-aborted connect signal.
    const preAborted = new AbortController();
    preAborted.abort();
    expect((await createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 1, transport, signal: preAborted.signal })).ok).toBe(false);

    // Abort mid-connect disconnects late connection cleanly.
    let resolveLateConn!: (v: WcConnectResult) => void;
    const lateConnMock = mockTransport({
      connect: () => new Promise<WcConnectResult>((r) => { resolveLateConn = r; }),
      disconnect: () => Promise.reject(new Error('ignore disconnect failure')),
    });
    const acConn = new AbortController();
    const pConn = createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 1, transport: lateConnMock.transport, signal: acConn.signal });
    acConn.abort();
    const rAborted = await pConn;
    expect(rAborted.ok).toBe(false);
    resolveLateConn(makeConnectResult());
    await Promise.resolve();
    expect(lateConnMock.disconnectSpy).toHaveBeenCalledWith(TOPIC);

    // Connect error & malformed connect result & bad clock on connect.
    const errConn = mockTransport({ connect: () => Promise.reject(new Error('network down')) });
    expect((await createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 1, transport: errConn.transport })).ok).toBe(false);
    const errConnWithSig = mockTransport({ connect: () => Promise.reject(new Error('network down')) });
    expect(
      (await createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 1, transport: errConnWithSig.transport, signal: new AbortController().signal })).ok,
    ).toBe(false);
    const nonObjConn = mockTransport({ connect: () => Promise.resolve(null as unknown as WcConnectResult) });
    expect((await createWcProvider({ settings: goodSettings(), origin: ORIGIN, chainId: 1, transport: nonObjConn.transport })).ok).toBe(false);
    const badClockConn = mockTransport();
    expect(
      (await createWcProvider({
        settings: goodSettings(),
        origin: ORIGIN,
        chainId: 1,
        transport: badClockConn.transport,
        nowMs: () => { throw new Error('bad clock'); },
      })).ok,
    ).toBe(false);

    // Concurrent out-of-order responses, send errors, wallet rejections, malformed envelopes, sweepExpired, close-during-flight, listener management.
    let now = 1_000_000_000;
    const resolvers = new Map<number, (v: { response: unknown }) => void>();
    const concMock = mockTransport({
      send: ({ request }) => {
        if (request.id === 4) return Promise.reject(new Error('socket reset'));
        if (request.id === 5) return Promise.resolve(null as unknown as { response: unknown });
        if (request.id === 6) return Promise.resolve({ response: { id: request.id, error: { code: 4001, message: 'User declined' } } });
        return new Promise((r) => { resolvers.set(request.id, r); });
      },
    });
    const created = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport: concMock.transport,
      nowMs: () => now,
      requestTtlMs: 60_000,
    });
    if (!created.ok) throw new Error(created.error.message);
    const prov = created.value;
    expect(prov.session.topic).toBe(TOPIC);

    // Listener registration / removal / bounds.
    const seen: unknown[] = [];
    const listener = (p: unknown) => { seen.push(p); };
    prov.on('chainChanged', listener);
    prov.removeListener('chainChanged', listener);
    prov.removeListener('unknown' as unknown as 'chainChanged', listener);
    prov.on('unknown' as unknown as 'chainChanged', listener);
    for (let i = 0; i < 40; i++) prov.on('accountsChanged', () => undefined);

    // Invalid request shape and pre-aborted request.
    await expect(prov.request(null as unknown as { method: string })).rejects.toMatchObject({ code: RpcCodes.invalidParams });
    await expect(prov.request({ method: 'eth_chainId', signal: preAborted.signal })).rejects.toMatchObject({ code: RpcCodes.userRejected });

    // Launch 3 concurrent requests and resolve them OUT OF ORDER (3, 1, 2).
    const r1 = prov.request({ method: 'eth_chainId' });
    const r2 = prov.request({ method: 'eth_accounts' });
    const r3 = prov.request({ method: 'eth_sendTransaction', params: [{ from: ADDR_A, to: ADDR_B }] });
    await Promise.resolve();
    expect(prov.pendingCount()).toBe(3);
    resolvers.get(3)?.({ response: { id: 3, result: TX_HASH } });
    resolvers.get(1)?.({ response: { id: 1, result: '0x1' } });
    resolvers.get(2)?.({ response: { id: 2, result: [ADDR_A] } });
    expect(await Promise.all([r1, r2, r3])).toEqual(['0x1', [ADDR_A], TX_HASH]);
    expect(prov.pendingCount()).toBe(0);

    // ID 4: transport send throws; ID 5: non-object envelope; ID 6: wallet rejection.
    await expect(prov.request({ method: 'eth_chainId' })).rejects.toMatchObject({ code: RpcCodes.disconnected });
    await expect(prov.request({ method: 'eth_chainId' })).rejects.toMatchObject({ code: RpcCodes.invalidParams });
    await expect(prov.request({ method: 'eth_chainId' })).rejects.toMatchObject({ code: 4001, message: 'User declined' });
    expect(prov.pendingCount()).toBe(0);

    // ID 7: sweepExpired + close while in-flight.
    const r7 = prov.request({ method: 'eth_chainId' });
    await Promise.resolve();
    expect(prov.pendingCount()).toBe(1);
    now += 120_000;
    expect(prov.sweepExpired()).toEqual([7]);
    expect(prov.pendingCount()).toBe(0);
    await prov.close();
    await expect(r7).rejects.toMatchObject({ code: RpcCodes.disconnected });
    expect(seen).toEqual([]);
  });
});
