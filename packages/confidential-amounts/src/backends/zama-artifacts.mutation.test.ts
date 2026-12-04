import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CtError } from '../errors.js';
import { fetchPinnedBlob, loadVerifiedFheKey, type ArtifactFetch, type FheKeyPin, type PinnedBlob } from './zama-artifacts.js';

const CHAIN_ID = 11155111;
const ORIGIN = 'https://keys.example.test';
const PK_URL = `${ORIGIN}/pk`;
const CRS_URL = `${ORIGIN}/crs`;
const PK_BYTES = new Uint8Array([1, 2, 3, 4]);
const CRS_BYTES = new Uint8Array([5, 6, 7]);
const OTHER_BYTES = new Uint8Array([8, 9, 10, 11]);
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type FixturePin = Mutable<Omit<FheKeyPin, 'origins' | 'publicKey' | 'crs'>> & {
  origins: string[];
  publicKey: Mutable<PinnedBlob>;
  crs: Mutable<PinnedBlob> & { capacity: 2048 };
};
interface HeldFetch {
  fetch: ArtifactFetch;
  entered: Promise<void>;
  resolve: (value: Response) => void;
  requests: { url: string; init: RequestInit }[];
}

function fixturePin(): FixturePin {
  return {
    chainId: CHAIN_ID,
    relayerUrl: 'https://relayer.testnet.zama.org',
    origins: [ORIGIN],
    publicKey: { id: 'pk-1', url: PK_URL, size: PK_BYTES.length, sha256: hash(PK_BYTES) },
    crs: { id: 'crs-1', url: CRS_URL, size: CRS_BYTES.length, sha256: hash(CRS_BYTES), capacity: 2048 as const },
    tfhe: '1.5.3' as const,
    kms: '0.13.10' as const,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function response(bytes: Uint8Array<ArrayBuffer>, url: string): Response {
  const res = new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } });
  Object.defineProperty(res, 'url', { value: url });
  return res;
}

function heldFetch(): HeldFetch {
  const first = deferred<Response>();
  const entered = deferred<void>();
  const requests: { url: string; init: RequestInit }[] = [];
  const fetch: ArtifactFetch = (url, init) => {
    requests.push({ url, init });
    if (requests.length === 1) {
      entered.resolve();
      return first.promise;
    }
    return Promise.resolve(response(CRS_BYTES, url));
  };
  return { fetch, entered: entered.promise, resolve: first.resolve, requests };
}

async function outcome(pending: Promise<unknown>): Promise<string> {
  try {
    await pending;
    return 'ok';
  } catch (error) {
    return error instanceof CtError ? `${error.code}:${error.message}` : 'raw';
  }
}

