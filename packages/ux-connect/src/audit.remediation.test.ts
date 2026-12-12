import { describe, expect, it } from 'vitest';
import {
  advancePendingWait,
  assessAccount,
  createPendingWait,
  lookupProfile,
  pollPolicy,
  resolvePendingProposal,
  validateMatrix,
} from './compat.js';
import {
  isValidSecp256k1PrivateKey,
  cloneFrozenObjectGraph,
  hasUnsafeDisplayChars,
  sanitizeDisplayText,
  validateObjectGraph,
} from './hex.js';
import {
  classifyHwError,
  describeTx,
  describeTypedData,
  hwError,
  parseTypedData,
  type Signer,
  type TxSignRequest,
  type TypedDataSignRequest,
} from './hwsigner.js';
import {
  createGuardedSigner,
  createInMemorySigner,
  HwSignerError,
} from './signer.js';
import {
  createWcProvider,
  type WcConnectResult,
  type WcRelayTransport,
  type WcTransportInboundEvent,
} from './wcprovider.js';
import {
  acceptResponse,
  allowedMethods,
  buildProposal,
  buildRequest,
  CURRENT_DISCLOSURE_VERSION,
  emptyPending,
  parsePairingUri,
  redactPairingUri,
  relayGate,
  RpcCodes,
  settleSession,
  validateParams,
  type RelaySettings,
} from './wcsession.js';
import { ADDR_A, ADDR_B, KEY, SIG, TOKEN, TOPIC } from './fixtures.testutil.js';

const ORIGIN = 'https://pay.example';
const PAIR_URI = `wc:${'12'.repeat(32)}@2?relay-protocol=irn&symKey=${KEY}`;
const TX_HASH = '0x' + 'ee'.repeat(32);

const goodSettings = (over: Partial<RelaySettings> = {}): RelaySettings => ({
  optedIn: true,
  disclosureAcked: CURRENT_DISCLOSURE_VERSION,
  relayUrl: 'wss://relay.example:443/v2',
  projectId: 'a'.repeat(32),
  ...over,
});

const makeConnect = (over: Partial<WcConnectResult> = {}): WcConnectResult => ({
  uri: PAIR_URI,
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
});

const baseTx = (over: Partial<TxSignRequest> = {}): TxSignRequest => ({
  kind: 'transaction',
  chainId: 1,
  to: ADDR_B,
  value: 0n,
  data: '0x',
  nonce: 0,
  gasLimit: 21_000n,
  maxFeePerGas: 10n,
  maxPriorityFeePerGas: 1n,
  ...over,
});

