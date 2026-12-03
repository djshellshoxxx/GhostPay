import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, type Hex } from 'viem';
import { ROUTER_ABI, TOKEN_ABI } from './abi.js';
import { CT1_INFO, DEFAULT_OPEN_TIMEOUT_MS, ZamaBackend, type ZamaSdkPort, type ZamaSession } from './backends/zama.js';
import { createZamaSdkPort, loadZamaSdk, type ZamaSdkModules } from './backends/zama-sdk.js';
import { NOT_PROTECTED_KEYS } from './copy.js';
import { CtError } from './errors.js';
import { CT1_MANIFEST, type CtManifest } from './manifest.js';
import * as zamaChains from '@zama-fhe/sdk/chains';
import { DEST, NOW, PAYER, ROUTER, STEALTH, STEALTH_KEY, TOKEN, makeSigner, payParams, testFheKey, testKeyInUse } from './fixtures.testutil.js';
import kat from './fixtures/ct1-kat.json' with { type: 'json' };

/** Structurally valid CT-1 evidence for Sepolia from the KAT fixture (computed euint64 handle, input and KMS proofs). */
const SEPOLIA_IN = kat.input.find((v) => v.chainId === 11155111 && v.signatures.length === 1)!;
const SEPOLIA_DEC = kat.decryption.find((v) => v.chainId === 11155111 && v.kmsExtraDataVersion === 0)!;
const H = SEPOLIA_DEC.handle as Hex;
const IN_H = SEPOLIA_IN.handle as Hex;
const IN_PROOF = SEPOLIA_IN.inputProof as Hex;
const DEC_PROOF = SEPOLIA_DEC.decryptionProof as Hex;
/** Opaque bytes for the port-level glue tests (the port passes SDK output through; ZamaBackend validates it). */
const PROOF: Hex = '0xfeedbeef';
/** The shipped manifest pins no GhostPay contract (fail closed); these tests pin ROUTER and TOKEN on every chain. */
const PINNED: CtManifest = {
  ...CT1_MANIFEST,
  chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
};

interface Rec {
  opens: { chainId: number; stealthKey?: Hex }[];
  encrypted: { contractAddress: string; userAddress: string; value: bigint }[];
  closed: number;
}

function fakePort(over: Partial<ZamaSession> = {}): { port: ZamaSdkPort; rec: Rec } {
  const rec: Rec = { opens: [], encrypted: [], closed: 0 };
  const port: ZamaSdkPort = {
    open(o) {
      rec.opens.push(o);
      return Promise.resolve({
        encrypt: (p) => {
          rec.encrypted.push(p);
          return Promise.resolve({ handle: IN_H, inputProof: IN_PROOF });
        },
        decryptValue: () => Promise.resolve(777n),
        decryptPublic: () => Promise.resolve({ cleartext: 55n, decryptionProof: DEC_PROOF }),
        close: () => {
          rec.closed++;
        },
        ...over,
      });
    },
  };
  return { port, rec };
}

