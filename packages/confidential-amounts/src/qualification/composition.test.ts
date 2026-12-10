import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { CtError } from '../errors.js';
import { CT1_MANIFEST, type CtManifest } from '../manifest.js';
import type { ZamaSdkPort, ZamaSession, ZamaRequestOptions } from '../backends/zama.js';
import type { ArtifactFetch, FheKeyPin } from '../backends/zama-artifacts.js';
import { OTHER, PAYER, ROUTER, STEALTH_KEY, TOKEN, makeSigner, payParams } from '../fixtures.testutil.js';
import { evidence, publicDecryption } from '../backends/zama.testutil.js';
import { SessionAuthority } from './authority.js';
import {
  createQualificationComposition,
  GuardedZamaPort,
  QUALIFICATION_CAPABILITIES,
  QUALIFICATION_DISCLOSURE,
  QUALIFICATION_ONLY,
  qualificationDisclosure,
  qualificationDisclosureDigest,
  type QualificationConfig,
} from './composition.js';

const DEST = {
  chainId: 11155111,
  rpcUrl: 'http://127.0.0.1:8545',
  relayerUrl: 'https://relayer.testnet.zama.org',
  keyOrigins: ['https://keys.example.test'],
};
const DIGEST = await qualificationDisclosureDigest(DEST);

const SEPOLIA = 11155111;
const KEY = new Uint8Array([1, 2, 3, 4]);
const SHA = createHash('sha256').update(KEY).digest('hex');
const PINS: Record<number, FheKeyPin> = {
  [SEPOLIA]: {
    chainId: SEPOLIA,
    relayerUrl: 'https://relayer.testnet.zama.org',
    origins: ['https://keys.example.test'],
    publicKey: { id: 'pk', url: 'https://keys.example.test/pk', size: 4, sha256: SHA },
    crs: { id: 'crs', url: 'https://keys.example.test/crs', size: 4, sha256: SHA, capacity: 2048 },
    tfhe: '1.5.3',
    kms: '0.13.10',
  },
};
const MANIFEST: CtManifest = {
  ...CT1_MANIFEST,
  chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
};
/** Known-answer Sepolia evidence: the backend checks the handle and proof structure (P13-15). */
const EV = evidence(SEPOLIA);
/** A computed Sepolia euint64 handle (unwrap request id) and its KMS proof. */
const REQ = publicDecryption(SEPOLIA);
/** A structurally valid input-kind handle; `chain` and `type` make it invalid on purpose. */
const HANDLE = (chain = BigInt(SEPOLIA), type = 5): Hex =>
  `0x${'cd'.repeat(21)}00${chain.toString(16).padStart(16, '0')}${type.toString(16).padStart(2, '0')}00`;

const keyFetch: ArtifactFetch = (url) =>
  Promise.resolve({
    ok: true,
    redirected: false,
    url,
    headers: new Headers({ 'content-length': '4' }),
    body: new ReadableStream({
      start(c) {
        c.enqueue(KEY);
        c.close();
      },
    }),
  } as unknown as Response);

function cfg(over: Partial<QualificationConfig> = {}): QualificationConfig {
  return {
    marker: QUALIFICATION_ONLY,
    chainId: SEPOLIA,
    rpcUrl: 'http://127.0.0.1:8545',
    runtime: 'node',
    manifest: MANIFEST,
    keyPins: PINS,
    requestTimeoutMs: 1000,
    disclosureDigest: DIGEST,
    ...over,
  };
}

interface Ctl {
  opens: number;
  closes: number;
  live: number;
  maxLive: number;
  calls: ZamaRequestOptions[];
  pins: unknown[];
  fences: (() => void)[];
}