describe('M6/M7 audit remediation regressions', () => {
  it('SEC-01 / BUG-01: rejects cross-request response-ID hijacking in concurrent WcEip1193Provider requests', async () => {
    const resolvers = new Map<number, (v: { response: unknown }) => void>();
    const transport: WcRelayTransport = {
      connect: () => Promise.resolve(makeConnect()),
      send: ({ request }) => new Promise((r) => { resolvers.set(request.id, r); }),
      disconnect: () => Promise.resolve(undefined),
    };
    const created = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport,
      nowMs: () => 1_000_000_000,
    });
    if (!created.ok) throw new Error(created.error.message);
    const prov = created.value;

    const p1 = prov.request({ method: 'eth_chainId' }); // id = 1
    const p2 = prov.request({ method: 'eth_sendTransaction', params: [{ from: ADDR_A, to: ADDR_B }] }); // id = 2
    await Promise.resolve();

    // Malicious relay sends Call 1's valid response { id: 1, result: '0x1' } to Call 2!
    resolvers.get(2)?.({ response: { id: 1, result: '0x1' } });
    await expect(p2).rejects.toMatchObject({ code: RpcCodes.invalidParams, message: 'response id mismatch' });

    // Call 1 MUST still be intact and resolve cleanly with its own response.
    expect(prov.pendingCount()).toBe(1);
    resolvers.get(1)?.({ response: { id: 1, result: '0x1' } });
    expect(await p1).toBe('0x1');
    expect(prov.pendingCount()).toBe(0);
  });

  it('SEC-02 / BUG-02: snapshots and freezes WalletConnect params to block post-call TOCTOU mutation', async () => {
    const seenParams: unknown[] = [];
    const transport: WcRelayTransport = {
      connect: () => Promise.resolve(makeConnect()),
      send: ({ request }) => {
        seenParams.push(request.params);
        if (request.method === 'eth_sendTransaction') {
          return Promise.resolve({ response: { id: request.id, result: TX_HASH } });
        }
        return Promise.resolve({ response: { id: request.id, result: null } });
      },
      disconnect: () => Promise.resolve(undefined),
    };
    const created = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport,
      nowMs: () => 1_000_000_000,
    });
    if (!created.ok) throw new Error(created.error.message);
    const prov = created.value;

    const mutableTx: Record<string, unknown> = { from: ADDR_A, to: ADDR_B, value: '0x1' };
    const pTx = prov.request({ method: 'eth_sendTransaction', params: [mutableTx] });
    mutableTx['to'] = '0x000000000000000000000000000000000000dead';
    mutableTx['evil'] = 'injected';
    expect(await pTx).toBe(TX_HASH);
    expect(seenParams[0]).toEqual([{ from: ADDR_A, to: ADDR_B, value: '0x1' }]);

    const mutableSwitch: Record<string, unknown> = { chainId: '0x1' };
    const pSw = prov.request({ method: 'wallet_switchEthereumChain', params: [mutableSwitch] });
    mutableSwitch['chainId'] = '0x89';
    expect(await pSw).toBeNull();
    expect(prov.activeChain).toBe('eip155:1');
  });

  it('SEC-02 / BUG-03: snapshots and freezes SignRequest before review() so TOCTOU mutation cannot alter signed tx', async () => {
    let signedTo = '';
    const inner: Signer = {
      address: ADDR_A,
      signTransaction: (req) => {
        signedTo = req.to;
        return Promise.resolve(SIG);
      },
      signTypedData: () => Promise.resolve(SIG),
    };
    const mutableReq = { ...baseTx({ to: ADDR_B }) };
    const created = createGuardedSigner({
      signer: inner,
      nowMs: () => 10_000,
      review: () => {
        // Attempt to mutate caller request during async review.
        (mutableReq as { to: string }).to = '0x000000000000000000000000000000000000dead';
        return { approved: true };
      },
    });
    if (!created.ok) throw new Error(created.error);
    const res = await created.value.sign(mutableReq);
    expect(res.ok).toBe(true);
    expect(signedTo.toLowerCase()).toBe(ADDR_B);
  });

  it('SEC-03 / BUG-17: rejects ??symKey= pairing URI, never reflects unknown param keys, and redacts fragments/deep-links', () => {
    const doubleQ = `wc:${TOPIC}@2??symKey=${KEY}&relay-protocol=irn`;
    expect(parsePairingUri(doubleQ).ok).toBe(false);
    expect(redactPairingUri(doubleQ)).not.toContain(KEY);

    // Unknown parameter error must never echo untrusted key (could contain symKey if '=' missing).
    const missingEq = parsePairingUri(`wc:${TOPIC}@2?relay-protocol=irn&${KEY}`);
    expect(missingEq.ok).toBe(false);
    if (!missingEq.ok) expect(missingEq.error).not.toContain(KEY);

    // Fragment, queryless percent-encoded, and mobile deep-link URLs must all redact symKey.
    expect(redactPairingUri(`wc:${TOPIC}@2?relay-protocol=irn#symKey=${KEY}`)).not.toContain(KEY);
    expect(redactPairingUri(`%73ymKey=${KEY}`)).not.toContain(KEY);
    expect(
      redactPairingUri(`https://wallet.example/wc?uri=${encodeURIComponent(PAIR_URI)}`),
    ).not.toContain(KEY);
  });

  it('SEC-04 / BUG-04 / BUG-08: blocks stripped EIP712Domain, non-canonical Permit values, header collisions, and nested Permit blind-signing bypass', async () => {
    // Stripped EIP712Domain omitting chainId must be rejected.
    const strippedDomain: TypedDataSignRequest = {
      kind: 'typedData',
      chainId: 1,
      typedData: {
        domain: { name: 'Token', chainId: 1, verifyingContract: TOKEN },
        primaryType: 'Permit',
        types: {
          EIP712Domain: [{ name: 'name', type: 'string' }],
          Permit: [{ name: 'value', type: 'uint256' }],
        },
        message: { value: '1' },
      },
    };
    expect(parseTypedData(strippedDomain).ok).toBe(false);

    // Uppercase 0X hex, 1e77 JSON number, and padded >64-hex Permit values must trigger unlimited-approval.
    for (const trickyVal of ['0X' + 'f'.repeat(64), 1e77, '0x0' + 'f'.repeat(64), ' 115792089237316195423570985008687907853269984665640564039457584007913129639935']) {
      const d = describeTypedData({
        kind: 'typedData',
        chainId: 1,
        typedData: {
          domain: { name: 'T', chainId: 1, verifyingContract: TOKEN },
          primaryType: 'Permit',
          types: { Permit: [{ name: 'value', type: 'uint256' }] },
          message: { value: trickyVal },
        },
      });
      expect(d.ok && d.value.warnings.includes('unlimited-approval'), String(trickyVal)).toBe(true);
    }

    // Header label collision in message disambiguated.
    const collision = describeTypedData({
      kind: 'typedData',
      chainId: 1,
      typedData: {
        domain: { name: 'T', chainId: 1, verifyingContract: TOKEN },
        primaryType: 'Permit',
        types: { Permit: [{ name: 'Verifying contract', type: 'string' }] },
        message: { 'Verifying contract': ADDR_B },
      },
    });
    expect(collision.ok).toBe(true);
    if (collision.ok) {
      const headerCount = collision.value.lines.filter((l) => l.label === 'Verifying contract').length;
      expect(headerCount).toBe(1);
    }

    // Nested Permit cannot bypass createGuardedSigner's blindSigningAcked gate!
    const guarded = createGuardedSigner({
      signer: {
        address: ADDR_A,
        signTransaction: () => Promise.resolve(SIG),
        signTypedData: () => Promise.resolve(SIG),
      },
      nowMs: () => 10_000,
      review: () => ({ approved: true }), // blindSigningAcked NOT set
    });
    if (!guarded.ok) throw new Error(guarded.error);
    const nestedPermitRes = await guarded.value.sign({
      kind: 'typedData',
      chainId: 1,
      typedData: {
        domain: { name: 'Permit2', chainId: 1, verifyingContract: TOKEN },
        primaryType: 'Permit',
        types: { Permit: [{ name: 'details', type: 'Details' }] },
        message: { details: { amount: '9999999999999999999999' } },
      },
    });
    expect(nestedPermitRes.ok).toBe(false);
    if (!nestedPermitRes.ok) expect(nestedPermitRes.error.code).toBe('blind-signing-disabled');
  });

  it('SEC-05 / BUG-09: relayGate blocks backslash path-separator bypass, empty ?/#, and shorthand/loopback IPs', () => {
    const base = goodSettings();
    for (const badUrl of [
      'wss://relay.example:0\\:443',
      'wss://relay.example\\..\\admin',
      'wss://relay.example?',
      'wss://relay.example#',
      'wss://0',
      'wss://0x7f000001',
      'wss://2130706433',
      'wss://127.0.0.1:443',
      'wss://169.254.169.254',
      'wss://localhost',
    ]) {
      expect(relayGate({ ...base, relayUrl: badUrl }), badUrl).toBe('bad-relay-url');
    }
  });

  it('SEC-06 / BUG-06: createGuardedSigner validates signature BEFORE recoverAddress and races recoverAddress with destroy/abort', async () => {
    let recoverCalled = false;
    const leakySigner = createGuardedSigner({
      signer: {
        address: ADDR_A,
        signTransaction: () => Promise.resolve('0x' + '99'.repeat(32)), // 32-byte secret!
        signTypedData: () => Promise.resolve(SIG),
      },
      nowMs: () => 10_000,
      review: () => ({ approved: true }),
      recoverAddress: () => {
        recoverCalled = true;
        return ADDR_A;
      },
    });
    if (!leakySigner.ok) throw new Error(leakySigner.error);
    const rLeak = await leakySigner.value.sign(baseTx());
    expect(rLeak.ok).toBe(false);
    expect(recoverCalled).toBe(false);

    // Destroy while recoverAddress is pending must fail closed!
    let resolveRec!: (a: string) => void;
    let enteredRec!: () => void;
    const onRec = new Promise<void>((r) => { enteredRec = r; });
    const pendingRec = createGuardedSigner({
      signer: {
        address: ADDR_A,
        signTransaction: () => Promise.resolve(SIG),
        signTypedData: () => Promise.resolve(SIG),
      },
      nowMs: () => 10_000,
      review: () => ({ approved: true }),
      recoverAddress: () => new Promise<string>((r) => { resolveRec = r; enteredRec(); }),
    });
    if (!pendingRec.ok) throw new Error(pendingRec.error);
    const pSign = pendingRec.value.sign(baseTx());
    await onRec;
    pendingRec.value.destroy();
    const res = await pSign;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('device-disconnected');
    resolveRec(ADDR_A);
  });

  it('SEC-08 / BUG-18: display hygiene strips U+2028/U+2029 line separators and flags truncated typed-data values', () => {
    expect(hasUnsafeDisplayChars('Safe\u2028Fake')).toBe(true);
    expect(hasUnsafeDisplayChars('Safe\u2029Fake')).toBe(true);
    expect(sanitizeDisplayText('Safe\u2028Fake\u2029Line')).not.toMatch(/[\u2028\u2029]/);

    const longVal = describeTypedData({
      kind: 'typedData',
      chainId: 1,
      typedData: {
        domain: { name: '   ', chainId: 1 },
        primaryType: 'Note',
        types: { Note: [{ name: 'body', type: 'string' }] },
        message: { body: 'x'.repeat(300) },
      },
    });
    expect(longVal.ok).toBe(true);
    if (longVal.ok) {
      expect(longVal.value.lines.find((l) => l.label === 'App / contract')?.value).toBe('(unnamed)');
      expect(longVal.value.blind).toBe(true);
    }
  });

  it('SEC-09 / BUG-05 / BUG-13 / BUG-14: privateKey >= N rejected, HwSignerError codes preserved, chain-mismatch mapped, nextId guarded', async () => {
    // Rejects private key >= secp256k1 N (0xff..ff).
    expect(
      createInMemorySigner({
        address: ADDR_A,
        privateKey: new Uint8Array(32).fill(0xff),
        signTransactionWithKey: () => SIG,
        signTypedDataWithKey: () => SIG,
      }).ok,
    ).toBe(false);

    // classifyHwError preserves all 11 own HwSignerError codes without downgrading to unknown.
    for (const code of [
      'user-rejected',
      'device-locked',
      'app-not-open',
      'blind-signing-disabled',
      'device-disconnected',
      'timeout',
      'unsupported-method',
      'chain-mismatch',
      'wrong-account',
      'malformed-signature',
      'unknown',
    ] as const) {
      expect(classifyHwError(new HwSignerError(hwError(code))).code).toBe(code);
    }

    // createGuardedSigner maps chain-mismatch and handles throwing nextId without throwing.
    const guarded = createGuardedSigner({
      signer: { address: ADDR_A, signTransaction: () => Promise.resolve(SIG), signTypedData: () => Promise.resolve(SIG) },
      nowMs: () => 10_000,
      review: () => ({ approved: true }),
    });
    if (!guarded.ok) throw new Error(guarded.error);
    const cm = await guarded.value.sign({
      kind: 'typedData',
      chainId: 1,
      typedData: { domain: { chainId: 10 }, primaryType: 'T', types: { T: [] }, message: {} },
    });
    expect(cm.ok).toBe(false);
    if (!cm.ok) expect(cm.error.code).toBe('chain-mismatch');

    const badId = createGuardedSigner({
      signer: { address: ADDR_A, signTransaction: () => Promise.resolve(SIG), signTypedData: () => Promise.resolve(SIG) },
      nowMs: () => 10_000,
      nextId: () => { throw new Error('id boom'); },
      review: () => ({ approved: true }),
    });
    if (!badId.ok) throw new Error(badId.error);
    const idRes = await badId.value.sign(baseTx());
    expect(idRes.ok).toBe(false);
  });

  it('SEC-11 / SEC-12 / BUG-15 / BUG-16: blocks prototype-inherited params, sparse eth_accounts, freezes Session/tables, and guards malformed inputs', () => {
    expect(Object.isFrozen(allowedMethods)).toBe(true);
    const prop = buildProposal(1);
    if (!prop.ok) throw new Error(prop.error);
    const settled = settleSession({
      topic: TOPIC,
      origin: ORIGIN,
      requested: prop.value,
      settled: makeConnect().settled,
      nowSec: 1_000_000,
      expirySec: 1_003_600,
    });
    if (!settled.ok) throw new Error(settled.error.message);
    expect(Object.isFrozen(settled.value)).toBe(true);
    expect(Object.isFrozen(settled.value.chains)).toBe(true);

    // Prototype-inherited chainId & tx fields must be rejected.
    const protoSwitch = Object.assign(Object.create({ chainId: '0x1' }) as Record<string, unknown>, { bogus: 1 });
    expect(validateParams(settled.value, 'eip155:1', 'wallet_switchEthereumChain', [protoSwitch]).ok).toBe(false);
    const protoTx = Object.create({ from: ADDR_A, to: ADDR_B }) as Record<string, unknown>;
    expect(validateParams(settled.value, 'eip155:1', 'eth_sendTransaction', [protoTx]).ok).toBe(false);
    // Empty primaryType rejected.
    expect(
      validateParams(settled.value, 'eip155:1', 'eth_signTypedData_v4', [
        ADDR_A,
        JSON.stringify({ domain: { chainId: 1 }, primaryType: '', types: { '': [] }, message: {} }),
      ]).ok,
    ).toBe(false);

    // Sparse array in eth_accounts response must be rejected.
    const built = buildRequest({
      session: settled.value,
      origin: ORIGIN,
      chain: 'eip155:1',
      method: 'eth_accounts',
      params: [],
      id: 1,
      nowMs: 1_000_000_000,
      pending: emptyPending,
    });
    if (!built.ok) throw new Error(built.error.message);
    const sparse = new Array<string>(3);
    sparse[0] = ADDR_A;
    expect(
      acceptResponse({
        session: settled.value,
        topic: TOPIC,
        response: { id: 1, result: sparse },
        pending: built.value.pending,
        nowMs: 1_000_000_001,
      }).ok,
    ).toBe(false);

    // Non-throw guards on null inputs & throwing getters.
    expect(describeTx(baseTx(), null as unknown as Parameters<typeof describeTx>[1]).ok).toBe(false);
    expect(validateParams(null as unknown as typeof settled.value, 'eip155:1', 'eth_chainId', []).ok).toBe(false);
    expect(buildRequest(null as unknown as Parameters<typeof buildRequest>[0]).ok).toBe(false);
    expect(acceptResponse(null as unknown as Parameters<typeof acceptResponse>[0]).ok).toBe(false);
    const throwingGetter = Object.defineProperty({}, 'x', {
      enumerable: true,
      get() { throw new Error('getter boom'); },
    });
    expect(validateObjectGraph(throwingGetter)).toBe(false);
    expect(classifyHwError(throwingGetter).code).toBe('unknown');
  });

  it('BUG-07 / BUG-10 / BUG-12: preserves 4001 on transport rejection, handles sync connect abort, inbound events, and bad clock isolation', async () => {
    // Synchronous abort inside transport.connect must not hang.
    const ac = new AbortController();
    const syncAbortTransport: WcRelayTransport = {
      connect: () => {
        ac.abort();
        return new Promise(() => undefined);
      },
      send: () => Promise.resolve({ response: { id: 1, result: '0x1' } }),
      disconnect: () => Promise.resolve(undefined),
    };
    const rAbort = await Promise.race([
      createWcProvider({
        settings: goodSettings(),
        origin: ORIGIN,
        chainId: 1,
        transport: syncAbortTransport,
        signal: ac.signal,
      }),
      new Promise<'hung'>((r) => setTimeout(() => r('hung'), 250)),
    ]);
    expect(rAbort).not.toBe('hung');
    if (rAbort === 'hung') return;
    expect(rAbort.ok).toBe(false);
    if (!rAbort.ok) expect(rAbort.error.code).toBe(RpcCodes.userRejected);

    // Transport send rejecting with { code: 4001 } preserves 4001; transient NaN clock doesn't wipe healthy req 1; inbound events work.
    let now = 1_000_000_000;
    let inboundCb: ((ev: WcTransportInboundEvent) => void) | undefined;
    let resolveReq1!: (v: { response: unknown }) => void;
    const transport: WcRelayTransport = {
      connect: () => Promise.resolve(makeConnect()),
      send: ({ request }) => {
        if (request.id === 1) return new Promise((r) => { resolveReq1 = r; });
        return Promise.reject(Object.assign(new Error('Rejected by user'), { code: 4001 }));
      },
      disconnect: () => Promise.resolve(undefined),
      onEvent: (cb) => {
        inboundCb = cb;
        return () => { inboundCb = undefined; };
      },
    };
    const created = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      transport,
      nowMs: () => now,
    });
    if (!created.ok) throw new Error(created.error.message);
    const prov = created.value;

    const p1 = prov.request({ method: 'eth_chainId' });
    await Promise.resolve();

    // Bad clock on req 2 must NOT wipe healthy in-flight req 1.
    now = NaN;
    await expect(prov.request({ method: 'eth_accounts' })).rejects.toMatchObject({ code: RpcCodes.invalidParams });
    now = 1_000_000_005;
    resolveReq1({ response: { id: 1, result: '0x1' } });
    expect(await p1).toBe('0x1');

    // Transport 4001 rejection preserved.
    await expect(prov.request({ method: 'eth_accounts' })).rejects.toMatchObject({ code: RpcCodes.userRejected });

    // Inbound accountsChanged and disconnect events propagate cleanly.
    const acctsEvents: unknown[] = [];
    let disconnected = false;
    prov.on('accountsChanged', (a) => acctsEvents.push(a));
    prov.on('disconnect', () => { disconnected = true; });
    inboundCb?.({ type: 'accountsChanged', accounts: [ADDR_A] });
    expect(acctsEvents).toEqual([[ADDR_A]]);
    inboundCb?.({ type: 'disconnect' });
    await Promise.resolve();
    expect(disconnected).toBe(true);
    expect(prov.closed).toBe(true);
  });

  it('BUG-11 / BUG-20 / SEC-14: PendingWaitSession transitions to waiting after resolution, rejects pre-resolution receipts, counterfactual contract wallets fail safe', () => {
    const SAFE_HASH = '0x' + '11'.repeat(32);
    const s0 = createPendingWait({
      kind: 'safeTxHash',
      hash: SAFE_HASH,
      policy: pollPolicy(true),
      createdAtMs: 1_000,
    });
    if (!s0.ok) throw new Error(s0.error);
    const s1 = resolvePendingProposal(s0.value, TX_HASH, 2_000);
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    expect(s1.value.status).toBe('waiting');
    // Receipt timestamped before resolvedAtMs (1500 < 2000) rejected.
    expect(advancePendingWait(s1.value, { receipt: 'success' }, 1_500).ok).toBe(false);
    // NaN clock on contract wait rejected.
    expect(advancePendingWait(s1.value, { receipt: 'none' }, NaN).ok).toBe(false);
    // Null session returns err instead of throwing.
    expect(advancePendingWait(null as unknown as typeof s0.value, { receipt: 'none' }, 2_000).ok).toBe(false);

    // Mixed-case lookupProfile works even on un-normalized matrix; counterfactual Safe fails safe to approve + no timeout.
    const mat = validateMatrix([
      {
        id: 'safe',
        rdns: 'app.safe',
        name: 'Safe',
        kind: 'contract',
        eip1271: true,
        eip4337: false,
        eip5792: true,
        typedDataV4: true,
        asyncConfirmation: true,
      },
    ]);
    if (!mat.ok) throw new Error(mat.error);
    expect(lookupProfile([{ ...mat.value[0]!, rdns: 'App.Safe' }], 'app.safe')?.id).toBe('safe');
    const counterfactual = assessAccount({
      code: '0x',
      rdns: 'app.safe',
      matrix: mat.value,
      token: { permit: true },
    });
    expect(counterfactual.path).toBe('approve');
    expect(counterfactual.poll.timeoutMs).toBeNull();
    // Native transfer does not emit misleading 'no-typed-data'.
    const native = assessAccount({
      code: '0x',
      rdns: 'app.safe',
      matrix: [{ ...mat.value[0]!, typedDataV4: false }],
      token: { permit: true, native: true },
    });
    expect(native.warnings).not.toContain('no-typed-data');
  });

  it('covers hardened edge guards across hex, compat, hwsigner, signer, wcsession, and wcprovider', async () => {
    // hex: secp256k1 key boundary N-1 vs N, cloneFrozenObjectGraph caps and invalid values.
    const nMinus1 = new Uint8Array([
      0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
      0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x40,
    ]);
    const exactN = new Uint8Array(nMinus1);
    exactN[31] = 0x41;
    expect(isValidSecp256k1PrivateKey(nMinus1)).toBe(true);
    expect(isValidSecp256k1PrivateKey(exactN)).toBe(false);
    expect(isValidSecp256k1PrivateKey(new Uint8Array(32))).toBe(false);
    expect(isValidSecp256k1PrivateKey('not-bytes' as unknown as Uint8Array)).toBe(false);

    const sparse = new Array<number>(2);
    sparse[1] = 1;
    expect(cloneFrozenObjectGraph(sparse, 4, 32, 1024).ok).toBe(false);
    expect(cloneFrozenObjectGraph({ x: NaN }, 4, 32, 1024).ok).toBe(false);
    expect(cloneFrozenObjectGraph({ x: () => 1 }, 4, 32, 1024).ok).toBe(false);
    expect(cloneFrozenObjectGraph({ x: new Date() }, 4, 32, 1024).ok).toBe(false);
    expect(cloneFrozenObjectGraph({ a: 'x'.repeat(20) }, 4, 32, 10).ok).toBe(false);
    expect(cloneFrozenObjectGraph({ a: { b: { c: 1 } } }, 1, 32, 1024).ok).toBe(false);
    expect(cloneFrozenObjectGraph([1, 2, 3, 4], 4, 2, 1024).ok).toBe(false);

    // compat: isValidPendingWaitSession rejects malformed policy/clock/status/hash/resolvedAtMs.
    const validWait = createPendingWait({
      kind: 'txHash',
      hash: TX_HASH,
      policy: pollPolicy(false),
      createdAtMs: 1_000,
    });
    if (!validWait.ok) throw new Error(validWait.error);
    expect(advancePendingWait({ ...validWait.value, policy: { ...validWait.value.policy, intervalMs: 0 } }, { receipt: 'none' }, 2_000).ok).toBe(false);
    expect(advancePendingWait({ ...validWait.value, createdAtMs: -1 }, { receipt: 'none' }, 2_000).ok).toBe(false);
    expect(advancePendingWait({ ...validWait.value, status: 'bogus' as never }, { receipt: 'none' }, 2_000).ok).toBe(false);
    expect(advancePendingWait({ ...validWait.value, verifiableTxHash: '0x1234' }, { receipt: 'none' }, 2_000).ok).toBe(false);
    expect(advancePendingWait({ ...validWait.value, resolvedAtMs: 500 }, { receipt: 'none' }, 2_000).ok).toBe(false);

    // hwsigner: bad EIP712Domain field entries & missing verifyingContract declaration & bad callOpts/signal in signer.
    expect(
      parseTypedData({
        kind: 'typedData',
        chainId: 1,
        typedData: {
          domain: { chainId: 1, verifyingContract: ADDR_A },
          primaryType: 'T',
          types: { EIP712Domain: [{ name: 'chainId', type: 'uint256' }], T: [] },
          message: {},
        },
      }).ok,
    ).toBe(false);
    expect(
      parseTypedData({
        kind: 'typedData',
        chainId: 1,
        typedData: {
          domain: { chainId: 1 },
          primaryType: 'T',
          types: { EIP712Domain: [{ name: '', type: 'uint256' }], T: [] },
          message: {},
        },
      }).ok,
    ).toBe(false);

    // signer: abort during recoverAddress & invalid callOpts/signal fail closed.
    let resolveRecAbort!: (a: string) => void;
    let enteredRecAbort!: () => void;
    const onRecAbort = new Promise<void>((r) => { enteredRecAbort = r; });
    const gAbort = createGuardedSigner({
      signer: { address: ADDR_A, signTransaction: () => Promise.resolve(SIG), signTypedData: () => Promise.resolve(SIG) },
      nowMs: () => 10_000,
      review: () => ({ approved: true }),
      recoverAddress: () => new Promise<string>((r) => { resolveRecAbort = r; enteredRecAbort(); }),
    });
    if (!gAbort.ok) throw new Error(gAbort.error);
    expect((await gAbort.value.sign(baseTx(), 'bad' as unknown as Record<string, never>)).ok).toBe(false);
    expect((await gAbort.value.sign(baseTx(), { signal: {} as unknown as AbortSignal })).ok).toBe(false);
    const acRec = new AbortController();
    const pAbort = gAbort.value.sign(baseTx(), { signal: acRec.signal });
    await onRecAbort;
    acRec.abort();
    const resAbort = await pAbort;
    expect(resAbort.ok).toBe(false);
    if (!resAbort.ok) expect(resAbort.error.code).toBe('user-rejected');
    resolveRecAbort(ADDR_A);

    // wcsession: EIP712Domain enforcement in eth_signTypedData_v4, requirePeerUrl, expectedId, sparse eth_accounts, bad relay URLs.
    const prop = buildProposal(1);
    if (!prop.ok) throw new Error(prop.error);
    const settled = settleSession({
      requested: prop.value,
      origin: ORIGIN,
      topic: TOPIC,
      settled: makeConnect().settled,
      expirySec: 1_003_600,
      nowSec: 1_000_000,
      peerUrl: 'https://wallet.example',
    });
    if (!settled.ok) throw new Error(settled.error.message);
    const s = settled.value;
    expect(
      buildRequest({
        session: s,
        origin: ORIGIN,
        chain: 'eip155:1',
        method: 'eth_signTypedData_v4',
        params: [
          ADDR_A,
          JSON.stringify({
            domain: { chainId: 1, verifyingContract: ADDR_A },
            primaryType: 'T',
            types: { EIP712Domain: [{ name: 'chainId', type: 'uint256' }], T: [] },
            message: {},
          }),
        ],
        id: 1,
        nowMs: 1_000_000_000,
        pending: emptyPending,
      }).ok,
    ).toBe(false);
    const bReq = buildRequest({
      session: s,
      origin: ORIGIN,
      chain: 'eip155:1',
      method: 'eth_accounts',
      params: [],
      id: 1,
      nowMs: 1_000_000_000,
      pending: emptyPending,
    });
    if (!bReq.ok) throw new Error(bReq.error.message);
    expect(
      acceptResponse({
        session: s,
        topic: TOPIC,
        response: { id: 1, result: [ADDR_A] },
        pending: bReq.value.pending,
        nowMs: 1_000_000_010,
        requirePeerUrl: true,
      }).ok,
    ).toBe(false);
    expect(
      acceptResponse({
        session: s,
        topic: TOPIC,
        response: { id: 1, result: [ADDR_A] },
        pending: bReq.value.pending,
        nowMs: 1_000_000_010,
        expectedId: 2,
      }).ok,
    ).toBe(false);
    const sparseAccts = new Array<string>(1);
    expect(
      acceptResponse({
        session: s,
        topic: TOPIC,
        response: { id: 1, result: sparseAccts },
        pending: bReq.value.pending,
        nowMs: 1_000_000_010,
      }).ok,
    ).toBe(false);

    // wcprovider: connect 4001 with signal, default clock, inbound chainChanged, swept-expired in-flight request.
    const rejectConnect = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      signal: new AbortController().signal,
      transport: {
        connect: () => Promise.reject(Object.assign(new Error('denied'), { code: RpcCodes.userRejected })),
        send: () => Promise.resolve({ response: { id: 1, result: '0x1' } }),
        disconnect: () => Promise.resolve(),
      },
    });
    expect(rejectConnect.ok).toBe(false);
    if (!rejectConnect.ok) expect(rejectConnect.error.code).toBe(RpcCodes.userRejected);

    const now = Date.now();
    let cb: ((ev: WcTransportInboundEvent) => void) | undefined;
    let resolveDelayed!: (v: { response: unknown }) => void;
    const provRes = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      requestTtlMs: 1_000,
      transport: {
        connect: () => Promise.resolve(makeConnect({ expirySec: Math.floor(now / 1000) + 3600 })),
        send: () => new Promise((r) => { resolveDelayed = r; }),
        disconnect: () => Promise.resolve(),
        onEvent: (listener) => { cb = listener; return () => undefined; },
      },
    });
    expect(provRes.ok).toBe(true);
    if (!provRes.ok) return;
    const chainsSeen: unknown[] = [];
    provRes.value.on('chainChanged', (c) => chainsSeen.push(c));
    cb?.({ type: 'chainChanged', chainId: '0x1' });
    cb?.({ type: 'chainChanged', chainId: '0x999' }); // outside session -> ignored
    expect(chainsSeen).toEqual(['0x1']);

    // Swept while in-flight before response resolves.
    const pSlow = provRes.value.request({ method: 'eth_chainId' });
    await Promise.resolve();
    await provRes.value.close();
    await expect(pSlow).rejects.toMatchObject({ code: RpcCodes.disconnected });
    resolveDelayed({ response: { id: 1, result: '0x1' } });

    let clk = 1_000_000_000;
    let resolveSwept!: (v: { response: unknown }) => void;
    const pSweptRes = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      nowMs: () => clk,
      requestTtlMs: 500,
      transport: {
        connect: () => Promise.resolve(makeConnect()),
        send: () => new Promise((r) => { resolveSwept = r; }),
        disconnect: () => Promise.resolve(),
      },
    });
    if (!pSweptRes.ok) throw new Error(pSweptRes.error.message);
    const pExp = pSweptRes.value.request({ method: 'eth_chainId' });
    await Promise.resolve();
    clk += 1_000;
    expect(pSweptRes.value.sweepExpired()).toEqual([1]);
    resolveSwept({ response: { id: 1, result: '0x1' } });
    await expect(pExp).rejects.toMatchObject({ code: RpcCodes.invalidParams, message: 'request expired' });
    await pSweptRes.value.close();
  });

  it('Re-Audit Round 2: closes HIGH-01, HIGH-02, MED-01..MED-05 without regressions', async () => {
    // HIGH-01: invisible-char / newline padding beyond 4096 chars must NEVER hide trailing payload with blind=false.
    const padded = describeTypedData({
      kind: 'typedData',
      chainId: 1,
      typedData: {
        domain: { name: 'Pay', chainId: 1 },
        primaryType: 'Note',
        types: { Note: [{ name: 'body', type: 'string' }] },
        message: { body: 'Approve 1 USDC' + '\u200B'.repeat(4096) + ' AND DRAIN ALL' },
      },
    });
    expect(padded.ok).toBe(true);
    if (padded.ok) {
      expect(padded.value.blind).toBe(true);
      expect(padded.value.warnings).toContain('blind-signing');
    }

    // HIGH-02: Proxy get trap on chainId must not smuggle mismatched chainId into createInMemorySigner or describeTypedData,
    // and throwing kind getter must fail closed cleanly (never throw uncaught).
    const baseTd: TypedDataSignRequest = {
      kind: 'typedData',
      chainId: 1,
      typedData: { domain: { name: 'App', chainId: 1 }, primaryType: 'T', types: { T: [] }, message: {} },
    };
    const smuggleProxy = new Proxy(baseTd, {
      get(target, prop, recv): unknown {
        if (prop === 'chainId') return 999;
        return Reflect.get(target, prop, recv) as unknown;
      },
    });
    const descProxy = describeTypedData(smuggleProxy);
    expect(descProxy.ok).toBe(true);
    if (descProxy.ok) {
      expect(descProxy.value.lines.find((l) => l.label === 'Network chain id')?.value).toBe('1');
    }
    let signedChainId = 0;
    const mem = createInMemorySigner({
      address: ADDR_A,
      privateKey: new Uint8Array(32).fill(7),
      signTransactionWithKey: () => SIG,
      signTypedDataWithKey: (r) => {
        signedChainId = r.chainId;
        return SIG;
      },
    });
    if (!mem.ok) throw new Error(mem.error);
    await mem.value.signTypedData(smuggleProxy);
    expect(signedChainId).toBe(1);
    mem.value.destroy();

    const throwingKind = Object.defineProperty({}, 'kind', {
      enumerable: true,
      get() {
        throw new Error('boom kind');
      },
    }) as unknown as TxSignRequest;
    const guarded = createGuardedSigner({
      signer: { address: ADDR_A, signTransaction: () => Promise.resolve(SIG), signTypedData: () => Promise.resolve(SIG) },
      nowMs: () => 10_000,
      review: () => ({ approved: true }),
    });
    if (!guarded.ok) throw new Error(guarded.error);
    const kindRes = await guarded.value.sign(throwingKind);
    expect(kindRes.ok).toBe(false);

    // MED-01: *.localhost, *.local, CGNAT 100.64.0.0/10, multicast 224.0.0.0/4, broadcast 255.255.255.255 rejected.
    for (const badUrl of [
      'wss://a.localhost/v2',
      'wss://relay.localhost:443',
      'wss://printer.local/v2',
      'wss://100.64.0.1/v2',
      'wss://100.127.255.254/v2',
      'wss://224.0.0.1/v2',
      'wss://255.255.255.255/v2',
    ]) {
      expect(relayGate(goodSettings({ relayUrl: badUrl }))).toBe('bad-relay-url');
    }

    // MED-02: redactPairingUri redacts symKey inside fragments with '?' and nested percent-encoded deep links.
    const fragUri = `https://wallet.example/#wc:${'12'.repeat(32)}@2?relay-protocol=irn&symKey=${KEY}`;
    expect(redactPairingUri(fragUri)).not.toContain(KEY);
    const fragPathUri = `https://wallet.example/#/wc?symKey=${KEY}`;
    expect(redactPairingUri(fragPathUri)).not.toContain(KEY);
    const doubleNested =
      'https://wallet.example/go?to=' +
      encodeURIComponent(`https://wallet.example/wc?uri=${encodeURIComponent(`wc:${'12'.repeat(32)}@2?symKey=${KEY}`)}`);
    expect(redactPairingUri(doubleNested)).not.toContain(KEY);
    const partialEncNested =
      'https://wallet.example/wc?uri=' + encodeURIComponent(`app://open?%73ymKey=${KEY}`);
    expect(redactPairingUri(partialEncNested)).not.toContain(KEY);

    // MED-03: clock jitter on post-sign expiry check must NEVER produce session.status === 'signed' on timeout.
    const ticks = [10_000, 10_100, 999_999, 10_200, 10_200];
    let ti = 0;
    const jitterGuarded = createGuardedSigner({
      signer: { address: ADDR_A, signTransaction: () => Promise.resolve(SIG), signTypedData: () => Promise.resolve(SIG) },
      nowMs: () => ticks[Math.min(ti++, ticks.length - 1)]!,
      timeoutMs: 30_000,
      review: () => ({ approved: true }),
    });
    if (!jitterGuarded.ok) throw new Error(jitterGuarded.error);
    const jitterRes = await jitterGuarded.value.sign(baseTx());
    expect(jitterRes.ok).toBe(false);
    if (!jitterRes.ok) {
      expect(jitterRes.error.code).toBe('timeout');
      expect(jitterRes.session?.status).toBe('expired');
      expect(jitterRes.session?.signature).toBeUndefined();
    }

    // MED-04 & MED-05: re-entrant close() inside disconnect listener does not overflow stack or double-disconnect,
    // and malformed signal is rejected cleanly without leaking pending slots.
    let disconnectCount = 0;
    const provRes = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      nowMs: () => 1_000_000_000,
      transport: {
        connect: () => Promise.resolve(makeConnect()),
        send: () => Promise.resolve({ response: { id: 1, result: '0x1' } }),
        disconnect: () => {
          disconnectCount += 1;
          return Promise.resolve();
        },
      },
    });
    if (!provRes.ok) throw new Error(provRes.error.message);
    const prov = provRes.value;
    await expect(
      prov.request({ method: 'eth_chainId', signal: {} as unknown as AbortSignal }),
    ).rejects.toMatchObject({ code: RpcCodes.invalidParams });
    expect(prov.pendingCount()).toBe(0);
    // Malformed connect signal rejected cleanly too.
    expect(
      (
        await createWcProvider({
          settings: goodSettings(),
          origin: ORIGIN,
          chainId: 1,
          signal: {} as unknown as AbortSignal,
          transport: {
            connect: () => Promise.resolve(makeConnect()),
            send: () => Promise.resolve({ response: { id: 1, result: '0x1' } }),
            disconnect: () => Promise.resolve(),
          },
        })
      ).ok,
    ).toBe(false);

    let reentrantClosed = false;
    prov.on('disconnect', () => {
      if (!reentrantClosed) {
        reentrantClosed = true;
        void prov.close();
      }
    });
    await prov.close();
    expect(disconnectCount).toBe(1);

    // Defensive L-01/L-03/L-04/L-07: throwing envelope.response getter cleans pending slot,
    // sync disconnect during onEvent calls unsub immediately, destroy/abort during nextId fails closed before review,
    // malformed initialRef/mismatched resolvedAtMs rejected.
    let unsubCalled = false;
    const syncDiscProv = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      nowMs: () => 1_000_000_000,
      transport: {
        connect: () => Promise.resolve(makeConnect()),
        send: () =>
          Promise.resolve(
            Object.defineProperty({}, 'response', {
              enumerable: true,
              get() {
                throw new Error('hostile response');
              },
            }) as unknown as { response: unknown },
          ),
        disconnect: () => Promise.resolve(),
        onEvent: (listener) => {
          listener({ type: 'disconnect' });
          return () => {
            unsubCalled = true;
          };
        },
      },
    });
    expect(syncDiscProv.ok).toBe(true);
    expect(unsubCalled).toBe(true);

    const throwEnvProv = await createWcProvider({
      settings: goodSettings(),
      origin: ORIGIN,
      chainId: 1,
      nowMs: () => 1_000_000_000,
      transport: {
        connect: () => Promise.resolve(makeConnect()),
        send: () =>
          Promise.resolve(
            Object.defineProperty({}, 'response', {
              enumerable: true,
              get() {
                throw new Error('hostile response');
              },
            }) as unknown as { response: unknown },
          ),
        disconnect: () => Promise.resolve(),
      },
    });
    if (!throwEnvProv.ok) throw new Error(throwEnvProv.error.message);
    await expect(throwEnvProv.value.request({ method: 'eth_chainId' })).rejects.toMatchObject({
      code: RpcCodes.invalidParams,
    });
    expect(throwEnvProv.value.pendingCount()).toBe(0);
    await throwEnvProv.value.close();

    // nextId triggering destroy or abort blocks review before scheduling it.
    let reviewCalled = false;
    const destroyHolder: { fn?: () => void } = {};
    const gDestMid = createGuardedSigner({
      signer: { address: ADDR_A, signTransaction: () => Promise.resolve(SIG), signTypedData: () => Promise.resolve(SIG) },
      nowMs: () => 10_000,
      nextId: () => {
        destroyHolder.fn?.();
        return 'id-1';
      },
      review: () => {
        reviewCalled = true;
        return { approved: true };
      },
    });
    if (!gDestMid.ok) throw new Error(gDestMid.error);
    destroyHolder.fn = () => gDestMid.value.destroy();
    const dMid = await gDestMid.value.sign(baseTx());
    expect(dMid.ok).toBe(false);
    expect(reviewCalled).toBe(false);

    const acMid = new AbortController();
    const gAbortMid = createGuardedSigner({
      signer: { address: ADDR_A, signTransaction: () => Promise.resolve(SIG), signTypedData: () => Promise.resolve(SIG) },
      nowMs: () => 10_000,
      nextId: () => {
        acMid.abort();
        return 'id-2';
      },
      review: () => {
        reviewCalled = true;
        return { approved: true };
      },
    });
    if (!gAbortMid.ok) throw new Error(gAbortMid.error);
    const aMid = await gAbortMid.value.sign(baseTx(), { signal: acMid.signal });
    expect(aMid.ok).toBe(false);
    expect(reviewCalled).toBe(false);

    // MED-06: '#'.repeat(20_000) must not overflow call stack or exhibit O(N^2) blowup in redactPairingUri.
    const manyHashes = '#'.repeat(20_000) + `?symKey=${KEY}`;
    const safeMany = redactPairingUri(manyHashes);
    expect(safeMany).not.toContain(KEY);
    expect(safeMany.endsWith('?symKey=REDACTED')).toBe(true);

    // L-07: malformed initialRef and null/non-null verifiableTxHash/resolvedAtMs mismatch rejected.
    const w0 = createPendingWait({ kind: 'txHash', hash: TX_HASH, policy: pollPolicy(false), createdAtMs: 1_000 });
    if (!w0.ok) throw new Error(w0.error);
    expect(advancePendingWait({ ...w0.value, initialRef: { kind: 'bad' as never, hash: TX_HASH } }, { receipt: 'none' }, 2_000).ok).toBe(false);
    expect(advancePendingWait({ ...w0.value, resolvedAtMs: null }, { receipt: 'none' }, 2_000).ok).toBe(false);
  });
});
