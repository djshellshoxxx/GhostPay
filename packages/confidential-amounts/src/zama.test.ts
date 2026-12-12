import { describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, type Hex } from 'viem';
import { ROUTER_ABI, TOKEN_ABI } from './abi.js';
import { CT1_INFO, ZamaBackend, type ZamaSdkPort, type ZamaSession } from './backends/zama.js';
import { createZamaSdkPort, loadZamaSdk, type ZamaSdkModules } from './backends/zama-sdk.js';
import { NOT_PROTECTED_KEYS } from './copy.js';
import { CtError } from './errors.js';
import { CT1_MANIFEST, type CtManifest } from './manifest.js';
import { DEST, NOW, PAYER, ROUTER, STEALTH, STEALTH_KEY, TOKEN, makeSigner, payParams } from './fixtures.testutil.js';
import type { StealthSigner } from './types.js';
import { evidence, fakeChains, publicDecryption } from './backends/zama.testutil.js';

/** Known-answer CT-1 evidence (P13-15): ZamaBackend checks every handle and proof structurally. */
const { handle: H, inputProof: PROOF } = evidence(11155111);
/** A computed euint64 handle of Sepolia (an unwrap request id) and its KMS public-decryption proof. */
const { handle: REQ, decryptionProof: DPROOF } = publicDecryption(11155111);
/** A synthetic verified key (the real ~50 MB key is never fetched in tests). */
const KEY = {
  publicKeyBytes: { id: 'pk', bytes: new Uint8Array([1, 2, 3]) },
  crsBytes: { id: 'crs', capacity: 2048 as const, bytes: new Uint8Array([4, 5, 6]) },
  metadata: { relayerUrl: 'https://relayer.testnet.zama.org', chainId: 11155111 },
};
/** The shipped manifest pins no GhostPay contract (fail closed); these tests pin ROUTER and TOKEN on every chain. */
const PINNED: CtManifest = {
  ...CT1_MANIFEST,
  chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
};

interface Rec {
  opens: { chainId: number; stealthKey?: Hex; purpose?: string }[];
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
          return Promise.resolve({ handle: H, inputProof: PROOF });
        },
        decryptValue: () => Promise.resolve(777n),
        decryptPublic: () => Promise.resolve({ cleartext: 55n, decryptionProof: DPROOF }),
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
    expect(d.args?.[2]).toBe(H);
    expect(d.args?.[3]).toBe(PROOF);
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
    expect(rec.opens).toEqual([{ chainId: 11155111, stealthKey: STEALTH_KEY, purpose: 'decrypt' }]);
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
    const tx = await new ZamaBackend(port, PINNED).finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: REQ });
    expect(decodeFunctionData({ abi: TOKEN_ABI, data: tx.data }).args).toEqual([REQ, 55n, DPROOF]);
    expect(rec.opens).toEqual([{ chainId: 11155111, purpose: 'decrypt' }]);
    expect(rec.closed).toBe(1);
  });

  it('finalizeUnwrap maps failures to PROOF_UNAVAILABLE', async () => {
    const { port } = fakePort({ decryptPublic: () => Promise.reject(new Error('x')) });
    await expect(new ZamaBackend(port, PINNED).finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: REQ })).rejects.toMatchObject({ code: 'PROOF_UNAVAILABLE' });
    const { port: p2 } = fakePort({ decryptPublic: () => Promise.reject(new CtError('ACL_DENIED', 'x')) });
    await expect(new ZamaBackend(p2, PINNED).finalizeUnwrap({ chainId: 11155111, token: TOKEN, requestId: REQ })).rejects.toMatchObject({ code: 'ACL_DENIED' });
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

