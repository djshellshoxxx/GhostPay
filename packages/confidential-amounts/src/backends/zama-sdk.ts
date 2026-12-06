import type { Hex } from 'viem';
import { CtError, requireInput, type CtErrorCode } from '../errors.js';
import { assertCtChain, CT1_MANIFEST, manifestForChain, type CtManifest } from '../manifest.js';
import type { VerifiedFheKey } from './zama-artifacts.js';
import type { ZamaRequestOptions, ZamaSdkPort, ZamaSession } from './zama.js';

/** Relayer options P13-07 sets (subset of `@zama-fhe/sdk` 3.7.1 `RelayerOptions`). */
export interface ZamaRelayerPins {
  /** Verified key and CRS (`loadVerifiedFheKey`); the SDK then never fetches `v2/keyurl` or the key URLs itself. */
  readonly fheEncryptionKey?: VerifiedFheKey;
  /** Pinned WASM module versions; `checkCompatibility: 'throw'` refuses a chain whose protocol needs another. */
  readonly moduleVersions?: { readonly tfhe: '1.5.3' | '1.6.2'; readonly kms: '0.13.10'; readonly checkCompatibility: 'throw' };
  /** Default bound for each relayer request (input proof, decryption), in ms. */
  readonly timeout?: number;
}
// No retry setting: `@zama-fhe/sdk` 3.7.1 forwards only `timeout` and `debug` from relayer options to requests, so
// `@fhevm/sdk`'s defaults apply (3 fetch retries on network errors; HTTP 429 throttling retried with Retry-After until
// the request timeout). P13-07 records this as Q-REQ-1 instead of claiming zero retries.

/**
 * The subset of `@zama-fhe/sdk` 3.7.1 this package uses, loaded lazily (CT-SUP-1). Kept as a
 * function so that nothing from `@zama-fhe/*` is imported until a CT-1 session is opened.
 */
export interface ZamaSdkModules {
  /** `@zama-fhe/sdk` main entry. */
  readonly sdk: typeof import('@zama-fhe/sdk');
  /** `@zama-fhe/sdk/viem` adapter. */
  readonly adapter: typeof import('@zama-fhe/sdk/viem');
  /** `@zama-fhe/sdk/chains` presets. */
  readonly chains: typeof import('@zama-fhe/sdk/chains');
  /** Relayer factory for the chosen runtime. */
  readonly relayer: { readonly make: (options?: ZamaRelayerPins) => import('@zama-fhe/sdk').RelayerConfig };
  /** viem core. */
  readonly viem: typeof import('viem');
  /** viem accounts. */
  readonly accounts: typeof import('viem/accounts');
}

/** Options of {@link createZamaSdkPort}. */
export interface ZamaSdkPortOptions {
  /** JSON-RPC URL per chain id (your own node; a public RPC sees your addresses). */
  readonly rpcUrls: Readonly<Record<number, string>>;
  /** `node` for Node.js, `web` for browsers, `cleartext` for the local Zama cleartext executor (31337 only). */
  readonly runtime: 'node' | 'web' | 'cleartext';
  /** Module loader. Default: dynamic `import()`s. Injectable for tests. */
  readonly load?: (runtime: 'node' | 'web' | 'cleartext') => Promise<ZamaSdkModules>;
  /** Manifest for the relayer origin and chain name (default {@link CT1_MANIFEST}); use the one given to `ZamaBackend`. */
  readonly manifest?: CtManifest;
  /** P13-07 relayer pins (verified key, module versions, timeout, retries). Omitted: SDK defaults (unqualified). */
  readonly relayer?: ZamaRelayerPins;
}

/**
 * Default loader: dynamic `import()` of the pinned SDK (3.7.1). Not executed unless a CT-1
 * session is opened, so the core bundle never contains `@zama-fhe/*`.
 */