describe('single artifact pin binding across pending downloads', () => {
  it('rejects a final URL substituted after the request starts', async () => {
    const blob = fixturePin().publicKey;
    const held = heldFetch();
    const result = outcome(fetchPinnedBlob(blob, { fetch: held.fetch }));
    await held.entered;
    blob.url = 'https://other.example.test/pk';
    held.resolve(response(PK_BYTES, blob.url));
    expect(await result).toBe('ARTIFACT_MISMATCH:artifact response refused');
    expect(held.requests.map((r) => r.url)).toEqual([PK_URL]);
  });

  it('rejects a digest substituted after the request starts', async () => {
    const blob = fixturePin().publicKey;
    const held = heldFetch();
    const result = outcome(fetchPinnedBlob(blob, { fetch: held.fetch }));
    await held.entered;
    blob.sha256 = hash(OTHER_BYTES);
    held.resolve(response(OTHER_BYTES, PK_URL));
    expect(await result).toBe('ARTIFACT_MISMATCH:artifact digest mismatch');
  });

  it.each([-1, 1])('retains the original size when the caller changes it by %i byte', async (delta) => {
    const blob = fixturePin().publicKey;
    const held = heldFetch();
    const result = outcome(fetchPinnedBlob(blob, { fetch: held.fetch }));
    await held.entered;
    const changed = new Uint8Array(PK_BYTES.length + delta).fill(12);
    blob.size = changed.length;
    blob.sha256 = hash(changed);
    held.resolve(response(changed, PK_URL));
    expect(await result).toBe('ARTIFACT_MISMATCH:artifact size mismatch');
  });

  it('still accepts the original pinned artifact after caller fields change', async () => {
    const blob = fixturePin().publicKey;
    const held = heldFetch();
    const pending = fetchPinnedBlob(blob, { fetch: held.fetch });
    await held.entered;
    blob.url = 'https://other.example.test/pk';
    blob.size = 1;
    blob.sha256 = '00'.repeat(32);
    held.resolve(response(PK_BYTES, PK_URL));
    expect(await pending).toEqual(PK_BYTES);
  });

  it('reads a changing descriptor digest only once before validation', async () => {
    const blob = fixturePin().publicKey;
    let reads = 0;
    Object.defineProperty(blob, 'sha256', { get: () => ++reads === 1 ? hash(PK_BYTES) : hash(OTHER_BYTES) });
    const held = heldFetch();
    const result = outcome(fetchPinnedBlob(blob, { fetch: held.fetch }));
    await held.entered;
    held.resolve(response(OTHER_BYTES, PK_URL));
    expect(await result).toBe('ARTIFACT_MISMATCH:artifact digest mismatch');
    expect(reads).toBe(1);
  });

  it('does not let replacement options erase cancellation of the original signal', async () => {
    const original = new AbortController();
    const replacement = new AbortController();
    const held = heldFetch();
    const options = { fetch: held.fetch, signal: original.signal };
    const result = outcome(fetchPinnedBlob(fixturePin().publicKey, options));
    await held.entered;
    original.abort();
    options.signal = replacement.signal;
    // Deliberately ignore abort in the fake: the helper must retain the original signal.
    held.resolve(response(PK_BYTES, PK_URL));
    expect(await result).toBe('CANCELLED:artifact download cancelled');
    expect(held.requests[0]?.init.signal).toBe(original.signal);
  });

  it('ignores an aborted replacement signal while the original signal is active', async () => {
    const original = new AbortController();
    const replacement = new AbortController();
    replacement.abort();
    const held = heldFetch();
    const options = { fetch: held.fetch, signal: original.signal };
    const pending = fetchPinnedBlob(fixturePin().publicKey, options);
    await held.entered;
    options.signal = replacement.signal;
    held.resolve(response(PK_BYTES, PK_URL));
    expect(await pending).toEqual(PK_BYTES);
  });

  it('redacts failures while capturing an artifact descriptor', async () => {
    const blob = fixturePin().publicKey;
    Object.defineProperty(blob, 'id', { get: () => { throw new Error('private descriptor detail'); } });
    const result = await outcome(fetchPinnedBlob(blob, { fetch: heldFetch().fetch }));
    expect(result).toMatch(/^INVALID_INPUT:/);
    expect(result).not.toContain('private descriptor detail');
  });

  it.each([false, true])('redacts fetch-option accessor failures with original signal aborted=%s', async (isAborted) => {
    const controller = new AbortController();
    if (isAborted) controller.abort();
    const options = {
      signal: controller.signal,
      get fetch(): ArtifactFetch { throw new Error('private fetch option detail'); },
    };
    const result = await outcome(fetchPinnedBlob(fixturePin().publicKey, options));
    expect(result).toBe(isAborted
      ? 'CANCELLED:artifact download cancelled'
      : 'BACKEND_UNAVAILABLE:artifact download failed');
  });
});