/** Fake SDK port. `behave` overrides session methods; `openDelay` holds `open` until resolved. */
function port(behave: Partial<ZamaSession> = {}, openGate?: Promise<void>): { ctl: Ctl; make: (p: unknown) => ZamaSdkPort } {
  const ctl: Ctl = { opens: 0, closes: 0, live: 0, maxLive: 0, calls: [], pins: [], fences: [] };
  const make = (pins: unknown): ZamaSdkPort => {
    ctl.pins.push(pins);
    return {
      async open(o) {
        if (o.fence) ctl.fences.push(o.fence);
        ctl.opens++;
        ctl.live++;
        ctl.maxLive = Math.max(ctl.maxLive, ctl.live);
        if (openGate) await openGate;
        let closed = false;
        return {
          encrypt: (_p, o) => (ctl.calls.push(o ?? {}), Promise.resolve(EV)),
          decryptValue: (_p, o) => (ctl.calls.push(o ?? {}), Promise.resolve(42n)),
          decryptPublic: (_h, o) => (ctl.calls.push(o ?? {}), Promise.resolve({ cleartext: 9n, decryptionProof: REQ.decryptionProof })),
          ...behave,
          close: () => {
            if (closed) return;
            closed = true;
            ctl.closes++;
            ctl.live--;
          },
        };
      },
    };
  };
  return { ctl, make };
}

function authority(maxQueued = 2, deadlineMs = 2000): SessionAuthority {
  const a = new SessionAuthority({ maxQueued, deadlineMs });
  a.unlock();
  return a;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof CtError ? e.code : `raw:${String(e)}`;
  }
}

const encryptArgs = { chainId: SEPOLIA, contract: ROUTER, user: PAYER, amount: 1000n };