export async function loadZamaSdk(runtime: 'node' | 'web' | 'cleartext'): Promise<ZamaSdkModules> {
  const [sdk, adapter, chains, viem, accounts] = await Promise.all([
    import('@zama-fhe/sdk'),
    import('@zama-fhe/sdk/viem'),
    import('@zama-fhe/sdk/chains'),
    import('viem'),
    import('viem/accounts'),
  ]);
  if (runtime === 'node') {
    const m = await import('@zama-fhe/sdk/node');
    return { sdk, adapter, chains, viem, accounts, relayer: { make: (r) => m.node(relayerOptions(r)) } };
  }
  if (runtime === 'web') {
    const m = await import('@zama-fhe/sdk/web');
    return { sdk, adapter, chains, viem, accounts, relayer: { make: (r) => m.web(relayerOptions(r)) } };
  }
  return { sdk, adapter, chains, viem, accounts, relayer: { make: () => sdk.cleartext() } };
}

/**
 * @internal Maps {@link ZamaRelayerPins} to SDK relayer options. `debug` is forced off (it logs every round trip to the
 * console). The cast covers only the SDK's branded key types; the values are the verified bytes.
 */
export function relayerOptions(r: ZamaRelayerPins | undefined): Record<string, unknown> {
  const o: Record<string, unknown> = { debug: false };
  if (r?.fheEncryptionKey !== undefined) o['fheEncryptionKey'] = r.fheEncryptionKey;
  if (r?.moduleVersions !== undefined) o['moduleVersions'] = r.moduleVersions;
  if (r?.timeout !== undefined) o['timeout'] = r.timeout;
  return o;
}

/**
 * @internal Captures the supplied pin tuple before SDK loading. Byte arrays need their own copies: `readonly` and
 * frozen wrapper objects do not stop a caller or one SDK instance from changing the bytes used by another session.
 * The caller invokes this inside mapped() so accessor/copy failures cannot expose raw errors or key material.
 */
function snapshotRelayerPins(pins: ZamaRelayerPins | undefined): ZamaRelayerPins | undefined {
  if (pins === undefined) return undefined;
  const { fheEncryptionKey, moduleVersions, timeout } = pins;
  let key: VerifiedFheKey | undefined;
  if (fheEncryptionKey !== undefined) {
    const { publicKeyBytes, crsBytes, metadata } = fheEncryptionKey;
    const { id: publicKeyId, bytes: publicKey } = publicKeyBytes;
    const { id: crsId, capacity, bytes: crs } = crsBytes;
    const { relayerUrl, chainId } = metadata;
    key = {
      publicKeyBytes: { id: publicKeyId, bytes: new Uint8Array(publicKey) },
      crsBytes: { id: crsId, capacity, bytes: new Uint8Array(crs) },
      metadata: { relayerUrl, chainId },
    };
  }
  return {
    ...(key === undefined ? {} : { fheEncryptionKey: key }),
    ...(moduleVersions === undefined ? {} : {
      moduleVersions: { tfhe: moduleVersions.tfhe, kms: moduleVersions.kms, checkCompatibility: moduleVersions.checkCompatibility },
    }),
    ...(timeout === undefined ? {} : { timeout }),
  };
}

/**
 * @internal Runs `fn`; a failure that is not already a {@link CtError} becomes `CtError(code, message)`.
 * Raw SDK and viem errors can carry key material (viem's invalid-key error prints the key scalar) or
 * relayer details, so their messages are never propagated.
 */
async function mapped<T>(fn: () => Promise<T>, code: CtErrorCode, message: string): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof CtError) throw e;
    throw new CtError(code, message);
  }
}

/** @internal Unwraps a bigint clear value or fails. */
function asBigint(v: unknown): bigint {
  if (typeof v !== 'bigint') throw new CtError('DECRYPT_FAILED', 'unexpected decrypted value type');
  return v;
}

/**
 * Creates the default {@link ZamaSdkPort} over `@zama-fhe/sdk`.
 *
 * Each `open` builds a fresh SDK instance with in-memory storage (permits and transport keys are
 * never persisted: a persisted permit would record the stealth address in browser storage) and
 * `telemetry: false` (no `x-zama-sdk-*` usage headers, CT-SUP-3).
 * Every failure is a {@link CtError} with a fixed message (`BACKEND_UNAVAILABLE` for session setup and
 * encryption, `DECRYPT_FAILED` for user decryption, `PROOF_UNAVAILABLE` for public decryption).
 * @security [UNVERIFIED] Written against the 3.7.1 type declarations; never run against a live
 * relayer or RPC. The SDK has no per-request transport hook, so CT-DEC-2 transport isolation must be
 * done at process level (e.g. one Tor circuit per scheduled job).
 */
