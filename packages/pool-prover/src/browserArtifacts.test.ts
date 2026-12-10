import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserArtifactLoader } from './browserArtifacts.js';
import { loadArtifacts, ProverError, type ProverArtifacts } from './prover.js';

const BASE = 'https://wallet.example.invalid/assets/worker.js';
const PRIVATE_DETAIL = 'synthetic-private-detail-never-forward';
const response = (data: readonly number[] = [1, 2, 3]): Response => new Response(Uint8Array.from(data));
const fetchSuccess = (): ReturnType<typeof vi.fn<typeof fetch>> => vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(response()));
const href = (input: unknown): string => {
  if (!(input instanceof URL)) throw new Error('test expected fetch to receive a URL');
  return input.href;
};

async function expectLoadError(pending: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await pending;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ProverError);
  if (!(caught instanceof ProverError)) throw new Error('test expected an artifact load error');
  expect(caught.code).toBe('ARTIFACT_LOAD');
  expect(caught.message).toBe('could not load browser circuit artifact');
  expect(caught.message).not.toContain(PRIVATE_DETAIL);
  expect(caught.cause).toBeUndefined();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('browser artifact loading', () => {
  it.each([
    { path: 'withdraw.wasm', expected: 'https://wallet.example.invalid/assets/withdraw.wasm' },
    { path: '../circuits/withdraw.wasm', expected: 'https://wallet.example.invalid/circuits/withdraw.wasm' },
    { path: '/circuits/withdraw.zkey', expected: 'https://wallet.example.invalid/circuits/withdraw.zkey' },
    { path: 'https://wallet.example.invalid/pinned/withdraw.wasm', expected: 'https://wallet.example.invalid/pinned/withdraw.wasm' },
    { path: '//wallet.example.invalid/circuits/withdraw.wasm', expected: 'https://wallet.example.invalid/circuits/withdraw.wasm' },
  ])('resolves same-origin artifact $path against the worker URL', async ({ path, expected }) => {
    const fetchFn = fetchSuccess();
    const loaded = await createBrowserArtifactLoader(BASE, fetchFn)(path);
    expect(loaded).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBeInstanceOf(URL);
    expect(href(url)).toBe(expected);
    expect(init).toEqual({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' });
  });

  it.each([
    'https://wallet.example.invalid:8443/assets/worker.js',
    'http://localhost:5173/assets/worker.js',
    'http://127.0.0.1:5173/assets/worker.js',
    'http://[::1]:5173/assets/worker.js',
  ])('allows HTTPS or local development origin %s', async (base) => {
    const fetchFn = fetchSuccess();
    await expect(createBrowserArtifactLoader(base, fetchFn)('/circuits/proof.wasm')).resolves.toEqual(new Uint8Array([1, 2, 3]));
    const target = fetchFn.mock.calls[0]?.[0];
    expect(target).toBeInstanceOf(URL);
    expect((target as URL).origin).toBe(new URL(base).origin);
  });

  it('uses the supplied fetch implementation instead of global fetch', async () => {
    const globalFetch = vi.fn<typeof fetch>();
    const fetchFn = fetchSuccess();
    vi.stubGlobal('fetch', globalFetch);
    await createBrowserArtifactLoader(BASE, fetchFn)('./proof.wasm');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('uses global fetch when no fetch implementation is supplied', async () => {
    const fetchFn = fetchSuccess();
    vi.stubGlobal('fetch', fetchFn);
    await expect(createBrowserArtifactLoader(BASE)('./proof.wasm')).resolves.toEqual(new Uint8Array([1, 2, 3]));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { base: BASE, path: 'https://other.example.invalid/proof.wasm' },
    { base: BASE, path: '//other.example.invalid/proof.wasm' },
    { base: BASE, path: 'https://wallet.example.invalid:8443/proof.wasm' },
    { base: BASE, path: 'http://wallet.example.invalid/proof.wasm' },
    { base: BASE, path: 'http://127.0.0.1/proof.wasm' },
    { base: BASE, path: 'file:///tmp/proof.wasm' },
    { base: BASE, path: 'data:application/wasm;base64,AQID' },
    { base: BASE, path: 'blob:https://wallet.example.invalid/synthetic-artifact' },
    { base: 'http://127.0.0.1:5173/worker.js', path: 'blob:http://127.0.0.1:5173/synthetic-artifact' },
    { base: BASE, path: 'https://user@wallet.example.invalid/proof.wasm' },
    { base: BASE, path: 'https://user:password@wallet.example.invalid/proof.wasm' },
    { base: BASE, path: 'https://:password@wallet.example.invalid/proof.wasm' },
    { base: BASE, path: `/proof.wasm#${PRIVATE_DETAIL}` },
    { base: BASE, path: 'https://[invalid]/proof.wasm' },
    { base: 'http://wallet.example.invalid/assets/worker.js', path: '/proof.wasm' },
    { base: 'http://localhost.example.invalid/worker.js', path: '/proof.wasm' },
    { base: 'http://192.168.1.10/worker.js', path: '/proof.wasm' },
    { base: 'file:///tmp/worker.js', path: './proof.wasm' },
    { base: 'data:text/javascript,export{}', path: './proof.wasm' },
    { base: 'not a URL', path: '/proof.wasm' },
    { base: 'https://[invalid]/worker.js', path: '/proof.wasm' },
    { base: 'https://user:password@wallet.example.invalid/worker.js', path: './proof.wasm' },
  ])('rejects disallowed artifact source before fetching %#', async ({ base, path }) => {
    const fetchFn = fetchSuccess();
    await expectLoadError(createBrowserArtifactLoader(base, fetchFn)(path));
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([301, 404, 500])('sanitizes HTTP status %s', async (status) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(PRIVATE_DETAIL, { status }));
    await expectLoadError(createBrowserArtifactLoader(BASE, fetchFn)('/proof.wasm'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects redirected responses even if an injected fetch returns an OK response', async () => {
    const redirected = response();
    Object.defineProperty(redirected, 'redirected', { value: true });
    const body = vi.spyOn(redirected, 'arrayBuffer');
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(redirected);
    await expectLoadError(createBrowserArtifactLoader(BASE, fetchFn)('/proof.wasm'));
    expect(body).not.toHaveBeenCalled();
  });

  it('refuses an oversized declaration without allocating the body', async () => {
    const cancel = vi.fn(() => Promise.reject(new Error('stream cancellation failed')));
    const res = new Response(new ReadableStream({ pull(controller) { controller.close(); }, cancel }, { highWaterMark: 0 }), { headers: { 'Content-Length': String(64 * 1024 * 1024 + 1) } });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(res);
    await expectLoadError(createBrowserArtifactLoader(BASE, fetchFn)('/proof.wasm'));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('counts streamed bytes even when the advertised length is smaller', async () => {
    const block = new Uint8Array(1024 * 1024);
    const cancel = vi.fn(() => Promise.reject(new Error('stream cancellation failed')));
    let emitted = 0;
    const res = new Response(new ReadableStream({
      pull(controller) {
        if (++emitted <= 67) controller.enqueue(block);
        else controller.close();
      },
      cancel,
    }), { headers: { 'Content-Length': '1' } });
    await expectLoadError(createBrowserArtifactLoader(BASE, vi.fn<typeof fetch>().mockResolvedValue(res))('/withdraw.zkey'));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('sanitizes rejected fetch errors', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error(PRIVATE_DETAIL));
    await expectLoadError(createBrowserArtifactLoader(BASE, fetchFn)('/proof.wasm'));
  });

  it('sanitizes synchronous fetch errors', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(() => { throw new Error(PRIVATE_DETAIL); });
    await expectLoadError(createBrowserArtifactLoader(BASE, fetchFn)('/proof.wasm'));
  });

  it('sanitizes body decoding errors', async () => {
    const failedBody = new Response(new ReadableStream({
      start(controller) { controller.error(new Error(PRIVATE_DETAIL)); },
    }));
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(failedBody);
    await expectLoadError(createBrowserArtifactLoader(BASE, fetchFn)('/proof.wasm'));
  });
});

describe('browser artifacts retain the proof artifact integrity gate', () => {
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const zkey = new Uint8Array([9, 8, 7, 6, 5]);
  const hash = (value: Uint8Array): string => bytesToHex(sha256(value));
  const artifacts = (): ProverArtifacts => ({
    wasmUrl: '/circuits/withdraw.wasm',
    zkeyUrl: '/circuits/withdraw.zkey',
    sha256: { wasm: hash(wasm), zkey: hash(zkey) },
    label: 'INSECURE-LOCAL',
  });

  it('passes the exact downloaded bytes through SHA-256 verification', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation((input) => Promise.resolve(
      response(href(input).endsWith('.wasm') ? [...wasm] : [...zkey]),
    ));
    const loader = createBrowserArtifactLoader(BASE, fetchFn);
    await expect(loadArtifacts(artifacts(), { loader })).resolves.toEqual({ wasm, zkey, label: 'INSECURE-LOCAL' });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls.map(([url]) => href(url)).sort()).toEqual([
      'https://wallet.example.invalid/circuits/withdraw.wasm',
      'https://wallet.example.invalid/circuits/withdraw.zkey',
    ]);
  });

  it.each(['wasm', 'zkey'])('rejects a single-byte change to downloaded %s', async (changed) => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation((input) => {
      const kind = href(input).endsWith('.wasm') ? 'wasm' : 'zkey';
      const data = [...(kind === 'wasm' ? wasm : zkey)];
      if (kind === changed) data[0] = data[0]! ^ 1;
      return Promise.resolve(response(data));
    });
    const loader = createBrowserArtifactLoader(BASE, fetchFn);
    await expect(loadArtifacts(artifacts(), { loader })).rejects.toMatchObject({ code: 'ARTIFACT_HASH' });
  });
});