describe('P13-07 qualification composition: construction', () => {
  it('requires the marker, refuses mainnet, the local mock, unknown chains and bad timeouts', async () => {
    const a = authority();
    const { make } = port();
    const deps = { authority: a, fetch: keyFetch, port: make };
    expect(await code(createQualificationComposition(cfg({ marker: 'x' as never }), deps))).toBe('INVALID_INPUT');
    expect(await code(createQualificationComposition(cfg({ chainId: 1 }), deps))).toBe('MAINNET_REFUSED');
    expect(await code(createQualificationComposition(cfg({ chainId: 31337 }), deps))).toBe('INVALID_INPUT');
    expect(await code(createQualificationComposition(cfg({ chainId: 84532 }), deps))).toBe('CHAIN_NOT_SUPPORTED');
    expect(await code(createQualificationComposition(cfg({ requestTimeoutMs: 0 }), deps))).toBe('INVALID_INPUT');
  });

  it('requires consent to the current disclosure, which names the RPC ACL reads and the SDK retries', async () => {
    const deps = { authority: authority(), fetch: keyFetch, port: port().make };
    expect(await code(createQualificationComposition(cfg({ disclosureDigest: '00'.repeat(32) }), deps))).toBe('CAPABILITY_REFUSED');
    const rpc = QUALIFICATION_DISCLOSURE.recipients.find((r) => r.who.includes('JSON-RPC'));
    expect(rpc?.fields).toMatch(/ACL reads that pair each ciphertext handle with the user/);
    expect(rpc?.fields).toMatch(/during public decryption, an ACL read of the ciphertext handle/);
    expect(QUALIFICATION_DISCLOSURE.retries).toMatch(/at most 3 times in total/);
    expect(QUALIFICATION_DISCLOSURE.retries).toMatch(/429/);
    expect(QUALIFICATION_DISCLOSURE.notProvided).toMatch(/follow redirects/);
    expect(DIGEST).toMatch(/^[0-9a-f]{64}$/);
  });

  it('binds consent to the exact RPC, relayer and key-host destinations', async () => {
    const deps = (): Parameters<typeof createQualificationComposition>[1] => ({ authority: authority(), fetch: keyFetch, port: port().make });
    // Same disclosure, another RPC: the old consent does not carry over.
    expect(await code(createQualificationComposition(cfg({ rpcUrl: 'https://rpc.other.test' }), deps()))).toBe('CAPABILITY_REFUSED');
    const movedKeys = { [SEPOLIA]: { ...PINS[SEPOLIA]!, origins: ['https://keys.example.test', 'https://mirror.example.test'] } };
    expect(await code(createQualificationComposition(cfg({ keyPins: movedKeys }), deps()))).toBe('CAPABILITY_REFUSED');
    // Renewed consent for the new destination is accepted.
    const renewed = await qualificationDisclosureDigest({ ...DEST, rpcUrl: 'https://rpc.other.test' });
    expect(renewed).not.toBe(DIGEST);
    expect(await code(createQualificationComposition(cfg({ rpcUrl: 'https://rpc.other.test', disclosureDigest: renewed }), deps()))).toBe('ok');
  });

  it('refuses while no reviewed key pin exists (shipped default) and never opens the SDK', async () => {
    const { ctl, make } = port();
    const noPins: QualificationConfig = { ...cfg(), keyPins: undefined as never, disclosureDigest: await qualificationDisclosureDigest({ ...DEST, keyOrigins: [] }) };
    delete (noPins as { keyPins?: unknown }).keyPins;
    expect(await code(createQualificationComposition(noPins, { authority: authority(), fetch: keyFetch, port: make }))).toBe('ARTIFACT_UNPINNED');
    expect(ctl.opens).toBe(0);
  });

  it('refuses a tampered key artifact', async () => {
    const bad: ArtifactFetch = (url) =>
      Promise.resolve({
        ok: true,
        redirected: false,
        url,
        headers: new Headers(),
        body: new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([9, 9, 9, 9]));
            c.close();
          },
        }),
      } as unknown as Response);
    expect(await code(createQualificationComposition(cfg(), { authority: authority(), fetch: bad, port: port().make }))).toBe('ARTIFACT_MISMATCH');
  });

  it('refuses when the session is locked', async () => {
    const a = new SessionAuthority({ maxQueued: 1, deadlineMs: 100 });
    expect(await code(createQualificationComposition(cfg(), { authority: a, fetch: keyFetch, port: port().make }))).toBe('SESSION_LOCKED');
  });

  it('snapshots the config: later mutation does not change the manifest in use', async () => {
    const chains = structuredClone(MANIFEST.chains) as unknown as Record<string, { ghostpay: { router: string | null; tokens: string[] } }>;
    const m = { ...MANIFEST, chains } as unknown as CtManifest;
    const { make } = port();
    const c = await createQualificationComposition(cfg({ manifest: m }), { authority: authority(), fetch: keyFetch, port: make });
    chains[String(SEPOLIA)]!.ghostpay.router = OTHER;
    await expect(c.backend('encrypt').encryptAmount(encryptArgs)).resolves.toMatchObject({ handle: EV.handle });
  });

  it('P13-18: refuses a key pin for another relayer before anything is downloaded', async () => {
    let fetched = 0;
    const counting: ArtifactFetch = (url, init) => ((fetched += 1), keyFetch(url, init));
    const pin = PINS[SEPOLIA] as FheKeyPin;
    const keyPins = { [SEPOLIA]: { ...pin, relayerUrl: 'https://relayer.other.test' } };
    const { ctl, make } = port();
    expect(await code(createQualificationComposition(cfg({ keyPins }), { authority: authority(), fetch: counting, port: make }))).toBe('ARTIFACT_MISMATCH');
    expect(fetched).toBe(0);
    expect(ctl.pins).toHaveLength(0);
  });

  it('recovers during a key-host outage under decrypt-only consent and refuses every encrypt entry', async () => {
    const decryptOnly = { ...DEST, purpose: 'decrypt-only' as const, keyOrigins: [] };
    const disclosure = qualificationDisclosure('decrypt-only');
    expect(disclosure.recipients.map(r => r.who)).not.toContain('Pinned key hosts');
    expect(disclosure.retries).toContain('No encryption key or CRS download');
    const recovery = cfg({ purpose: 'decrypt-only', disclosureDigest: await qualificationDisclosureDigest(decryptOnly) });
    const p = port();
    let fetches = 0;
    const deps = {
      authority: authority(), port: p.make,
      fetch: () => {
        fetches++;
        return Promise.reject(new Error('key host unavailable'));
      },
    };
    const c = await createQualificationComposition(recovery, deps);
    expect(c.capabilities.encrypt).toBe('refused');
    expect(p.ctl.pins).toEqual([{ timeout: 1000 }]);
    expect(await c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: EV.handle, signer: makeSigner() })).toBe(42n);
    await c.backend('public-decrypt').finalizeUnwrap({ chainId: SEPOLIA, token: TOKEN, requestId: REQ.handle });
    for (const kind of ['encrypt', 'user-decrypt', 'public-decrypt', 'artifact'] as const) {
      expect(await code(c.backend(kind).encryptAmount(encryptArgs))).toBe('CAPABILITY_REFUSED');
    }
    expect(p.ctl.opens).toBe(2);
    expect(await code(createQualificationComposition({ ...recovery, disclosureDigest: DIGEST }, deps))).toBe('CAPABILITY_REFUSED');
    expect(await code(createQualificationComposition(cfg({ disclosureDigest: recovery.disclosureDigest }), deps))).toBe('CAPABILITY_REFUSED');
    expect(await code(createQualificationComposition({ ...recovery, purpose: 'unknown' as never }, deps))).toBe('INVALID_INPUT');
    deps.authority.lock();
    expect(await code(createQualificationComposition(recovery, deps))).toBe('SESSION_LOCKED');
    expect(await code(createQualificationComposition({ ...recovery, keyPins: {} }, deps))).toBe('SESSION_LOCKED');
    expect(fetches).toBe(0);
  });

  it('enforces the recovery capability on the direct guarded SDK session', async () => {
    const p = port();
    const guarded = new GuardedZamaPort({ inner: p.make({}), authority: authority(), chainId: SEPOLIA,
      requestTimeoutMs: 1000, kind: 'user-decrypt', decryptOnly: true });
    const session = await guarded.open({ chainId: SEPOLIA, purpose: 'decrypt' });
    try {
      expect(await code(session.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 1000n }))).toBe('CAPABILITY_REFUSED');
      expect(p.ctl.calls).toHaveLength(0);
    } finally { session.close(); }
  });

  it('passes the verified key and timeout to the port and states its capabilities honestly', async () => {
    const { ctl, make } = port();
    const c = await createQualificationComposition(cfg(), { authority: authority(), fetch: keyFetch, port: make });
    expect(ctl.pins[0]).toMatchObject({ timeout: 1000, fheEncryptionKey: { metadata: { chainId: SEPOLIA } } });
    expect(c.capabilities).toBe(QUALIFICATION_CAPABILITIES);
    expect(c.capabilities.perJobTransportIsolation).toBe('refused');
    expect(c.capabilities.settlement).toBe('refused');
    expect(() => c.requestTransportIsolation()).toThrow(expect.objectContaining({ code: 'CAPABILITY_REFUSED' }));
  });
});