export function createZamaSdkPort(o: ZamaSdkPortOptions): ZamaSdkPort {
  const load = o.load ?? loadZamaSdk;
  return {
    async open({ chainId, stealthKey, fence }): Promise<ZamaSession> {
      return mapped(
        () => {
          assertCtChain(chainId, 'ct1-zama');
          const manifest = manifestForChain(chainId, o.manifest ?? CT1_MANIFEST);
          const rpcUrl = o.rpcUrls[chainId];
          requireInput(rpcUrl !== undefined && rpcUrl !== '', 'rpcUrl for this chain is required');
          const runtime = o.runtime;
          if (runtime === 'cleartext') requireInput(chainId === 31337, 'cleartext runtime is local-only');
          // Read validated scalars and copy the public key/CRS before the first await. The SDK receives the same
          // configuration even if caller-owned objects change while loading; its own writes cannot change them.
          const relayerUrl = manifest.relayerUrl;
          const name = manifest.name;
          assertDisclosedRelayer(chainId, relayerUrl);
          const pins = snapshotRelayerPins(o.relayer);
          return openSession(load, runtime, chainId, rpcUrl, { name, relayerUrl }, stealthKey, pins, fence);
        },
        'BACKEND_UNAVAILABLE',
        'could not start a CT-1 SDK session',
      );
    },
  };
}

/** The CT-1 relayer origin disclosed to users (`CT1_INFO.relayerOrigin`); kept here to avoid an import cycle. */
const DISCLOSED_RELAYER_ORIGIN = 'https://relayer.testnet.zama.org';

/**
 * The SDK contacts `relayerUrl` directly, so it must be the disclosed origin over HTTPS. Empty is allowed only as the
 * local (hardhat) preset, which uses no relayer.
 */
function assertDisclosedRelayer(chainId: number, relayerUrl: string): void {
  if (relayerUrl === '') {
    requireInput(chainId === 31337, 'manifest relayerUrl is required outside the local chain');
    return;
  }
  // Exact string match: the SDK receives this value verbatim, so no path, trailing slash or alternate spelling.
  requireInput(relayerUrl === DISCLOSED_RELAYER_ORIGIN, 'manifest relayerUrl must be the disclosed HTTPS relayer origin');
}

/** Minimal EIP-1193 provider handed to the SDK as `chain.network` and used by the viem clients. */
interface FencedProvider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

/** JSON-RPC methods that send, sign or change wallet state: never needed by encrypt or decrypt, always refused. */
const REFUSED_RPC = /^(eth_send|eth_sign|personal_|wallet_|eth_accounts$|eth_requestAccounts$)/;

/**
 * @internal P13-07 fencing. Every JSON-RPC request the SDK or viem makes (protocol reads, ACL checks, in the main
 * thread or proxied from the SDK worker) and every EIP-712 signature first calls `fence`, which throws once the lease
 * is cancelled, locked, stale or past its deadline, so revocation stops later reads and the permit signature. viem's
 * own retries are off (`retryCount: 0`). Transactions and message signatures are refused outright.
 */
function fencedSigner(
  m: ZamaSdkModules,
  rpc: { readonly url: string; readonly chain: import('viem').Chain },
  key: import('viem').PrivateKeyAccount,
  fence: () => void,
): { provider: FencedProvider; account: import('viem').LocalAccount } {
  const raw = m.viem.http(rpc.url, { retryCount: 0 })({ chain: rpc.chain, retryCount: 0 });
  const refused = (): CtError => new CtError('CAPABILITY_REFUSED', 'transactions and message signatures are refused');
  const provider: FencedProvider = {
    request: async (args) => {
      fence();
      if (REFUSED_RPC.test(args.method)) throw refused();
      return raw.request(args);
    },
  };
  const account = m.accounts.toAccount({
    address: key.address,
    signTypedData: async (p) => {
      fence();
      return key.signTypedData(p);
    },
    signMessage: () => Promise.reject(refused()),
    signTransaction: () => Promise.reject(refused()),
  });
  return { provider, account };
}