describe('CT-1 operation input snapshots', () => {
  it('checks the same operator that is encoded when given a changing accessor', () => {
    let reads = 0;
    const input = {
      chainId: 11155111, token: TOKEN, until: NOW + 60, nowSec: NOW,
      get operator() { reads++; return reads === 1 ? DEST : ROUTER; },
    };
    expect(() => new ZamaBackend(fakePort().port, PINNED).buildSetOperator(input))
      .toThrow(expect.objectContaining({ code: 'MANIFEST_MISMATCH' }));
    expect(reads).toBe(1);
  });

  it('keeps the checked decrypt handle and chain while waiting for the signer', async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const signer: StealthSigner = {
      address: STEALTH,
      withKey: async (fn) => { await ready; return fn(STEALTH_KEY); },
    };
    const decryptValue = vi.fn(() => Promise.resolve(777n));
    const { port, rec } = fakePort({ decryptValue });
    const checkHandle = vi.fn();
    port.checkHandle = checkHandle;
    const input = { chainId: 11155111, contract: TOKEN, handle: H, signer };
    const pending = new ZamaBackend(port).userDecrypt(input);
    Object.assign(input, { chainId: 1, contract: DEST, handle: '0x1' });
    release();
    await expect(pending).resolves.toBe(777n);
    expect(checkHandle).toHaveBeenCalledExactlyOnceWith(H);
    expect(rec.opens).toEqual([{ chainId: 11155111, stealthKey: STEALTH_KEY, purpose: 'decrypt' }]);
    expect(decryptValue).toHaveBeenCalledExactlyOnceWith({ handle: H, contractAddress: TOKEN });
  });

  it('uses one checked unwrap request through decryption and calldata construction', async () => {
    const input = { chainId: 11155111, token: TOKEN, requestId: REQ };
    const decryptPublic = vi.fn(() => {
      input.requestId = `0x${'cc'.repeat(32)}`;
      return Promise.resolve({ cleartext: 55n, decryptionProof: DPROOF });
    });
    const { port } = fakePort({ decryptPublic });
    const checkHandle = vi.fn();
    port.checkHandle = checkHandle;
    const pending = new ZamaBackend(port, PINNED).finalizeUnwrap(input);
    input.requestId = `0x${'dd'.repeat(32)}`;
    const tx = await pending;
    expect(checkHandle).toHaveBeenCalledExactlyOnceWith(REQ);
    expect(decryptPublic).toHaveBeenCalledExactlyOnceWith(REQ);
    expect(decodeFunctionData({ abi: TOKEN_ABI, data: tx.data }).args).toEqual([REQ, 55n, DPROOF]);
  });

  it('binds payment calldata to the validated terms across encryption', async () => {
    const { port, rec } = fakePort();
    const input = { ...payParams({ chainId: 11155111, gross: 700n, bufferWei: 9n }) };
    const original = { ...input };
    const pending = new ZamaBackend(port, PINNED).buildPayCalldata(input);
    Object.assign(input, {
      router: DEST, token: DEST, stealth: PAYER, payer: DEST, gross: 9_000n,
      deadline: original.deadline + 1n, bufferWei: 99n, viewTag: 1,
      ephemeralPubKey: `0x03${'22'.repeat(32)}`,
    });
    const tx = await pending;
    expect(tx.to).toBe(ROUTER);
    expect(tx.value).toBe(original.bufferWei);
    expect(decodeFunctionData({ abi: ROUTER_ABI, data: tx.data }).args).toEqual([
      TOKEN, STEALTH, H, PROOF, original.deadline, original.bufferWei, original.ephemeralPubKey, '0xab',
    ]);
    expect(rec.encrypted).toEqual([{ contractAddress: ROUTER, userAddress: PAYER, value: original.gross }]);
  });

  it('encrypts the validated amount while opening a session', async () => {
    const { port, rec } = fakePort();
    const input = { chainId: 11155111, contract: ROUTER, user: PAYER, amount: 7n };
    const pending = new ZamaBackend(port, PINNED).encryptAmount(input);
    Object.assign(input, { chainId: 1, contract: DEST, user: DEST, amount: -1n });
    await pending;
    expect(rec.opens).toEqual([{ chainId: 11155111 }]);
    expect(rec.encrypted).toEqual([{ contractAddress: ROUTER, userAddress: PAYER, value: 7n }]);
    expect(rec.closed).toBe(1);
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
          return Promise.resolve({ clearValues: { [H]: 9n }, decryptionProof: DPROOF, abiEncodedClearValues: '0x' });
        }),
      },
      // The SDK key cache read-back (P13-25c): it holds the key the session was configured with.
      relayer: { fetchFheEncryptionKeyBytes: vi.fn(() => Promise.resolve(KEY)) },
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
      chains: fakeChains(),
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
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(modules), relayer: { fheEncryptionKey: KEY } });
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
    expect(await s.decryptPublic(H)).toEqual({ cleartext: 9n, decryptionProof: DPROOF });
    s.close();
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

  it('rejects unexpected decrypted value types and empty encryption results; unpinned Sepolia encryption fails closed', async () => {
    const { modules, zama } = fakeModules();
    zama.decryption.decryptValues.mockResolvedValueOnce({ [H]: 'text' as unknown as bigint });
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'web', load: () => Promise.resolve(modules) });
    const s = await port.open({ chainId: 11155111 });
    await expect(s.decryptValue({ handle: H, contractAddress: TOKEN })).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
    // No verified key: the SDK is never asked to fetch a relayer-named one (P13-18).
    await expect(s.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 1n })).rejects.toMatchObject({ code: 'ARTIFACT_UNPINNED' });
    expect(zama.encrypt).not.toHaveBeenCalled();
    // An encryption without a handle is an encryption failure (P13-26), not a decryption one.
    zama.encrypt.mockResolvedValueOnce({ encryptedValues: [], inputProof: PROOF });
    const local = createZamaSdkPort({ rpcUrls: { 31337: 'http://127.0.0.1:8545' }, runtime: 'web', load: () => Promise.resolve(modules) });
    await expect((await local.open({ chainId: 31337 })).encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 1n })).rejects.toMatchObject({
      code: 'BACKEND_UNAVAILABLE',
      message: 'encryption returned no handle',
    });
  });

  it('fenced sessions: every RPC request and permit signature checks the fence; sends, transactions and messages are refused', async () => {
    const realViem = await import('viem');
    const realAccounts = await import('viem/accounts');
    const { modules, calls } = fakeModules();
    const rpc: string[] = [];
    const httpOpts: unknown[] = [];
    const m = {
      ...modules,
      accounts: realAccounts,
      viem: {
        ...realViem,
        http: (url: string, o?: unknown) => {
          httpOpts.push([url, o]);
          return () => ({ request: ({ method }: { method: string }) => (rpc.push(method), Promise.resolve('0xaa36a7')) });
        },
      },
    } as unknown as ZamaSdkModules;
    let allow = true;
    let fences = 0;
    const fence = (): void => {
      fences += 1;
      if (!allow) throw new CtError('SESSION_LOCKED', 'session is locked');
    };
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(m) });
    await port.open({ chainId: 11155111, stealthKey: STEALTH_KEY, fence });
    const cfg = calls['config']?.[0] as {
      chains: { network: { request: (a: { method: string; params?: unknown }) => Promise<unknown> } }[];
      walletClient: import('viem').WalletClient;
      publicClient: import('viem').PublicClient;
    };
    const provider = cfg.chains[0]!.network;
    expect(httpOpts).toEqual([['http://rpc.invalid', { retryCount: 0 }]]); // no default (retrying) transport is built
    expect(await provider.request({ method: 'eth_chainId' })).toBe('0xaa36a7');
    expect(await cfg.publicClient.getChainId()).toBe(11155111); // viem clients use the same fenced provider
    for (const method of ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'eth_signTypedData_v4', 'personal_sign', 'wallet_addEthereumChain']) {
      await expect(provider.request({ method, params: [] })).rejects.toMatchObject({ code: 'CAPABILITY_REFUSED' });
    }
    expect(rpc).toEqual(['eth_chainId', 'eth_chainId']);
    const account = cfg.walletClient.account!;
    expect(account.address).toBe(realAccounts.privateKeyToAccount(STEALTH_KEY).address);
    const typed = { domain: { name: 'x', chainId: 11155111 }, types: { T: [{ name: 'a', type: 'uint256' }] }, primaryType: 'T', message: { a: 1n } } as const;
    expect(await cfg.walletClient.signTypedData({ account, ...typed })).toBe(await realAccounts.privateKeyToAccount(STEALTH_KEY).signTypedData(typed));
    await expect(cfg.walletClient.signMessage({ account, message: 'x' })).rejects.toMatchObject({ code: 'CAPABILITY_REFUSED' });
    await expect(account.signTransaction!({ chainId: 11155111, to: TOKEN, value: 0n, gas: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, nonce: 0 })).rejects.toMatchObject({
      code: 'CAPABILITY_REFUSED',
    });
    const before = fences;
    allow = false; // lease revoked mid-operation
    await expect(provider.request({ method: 'eth_call', params: [] })).rejects.toMatchObject({ code: 'SESSION_LOCKED' });
    await expect(cfg.walletClient.signTypedData({ account, ...typed })).rejects.toMatchObject({ code: 'SESSION_LOCKED' });
    expect(fences).toBe(before + 2);
    expect(rpc).toEqual(['eth_chainId', 'eth_chainId']); // nothing reached the RPC after revocation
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