describe('CT-1 Zama backend (injected port)', () => {
  it('describes itself honestly: trust, licence, relayer, full NOT-protected list', () => {
    expect(CT1_INFO.id).toBe('ct1-zama');
    expect(CT1_INFO.trust).toBe('threshold-kms');
    expect(CT1_INFO.chains).toEqual([11155111, 31337]);
    expect(CT1_INFO.relayerOrigin).toBe('https://relayer.testnet.zama.org');
    expect(CT1_INFO.licence).toContain('BSD-3-Clause-Clear');
    expect([...CT1_INFO.whatItDoesNotHide].sort()).toEqual([...NOT_PROTECTED_KEYS].sort());
  });

  it('encrypts client-side for (router, payer) and builds payConfidential calldata', async () => {
    const { port, rec } = fakePort();
    const b = new ZamaBackend(port, PINNED);
    const p = payParams({ chainId: 11155111, gross: 123_456n, bufferWei: 9n });
    const tx = await b.buildPayCalldata(p);
    expect(rec.encrypted).toEqual([{ contractAddress: ROUTER, userAddress: PAYER, value: 123_456n }]);
    expect(rec.closed).toBe(1);
    expect(rec.opens[0]?.stealthKey).toBeUndefined();
    const d = decodeFunctionData({ abi: ROUTER_ABI, data: tx.data });
    expect(d.args?.[2]).toBe(IN_H);
    expect(d.args?.[3]).toBe(IN_PROOF);
    expect(tx.value).toBe(9n);
    // the plaintext amount is not present in the calldata
    expect(tx.data.includes((123_456n).toString(16).padStart(8, '0'))).toBe(false);
  });

  it('closes the session even if encryption fails, and does not leak the cause', async () => {
    const { port, rec } = fakePort({ encrypt: () => Promise.reject(new Error('boom')) });
    const err = await new ZamaBackend(port, PINNED).encryptAmount({ chainId: 11155111, contract: ROUTER, user: PAYER, amount: 1n }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BACKEND_UNAVAILABLE' });
    expect((err as Error).message).not.toContain('boom');
    expect(rec.closed).toBe(1);
  });

  it('user decrypt passes the stealth key only into the SDK session, once, and closes it', async () => {
    const { port, rec } = fakePort();
    const signer = makeSigner();
    const v = await new ZamaBackend(port).userDecrypt({ chainId: 11155111, contract: TOKEN, handle: H, signer });
    expect(v).toBe(777n);
    expect(signer.calls).toBe(1);
    expect(rec.opens).toEqual([{ chainId: 11155111, stealthKey: STEALTH_KEY, purpose: 'decrypt', signal: expect.any(AbortSignal) as AbortSignal }]);
    expect(rec.closed).toBe(1);
  });

  it('user decrypt of the zero handle needs no request', async () => {
    const { port, rec } = fakePort();
    const v = await new ZamaBackend(port).userDecrypt({ chainId: 11155111, contract: TOKEN, handle: `0x${'00'.repeat(32)}`, signer: makeSigner() });
    expect(v).toBe(0n);
    expect(rec.opens).toEqual([]);
  });

  it('maps SDK failures to DECRYPT_FAILED without leaking the cause and still closes', async () => {
    const { port, rec } = fakePort({ decryptValue: () => Promise.reject(new Error('relayer said secret-detail')) });
    const err = await new ZamaBackend(port).userDecrypt({ chainId: 11155111, contract: TOKEN, handle: H, signer: makeSigner() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CtError);
    expect((err as CtError).code).toBe('DECRYPT_FAILED');
    expect((err as CtError).message).not.toContain('secret-detail');
    expect(rec.closed).toBe(1);
  });

  it('passes through CtError from the session', async () => {
    const { port } = fakePort({ decryptValue: () => Promise.reject(new CtError('ACL_DENIED', 'no')) });
    await expect(new ZamaBackend(port).userDecrypt({ chainId: 11155111, contract: TOKEN, handle: H, signer: makeSigner() })).rejects.toMatchObject({ code: 'ACL_DENIED' });
  });

  it('finalizeUnwrap fetches the public proof', async () => {
    const { port, rec } = fakePort();
    const tx = await new ZamaBackend(port, PINNED).finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: H });
    expect(decodeFunctionData({ abi: TOKEN_ABI, data: tx.data }).args).toEqual([H, 55n, DEC_PROOF]);
    expect(rec.closed).toBe(1);
  });

  it('finalizeUnwrap maps failures to PROOF_UNAVAILABLE', async () => {
    const { port } = fakePort({ decryptPublic: () => Promise.reject(new Error('x')) });
    await expect(new ZamaBackend(port, PINNED).finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: H })).rejects.toMatchObject({ code: 'PROOF_UNAVAILABLE' });
    const { port: p2 } = fakePort({ decryptPublic: () => Promise.reject(new CtError('ACL_DENIED', 'x')) });
    await expect(new ZamaBackend(p2, PINNED).finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: H })).rejects.toMatchObject({ code: 'ACL_DENIED' });
  });

  it('pure builders', () => {
    const b = new ZamaBackend(fakePort().port, PINNED);
    const op = b.buildSetOperator({ chainId: 11155111, token: TOKEN, operator: ROUTER, until: NOW + 900, nowSec: NOW });
    expect(op.to).toBe(TOKEN);
    expect(() => b.buildSetOperator({ chainId: 11155111, token: TOKEN, operator: ROUTER, until: NOW + 901, nowSec: NOW })).toThrow(/within 900/);
    expect(b.buildConfidentialTransfer({ chainId: 11155111, token: TOKEN, to: DEST, amountHandle: H }).to).toBe(TOKEN);
    expect(b.buildUnwrap({ chainId: 11155111, token: TOKEN, from: STEALTH, to: DEST, amountHandle: H }).to).toBe(TOKEN);
  });

  it('refuses Base Sepolia, mainnets and unknown chains on every entry point (CT-PAY-4/5)', async () => {
    const { port, rec } = fakePort();
    const b = new ZamaBackend(port);
    for (const chainId of [1, 137, 8453, 42161, 84532, 421614]) {
      await expect(b.encryptAmount({ chainId, contract: ROUTER, user: PAYER, amount: 1n })).rejects.toBeInstanceOf(CtError);
      await expect(b.buildPayCalldata(payParams({ chainId }))).rejects.toBeInstanceOf(CtError);
      expect(() => b.buildSetOperator({ chainId, token: TOKEN, operator: ROUTER, until: NOW + 1, nowSec: NOW })).toThrow(CtError);
      await expect(b.userDecrypt({ chainId, contract: TOKEN, handle: H, signer: makeSigner() })).rejects.toBeInstanceOf(CtError);
      expect(() => b.buildConfidentialTransfer({ chainId, token: TOKEN, to: DEST, amountHandle: H })).toThrow(CtError);
      expect(() => b.buildUnwrap({ chainId, token: TOKEN, from: PAYER, to: DEST, amountHandle: H })).toThrow(CtError);
      await expect(b.finalizeUnwrap({ chainId, token: TOKEN, requestId: H })).rejects.toBeInstanceOf(CtError);
    }
    expect(rec.opens).toEqual([]);
  });

  it('validates inputs before opening any session', async () => {
    const { port, rec } = fakePort();
    const b = new ZamaBackend(port);
    await expect(b.encryptAmount({ chainId: 11155111, contract: ROUTER, user: PAYER, amount: -1n })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(b.userDecrypt({ chainId: 11155111, contract: TOKEN, handle: '0x1', signer: makeSigner() })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(b.finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: '0x1' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(rec.opens).toEqual([]);
  });
});

describe('createZamaSdkPort (glue over @zama-fhe/sdk, loader injected)', () => {
  function fakeModules() {
    const calls: Record<string, unknown[]> = { config: [], encrypt: [], decrypt: [], pub: [], terminate: [] };
    const zama = {
      encrypt: vi.fn((p: unknown) => {
        calls['encrypt']?.push(p);
        return Promise.resolve({ encryptedValues: [H], inputProof: PROOF });
      }),
      decryption: {
        decryptValues: vi.fn((i: unknown) => {
          calls['decrypt']?.push(i);
          return Promise.resolve({ [H]: 42n });
        }),
        decryptPublicValues: vi.fn((i: unknown) => {
          calls['pub']?.push(i);
          return Promise.resolve({ clearValues: { [H]: 9n }, decryptionProof: PROOF, abiEncodedClearValues: '0x' });
        }),
      },
      // What the SDK would encrypt under (its key cache): the synthetic bytes testFheKey() pins.
      relayer: { fetchFheEncryptionKeyBytes: vi.fn(() => testKeyInUse()) },
      terminate: vi.fn(() => calls['terminate']?.push(1)),
    };
    const modules = {
      sdk: {
        MemoryStorage: class {},
        ZamaSDK: class {
          public constructor() {
            return zama;
          }
        },
        cleartext: () => ({ type: 'cleartext' }),
      },
      adapter: {
        createConfig: (c: unknown) => {
          calls['config']?.push(c);
          return c;
        },
      },
      // Real presets: the port refuses a preset that disagrees with the pinned manifest.
      chains: zamaChains,
      relayer: { make: () => ({ type: 'fake' }) },
      viem: {
        defineChain: (c: unknown) => c,
        http: (u: string) => ({ url: u }),
        createPublicClient: (c: unknown) => ({ public: c }),
        createWalletClient: (c: unknown) => ({ wallet: c }),
      },
      accounts: { privateKeyToAccount: (k: string) => ({ key: k }), generatePrivateKey: () => '0xgenerated' },
    } as unknown as ZamaSdkModules;
    return { modules, calls, zama };
  }

  it('builds a memory-storage, telemetry-off config and wraps encrypt/decrypt', async () => {
    const { modules, calls, zama } = fakeModules();
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(modules), fheKey: testFheKey() });
    const s = await port.open({ chainId: 11155111, stealthKey: STEALTH_KEY });
    const cfg = calls['config']?.[0] as Record<string, unknown>;
    expect(cfg['telemetry']).toBe(false);
    expect(cfg['storage']).toBeDefined();
    expect((cfg['walletClient'] as { wallet: { account: { key: string } } }).wallet.account.key).toBe(STEALTH_KEY);
    expect((cfg['chains'] as { relayerUrl: string; network: string }[])[0]).toMatchObject({ relayerUrl: 'https://relayer.testnet.zama.org', network: 'http://rpc.invalid' });
    expect(Object.keys(cfg['relayers'] as object)).toEqual(['11155111']);

    expect(await s.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 5n })).toEqual({ handle: H, inputProof: PROOF });
    expect(calls['encrypt']?.[0]).toEqual({ values: [{ type: 'euint64', value: 5n }], contractAddress: ROUTER, userAddress: PAYER });
    expect(await s.decryptValue({ handle: H, contractAddress: TOKEN })).toBe(42n);
    expect(await s.decryptPublic(H)).toEqual({ cleartext: 9n, decryptionProof: PROOF });
    await s.close();
    expect(zama.terminate).toHaveBeenCalledTimes(1);
  });

  it('uses a throw-away key when no stealth key is given and the local preset for 31337', async () => {
    const { modules, calls } = fakeModules();
    const port = createZamaSdkPort({ rpcUrls: { 31337: 'http://127.0.0.1:8545' }, runtime: 'cleartext', load: () => Promise.resolve(modules) });
    await port.open({ chainId: 31337 });
    const cfg = calls['config']?.[0] as { walletClient: { wallet: { account: { key: string } } }; chains: { id: number }[] };
    expect(cfg.walletClient.wallet.account.key).toBe('0xgenerated');
    expect(cfg.chains[0]?.id).toBe(31337);
  });

  it('refuses bad chains, missing RPC and cleartext on Sepolia before loading the SDK', async () => {
    const load = vi.fn(() => Promise.reject(new Error('must not load')));
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'cleartext', load });
    await expect(port.open({ chainId: 8453 })).rejects.toMatchObject({ code: 'MAINNET_REFUSED' });
    await expect(port.open({ chainId: 84532 })).rejects.toMatchObject({ code: 'CHAIN_NOT_SUPPORTED' });
    await expect(port.open({ chainId: 31337 })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(port.open({ chainId: 11155111 })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(load).not.toHaveBeenCalled();
  });

  it('rejects unexpected decrypted value types and empty encryption results', async () => {
    const { modules, zama } = fakeModules();
    zama.decryption.decryptValues.mockResolvedValueOnce({ [H]: 'text' as unknown as bigint });
    zama.encrypt.mockResolvedValueOnce({ encryptedValues: [], inputProof: PROOF });
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'web', load: () => Promise.resolve(modules), fheKey: testFheKey() });
    const s = await port.open({ chainId: 11155111 });
    await expect(s.decryptValue({ handle: H, contractAddress: TOKEN })).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
    // An encryption-side failure is BACKEND_UNAVAILABLE (as the port documents), not an ACL-style DECRYPT_FAILED.
    await expect(s.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 1n })).rejects.toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: 'encryption returned no handle' });
  });

  it('the real loader resolves all pinned SDK entry points (no network)', async () => {
    for (const runtime of ['node', 'web', 'cleartext'] as const) {
      const m = await loadZamaSdk(runtime);
      expect(typeof m.sdk.ZamaSDK).toBe('function');
      expect(typeof m.adapter.createConfig).toBe('function');
      expect(m.chains.sepolia.id).toBe(11155111);
      expect(m.relayer.make()).toBeDefined();
    }
  });
});