/** @internal Builds one SDK instance and wraps it as a {@link ZamaSession}. Raw errors are mapped by the caller. */
async function openSession(
  load: (runtime: 'node' | 'web' | 'cleartext') => Promise<ZamaSdkModules>,
  runtime: 'node' | 'web' | 'cleartext',
  chainId: number,
  rpcUrl: string,
  manifest: { readonly name: string; readonly relayerUrl: string },
  stealthKey: Hex | undefined,
  pins: ZamaRelayerPins | undefined,
  fence: (() => void) | undefined,
): Promise<ZamaSession> {
  fence?.();
  const m = await load(runtime);
  // A pending module load has no cancellation signal. A rejected outer caller must not cause late key conversion,
  // provider creation or SDK construction when that load eventually resolves.
  fence?.();
  const preset = chainId === 11155111 ? m.chains.sepolia : m.chains.hardhat;
  const viemChain = m.viem.defineChain({
    id: chainId,
    name: manifest.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  // The SDK's viem config requires a wallet. Sessions that only encrypt or public-decrypt get a
  // throw-away key that never signs anything bound to a user address.
  const key = m.accounts.privateKeyToAccount(stealthKey ?? m.accounts.generatePrivateKey());
  // With a fence (P13-07 qualification) the SDK and viem share one fenced EIP-1193 provider; otherwise plain HTTP.
  const f = fence === undefined ? undefined : fencedSigner(m, { url: rpcUrl, chain: viemChain }, key, fence);
  const network: string | FencedProvider = f?.provider ?? rpcUrl;
  const transport = f === undefined ? m.viem.http(rpcUrl) : m.viem.custom(f.provider, { retryCount: 0 });
  const account: import('viem').Account = f?.account ?? key;
  const chain = { ...preset, network, relayerUrl: manifest.relayerUrl };
  const publicClient = m.viem.createPublicClient({ chain: viemChain, transport });
  const walletClient = m.viem.createWalletClient({ chain: viemChain, transport, account });
  const config = m.adapter.createConfig({
    chains: [chain as typeof preset],
    publicClient,
    walletClient,
    // The chain-id key set is a union type (11155111 | 31337); only the active chain is present at runtime.
    relayers: { [chainId]: m.relayer.make(pins) } as Record<11155111 | 31337, import('@zama-fhe/sdk').RelayerConfig>,
    storage: new m.sdk.MemoryStorage(),
    telemetry: false,
  });
  const zama = new m.sdk.ZamaSDK(config);
  return {
    encrypt({ contractAddress, userAddress, value }, ro?: ZamaRequestOptions) {
      return mapped(async () => {
        const r = await zama.encrypt({ values: [{ type: 'euint64', value }], contractAddress, userAddress }, ro);
        const handle = r.encryptedValues[0];
        if (handle === undefined) throw new CtError('DECRYPT_FAILED', 'encryption returned no handle');
        return { handle, inputProof: r.inputProof };
      }, 'BACKEND_UNAVAILABLE', 'client-side encryption failed');
    },
    decryptValue({ handle, contractAddress }, ro?: ZamaRequestOptions) {
      return mapped(async () => {
        const out = await zama.decryption.decryptValues([{ encryptedValue: handle, contractAddress }], ro);
        return asBigint(out[handle]);
      }, 'DECRYPT_FAILED', 'user decryption failed');
    },
    decryptPublic(handle: Hex, ro?: ZamaRequestOptions) {
      return mapped(async () => {
        const r = await zama.decryption.decryptPublicValues([handle], ro);
        return { cleartext: asBigint(r.clearValues[handle]), decryptionProof: r.decryptionProof };
      }, 'PROOF_UNAVAILABLE', 'public decryption proof unavailable');
    },
    close() {
      try {
        zama.terminate();
      } catch {
        // Best effort: a failing terminate must not surface a raw SDK error.
      }
    },
  };
}
