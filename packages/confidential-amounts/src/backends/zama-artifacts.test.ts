import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CtError } from '../errors.js';
import {
  ARTIFACT_REQUEST_INIT,
  assertInputProof,
  assertKeyPin,
  assertSdkHandle,
  CT1_FHE_KEY_PINS,
  fetchPinnedBlob,
  loadVerifiedFheKey,
  MAX_FHE_ARTIFACT_BYTES,
  MAX_INPUT_PROOF_BYTES,
  sha256Hex,
  ZAMA_SDK_PROVENANCE,
  type ArtifactFetch,
  type FheKeyPin,
  type PinnedBlob,
} from './zama-artifacts.js';
import { relayerOptions } from './zama-sdk.js';

const BYTES = new Uint8Array(Array.from({ length: 1000 }, (_, i) => i % 251));
const SHA = createHash('sha256').update(BYTES).digest('hex');
const URL_PK = 'https://keys.example.test/pk';
const BLOB: PinnedBlob = { id: 'pk-1', url: URL_PK, size: BYTES.length, sha256: SHA };

interface FakeRes {
  ok?: boolean;
  redirected?: boolean;
  url?: string;
  length?: string | null;
  chunks?: Uint8Array[];
  body?: null;
  readFails?: boolean;
}

function fakeFetch(r: FakeRes = {}, seen: { url: string; init: RequestInit }[] = []): ArtifactFetch {
  return (url, init) => {
    seen.push({ url, init });
    const chunks = r.chunks ?? [BYTES.slice(0, 400), BYTES.slice(400)];
    let i = 0;
    const body =
      r.body === null
        ? null
        : new ReadableStream<Uint8Array>({
            pull(c) {
              if (r.readFails === true) {
                c.error(new Error('socket reset with secret detail'));
                return;
              }
              const next = chunks[i++];
              if (next === undefined) c.close();
              else c.enqueue(next);
            },
          });
    const headers = new Headers();
    const len = r.length === undefined ? String(BYTES.length) : r.length;
    if (len !== null) headers.set('content-length', len);
    return Promise.resolve({
      ok: r.ok ?? true,
      redirected: r.redirected ?? false,
      url: r.url ?? url,
      headers,
      body,
    } as unknown as Response);
  };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof CtError ? `${e.code}:${e.message}` : 'raw';
  }
}