/** Collects unhandled rejections (a rejecting promise nobody awaits) while a test runs. */
function trackUnhandled(): { seen: unknown[]; stop: () => void } {
  const seen: unknown[] = [];
  const h = (r: unknown): void => {
    seen.push(r);
  };
  process.on('unhandledRejection', h);
  return { seen, stop: () => process.off('unhandledRejection', h) };
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
};

describe('withSession: an asynchronous close is awaited and contained', () => {
  it('a close that rejects raises no unhandled rejection, shows no raw text and the result survives', async () => {
    const t = trackUnhandled();
    try {
      const { port } = fakePort({ close: () => Promise.reject(new Error('RAW-SDK-ERR key=0xdeadbeef')) });
      const b = new ZamaBackend(port, PINNED);
      await expect(b.finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: H })).resolves.toBeDefined();
      await expect(b.userDecrypt({ chainId: 11155111, contract: TOKEN, handle: H, signer: makeSigner() })).resolves.toBe(777n);
      await flush();
      expect(t.seen).toEqual([]);
    } finally {
      t.stop();
    }
  });

  it('the result is returned only after an asynchronous close has finished', async () => {
    const order: string[] = [];
    const { port } = fakePort({
      close: () => new Promise<void>((r) => setTimeout(() => { order.push('closed'); r(); }, 20)),
    });
    const b = new ZamaBackend(port, PINNED);
    await b.userDecrypt({ chainId: 11155111, contract: TOKEN, handle: H, signer: makeSigner() });
    order.push('returned');
    expect(order).toEqual(['closed', 'returned']);
  });

  it('a close that never settles is abandoned after its own short deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { port } = fakePort({ close: () => new Promise<void>(() => undefined) });
      const b = new ZamaBackend(port, PINNED);
      const p = b.userDecrypt({ chainId: 11155111, contract: TOKEN, handle: H, signer: makeSigner() });
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(p).resolves.toBe(777n);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('withSession: port.open has a deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const decrypt = (b: ZamaBackend, signer = makeSigner()) => b.userDecrypt({ chainId: 11155111, contract: TOKEN, handle: H, signer });

  it('a never-resolving open rejects with a fixed BACKEND_UNAVAILABLE and the stealth-key callback returns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const port: ZamaSdkPort = { open: () => new Promise<ZamaSession>(() => undefined) };
    const signer = makeSigner();
    let released = false;
    const guarded = { ...signer, withKey: <T,>(fn: (k: Hex) => Promise<T>): Promise<T> => signer.withKey(fn).finally(() => { released = true; }) };
    const p = decrypt(new ZamaBackend(port, PINNED, { openTimeoutMs: 1_000 }), guarded).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(999);
    expect(released).toBe(false);
    // The deadline passes, but the call waits (bounded) for the open to settle before the key scope ends (R3-03).
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(released).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const err = await p;
    expect(err).toBeInstanceOf(CtError);
    expect(err).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: 'CT-1 SDK session did not open in time' });
    expect(released).toBe(true);
    expect(signer.calls).toBe(1);
  });

  it('applies to every entry point and defaults to DEFAULT_OPEN_TIMEOUT_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const port: ZamaSdkPort = { open: () => new Promise<ZamaSession>(() => undefined) };
    const b = new ZamaBackend(port, PINNED);
    const calls = [
      b.encryptAmount({ chainId: 11155111, contract: ROUTER, user: PAYER, amount: 1n }),
      decrypt(b),
      b.finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: H }),
    ].map((p) => p.then(() => 'ok', (e: unknown) => (e as CtError).code));
    await vi.advanceTimersByTimeAsync(DEFAULT_OPEN_TIMEOUT_MS - 1);
    let settled = 0;
    void Promise.all(calls).then(() => { settled = 1; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(10_000); // the bounded wait for an open that never settles (R3-03)
    expect(await Promise.all(calls)).toEqual(['BACKEND_UNAVAILABLE', 'BACKEND_UNAVAILABLE', 'BACKEND_UNAVAILABLE']);
  });

  it('a session that resolves after the deadline is closed, and a late failure is swallowed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = trackUnhandled();
    try {
      const closed = vi.fn();
      let resolveLate: (s: ZamaSession) => void = () => undefined;
      let rejectLate: (e: unknown) => void = () => undefined;
      const { port: inner } = fakePort({ close: closed });
      const ports: ZamaSdkPort[] = [
        { open: () => new Promise<ZamaSession>((r) => { resolveLate = r; }) },
        { open: () => new Promise<ZamaSession>((_r, j) => { rejectLate = j; }) },
      ];
      const first = decrypt(new ZamaBackend(ports[0]!, PINNED, { openTimeoutMs: 50 })).then(() => undefined, () => undefined);
      await vi.advanceTimersByTimeAsync(50);
      // The late open settles inside the bounded wait: its session is closed before the call rejects.
      resolveLate(await inner.open({ chainId: 11155111 }));
      await vi.advanceTimersByTimeAsync(0);
      await first;
      expect(closed).toHaveBeenCalledTimes(1);
      const second = decrypt(new ZamaBackend(ports[1]!, PINNED, { openTimeoutMs: 50 })).then(() => undefined, () => undefined);
      await vi.advanceTimersByTimeAsync(50);
      rejectLate(new Error('RAW late failure'));
      await second;
      vi.useRealTimers();
      await flush();
      expect(t.seen).toEqual([]);
    } finally {
      t.stop();
    }
  });

  it('bounds only open: a session call slower than the open deadline is not cut off (the SDK has its own request timeout)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { port } = fakePort({ decryptValue: () => new Promise<bigint>((r) => setTimeout(() => r(9n), 5_000)) });
    const p = decrypt(new ZamaBackend(port, PINNED, { openTimeoutMs: 100 }));
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(p).resolves.toBe(9n);
  });

  it('an open that throws synchronously, or fails with a non-Error value, is a fixed CtError', async () => {
    const notAnError: unknown = 'RAW string';
    const ports: ZamaSdkPort[] = [
      { open: () => { throw new Error('RAW sync'); } },
      { open: () => new Promise<ZamaSession>((_r, reject) => (reject as (e: unknown) => void)(notAnError)) },
      { open: () => { throw (notAnError as Error); } },
    ];
    for (const port of ports) {
      const err = await decrypt(new ZamaBackend(port, PINNED)).then(() => undefined, (e: unknown) => e);
      expect(err).toMatchObject({ code: 'DECRYPT_FAILED', message: 'user decryption failed' });
    }
  });

  it('a prompt open leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { port } = fakePort();
    await decrypt(new ZamaBackend(port, PINNED));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, '100', null])('rejects the invalid openTimeoutMs %s up front', (bad) => {
    const { port } = fakePort();
    expect(() => new ZamaBackend(port, PINNED, { openTimeoutMs: bad as never })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('accepts a positive finite openTimeoutMs', () => {
    const { port } = fakePort();
    expect(() => new ZamaBackend(port, PINNED, { openTimeoutMs: 1 })).not.toThrow();
    expect(() => new ZamaBackend(port, PINNED, { openTimeoutMs: 2 ** 31 - 1 })).not.toThrow();
  });
});

describe('withSession: the stealth-key scope outlives a late open (R3-03)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const decrypt = (b: ZamaBackend, signer = makeSigner()) => b.userDecrypt({ chainId: 11155111, contract: TOKEN, handle: H, signer });
  const okSession = (events: string[]): ZamaSession => ({
    encrypt: () => Promise.resolve({ handle: IN_H, inputProof: IN_PROOF }),
    decryptValue: () => Promise.resolve(777n),
    decryptPublic: () => Promise.resolve({ cleartext: 55n, decryptionProof: DEC_PROOF }),
    close: () => {
      events.push('late session closed');
    },
  });
  /** A signer that records when its key scope ends. */
  const scoped = (events: string[]) => {
    const inner = makeSigner();
    return { ...inner, withKey: <T,>(fn: (k: Hex) => Promise<T>): Promise<T> => inner.withKey(fn).finally(() => { events.push('withKey settled (key scope ended)'); }) };
  };

  it('fn settles only after the late open has settled and its session is closed', async () => {
    const events: string[] = [];
    let sawAbort = false;
    const port: ZamaSdkPort = {
      open: (o) => new Promise<ZamaSession>((resolve) => {
        setTimeout(() => {
          sawAbort = o.signal?.aborted === true;
          events.push(o.stealthKey === undefined ? 'late open settled (no key)' : 'late open settled (holds the stealth key)');
          resolve(okSession(events));
        }, 30);
      }),
    };
    const err = await decrypt(new ZamaBackend(port, PINNED, { openTimeoutMs: 5 }), scoped(events)).then(() => undefined, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: 'CT-1 SDK session did not open in time' });
    expect(events).toEqual(['late open settled (holds the stealth key)', 'late session closed', 'withKey settled (key scope ended)']);
    expect(sawAbort).toBe(true);
  });

  it('hands every open a live signal, aborts it on the deadline and never on a prompt open', async () => {
    const signals: AbortSignal[] = [];
    const { port } = fakePort();
    const spy: ZamaSdkPort = { open: (o) => { if (o.signal !== undefined) signals.push(o.signal); return port.open(o); } };
    await decrypt(new ZamaBackend(spy, PINNED));
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);
  });

  it('a failure of the late open is swallowed and the call still rejects with the fixed timeout error', async () => {
    const t = trackUnhandled();
    try {
      const port: ZamaSdkPort = { open: () => new Promise<ZamaSession>((_r, j) => { setTimeout(() => j(new Error('RAW late failure')), 30); }) };
      const err = await decrypt(new ZamaBackend(port, PINNED, { openTimeoutMs: 5 })).then(() => undefined, (e: unknown) => e);
      expect(err).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: 'CT-1 SDK session did not open in time' });
      await flush();
      expect(t.seen).toEqual([]);
    } finally {
      t.stop();
    }
  });

  it('a late open that settles after the bounded wait still has its session closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const events: string[] = [];
    let resolveLate: (s: ZamaSession) => void = () => undefined;
    const port: ZamaSdkPort = { open: () => new Promise<ZamaSession>((r) => { resolveLate = r; }) };
    const p = decrypt(new ZamaBackend(port, PINNED, { openTimeoutMs: 100 }), scoped(events)).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toMatchObject({ code: 'BACKEND_UNAVAILABLE' });
    expect(events).toEqual(['withKey settled (key scope ended)']);
    resolveLate(okSession(events));
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['withKey settled (key scope ended)', 'late session closed']);
  });

  it('a late open that never settles lets the call reject after the bounded extra wait, not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const port: ZamaSdkPort = { open: () => new Promise<ZamaSession>(() => undefined) };
    let settled = false;
    const p = decrypt(new ZamaBackend(port, PINNED, { openTimeoutMs: 100 })).then(() => undefined, (e: unknown) => e).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: 'CT-1 SDK session did not open in time' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an open that fails on its own (no deadline) is not delayed and its failure keeps the entry point code', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const port: ZamaSdkPort = { open: () => Promise.reject(new Error('RAW open failure')) };
    const err = await decrypt(new ZamaBackend(port, PINNED, { openTimeoutMs: 100 })).then(() => undefined, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'DECRYPT_FAILED', message: 'user decryption failed' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
