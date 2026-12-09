/**
 * Seeded fuzz of the P13-07 artifact pinning (`fetchPinnedBlob`, `loadVerifiedFheKey`, `assertKeyPin`,
 * `assertSdkHandle`, `assertInputProof`) over hostile descriptors, pins, URLs and responses. Complements
 * `zama-artifacts.test.ts` (fixed cases) and `zama-artifacts.mutation.test.ts` (descriptor mutation after fetch
 * starts). The central property: bytes are returned only when they have exactly the pinned size and the pinned sha256,
 * whatever the response, headers, stream, accessors or descriptor do, and every refusal is a `CtError` with a fixed
 * message that never echoes the URL, digest or body. Reproduce a failure with the printed fast-check seed and path.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { CtError } from '../errors.js';
import {
  assertInputProof,
  assertKeyPin,
  assertSdkHandle,
  fetchPinnedBlob,
  loadVerifiedFheKey,
  MAX_FHE_ARTIFACT_BYTES,
  MAX_INPUT_PROOF_BYTES,
  ZAMA_SDK_PROVENANCE,
  type ArtifactFetch,
  type FheKeyPin,
  type PinnedBlob,
} from './zama-artifacts.js';

const SEED = 0x70_a5_01;
const cfg = (runs: number) => ({ seed: SEED, numRuns: runs }) as const;

const BYTES = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7 + 3) % 251);
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const SHA = sha(BYTES);
const ORIGIN = 'https://keys.example.test';
const BLOB: PinnedBlob = { id: 'pk-1', url: `${ORIGIN}/pk`, size: BYTES.length, sha256: SHA };
const FIXED_CODES = new Set(['INVALID_INPUT', 'ARTIFACT_MISMATCH', 'ARTIFACT_UNPINNED', 'BACKEND_UNAVAILABLE', 'CANCELLED']);

async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Every refusal is a CtError, with a code from the artifact set and a fixed message free of hostile input. */
function expectFixedRefusal(error: unknown, hostile: readonly string[] = []): void {
  expect(error).toBeInstanceOf(CtError);
  const e = error as CtError;
  expect(FIXED_CODES.has(e.code), e.code).toBe(true);
  expect(e.message.length).toBeLessThanOrEqual(80);
  for (const h of [SHA, 'keys.example.test', 'evil', ...hostile]) if (h.length > 3) expect(e.message).not.toContain(h);
}

// ---------------------------------------------------------------------------------------------------------------
// fetchPinnedBlob: hostile responses
// ---------------------------------------------------------------------------------------------------------------

type BodyMutation = 'none' | 'flip' | 'truncate' | 'extend' | 'empty' | 'same-size-other' | 'zeros' | 'double';
const mutation: fc.Arbitrary<{ kind: BodyMutation; pos: number; n: number }> = fc.record({
  kind: fc.constantFrom<BodyMutation>('none', 'none', 'flip', 'truncate', 'extend', 'empty', 'same-size-other', 'zeros', 'double'),
  pos: fc.nat(BYTES.length - 1),
  n: fc.integer({ min: 1, max: 40 }),
});

function mutate(m: { kind: BodyMutation; pos: number; n: number }): Uint8Array {
  const b = Uint8Array.from(BYTES);
  switch (m.kind) {
    case 'none':
      return b;
    case 'flip':
      b[m.pos] = (b[m.pos] ?? 0) ^ (1 << (m.n % 8));
      return b;
    case 'truncate':
      return b.subarray(0, BYTES.length - m.n);
    case 'extend':
      return Uint8Array.from([...b, ...new Uint8Array(m.n)]);
    case 'empty':
      return new Uint8Array();
    case 'same-size-other':
      return Uint8Array.from(b, (x) => x ^ 0x55);
    case 'zeros':
      return new Uint8Array(BYTES.length);
    case 'double':
      return Uint8Array.from([...b, ...b]);
  }
}