describe('P13-07 guarded port: caller-owned session options', () => {
  function direct() {
    const a = authority();
    const p = port();
    const inner = p.make({});
    const opened: Parameters<ZamaSdkPort['open']>[0][] = [];
    const guarded = new GuardedZamaPort({
      inner: { open: (o) => { opened.push(o); return inner.open(o); } },
      authority: a,
      chainId: SEPOLIA,
      requestTimeoutMs: 1000,
      kind: 'user-decrypt',
    });
    return { a, ctl: p.ctl, opened, guarded };
  }

  it.each(['chainId', 'stealthKey'] as const)('keeps the original %s while session acquisition is queued', async (field) => {
    const { a, ctl, opened, guarded } = direct();
    const hold = await a.acquire('encrypt');
    const input = { chainId: SEPOLIA, stealthKey: STEALTH_KEY };
    const pending = guarded.open(input);
    const queued = a.stats().queued;
    if (field === 'chainId') input.chainId = 1;
    else input.stealthKey = `0x${'02'.repeat(32)}`;
    hold.release();
    const session = await pending;
    session.close();
    expect(queued).toBe(1);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ chainId: SEPOLIA, stealthKey: STEALTH_KEY });
    expect(typeof opened[0]?.fence).toBe('function');
    expect(ctl).toMatchObject({ opens: 1, closes: 1, live: 0 });
    expect(a.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('contains raw errors from session-key accessors without starting the SDK or retaining a lease', async () => {
    const { a, ctl, guarded } = direct();
    const input = {
      chainId: SEPOLIA,
      get stealthKey(): Hex { throw new Error('key=0xsecret from caller accessor'); },
    };
    const err = await guarded.open(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CtError);
    expect((err as CtError).code).toBe('BACKEND_UNAVAILABLE');
    expect((err as CtError).message).not.toContain('secret');
    expect(ctl).toMatchObject({ opens: 0, closes: 0, live: 0 });
    expect(a.stats()).toMatchObject({ active: 0, queued: 0 });
  });
});

describe('P13-07 qualification composition: operations', () => {
  async function make(behave: Partial<ZamaSession> = {}, a = authority(), gate?: Promise<void>) {
    const p = port(behave, gate);
    const c = await createQualificationComposition(cfg(), { authority: a, fetch: keyFetch, port: p.make });
    return { c, ctl: p.ctl, a };
  }

  it('encrypts under one lease with signal and bounded timeout, then closes the session', async () => {
    const { c, ctl, a } = await make();
    const enc = await c.backend('encrypt').encryptAmount(encryptArgs);
    expect(enc).toEqual(EV);
    expect(ctl.calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(ctl.calls[0]?.timeout).toBeLessThanOrEqual(1000);
    expect(ctl).toMatchObject({ opens: 1, closes: 1, live: 0 });
    expect(a.stats().active).toBe(0);
  });

  it('P13-25b: forwards only the decrypt purpose to the SDK port', async () => {
    const seen: unknown[] = [];
    const base = port();
    const make = (pins: unknown): ZamaSdkPort => {
      const inner = base.make(pins);
      return { open: (o) => (seen.push(o.purpose), inner.open(o)) };
    };
    const c = await createQualificationComposition(cfg(), { authority: authority(), fetch: keyFetch, port: make });
    await c.backend('encrypt').encryptAmount(encryptArgs);
    await c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: EV.handle, signer: makeSigner() });
    await c.backend('public-decrypt').finalizeUnwrap({ chainId: SEPOLIA, token: TOKEN, requestId: REQ.handle });
    expect(seen).toEqual([undefined, 'decrypt', 'decrypt']);
    // A caller-supplied purpose other than 'decrypt' is dropped, never forwarded.
    const guarded = new GuardedZamaPort({ inner: make({}), authority: authority(), chainId: SEPOLIA, requestTimeoutMs: 1000, kind: 'encrypt' });
    (await guarded.open({ chainId: SEPOLIA, purpose: 'encrypt' })).close();
    expect(seen.at(-1)).toBeUndefined();
  });

  it('enforces the manifest before any SDK session (unpinned router)', async () => {
    const { c, ctl } = await make();
    expect(await code(c.backend('encrypt').encryptAmount({ ...encryptArgs, contract: OTHER }))).toBe('MANIFEST_MISMATCH');
    expect(await code(c.backend('encrypt').buildPayCalldata(payParams({ chainId: SEPOLIA, token: OTHER })))).toBe('MANIFEST_MISMATCH');
    expect(ctl.opens).toBe(0);
  });

  it.each(['cancel', 'lock', 're-unlock'] as const)('does not open the SDK when %s revokes an acquired lease before its continuation', async (action) => {
    const { c, ctl, a } = await make();
    const abort = new AbortController();
    const pending = c.backend('encrypt', abort.signal).encryptAmount(encryptArgs);
    if (action === 'cancel') abort.abort();
    else if (action === 'lock') a.lock();
    else a.unlock();
    expect(await code(pending)).toBe(action === 'cancel' ? 'CANCELLED' : action === 'lock' ? 'SESSION_LOCKED' : 'STALE_RESULT');
    expect(ctl).toMatchObject({ opens: 0, closes: 0, live: 0 });
    expect(ctl.calls).toHaveLength(0);
    expect(a.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('does not open the SDK when the acquired lease expires before its continuation and the timer has not run', async () => {
    let now = 0;
    const a = new SessionAuthority(
      { maxQueued: 1, deadlineMs: 1000 },
      { now: () => now, setTimer: () => 0, clearTimer: () => undefined },
    );
    a.unlock();
    const { c, ctl } = await make({}, a);
    const pending = c.backend('encrypt').encryptAmount(encryptArgs);
    now = 1000;
    expect(await code(pending)).toBe('TIMEOUT');
    expect(ctl).toMatchObject({ opens: 0, closes: 0, live: 0 });
    expect(a.stats()).toMatchObject({ active: 0, timedOut: 1 });
  });

  it('re-unlock aborts the SDK request immediately while retaining its lease until the underlying work settles', async () => {
    let finish: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const started = new Promise<void>((r) => (entered = r));
    let signal: AbortSignal | undefined;
    let calls = 0;
    const { c, ctl, a } = await make({
      encrypt: (_p, options) => {
        calls += 1;
        if (calls > 1) return Promise.resolve(EV);
        signal = options?.signal;
        entered?.();
        return new Promise((r) => (finish = () => r(EV)));
      },
    });
    const pending = c.backend('encrypt').encryptAmount(encryptArgs);
    const outcome = code(pending);
    await started;
    a.unlock();
    expect(signal?.aborted).toBe(true);
    expect(await outcome).toBe('STALE_RESULT');
    expect(ctl).toMatchObject({ opens: 1, closes: 1, live: 0 });
    expect(a.stats().active).toBe(1);
    const current = c.backend('encrypt').encryptAmount(encryptArgs);
    expect(a.stats().queued).toBe(1);
    finish?.();
    expect(await code(current)).toBe('ok');
    expect(ctl.maxLive).toBe(1);
    expect(a.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it.each<[string, Partial<ZamaSession>]>([
    ['handle for another chain', { encrypt: () => Promise.resolve({ handle: HANDLE(1n), inputProof: EV.inputProof }) }],
    ['wrong ciphertext type', { encrypt: () => Promise.resolve({ handle: HANDLE(BigInt(SEPOLIA), 0), inputProof: EV.inputProof }) }],
    ['malformed proof', { encrypt: () => Promise.resolve({ handle: HANDLE(), inputProof: '0x' }) }],
  ])('refuses a malformed encrypt response: %s', async (_n, behave) => {
    const { c, ctl } = await make(behave);
    expect(await code(c.backend('encrypt').encryptAmount(encryptArgs))).toBe('RESPONSE_INVALID');
    expect(ctl.live).toBe(0);
  });

  it('refuses out-of-range decrypted values and malformed public proofs', async () => {
    const signer = makeSigner();
    for (const v of [-1n, 2n ** 64n, 'x' as unknown as bigint]) {
      const { c } = await make({ decryptValue: () => Promise.resolve(v) });
      expect(await code(c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(), signer }))).toBe('RESPONSE_INVALID');
    }
    const { c } = await make({ decryptPublic: () => Promise.resolve({ cleartext: 1n, decryptionProof: 'nope' as Hex }) });
    expect(await code(c.backend('public-decrypt').finalizeUnwrap({ chainId: SEPOLIA, token: TOKEN, requestId: REQ.handle }))).toBe('RESPONSE_INVALID');
    const ok = await make();
    expect(await ok.c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(), signer })).toBe(42n);
  });

  it('denied decryption, expired permit and gateway errors surface as fixed codes without raw text', async () => {
    const signer = makeSigner();
    const cases: [Partial<ZamaSession>, string][] = [
      [{ decryptValue: () => Promise.reject(new CtError('ACL_DENIED', 'not allowed')) }, 'ACL_DENIED'],
      [{ decryptValue: () => Promise.reject(new Error('permit expired for 0xstealth key=0xsecret')) }, 'DECRYPT_FAILED'],
      [{ decryptValue: () => Promise.reject(new Error('KMS unavailable 503')) }, 'DECRYPT_FAILED'],
    ];
    for (const [behave, want] of cases) {
      const { c } = await make(behave);
      const err = await c
        .backend('user-decrypt')
        .userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(), signer })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CtError);
      expect((err as CtError).code).toBe(want);
      expect((err as CtError).message).not.toMatch(/secret|stealth|503/);
    }
  });

  it('cancellation while the SDK call is pending: rejects at once, closes the session, discards the late result', async () => {
    let finish: ((v: { handle: Hex; inputProof: Hex }) => void) | undefined;
    const { c, ctl, a } = await make({ encrypt: () => new Promise((r) => (finish = r)) });
    const ctl2 = new AbortController();
    const p = c.backend('encrypt', ctl2.signal).encryptAmount(encryptArgs);
    await new Promise((r) => setTimeout(r, 5));
    ctl2.abort();
    expect(await code(p)).toBe('CANCELLED');
    expect(ctl.live).toBe(0);
    finish?.(EV);
    await new Promise((r) => setTimeout(r, 5));
    expect(a.stats().active).toBe(0);
  });

  it('lock during an operation: SESSION_LOCKED, queued work refused, nothing stale returned after unlock', async () => {
    let finish: ((v: bigint) => void) | undefined;
    const a = authority(2);
    const { c } = await make({ decryptValue: () => new Promise((r) => (finish = r)) }, a);
    const signer = makeSigner();
    const p1 = c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(), signer });
    await new Promise((r) => setTimeout(r, 5));
    const p2 = c.backend('encrypt').encryptAmount(encryptArgs);
    a.lock();
    expect(await code(p1)).toBe('SESSION_LOCKED');
    expect(await code(p2)).toBe('SESSION_LOCKED');
    a.unlock();
    finish?.(42n);
    expect(await code(c.backend('encrypt').encryptAmount(encryptArgs))).toBe('ok');
  });

  it('deadline: a hung SDK request times out; termination settles it and only then is the lease released', async () => {
    const a = authority(1, 60);
    let rejectOnTerminate: ((e: Error) => void) | undefined;
    const p = port({ encrypt: () => new Promise((_, rej) => (rejectOnTerminate = rej)) });
    const c = await createQualificationComposition(cfg(), { authority: a, fetch: keyFetch, port: p.make });
    const pending = c.backend('encrypt').encryptAmount(encryptArgs);
    await new Promise((r) => setTimeout(r, 5));
    expect(a.stats().active).toBe(1);
    expect(await code(pending)).toBe('TIMEOUT');
    expect(p.ctl.live).toBe(0); // terminated
    expect(a.stats().active).toBe(1); // underlying request not settled yet
    rejectOnTerminate?.(new Error('terminated'));
    await new Promise((r) => setTimeout(r, 0));
    expect(a.stats().active).toBe(0);
  });

  it('cancelled during lazy SDK init: the lease stays held until the underlying work settles (no second instance)', async () => {
    const a = authority(1, 80);
    let settle: (() => void) | undefined;
    const started: number[] = [];
    const p = port({
      encrypt: () => {
        started.push(Date.now());
        return new Promise((res) => (settle = () => res(EV)));
      },
    });
    const c = await createQualificationComposition(cfg(), { authority: a, fetch: keyFetch, port: p.make });
    const ctl = new AbortController();
    const first = c.backend('encrypt', ctl.signal).encryptAmount(encryptArgs);
    await new Promise((r) => setTimeout(r, 5));
    ctl.abort();
    expect(await code(first)).toBe('CANCELLED');
    const second = c.backend('encrypt').encryptAmount(encryptArgs);
    expect(await code(second)).toBe('TIMEOUT'); // queued behind the unsettled work, never ran beside it
    expect(started).toHaveLength(1);
    expect(p.ctl.maxLive).toBe(1);
    settle?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(a.stats().active).toBe(0);
    expect(await code(c.backend('encrypt').encryptAmount(encryptArgs))).toBe('TIMEOUT'); // hung fake again, lease reusable
  });

  it('validates decrypt handles before the stealth key is unsealed, a lease is taken or a session opened', async () => {
    const { c, ctl, a } = await make();
    const granted = a.stats().granted;
    let unsealed = 0;
    const inner = makeSigner();
    const signer = { address: inner.address, withKey: <T>(fn: (k: Hex) => Promise<T>) => ((unsealed += 1), inner.withKey(fn)) };
    // Caller-supplied handles are refused as INVALID_INPUT by the backend, before the guarded port is reached.
    expect(await code(c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(1n), signer }))).toBe('INVALID_INPUT');
    expect(await code(c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(BigInt(SEPOLIA), 0), signer }))).toBe(
      'INVALID_INPUT',
    );
    expect(await code(c.backend('public-decrypt').finalizeUnwrap({ chainId: SEPOLIA, token: TOKEN, requestId: HANDLE(1n) }))).toBe('INVALID_INPUT');
    // An unwrap request id must be a computed handle; an input-kind handle of the right chain is refused too.
    expect(await code(c.backend('public-decrypt').finalizeUnwrap({ chainId: SEPOLIA, token: TOKEN, requestId: EV.handle }))).toBe('INVALID_INPUT');
    expect(unsealed).toBe(0);
    expect(a.stats().granted).toBe(granted);
    expect(ctl).toMatchObject({ opens: 0, live: 0 });
    expect(ctl.calls).toHaveLength(0);
    // A valid handle proceeds.
    expect(await c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(), signer })).toBe(42n);
    expect(unsealed).toBe(1);
  });

  it('fences the SDK steps inside one operation: after lock or an elapsed deadline, later RPC reads and signing throw', async () => {
    let gate: (() => void) | undefined;
    const fenceResults: string[] = [];
    const tryFence = (): void => {
      try {
        ctl.fences[0]?.();
        fenceResults.push('ok');
      } catch (e) {
        fenceResults.push(e instanceof CtError ? e.code : 'raw');
      }
    };
    const a = authority(1, 2000);
    const { c, ctl } = await make(
      {
        decryptValue: async () => {
          tryFence(); // e.g. ACL read: allowed
          await new Promise<void>((r) => (gate = r));
          tryFence(); // e.g. permit signature after revocation: refused
          throw new Error('stopped');
        },
      },
      a,
    );
    const pending = c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(), signer: makeSigner() });
    await new Promise((r) => setTimeout(r, 5));
    expect(ctl.fences).toHaveLength(1);
    a.lock();
    expect(await code(pending)).toBe('SESSION_LOCKED');
    gate?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(fenceResults).toEqual(['ok', 'SESSION_LOCKED']);
  });

  it('hung SDK init: caller times out, the lease stays held (no second SDK instance) until init settles', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => (release = r));
    const a = authority(1, 60);
    const p = port({}, gate);
    const c = await createQualificationComposition(cfg(), { authority: a, fetch: keyFetch, port: p.make });
    expect(await code(c.backend('encrypt').encryptAmount(encryptArgs))).toBe('TIMEOUT');
    expect(a.stats().active).toBe(1);
    const queued = c.backend('encrypt').encryptAmount(encryptArgs);
    expect(await code(queued)).toBe('TIMEOUT'); // waited behind the held lease, never ran beside it
    expect(p.ctl.maxLive).toBe(1);
    release?.();
    await new Promise((r) => setTimeout(r, 5));
    expect(p.ctl.live).toBe(0); // the late session was closed
    expect(a.stats().active).toBe(0);
  });

  it('concurrent encrypt/decrypt requests: at most one SDK session alive, excess refused', async () => {
    const a = authority(3, 5000);
    const { c, ctl } = await make(
      {
        encrypt: () => new Promise((r) => setTimeout(() => r(EV), 2)),
        decryptValue: () => new Promise((r) => setTimeout(() => r(5n), 2)),
      },
      a,
    );
    const signer = makeSigner();
    const ps = Array.from({ length: 10 }, (_, i) =>
      i % 2 === 0
        ? c.backend('encrypt').encryptAmount(encryptArgs)
        : c.backend('user-decrypt').userDecrypt({ chainId: SEPOLIA, contract: TOKEN, handle: HANDLE(), signer }),
    );
    const out = await Promise.all(ps.map(code));
    expect(out.filter((o) => o === 'ok')).toHaveLength(4);
    expect(out.filter((o) => o === 'QUEUE_FULL')).toHaveLength(6);
    expect(ctl.maxLive).toBe(1);
    expect(ctl.live).toBe(0);
  });

  it('session open failure releases the lease with a fixed error', async () => {
    const a = authority();
    const c = await createQualificationComposition(cfg(), {
      authority: a,
      fetch: keyFetch,
      port: () => ({ open: () => Promise.reject(new Error('wasm init failed at 0xdeadbeef')) }),
    });
    const err = await c.backend('encrypt').encryptAmount(encryptArgs).catch((e: unknown) => e);
    expect((err as CtError).code).toBe('BACKEND_UNAVAILABLE');
    expect((err as CtError).message).not.toContain('deadbeef');
    expect(a.stats().active).toBe(0);
  });

  it('refuses a session for another chain than the composition', async () => {
    const { c } = await make();
    const be = c.backend('encrypt');
    // Base Sepolia is refused by the chain guard; 31337 reaches the guarded port and is refused there.
    expect(await code(be.encryptAmount({ ...encryptArgs, chainId: 31337 }))).toBe('INVALID_INPUT');
  });
});