describe('two-artifact key pin binding', () => {
  it.each(['mutate', 'replace'] as const)('retains the original CRS destination when callers %s its descriptor', async (mode) => {
    const pin = fixturePin();
    const held = heldFetch();
    const pending = loadVerifiedFheKey(CHAIN_ID, { fetch: held.fetch, pins: { [CHAIN_ID]: pin } });
    await held.entered;
    const url = 'https://undisclosed.example.test/crs';
    if (mode === 'mutate') pin.crs.url = url;
    else pin.crs = { ...pin.crs, url };
    held.resolve(response(PK_BYTES, PK_URL));
    const key = await pending;
    expect(held.requests.map((r) => r.url)).toEqual([PK_URL, CRS_URL]);
    expect(key.crsBytes.bytes).toEqual(CRS_BYTES);
  });

  it.each(['public-key id', 'CRS id', 'relayer URL'] as const)('retains the original %s in the returned key metadata', async (field) => {
    const pin = fixturePin();
    const held = heldFetch();
    const pending = loadVerifiedFheKey(CHAIN_ID, { fetch: held.fetch, pins: { [CHAIN_ID]: pin } });
    await held.entered;
    if (field === 'public-key id') pin.publicKey.id = 'changed-pk';
    else if (field === 'CRS id') pin.crs.id = 'changed-crs';
    else pin.relayerUrl = 'https://other.example.test';
    held.resolve(response(PK_BYTES, PK_URL));
    const key = await pending;
    expect(key.publicKeyBytes.id).toBe('pk-1');
    expect(key.crsBytes.id).toBe('crs-1');
    expect(key.metadata).toEqual({ chainId: CHAIN_ID, relayerUrl: 'https://relayer.testnet.zama.org' });
  });

  it('uses the original fetch implementation for both artifacts', async () => {
    const pin = fixturePin();
    const held = heldFetch();
    const options = { fetch: held.fetch, pins: { [CHAIN_ID]: pin } };
    const pending = loadVerifiedFheKey(CHAIN_ID, options);
    await held.entered;
    let replacementCalls = 0;
    options.fetch = (url) => {
      replacementCalls += 1;
      return Promise.resolve(response(CRS_BYTES, url));
    };
    held.resolve(response(PK_BYTES, PK_URL));
    await pending;
    expect(replacementCalls).toBe(0);
    expect(held.requests.map((r) => r.url)).toEqual([PK_URL, CRS_URL]);
  });

  it('uses the original signal for both artifacts', async () => {
    const pin = fixturePin();
    const held = heldFetch();
    const original = new AbortController();
    const replacement = new AbortController();
    const options = { fetch: held.fetch, signal: original.signal, pins: { [CHAIN_ID]: pin } };
    const pending = loadVerifiedFheKey(CHAIN_ID, options);
    await held.entered;
    options.signal = replacement.signal;
    held.resolve(response(PK_BYTES, PK_URL));
    await pending;
    expect(held.requests).toHaveLength(2);
    expect(held.requests[0]?.init.signal).toBe(original.signal);
    expect(held.requests[1]?.init.signal).toBe(original.signal);
  });

  it('stops before CRS download when the original signal is cancelled and replaced', async () => {
    const pin = fixturePin();
    const held = heldFetch();
    const original = new AbortController();
    const replacement = new AbortController();
    const options = { fetch: held.fetch, signal: original.signal, pins: { [CHAIN_ID]: pin } };
    const result = outcome(loadVerifiedFheKey(CHAIN_ID, options));
    await held.entered;
    original.abort();
    options.signal = replacement.signal;
    held.resolve(response(PK_BYTES, PK_URL));
    expect(await result).toBe('CANCELLED:artifact download cancelled');
    expect(held.requests.map((r) => r.url)).toEqual([PK_URL]);
  });

  it('redacts failures while capturing the full key pin', async () => {
    const pin: FheKeyPin = fixturePin();
    Object.defineProperty(pin, 'crs', { get: () => { throw new Error('private key pin detail'); } });
    const result = await outcome(loadVerifiedFheKey(CHAIN_ID, { fetch: heldFetch().fetch, pins: { [CHAIN_ID]: pin } }));
    expect(result).toMatch(/^INVALID_INPUT:/);
    expect(result).not.toContain('private key pin detail');
  });
});