const lengthHeader: fc.Arbitrary<string | null | undefined | number> = fc.oneof(
  fc.constant(null),
  fc.constant(String(BYTES.length)),
  fc.constant(String(BYTES.length)),
  fc.integer({ min: -3, max: 3 }).map((d) => String(BYTES.length + d)),
  fc.constantFrom('1000.0', '01000', '1e3', '0x3e8', '+1000', ' 1000', '1000 ', '1000, 1000', '-1000', '', 'NaN', '１０００', '1000\n', '1,000'),
  fc.constant(undefined),
  fc.constant(1000),
  fc.string({ maxLength: 12 }),
);

const urlChoice: fc.Arbitrary<string> = fc.constantFrom(
  '',
  BLOB.url,
  BLOB.url,
  `${BLOB.url}/`,
  BLOB.url.toUpperCase(),
  `${BLOB.url}?x=1`,
  `${BLOB.url}#f`,
  ' ' + BLOB.url,
  'https://evil.test/pk',
  'http://keys.example.test/pk',
  'https://keys.example.test:443/pk',
  'https://keys.example.test.evil.test/pk',
  'https://keys.example.test@evil.test/pk',
);

interface Scenario {
  mut: { kind: BodyMutation; pos: number; n: number };
  chunks: number[];
  header: string | null | undefined | number;
  ok: boolean;
  redirected: boolean;
  url: string;
  noBody: boolean;
  failAt: number;
  abortAt: number;
}

const scenario: fc.Arbitrary<Scenario> = fc.record({
  mut: mutation,
  chunks: fc.array(fc.integer({ min: 0, max: 700 }), { minLength: 1, maxLength: 10 }),
  header: lengthHeader,
  ok: fc.oneof(fc.constant(true), fc.constant(true), fc.constant(true), fc.boolean()),
  redirected: fc.oneof(fc.constant(false), fc.constant(false), fc.constant(false), fc.boolean()),
  url: urlChoice,
  noBody: fc.oneof(fc.constant(false), fc.constant(false), fc.constant(false), fc.boolean()),
  failAt: fc.oneof(fc.constant(-1), fc.constant(-1), fc.constant(-1), fc.integer({ min: 0, max: 6 })),
  abortAt: fc.oneof(fc.constant(-1), fc.constant(-1), fc.constant(-1), fc.integer({ min: 0, max: 6 })),
});

function split(bytes: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  for (let i = 0; at < bytes.length; i++) {
    const size = sizes[i % sizes.length] ?? 1;
    // Chunk size 0 is an empty chunk; guarantee progress so the stream always ends.
    if (size === 0) {
      out.push(new Uint8Array());
      if (out.length > 40) {
        out.push(bytes.slice(at));
        at = bytes.length;
      }
      continue;
    }
    out.push(bytes.slice(at, at + size));
    at += size;
  }
  return out;
}

function respond(s: Scenario, ctl: AbortController): { fetch: ArtifactFetch; chunkCount: number } {
  const chunks = split(mutate(s.mut), s.chunks);
  const fetch: ArtifactFetch = (url) => {
    let i = 0;
    const body = s.noBody
      ? null
      : new ReadableStream<Uint8Array>(
          {
            pull(c) {
              if (s.failAt === i) {
                c.error(new Error('socket reset https://evil.test secret'));
                return;
              }
              if (s.abortAt === i) ctl.abort();
              const next = chunks[i++];
              if (next === undefined) c.close();
              else c.enqueue(next);
            },
          },
          { highWaterMark: 0 }, // pull only on read, so pull index == read index
        );
    return Promise.resolve({
      ok: s.ok,
      redirected: s.redirected,
      url: s.url === '' ? '' : s.url,
      headers: { get: (n: string) => (n.toLowerCase() === 'content-length' ? s.header : null) },
      body,
      __requested: url,
    } as unknown as Response);
  };
  return { fetch, chunkCount: chunks.length };
}

