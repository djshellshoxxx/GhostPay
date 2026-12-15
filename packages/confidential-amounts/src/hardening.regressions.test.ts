import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, type Hex } from 'viem';
import { ROUTER_ABI, TOKEN_ABI } from './abi.js';
import { CleartextBackend } from './backends/cleartext.js';
import { CleartextLedger } from './backends/ledger.js';
import { ZamaBackend, type ZamaSdkPort, type ZamaSession } from './backends/zama.js';
import { fetchPinnedBlob, sha256Hex } from './backends/zama-artifacts.js';
import { createZamaSdkPort, type ZamaSdkModules } from './backends/zama-sdk.js';
import { evidence, fakeChains } from './backends/zama.testutil.js';
import {
  encodeConfidentialTransfer,
  encodeFinalizeUnwrap,
  encodePayConfidential,
  encodeSetOperator,
  encodeUnwrap,
  validatePayParams,
} from './calldata.js';
import { CtError } from './errors.js';
import { exactRecord } from './future/p13/strict.js';
import { CT1_MANIFEST, type CtManifest } from './manifest.js';
import { DEST, EPH, FEE_RECIPIENT, NOW, PAYER, ROUTER, STEALTH, STEALTH_KEY, TOKEN, counterRandom, makeSigner, payParams } from './fixtures.testutil.js';
import type { CtPayParams, StealthSigner } from './types.js';

const { handle: KAT_HANDLE, inputProof: KAT_PROOF } = evidence(11155111);
const PINNED_MANIFEST: CtManifest = {
  ...CT1_MANIFEST,
  chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
};

const KEY = {
  publicKeyBytes: { id: 'pk', bytes: new Uint8Array([1, 2, 3]) },
  crsBytes: { id: 'crs', capacity: 2048 as const, bytes: new Uint8Array([4, 5, 6]) },
  metadata: { relayerUrl: 'https://relayer.testnet.zama.org', chainId: 11155111 },
};

function makeFakeSdkModules(opts?: {
  httpRecorder?: (url: string, o?: unknown) => void;
  fetchKey?: () => Promise<unknown>;
}): { modules: ZamaSdkModules; zama: { encrypt: ReturnType<typeof vi.fn> } } {
  const zama = {
    encrypt: vi.fn(() => Promise.resolve({ encryptedValues: [KAT_HANDLE], inputProof: KAT_PROOF })),
    decryption: {
      decryptValues: vi.fn(() => Promise.resolve({ [KAT_HANDLE]: 10n })),
      decryptPublicValues: vi.fn(() => Promise.resolve({ clearValues: { [KAT_HANDLE]: 10n }, decryptionProof: KAT_PROOF })),
    },
    relayer: { fetchFheEncryptionKeyBytes: opts?.fetchKey ?? (() => Promise.resolve(KEY)) },
    terminate: vi.fn(),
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
    adapter: { createConfig: (c: unknown) => c },
    chains: fakeChains(),
    relayer: { make: () => ({ type: 'fake' }) },
    viem: {
      defineChain: (c: unknown) => c,
      http: (u: string, o?: unknown) => {
        opts?.httpRecorder?.(u, o);
        return () => ({ request: () => Promise.resolve('0xaa36a7') });
      },
      custom: (p: unknown) => p,
      createPublicClient: (c: unknown) => ({ public: c }),
      createWalletClient: (c: unknown) => ({ wallet: c }),
    },
    accounts: {
      privateKeyToAccount: () => ({ address: STEALTH, signTypedData: () => Promise.resolve('0x01' as Hex) }),
      toAccount: (a: unknown) => a,
      generatePrivateKey: () => STEALTH_KEY,
    },
  } as unknown as ZamaSdkModules;
  return { modules, zama };
}

