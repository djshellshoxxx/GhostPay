import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MAX_SCAN_TEXT_LEN, type VideoLike } from './camera.js';
import { QrExchangeError } from './errors.js';
import { RUNS, SEED, expectNoPollution, mutateText } from './fuzz-r2.testutil.js';
import { encodeMultipart, parseChunk } from './multipart.js';
import { createDefaultReader, createPlatformReader, decodeQrImage, type Canvas2dLike, type DecodeImageEnv } from './readers.js';

const atLimit = '\u{1f3ab}'.padEnd(MAX_SCAN_TEXT_LEN, 'x');
const chunks = encodeMultipart(new Uint8Array(2000).map((_, i) => (i * 7) & 255));

/** Candidate text values a platform detector (or a decoder) might hand back, including runtime type confusion. */
const candidate: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom('', atLimit, `${atLimit}x`, 'x'.repeat(MAX_SCAN_TEXT_LEN * 4), ' ', '\0', '\ud800', '\u202e', '\u200b', 'e\u0301',
    '__proto__', 'constructor', '{"__proto__":{"polluted":1}}', ...chunks.slice(0, 3)),
  fc.constantFrom(...chunks).chain((c) => mutateText(c)),
  fc.string({ unit: 'binary', maxLength: 64 }),
  fc.constantFrom(null, undefined, 0, NaN, true, [], {}, ['x'], { length: 3 }, new String('boxed'), 1n),
);

/** The documented selection rule: the first string candidate of length 1..MAX_SCAN_TEXT_LEN, unchanged. */
function expectedOf(values: readonly unknown[]): string | null {
  for (const v of values) if (typeof v === 'string' && v.length > 0 && v.length <= MAX_SCAN_TEXT_LEN) return v;
  return null;
}

function detectorCtor(values: readonly unknown[], failing = false) {
  return class {
    detect(): Promise<readonly { readonly rawValue: string }[]> {
      if (failing) return Promise.reject(new Error('platform failure'));
      return Promise.resolve(values.map((rawValue) => ({ rawValue: rawValue as string })));
    }
  };
}

const video: VideoLike = { videoWidth: 10, videoHeight: 10 } as unknown as VideoLike;

function imageEnv(values: readonly unknown[] | null, failing = false): DecodeImageEnv {
  const canvas: Canvas2dLike = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: () => undefined,
      getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    }),
  };
  return {
    createImageBitmap: () => Promise.resolve({ width: 40, height: 30, close: () => undefined }),
    ...(values === null ? {} : { BarcodeDetector: detectorCtor(values, failing) }),
    document: { createElement: () => canvas },
  };
}

async function typedOnly<T>(p: Promise<T>): Promise<{ ok: T } | { err: QrExchangeError }> {
  const start = performance.now();
  try {
    const ok = await p;
    return { ok };
  } catch (e) {
    if (!(e instanceof QrExchangeError) || e.name !== 'QrExchangeError') throw e;
    return { err: e };
  } finally {
    expect(performance.now() - start).toBeLessThan(250);
    expectNoPollution();
  }
}

function checkSelected(result: string | null, values: readonly unknown[]): void {
  const expected = expectedOf(values);
  expect(result).toBe(expected);
  if (result !== null && chunks.includes(result)) expect(parseChunk(result).total).toBe(chunks.length);
}

describe('readers text-candidate handling fuzz (round 2)', () => {
  const list = fc.array(candidate, { maxLength: 40 });

  it('platform reader returns exactly the first usable candidate text, unchanged', async () => {
    await fc.assert(
      fc.asyncProperty(list, async (values) => {
        const reader = await createPlatformReader(detectorCtor(values));
        const r = await typedOnly(reader!.read(video));
        expect('ok' in r).toBe(true);
        if ('ok' in r) checkSelected(r.ok, values);
      }),
      { seed: SEED(20261240), numRuns: RUNS(500) },
    );
  });

  it('decodeQrImage applies the same selection to native results and the same bound to decoder text', async () => {
    await fc.assert(
      fc.asyncProperty(list, candidate, fc.boolean(), async (values, decoded, failing) => {
        const decoder = { decode: () => decoded as string | null };
        // Native results present: first usable native text (no jsQR fallback). Empty or failing: decoder text, bounded.
        const r = await typedOnly(decodeQrImage({ size: 100, type: 'image/png' }, { env: imageEnv(values, failing), decoder }));
        expect('ok' in r).toBe(true);
        if (!('ok' in r)) return;
        if (!failing && values.length > 0) checkSelected(r.ok, values);
        else checkSelected(r.ok, [decoded]);
        // Without a platform detector only the decoder text is considered.
        const s = await typedOnly(decodeQrImage({ size: 100, type: 'image/png' }, { env: imageEnv(null), decoder }));
        if ('err' in s) throw s.err;
        checkSelected(s.ok, [decoded]);
      }),
      { seed: SEED(20261241), numRuns: RUNS(400) },
    );
  });

  it('default reader falls back from a failing native detector to a typed SCAN_FAILED without a document', async () => {
    await fc.assert(
      fc.asyncProperty(list, async (values) => {
        const reader = await createDefaultReader({ BarcodeDetector: detectorCtor(values, true) });
        const r = await typedOnly(reader.read(video));
        expect('err' in r && r.err.code).toBe('SCAN_FAILED');
        const healthy = await createDefaultReader({ BarcodeDetector: detectorCtor(values) });
        const h = await typedOnly(healthy.read(video));
        if ('ok' in h) checkSelected(h.ok, values);
        else throw h.err;
      }),
      { seed: SEED(20261242), numRuns: RUNS(200) },
    );
  });
});