describe('fuzz: fetchPinnedBlob accepts only the exact pinned bytes', () => {
  it('matches an independent oracle over random responses, headers, chunking, stream errors and aborts', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async (s) => {
        const ctl = new AbortController();
        const { fetch, chunkCount } = respond(s, ctl);
        const r = await settle(fetchPinnedBlob(BLOB, { fetch, signal: ctl.signal }));
        const body = mutate(s.mut);
        const exact = body.length === BYTES.length && sha(body) === SHA;
        const protocolOk = s.ok && !s.redirected && (s.url === '' || s.url === BLOB.url) && !s.noBody && (s.header === null || s.header === String(BYTES.length));
        // The first stream event wins: a failure at read k, or an abort at read k (< chunkCount: the loop then sees it
        // before the next read; at the final `done` read the digest check is all that remains). A tie fails first.
        const failAt = s.failAt >= 0 && s.failAt <= chunkCount ? s.failAt : Infinity;
        const abortAt = s.abortAt >= 0 && s.abortAt < chunkCount ? s.abortAt : Infinity;
        const failed = protocolOk && failAt <= abortAt && failAt !== Infinity;
        const aborted = protocolOk && abortAt < failAt;
        const valid = protocolOk && exact && !failed && !aborted;
        if (r.ok) {
          // Never accepted unless exactly the pinned size and digest.
          expect(r.value.length).toBe(BLOB.size);
          expect(sha(r.value)).toBe(SHA);
          expect(valid).toBe(true);
        } else {
          expectFixedRefusal(r.error);
          // And nothing valid is wrongly refused.
          expect(valid).toBe(false);
          if (aborted && exact) expect((r.error as CtError).code).toBe('CANCELLED');
          if (failed && exact) expect((r.error as CtError).code).toBe('BACKEND_UNAVAILABLE');
        }
      }),
      cfg(2500),
    );
  });

  it('a byte-exact copy is accepted however it is chunked (including empty chunks)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 400 }), { minLength: 1, maxLength: 12 }), async (sizes) => {
        const s: Scenario = { mut: { kind: 'none', pos: 0, n: 1 }, chunks: sizes, header: String(BYTES.length), ok: true, redirected: false, url: '', noBody: false, failAt: -1, abortAt: -1 };
        const r = await settle(fetchPinnedBlob(BLOB, { fetch: respond(s, new AbortController()).fetch }));
        expect(r.ok).toBe(true);
        if (r.ok) expect(sha(r.value)).toBe(SHA);
      }),
      cfg(300),
    );
  });

  it('hostile response objects (wrong types, throwing or flipping accessors, odd chunks) never yield unpinned bytes', async () => {
    const weird: fc.Arbitrary<unknown> = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.constant(7),
      fc.constant('x'),
      fc.constant([]),
      fc.constant({}),
      fc.constant({ ok: true, redirected: false, url: '', headers: null, body: new ReadableStream() }),
      fc.constant({ ok: true, redirected: false, url: '', headers: { get: () => null }, body: { getReader: () => ({ read: () => Promise.resolve({ done: false, value: 'AAAA' }), cancel: () => Promise.resolve() }) } }),
      fc.constant({ ok: true, redirected: false, url: '', headers: { get: () => null }, body: { getReader: () => ({ read: () => Promise.resolve({ done: false, value: { byteLength: 1000, length: 1000 } }), cancel: () => Promise.resolve() }) } }),
      fc.constant({ ok: true, redirected: false, url: '', headers: { get: () => null }, body: { getReader: () => { throw new Error('boom https://evil.test'); } } }),
      fc.constant({ ok: true, redirected: false, url: '', headers: { get: () => { throw new Error('boom'); } }, body: new ReadableStream() }),
      fc.constant({ ok: true, redirected: false, url: '', headers: { get: () => null }, body: { getReader: () => ({ read: () => Promise.resolve({ done: false, value: new Uint8Array(1000) }), cancel: () => { throw new Error('x'); } }) } }),
      fc.constant({ ok: true, redirected: false, url: '', headers: { get: () => null }, body: { getReader: () => ({ read: () => Promise.resolve({ done: true, value: undefined }), cancel: () => Promise.resolve() }) } }),
      fc.constant(
        new Proxy({}, {
          get() {
            throw new Error('proxy boom');
          },
        }),
      ),
    );
    await fc.assert(
      fc.asyncProperty(weird, async (res) => {
        const r = await settle(fetchPinnedBlob(BLOB, { fetch: () => Promise.resolve(res as Response) }));
        if (r.ok) {
          expect(r.value.length).toBe(BLOB.size);
          expect(sha(r.value)).toBe(SHA);
        } else {
          // Raw TypeErrors from hostile objects are a defect: refusals must be fixed-message CtErrors.
          expectFixedRefusal(r.error);
        }
      }),
      cfg(200),
    );
    // A response whose url / redirected / ok / body flip between reads still cannot get bytes past the digest.
    let reads = 0;
    const flipping = {
      get ok() { return true; },
      get redirected() { return reads++ > 100; },
      get url() { return reads++ % 2 === 0 ? '' : BLOB.url; },
      headers: { get: () => null },
      get body() {
        return new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(BYTES.length)); c.close(); } });
      },
    };
    const r = await settle(fetchPinnedBlob(BLOB, { fetch: () => Promise.resolve(flipping as unknown as Response) }));
    expect(r.ok).toBe(false);
    if (!r.ok) expectFixedRefusal(r.error);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// fetchPinnedBlob: hostile descriptors