describe('minimal FHE security and compatibility regressions', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('strict.ts: exactRecord uses null-prototype frozen records and does not inherit Object.prototype keys', () => {
    expect(() => exactRecord({}, ['toString'], [], 'P13_RECORD_INVALID')).toThrow();
    const rec = exactRecord({ alpha: 42 }, ['alpha'], ['beta'], 'P13_RECORD_INVALID');
    expect(Object.getPrototypeOf(rec)).toBeNull();
    expect(Object.isFrozen(rec)).toBe(true);
    expect(rec['alpha']).toBe(42);
  });

  it('zama-artifacts.ts: sync throws from reader.cancel() do not mask stream outcomes', async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const digest = await sha256Hex(payload);
    const pin = { id: 'pk', url: 'https://keys.invalid/pk.bin', size: 4, sha256: digest };

    const okBody = {
      getReader: () => {
        let done = false;
        return {
          read: () => {
            if (!done) {
              done = true;
              return Promise.resolve({ value: payload, done: false });
            }
            return Promise.resolve({ value: undefined, done: true });
          },
          cancel: () => {
            throw new Error('sync cancel explosion');
          },
        };
      },
    } as unknown as ReadableStream<Uint8Array>;

    const okFetch = () => Promise.resolve({ ok: true, redirected: false, url: pin.url, headers: new Headers(), body: okBody } as Response);
    expect(await fetchPinnedBlob(pin, { fetch: okFetch })).toEqual(payload);

    const errBody = {
      getReader: () => ({
        read: () => Promise.reject(new Error('network read fail')),
        cancel: () => {
          throw new Error('sync cancel explosion');
        },
      }),
    } as unknown as ReadableStream<Uint8Array>;
    const errFetch = () => Promise.resolve({ ok: true, redirected: false, url: pin.url, headers: new Headers(), body: errBody } as Response);
    await expect(fetchPinnedBlob(pin, { fetch: errFetch })).rejects.toMatchObject({ code: 'BACKEND_UNAVAILABLE' });
  });

  it('zama.ts: userDecrypt redacts raw errors from signer.withKey', async () => {
    const port: ZamaSdkPort = {
      open: () =>
        Promise.resolve({
          encrypt: () => Promise.resolve({ handle: KAT_HANDLE, inputProof: KAT_PROOF }),
          decryptValue: () => Promise.resolve(1n),
          decryptPublic: () => Promise.resolve({ cleartext: 1n, decryptionProof: KAT_PROOF }),
          close: () => undefined,
        }),
    };
    const backend = new ZamaBackend(port, PINNED_MANIFEST);
    const leakingSigner: StealthSigner = {
      address: PAYER,
      withKey: () => Promise.reject(new Error('raw private scalar 0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')),
    };
    await expect(backend.userDecrypt({ chainId: 11155111, contract: TOKEN, handle: KAT_HANDLE, signer: leakingSigner })).rejects.toMatchObject({
      code: 'DECRYPT_FAILED',
      message: 'user decryption failed',
    });
  });

  it('zama.ts: bounds hanging port.open() and closes late-resolving sessions', async () => {
    vi.useFakeTimers();
    const closeSpy = vi.fn();
    let resolveOpen!: (s: ZamaSession) => void;
    const port: ZamaSdkPort = {
      open: () =>
        new Promise<ZamaSession>((resolve) => {
          resolveOpen = resolve;
        }),
    };
    const backend = new ZamaBackend(port, PINNED_MANIFEST);
    const pending = backend.buildPayCalldata(payParams({ chainId: 11155111 }));
    await Promise.all([
      expect(pending).rejects.toMatchObject({ code: 'BACKEND_UNAVAILABLE' }),
      vi.advanceTimersByTimeAsync(60_000),
    ]);
    resolveOpen({
      encrypt: () => Promise.resolve({ handle: KAT_HANDLE, inputProof: KAT_PROOF }),
      decryptValue: () => Promise.resolve(1n),
      decryptPublic: () => Promise.resolve({ cleartext: 1n, decryptionProof: KAT_PROOF }),
      close: closeSpy,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  }, 2_000);

  it('zama-sdk.ts: forwards relayer.timeout to viem HTTP transport without changing default options', async () => {
    const defaultHttpOpts: [string, unknown][] = [];
    const { modules: m1 } = makeFakeSdkModules({ httpRecorder: (u, o) => defaultHttpOpts.push([u, o]) });
    const defaultPort = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(m1) });
    await defaultPort.open({ chainId: 11155111, purpose: 'decrypt' });
    expect(defaultHttpOpts).toEqual([['http://rpc.invalid', undefined]]);

    const timedHttpOpts: [string, unknown][] = [];
    const { modules: m2 } = makeFakeSdkModules({ httpRecorder: (u, o) => timedHttpOpts.push([u, o]) });
    const timedPort = createZamaSdkPort({
      rpcUrls: { 11155111: 'http://rpc.invalid' },
      runtime: 'node',
      load: () => Promise.resolve(m2),
      relayer: { timeout: 12_345 },
    });
    await timedPort.open({ chainId: 11155111, purpose: 'decrypt' });
    await timedPort.open({ chainId: 11155111, stealthKey: STEALTH_KEY, fence: () => undefined });
    expect(timedHttpOpts).toEqual([
      ['http://rpc.invalid', { timeout: 12_345 }],
      ['http://rpc.invalid', { retryCount: 0, timeout: 12_345 }],
    ]);

    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 2_147_483_648]) {
      const badPort = createZamaSdkPort({
        rpcUrls: { 11155111: 'http://rpc.invalid' },
        runtime: 'node',
        load: () => Promise.resolve(m2),
        relayer: { timeout: badTimeout },
      });
      await expect(badPort.open({ chainId: 11155111, purpose: 'decrypt' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
  });

  it('zama-sdk.ts: bounds hanging fetchFheEncryptionKeyBytes() and recovers keyInUse on subsequent calls', async () => {
    vi.useFakeTimers();
    let hangOnce = true;
    const { modules } = makeFakeSdkModules({
      fetchKey: () => {
        if (hangOnce) {
          hangOnce = false;
          return new Promise(() => undefined);
        }
        return Promise.resolve(KEY);
      },
    });
    const port = createZamaSdkPort({
      rpcUrls: { 11155111: 'http://rpc.invalid' },
      runtime: 'node',
      load: () => Promise.resolve(modules),
      relayer: { fheEncryptionKey: KEY, timeout: 5_000 },
    });
    const session = await port.open({ chainId: 11155111 });
    const first = session.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 10n });
    await Promise.all([
      expect(first).rejects.toMatchObject({ code: 'BACKEND_UNAVAILABLE' }),
      vi.advanceTimersByTimeAsync(5_000),
    ]);
    await expect(session.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 10n })).resolves.toMatchObject({
      handle: KAT_HANDLE,
    });
  }, 2_000);

  it('calldata.ts: snapshots input getters once across all encode helpers', () => {
    const trap = <T>(first: T, mutated: T): { get: () => T; reads: () => number } => {
      let n = 0;
      return {
        get: () => (++n === 1 ? first : mutated),
        reads: () => n,
      };
    };

    const opUntil = trap(NOW + 100, 0);
    const txOp = encodeSetOperator({
      token: TOKEN,
      operator: ROUTER,
      get until() { return opUntil.get(); },
      nowSec: NOW,
    });
    expect(opUntil.reads()).toBe(1);
    expect(decodeFunctionData({ abi: TOKEN_ABI, data: txOp.data }).args[1]).toBe(NOW + 100);

    const vBuf = trap(50n, 999999n);
    expect(validatePayParams({ ...payParams({ bufferWei: 50n }), get bufferWei() { return vBuf.get(); } }).router).toBe(ROUTER);
    expect(vBuf.reads()).toBe(1);

    const pBuf = trap(50n, 999999n);
    const pDeadline = trap(BigInt(NOW + 100), 1n);
    const pView = trap(0xab, 0xff);
    const pEph = trap<Hex>(EPH, '0xdead');
    const basePay: CtPayParams = {
      ...payParams({ bufferWei: 50n }),
      get deadline() { return pDeadline.get(); },
      get bufferWei() { return pBuf.get(); },
      get ephemeralPubKey() { return pEph.get(); },
      get viewTag() { return pView.get(); },
    };
    const encHandle = trap<Hex>(KAT_HANDLE, `0x${'00'.repeat(32)}`);
    const encProof = trap<Hex>(KAT_PROOF, '0x');
    const txPay = encodePayConfidential(basePay, {
      get handle() { return encHandle.get(); },
      get inputProof() { return encProof.get(); },
    });
    expect(txPay.value).toBe(50n);
    expect(pBuf.reads()).toBe(1);
    expect(pDeadline.reads()).toBe(1);
    expect(pView.reads()).toBe(1);
    expect(pEph.reads()).toBe(1);
    expect(encHandle.reads()).toBe(1);
    expect(encProof.reads()).toBe(1);
    expect(decodeFunctionData({ abi: ROUTER_ABI, data: txPay.data }).args[2]).toBe(KAT_HANDLE);

    const xferHandle = trap<Hex>(KAT_HANDLE, `0x${'00'.repeat(32)}`);
    const txXfer = encodeConfidentialTransfer({ token: TOKEN, to: DEST, get amountHandle() { return xferHandle.get(); } });
    expect(decodeFunctionData({ abi: TOKEN_ABI, data: txXfer.data }).args[1]).toBe(KAT_HANDLE);

    const uwHandle = trap<Hex>(KAT_HANDLE, `0x${'00'.repeat(32)}`);
    const txUw = encodeUnwrap({ token: TOKEN, from: PAYER, to: DEST, get amountHandle() { return uwHandle.get(); } });
    expect(decodeFunctionData({ abi: TOKEN_ABI, data: txUw.data }).args[2]).toBe(KAT_HANDLE);

    const finClear = trap(42n, 0n);
    const txFin = encodeFinalizeUnwrap({ token: TOKEN, requestId: KAT_HANDLE, get cleartext() { return finClear.get(); }, decryptionProof: KAT_PROOF });
    expect(decodeFunctionData({ abi: TOKEN_ABI, data: txFin.data }).args[1]).toBe(42n);
  });

  it('cleartext.ts & ledger.ts: zero-handle skips signer.withKey, normalizes uppercase handles, and refuses duplicate token deploy', async () => {
    const ledger = new CleartextLedger(counterRandom());
    ledger.deployToken(TOKEN);
    expect(() => ledger.deployToken(TOKEN.toLowerCase() as `0x${string}`)).toThrow(CtError);
    ledger.deployRouter(ROUTER, FEE_RECIPIENT, [TOKEN]);
    ledger.wrap(TOKEN, PAYER, 500n);

    const toUpperHex = (h: Hex): Hex => `0x${h.slice(2).toUpperCase()}`;
    const backend = new CleartextBackend(ledger);
    const signer = makeSigner();
    const zeroHandle: Hex = `0x${'00'.repeat(32)}`;
    expect(await backend.userDecrypt({ chainId: 31337, contract: TOKEN, handle: zeroHandle, signer })).toBe(0n);
    expect(signer.calls).toBe(0);

    const lowHandle = ledger.confidentialBalanceOf(TOKEN, PAYER);
    const upperHandle = toUpperHex(lowHandle);
    expect(ledger.peek(upperHandle)).toBe(500n);
    expect(ledger.isAllowed(upperHandle, PAYER)).toBe(true);
    expect(ledger.userDecrypt(upperHandle, PAYER, TOKEN)).toBe(500n);

    const uwRx = ledger.execute(encodeUnwrap({ token: TOKEN, from: PAYER, to: DEST, amountHandle: upperHandle }), PAYER, NOW);
    const upperReq = toUpperHex(uwRx.returned!);
    const dec = ledger.publicDecrypt(upperReq);
    expect(dec.cleartext).toBe(500n);
    ledger.execute(encodeFinalizeUnwrap({ token: TOKEN, requestId: upperReq, cleartext: dec.cleartext, decryptionProof: dec.proof }), DEST, NOW);
    expect(ledger.underlyingOf(TOKEN, DEST)).toBe(500n);

    ledger.wrap(TOKEN, PAYER, 400n);
    ledger.execute(backend.buildSetOperator({ chainId: 31337, token: TOKEN, operator: ROUTER, until: NOW + 100, nowSec: NOW }), PAYER, NOW);
    const { handle: encHandle, inputProof } = ledger.registerInput(PAYER, ROUTER, 400n);
    const payTx = encodePayConfidential(payParams({ gross: 400n, bufferWei: 0n }), {
      handle: toUpperHex(encHandle),
      inputProof,
    });
    const payRx = ledger.execute(payTx, PAYER, NOW);
    const upperSent = toUpperHex(payRx.returned!);
    expect(ledger.userDecrypt(upperSent, STEALTH, TOKEN)).toBe(399n);
  });
});