describe('fetchPinnedBlob', () => {
  it('returns exactly the pinned bytes with a no-cookie, no-referrer, no-redirect, no-cache GET', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const out = await fetchPinnedBlob(BLOB, { fetch: fakeFetch({}, seen) });
    expect([...out]).toEqual([...BYTES]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(URL_PK);
    expect(seen[0]?.init).toMatchObject(ARTIFACT_REQUEST_INIT);
    expect(seen[0]?.init).toMatchObject({ redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  });

  it('accepts a response without content-length or url', async () => {
    expect((await fetchPinnedBlob(BLOB, { fetch: fakeFetch({ length: null, url: '' }) })).length).toBe(BYTES.length);
  });

  it.each<[string, FakeRes, string]>([
    ['http error', { ok: false }, 'ARTIFACT_MISMATCH:artifact response refused'],
    ['redirected', { redirected: true }, 'ARTIFACT_MISMATCH:artifact response refused'],
    ['other final url', { url: 'https://evil.example/pk' }, 'ARTIFACT_MISMATCH:artifact response refused'],
    ['no body', { body: null }, 'ARTIFACT_MISMATCH:artifact response refused'],
    ['declared size differs', { length: '999' }, 'ARTIFACT_MISMATCH:artifact size mismatch'],
    ['one byte over', { length: null, chunks: [BYTES, new Uint8Array([1])] }, 'ARTIFACT_MISMATCH:artifact size mismatch'],
    ['one byte under', { length: null, chunks: [BYTES.slice(1)] }, 'ARTIFACT_MISMATCH:artifact size mismatch'],
    ['digest differs', { chunks: [new Uint8Array(BYTES.length)] }, 'ARTIFACT_MISMATCH:artifact digest mismatch'],
    ['stream error', { readFails: true }, 'BACKEND_UNAVAILABLE:artifact download failed'],
  ])('refuses: %s (fixed message, no URL or raw error)', async (_n, r, want) => {
    expect(await code(fetchPinnedBlob(BLOB, { fetch: fakeFetch(r) }))).toBe(want);
  });

  it('maps fetch failures and cancellation without leaking the raw error', async () => {
    const boom: ArtifactFetch = () => Promise.reject(new Error('ECONNREFUSED 10.0.0.1 secret'));
    expect(await code(fetchPinnedBlob(BLOB, { fetch: boom }))).toBe('BACKEND_UNAVAILABLE:artifact download failed');
    const ctl = new AbortController();
    const abortingFetch: ArtifactFetch = () => {
      ctl.abort();
      return Promise.reject(new Error('AbortError'));
    };
    expect(await code(fetchPinnedBlob(BLOB, { fetch: abortingFetch, signal: ctl.signal }))).toMatch(/^CANCELLED/);
    const ctl2 = new AbortController();
    const f = fakeFetch();
    const abortMid: ArtifactFetch = async (u, i) => {
      const r = await f(u, i);
      ctl2.abort();
      return r;
    };
    expect(await code(fetchPinnedBlob(BLOB, { fetch: abortMid, signal: ctl2.signal }))).toMatch(/^CANCELLED/);
    const ctl3 = new AbortController();
    const failAfterAbort: ArtifactFetch = async (u, i) => {
      const r = await fakeFetch({ readFails: true })(u, i);
      return {
        ...r,
        ok: true,
        redirected: false,
        url: u,
        headers: r.headers,
        body: new ReadableStream({
          pull(c) {
            ctl3.abort();
            c.error(new Error('x'));
          },
        }),
      };
    };
    expect(await code(fetchPinnedBlob(BLOB, { fetch: failAfterAbort, signal: ctl3.signal }))).toMatch(/^CANCELLED/);
  });

  it.each<[string, Partial<PinnedBlob>]>([
    ['empty id', { id: '' }],
    ['bad sha', { sha256: 'AB'.repeat(32) }],
    ['zero size', { size: 0 }],
    ['oversize', { size: MAX_FHE_ARTIFACT_BYTES + 1 }],
    ['http url', { url: 'http://keys.example.test/pk' }],
    ['credentials in url', { url: 'https://u:p@keys.example.test/pk' }],
    ['fragment', { url: 'https://keys.example.test/pk#x' }],
    ['not a url', { url: 'nope' }],
  ])('rejects a malformed pin: %s', async (_n, over) => {
    expect(await code(fetchPinnedBlob({ ...BLOB, ...over }, { fetch: fakeFetch() }))).toMatch(/^INVALID_INPUT/);
  });
});

describe('FHE key pins', () => {
  const PIN: FheKeyPin = {
    chainId: 11155111,
    relayerUrl: 'https://relayer.testnet.zama.org',
    origins: ['https://keys.example.test'],
    publicKey: BLOB,
    crs: { ...BLOB, id: 'crs-1', url: 'https://keys.example.test/crs', capacity: 2048 },
    tfhe: '1.5.3',
    kms: '0.13.10',
  };

  it('the shipped pins are unreviewed: every chain is refused (explicit qualification gap)', async () => {
    expect(CT1_FHE_KEY_PINS[11155111]?.publicKey).toBeNull();
    expect(await code(loadVerifiedFheKey(11155111, { fetch: fakeFetch() }))).toBe('ARTIFACT_UNPINNED:no reviewed FHE key pin for this chain');
    expect(await code(loadVerifiedFheKey(31337, { fetch: fakeFetch() }))).toMatch(/^ARTIFACT_UNPINNED/);
    expect(() => assertKeyPin({ ...PIN, chainId: 1 }, 11155111)).toThrow(expect.objectContaining({ code: 'ARTIFACT_UNPINNED' }));
    expect(() => assertKeyPin({ ...PIN, crs: { ...PIN.crs!, capacity: 4096 as 2048 } }, 11155111)).toThrow(CtError);
    expect(() => assertKeyPin({ ...PIN, relayerUrl: 'http://x' }, 11155111)).toThrow(CtError);
    // Origin limits: an empty or non-origin list, or a blob on another host, is refused.
    for (const origins of [[], ['http://keys.example.test'], ['https://keys.example.test/path'], ['https://other.example.test']]) {
      expect(() => assertKeyPin({ ...PIN, origins }, 11155111)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
  });

  it('refuses module versions other than the bundled provenance with a fixed-message error', async () => {
    for (const bad of [{ tfhe: '1.6.2' }, { tfhe: '1.6.0-dev' }, { kms: 'anything' }, { tfhe: 153 }, { kms: undefined }]) {
      const pin = { ...PIN, ...bad } as unknown as FheKeyPin;
      expect(() => assertKeyPin(pin, 11155111)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT', message: 'pinned FHE module versions differ from the bundled SDK provenance' }));
      expect(await code(loadVerifiedFheKey(11155111, { fetch: fakeFetch(), pins: { 11155111: pin } }))).toBe(
        'INVALID_INPUT:pinned FHE module versions differ from the bundled SDK provenance',
      );
    }
  });

  it('refuses a non-string relayer origin with a fixed-message error', async () => {
    for (const relayerUrl of [42, null, undefined, {}, ['https://relayer.testnet.zama.org']]) {
      const pin = { ...PIN, relayerUrl } as unknown as FheKeyPin;
      expect(() => assertKeyPin(pin, 11155111)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT', message: 'key relayer origin must be https' }));
      expect(await code(loadVerifiedFheKey(11155111, { fetch: fakeFetch(), pins: { 11155111: pin } }))).toBe('INVALID_INPUT:key relayer origin must be https');
    }
  });

  it('a reviewed pin yields frozen verified bytes and metadata; fetches are sequential', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const key = await loadVerifiedFheKey(11155111, { fetch: fakeFetch({ url: '' }, seen), pins: { 11155111: PIN } });
    expect(seen.map((s) => s.url)).toEqual([URL_PK, 'https://keys.example.test/crs']);
    expect(key.publicKeyBytes.id).toBe('pk-1');
    expect(key.crsBytes).toMatchObject({ id: 'crs-1', capacity: 2048 });
    expect(key.metadata).toEqual({ relayerUrl: 'https://relayer.testnet.zama.org', chainId: 11155111 });
    expect(Object.isFrozen(key) && Object.isFrozen(key.crsBytes)).toBe(true);
  });

  it('sha256Hex matches node:crypto', async () => {
    expect(await sha256Hex(new Uint8Array(BYTES))).toBe(SHA);
  });
});

describe('SDK response checks', () => {
  const handle = (o: { chain?: bigint; type?: number; version?: number; index?: number } = {}): string =>
    `0x${'ab'.repeat(21)}${(o.index ?? 0).toString(16).padStart(2, '0')}${(o.chain ?? 11155111n).toString(16).padStart(16, '0')}${(o.type ?? 5)
      .toString(16)
      .padStart(2, '0')}${(o.version ?? 0).toString(16).padStart(2, '0')}`;

  it('accepts a euint64 input handle for the chain', () => {
    expect(() => assertSdkHandle(handle(), { chainId: 11155111, kind: 'input' })).not.toThrow();
    expect(() => assertSdkHandle(handle({ index: 255 }), { chainId: 11155111, kind: 'any' })).not.toThrow();
    expect(() => assertSdkHandle(handle({ index: 255 }), { chainId: 11155111, kind: 'computed' })).not.toThrow();
  });

  it.each<[string, unknown, 'input' | 'computed' | 'any']>([
    ['not a string', 5, 'input'],
    ['short', '0x1234', 'input'],
    ['wrong chain', handle({ chain: 1n }), 'input'],
    ['wrong type (ebool)', handle({ type: 0 }), 'input'],
    ['wrong type (euint128)', handle({ type: 6 }), 'input'],
    ['unknown version', handle({ version: 1 }), 'input'],
    ['computed index for an input', handle({ index: 255 }), 'input'],
    ['input index for a computed handle', handle({ index: 0 }), 'computed'],
  ])('refuses %s', (_n, h, kind) => {
    expect(() => assertSdkHandle(h, { chainId: 11155111, kind })).toThrow(expect.objectContaining({ code: 'RESPONSE_INVALID' }));
  });

  it('bounds the input proof', () => {
    expect(() => assertInputProof('0x00')).not.toThrow();
    for (const p of [undefined, '0x', '0x0', 'beef', `0x${'00'.repeat(MAX_INPUT_PROOF_BYTES + 1)}`]) {
      expect(() => assertInputProof(p)).toThrow(expect.objectContaining({ code: 'RESPONSE_INVALID' }));
    }
    expect(() => assertInputProof(`0x${'00'.repeat(MAX_INPUT_PROOF_BYTES)}`)).not.toThrow();
  });
});

describe('relayer options mapping', () => {
  it('forces debug off and passes only the pinned fields (no retry setting: the pinned SDK ignores it)', () => {
    expect(relayerOptions(undefined)).toEqual({ debug: false });
    const k = { publicKeyBytes: { id: 'a', bytes: new Uint8Array() } } as never;
    const pins = { fheEncryptionKey: k, moduleVersions: { tfhe: '1.5.3', kms: '0.13.10', checkCompatibility: 'throw' }, timeout: 5 } as const;
    expect(relayerOptions({ ...pins, fetchRetries: 0 } as never)).toEqual({ debug: false, ...pins });
  });
});

describe('bundled SDK provenance (installed optional dependency)', () => {
  const require = createRequire(import.meta.url);
  let engineDir: string | undefined;
  try {
    engineDir = dirname(require.resolve('@fhevm/sdk/package.json'));
  } catch {
    engineDir = undefined;
  }
  const sdkDir = (() => {
    try {
      return dirname(require.resolve('@zama-fhe/sdk/package.json'));
    } catch {
      return undefined;
    }
  })();

  it.skipIf(engineDir === undefined || sdkDir === undefined)('installed versions and pinned WASM digests match the record', () => {
    const sdkPkg = JSON.parse(readFileSync(join(sdkDir!, 'package.json'), 'utf8')) as { version: string };
    const engPkg = JSON.parse(readFileSync(join(engineDir!, 'package.json'), 'utf8')) as { version: string };
    expect(sdkPkg.version).toBe(ZAMA_SDK_PROVENANCE.sdkVersion);
    expect(engPkg.version).toBe(ZAMA_SDK_PROVENANCE.engineVersion);
    for (const [rel, pin] of [
      [`wasm/tfhe/v${ZAMA_SDK_PROVENANCE.tfheWasm.version}/tfhe_bg.wasm`, ZAMA_SDK_PROVENANCE.tfheWasm],
      [`wasm/tkms/v${ZAMA_SDK_PROVENANCE.kmsWasm.version}/kms_lib_bg.wasm`, ZAMA_SDK_PROVENANCE.kmsWasm],
    ] as const) {
      const p = join(engineDir!, rel);
      expect(existsSync(p)).toBe(true);
      const b = readFileSync(p);
      expect(b.length).toBe(pin.size);
      expect(createHash('sha256').update(b).digest('hex')).toBe(pin.sha256);
    }
    const lock = JSON.parse(readFileSync(join(sdkDir!, '../../../package-lock.json'), 'utf8')) as {
      packages: Record<string, { integrity?: string }>;
    };
    expect(lock.packages['node_modules/@zama-fhe/sdk']?.integrity).toBe(ZAMA_SDK_PROVENANCE.sdkLockIntegrity);
  });
});