// ---------------------------------------------------------------------------------------------------------------

const hostileScalar: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(undefined, null, 0, -0, 1, -1, 1000, 1000.5, Number.NaN, Infinity, 2 ** 53, MAX_FHE_ARTIFACT_BYTES, MAX_FHE_ARTIFACT_BYTES + 1, 1000n, true, [], {}),
  fc.string({ maxLength: 90 }),
  fc.double(),
  fc.bigInt(),
  fc.constant(new String('x')),
  fc.constant(new Number(1000)),
  fc.constant(new URL(BLOB.url)),
  fc.constant({ toString: () => BLOB.url }),
);

const descriptorField = fc.constantFrom<keyof PinnedBlob>('id', 'url', 'size', 'sha256');
const hostileUrl: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(
    'HTTPS://KEYS.EXAMPLE.TEST/pk', 'https://keys.example.test:443/pk', 'https://keys.example.test\\@evil.test/pk', 'https://keys.example.test/pk\n',
    'https://keys.example.test/pk#', 'https://u@keys.example.test/pk', 'https://:p@keys.example.test/pk', 'javascript:alert(1)', 'data:text/plain,x',
    'file:///etc/passwd', '//keys.example.test/pk', 'https:keys.example.test/pk', 'https://kеys.example.test/pk', 'https://keys.example.test./pk',
    'https://[::1]/pk', 'https://127.0.0.1/pk', 'https://keys.example.test/' + 'a'.repeat(5000), ' https://keys.example.test/pk', 'https://keys.example.test/pk ',
  ),
  hostileScalar,
);
const hostileSha: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(SHA.toUpperCase(), `0x${SHA}`, SHA.slice(1), `${SHA}0`, `${SHA}\n`, ` ${SHA}`, SHA.replace(/./, 'g'), SHA.replace(/./, '١'), '0'.repeat(64)),
  hostileScalar,
);

describe('fuzz: fetchPinnedBlob descriptors', () => {
  it('a descriptor is used only if well-formed; a resolved download always matches the descriptor it was given', async () => {
    await fc.assert(
      fc.asyncProperty(
        descriptorField,
        fc.oneof(hostileScalar, hostileUrl, hostileSha),
        fc.constantFrom<'valid-bytes' | 'other-bytes'>('valid-bytes', 'other-bytes'),
        async (field, value, bytesKind) => {
          const blob = { ...BLOB, [field]: value };
          const served = bytesKind === 'valid-bytes' ? BYTES : Uint8Array.from(BYTES, (x) => x ^ 1);
          const calls: string[] = [];
          const fetch: ArtifactFetch = (url) => {
            calls.push(url);
            return Promise.resolve(new Response(served, { headers: { 'content-length': String(served.length) } }));
          };
          const r = await settle(fetchPinnedBlob(blob, { fetch }));
          if (r.ok) {
            // A resolved download: descriptor is well-formed, one request to exactly its URL, bytes match size and digest.
            expect(typeof blob.sha256 === 'string' && /^[0-9a-f]{64}$/.test(blob.sha256)).toBe(true);
            expect(Number.isSafeInteger(blob.size) && blob.size > 0 && blob.size <= MAX_FHE_ARTIFACT_BYTES).toBe(true);
            expect(r.value.length).toBe(blob.size);
            expect(sha(r.value)).toBe(blob.sha256);
            expect(calls).toEqual([blob.url]);
            expect(typeof calls[0]).toBe('string'); // the request URL is the validated string itself, not a coercible object
            const u = new URL(blob.url);
            expect(u.protocol).toBe('https:');
            expect(u.username + u.password + u.hash).toBe('');
            expect(typeof blob.id === 'string' && blob.id.length > 0 && blob.id.length <= 256).toBe(true);
          } else {
            expectFixedRefusal(r.error, typeof value === 'string' ? [value] : []);
            if ((r.error as CtError).code === 'INVALID_INPUT') expect(calls).toEqual([]); // refused before any request
          }
        },
      ),
      cfg(2500),
    );
  });

  it('descriptor accessors that change after the first read, or throw, never redirect or widen the verified request', async () => {
    await fc.assert(
      fc.asyncProperty(descriptorField, fc.oneof(hostileScalar, hostileUrl, hostileSha), fc.boolean(), async (field, later, throwing) => {
        const reads: Record<string, number> = { id: 0, url: 0, size: 0, sha256: 0 };
        const mk = (name: keyof PinnedBlob) => ({
          get: () => {
            reads[name] = (reads[name] ?? 0) + 1;
            if (name === field && reads[name] > 1) {
              if (throwing) throw new Error(`late throw ${BLOB.url}`);
              return later;
            }
            return BLOB[name];
          },
          enumerable: true,
        });
        const blob = Object.defineProperties({}, { id: mk('id'), url: mk('url'), size: mk('size'), sha256: mk('sha256') }) as PinnedBlob;
        const calls: string[] = [];
        const fetch: ArtifactFetch = (url) => {
          calls.push(url);
          return Promise.resolve(new Response(BYTES, { headers: { 'content-length': String(BYTES.length) } }));
        };
        const r = await settle(fetchPinnedBlob(blob, { fetch }));
        // The first read is the descriptor: the valid original. Later values are never used.
        expect(r.ok).toBe(true);
        expect(calls).toEqual([BLOB.url]);
        for (const n of Object.values(reads)) expect(n).toBe(1);
      }),
      cfg(300),
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------
// FHE key pins
// ---------------------------------------------------------------------------------------------------------------

const KEY_A = Uint8Array.from([1, 2, 3, 4]);
const KEY_B = Uint8Array.from([5, 6, 7]);
const CHAIN = 11155111;
const validPin = (): FheKeyPin => ({
  chainId: CHAIN,
  relayerUrl: 'https://relayer.testnet.zama.org',
  origins: [ORIGIN],
  publicKey: { id: 'pk-1', url: `${ORIGIN}/pk`, size: KEY_A.length, sha256: sha(KEY_A) },
  crs: { id: 'crs-1', url: `${ORIGIN}/crs`, size: KEY_B.length, sha256: sha(KEY_B), capacity: 2048 },
  tfhe: '1.5.3',
  kms: '0.13.10',
});

function keyFetch(calls: string[], served: Record<string, Uint8Array> = { [`${ORIGIN}/pk`]: KEY_A, [`${ORIGIN}/crs`]: KEY_B }): ArtifactFetch {
  return (url) => {
    calls.push(url);
    const bytes = served[url] ?? KEY_A;
    return Promise.resolve(new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-length": String(bytes.length) } }));
  };
}

type PinPath = 'chainId' | 'relayerUrl' | 'origins' | 'tfhe' | 'kms' | 'pk.id' | 'pk.url' | 'pk.size' | 'pk.sha256' | 'crs.id' | 'crs.url' | 'crs.size' | 'crs.sha256' | 'crs.capacity' | 'pk' | 'crs';
const PIN_PATHS: PinPath[] = ['chainId', 'relayerUrl', 'origins', 'tfhe', 'kms', 'pk.id', 'pk.url', 'pk.size', 'pk.sha256', 'crs.id', 'crs.url', 'crs.size', 'crs.sha256', 'crs.capacity', 'pk', 'crs'];

function setPath(pin: FheKeyPin, path: PinPath, value: unknown): FheKeyPin {
  const p = JSON.parse(JSON.stringify(pin)) as Record<string, unknown>;
  const blob = (k: 'publicKey' | 'crs'): Record<string, unknown> => p[k] as Record<string, unknown>;
  if (path === 'pk') p['publicKey'] = value;
  else if (path === 'crs') p['crs'] = value;
  else if (path.startsWith('pk.')) blob('publicKey')[path.slice(3)] = value;
  else if (path.startsWith('crs.')) blob('crs')[path.slice(4)] = value;
  else p[path] = value;
  return p as unknown as FheKeyPin;
}

const hostileOrigins: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom<unknown>(
    [], [''], [ORIGIN + '/'], [ORIGIN + '/path'], ['http://keys.example.test'], ['https://*.example.test'], ['https://example.test'], ['https://KEYS.example.test'],
    [ORIGIN, 'https://evil.test'], ['https://keys.example.test:'], ['https://keys.example.test:abc'], [ORIGIN + '\n'], ['https://keys.example.test.evil.test'],
    ['https://keys.example.test@evil.test'], ['https://xn--ls8h.test'], 'https://keys.example.test', null, {}, [1], [null], [['https://keys.example.test']],
  ),
  fc.array(fc.string({ maxLength: 40 }), { maxLength: 4 }),
  hostileScalar,
);

describe('fuzz: FHE key pins', () => {
  it('one hostile field in an otherwise valid pin: never a download outside the disclosed key hosts, never unpinned bytes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...PIN_PATHS),
        fc.oneof(hostileScalar, hostileUrl, hostileSha, hostileOrigins, fc.constantFrom<unknown>(null, undefined, { id: 'x' }, 2048, 4096, '1.5.3', '1.5.2', '0.13.10', '0.13.9')),
        async (path, value) => {
          const pin = setPath(validPin(), path, value);
          const calls: string[] = [];
          const r = await settle(loadVerifiedFheKey(CHAIN, { fetch: keyFetch(calls), pins: { [CHAIN]: pin } }));
          if (r.ok) {
            // Accepted: every request went to a disclosed https key host, and the bytes are the pinned ones.
            const origins = pin.origins;
            expect(calls.length).toBe(2);
            for (const c of calls) {
              const u = new URL(c);
              expect(u.protocol).toBe('https:');
              expect(u.username + u.password + u.hash).toBe('');
              expect(origins).toContain(u.origin);
            }
            expect(sha(r.value.publicKeyBytes.bytes)).toBe(pin.publicKey?.sha256);
            expect(sha(r.value.crsBytes.bytes)).toBe(pin.crs?.sha256);
            expect(r.value.crsBytes.capacity).toBe(2048);
            expect(pin.tfhe).toBe(ZAMA_SDK_PROVENANCE.tfheWasm.version);
            expect(pin.kms).toBe(ZAMA_SDK_PROVENANCE.kmsWasm.version);
            expect(r.value.metadata.chainId).toBe(CHAIN);
            expect(pin.relayerUrl.startsWith('https://')).toBe(true);
          } else {
            expectFixedRefusal(r.error, typeof value === 'string' ? [value] : []);
          }
        },
      ),
      cfg(2500),
    );
  });

  it('assertKeyPin refuses every pin that is not exactly well-formed, whatever its types', () => {
    fc.assert(
      fc.property(fc.constantFrom(...PIN_PATHS), fc.oneof(hostileScalar, hostileOrigins), (path, value) => {
        const pin = setPath(validPin(), path, value);
        try {
          assertKeyPin(pin, CHAIN);
        } catch (e) {
          expect(e).toBeInstanceOf(CtError);
          return;
        }
        // Accepted pins have the canonical shape.
        expect(pin.chainId).toBe(CHAIN);
        expect(pin.crs?.capacity).toBe(2048);
        expect(pin.origins.length).toBeGreaterThan(0);
      }),
      cfg(3000),
    );
  });

  it('accessors on the pin or its blobs are read once; later values and throws never alter the download or leak', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('pk.url', 'pk.sha256', 'crs.url', 'crs.size', 'crs.id', 'origins', 'relayerUrl', 'publicKey', 'crs'), fc.boolean(), async (path, throwing) => {
        const base = validPin();
        const reads = new Map<string, number>();
        const wrap = <T extends object>(obj: T, prefix: string): T => {
          const out = {} as Record<string, unknown>;
          for (const k of Object.keys(obj)) {
            const full = `${prefix}${k}`;
            const orig = (obj as Record<string, unknown>)[k];
            Object.defineProperty(out, k, {
              enumerable: true,
              get: () => {
                const n = (reads.get(full) ?? 0) + 1;
                reads.set(full, n);
                if (full === path && n > 1) {
                  if (throwing) throw new Error(`late throw ${ORIGIN}`);
                  return k === 'origins' ? ['https://evil.test'] : typeof orig === 'string' ? 'https://evil.test/x' : typeof orig === 'number' ? 1 : null;
                }
                return orig;
              },
            });
          }
          return out as T;
        };
        const pin = wrap({ ...base, publicKey: wrap(base.publicKey!, 'pk.'), crs: wrap(base.crs!, 'crs.') }, '');
        const calls: string[] = [];
        const r = await settle(loadVerifiedFheKey(CHAIN, { fetch: keyFetch(calls), pins: { [CHAIN]: pin } }));
        // The first read is the valid pin; a later changed or throwing value is never consulted.
        expect(r.ok).toBe(true);
        expect(calls).toEqual([`${ORIGIN}/pk`, `${ORIGIN}/crs`]);
        for (const n of reads.values()) expect(n).toBeLessThanOrEqual(1);
      }),
      cfg(60),
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------
// SDK response checks
// ---------------------------------------------------------------------------------------------------------------

function oracleHandle(h: unknown, chainId: number, kind: 'input' | 'computed' | 'any'): boolean {
  if (typeof h !== 'string' || h.length !== 66 || !h.startsWith('0x')) return false;
  const digits = h.slice(2);
  for (const ch of digits) if (!'0123456789abcdefABCDEF'.includes(ch)) return false;
  const byte = (i: number): number => Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16);
  const chain = BigInt(`0x${digits.slice(22 * 2, 30 * 2)}`);
  if (chain !== BigInt(chainId)) return false;
  if (byte(30) !== 5 || byte(31) !== 0) return false;
  if (kind === 'input' && byte(21) === 255) return false;
  if (kind === 'computed' && byte(21) !== 255) return false;
  return true;
}

describe('fuzz: SDK handle and proof checks', () => {
  const hexByte = fc.integer({ min: 0, max: 255 }).map((n) => n.toString(16).padStart(2, '0'));
  const handleArb: fc.Arbitrary<unknown> = fc.oneof(
    fc
      .record({
        hash: fc.array(hexByte, { minLength: 21, maxLength: 21 }),
        index: fc.oneof(fc.constant(255), fc.constant(0), fc.integer({ min: 0, max: 255 })),
        chain: fc.oneof(fc.constant(BigInt(CHAIN)), fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }), fc.constantFrom(0n, 1n, BigInt(CHAIN) + 1n, BigInt(CHAIN) + 2n ** 32n)),
        type: fc.oneof(fc.constant(5), fc.integer({ min: 0, max: 255 })),
        version: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 255 })),
        upper: fc.boolean(),
      })
      .map((r) => {
        const s = `0x${r.hash.join('')}${r.index.toString(16).padStart(2, '0')}${r.chain.toString(16).padStart(16, '0')}${r.type.toString(16).padStart(2, '0')}${r.version.toString(16).padStart(2, '0')}`;
        return r.upper ? `0x${s.slice(2).toUpperCase()}` : s;
      }),
    fc.string({ maxLength: 80 }),
    fc.constantFrom(`0x${'ab'.repeat(32)}\n`, `0x${'ab'.repeat(31)}ag`, `0x${'ab'.repeat(31)}١٢`, `0X${'ab'.repeat(32)}`, `0x${'ab'.repeat(33)}`),
    hostileScalar,
  );

  it('assertSdkHandle accepts exactly the 32-byte euint64 handles of the chain', () => {
    fc.assert(
      fc.property(handleArb, fc.constantFrom('input', 'computed', 'any' as const), (h, kind) => {
        let accepted = true;
        try {
          assertSdkHandle(h, { chainId: CHAIN, kind });
        } catch (e) {
          accepted = false;
          expect(e).toBeInstanceOf(CtError);
          expect((e as CtError).code).toBe('RESPONSE_INVALID');
          if (typeof h === 'string' && h.length > 8) expect((e as CtError).message).not.toContain(h.slice(0, 8));
        }
        expect(accepted).toBe(oracleHandle(h, CHAIN, kind));
      }),
      cfg(6000),
    );
  });

  it('assertInputProof accepts exactly non-empty even-length 0x hex of at most 64 KiB', () => {
    const proofArb: fc.Arbitrary<unknown> = fc.oneof(
      fc.array(hexByte, { maxLength: 40 }).map((a) => `0x${a.join('')}`),
      fc.string({ maxLength: 20 }),
      fc.array(hexByte, { maxLength: 40 }).map((a) => `0x${a.join('')}f`),
      fc.constantFrom(`0x${'00'.repeat(MAX_INPUT_PROOF_BYTES)}`, `0x${'00'.repeat(MAX_INPUT_PROOF_BYTES + 1)}`, '0x', '0x0', '0X00', '0x00\n', '0x0g', ' 0x00', '0x١٢'),
      hostileScalar,
    );
    fc.assert(
      fc.property(proofArb, (p) => {
        const expected =
          typeof p === 'string' && p.startsWith('0x') && p.length > 2 && (p.length - 2) % 2 === 0 && (p.length - 2) / 2 <= MAX_INPUT_PROOF_BYTES && [...p.slice(2)].every((c) => '0123456789abcdefABCDEF'.includes(c));
        let accepted = true;
        try {
          assertInputProof(p);
        } catch (e) {
          accepted = false;
          expect(e).toBeInstanceOf(CtError);
          expect((e as CtError).code).toBe('RESPONSE_INVALID');
        }
        expect(accepted).toBe(expected);
      }),
      cfg(4000),
    );
  });
});
