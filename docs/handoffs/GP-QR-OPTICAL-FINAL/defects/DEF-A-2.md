# DEF-A-2: A `NaN` `maxBytes` or `maxDim` option silently disables the limit it configures

| Field | Value |
|---|---|
| Source | `origin/main` `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (`packages/qr-exchange/src/readers.ts` unchanged on this branch) |
| Found by | GP-QR-OPTICAL-FINAL lane A (`src/optical-boundary.test.ts`, `src/optical-corpus.test.ts`) |
| Severity | Informational / hardening (no in-repo caller passes these options) |
| Owning file / PR | `packages/qr-exchange/src/readers.ts`, owned by open PR #890 (GP-INPUT-QA). Not edited by lane A. |

## What happens

`decodeQrImage(source, { maxBytes: NaN })`: `size > NaN` is `false`, so the byte cap is skipped and the file reaches the platform decoder. `decodeQrImage(source, { maxDim: NaN })`: `Math.min(1, NaN / ...)` is `NaN`, so the canvas is requested with `NaN` width/height (`Math.max(1, NaN)` is `NaN`), which a real canvas turns into 0 and `getImageData` rejects with a raw `IndexSizeError`. Both options are typed `number`; the doc says `maxBytes` "may only be lowered in practice". The pixel cap (`MAX_IMAGE_PIXELS`) is unaffected. `Infinity` is left alone: it can be a deliberate "no extra cap".

## Reachability

None today: `CameraImporter.tsx` passes only `signal`. A future caller computing a budget (for example `remaining / count`) that evaluates to `NaN` would silently lose the cap instead of failing closed.

## Repro (run and failing on `1366f40c`)

`src/zz-def-a2.test.ts` (throw-away, do not commit):
```ts
import { describe, expect, it } from 'vitest';
import { decodeQrImage, MAX_IMAGE_BYTES } from './index.js';
import type { Canvas2dLike } from './index.js';

function env() {
  const requested: [number, number][] = [];
  const canvas: Canvas2dLike = {
    width: 0, height: 0,
    getContext: () => ({ drawImage: () => undefined, getImageData: (_x, _y, w, h) => { requested.push([w, h]); return { data: new Uint8ClampedArray(0), width: w, height: h }; } }),
  };
  let bitmapCalls = 0;
  return {
    requested,
    bitmapCalls: () => bitmapCalls,
    env: { createImageBitmap: () => { bitmapCalls++; return Promise.resolve({ width: 3000, height: 2000, close: () => undefined }); }, document: { createElement: () => canvas } },
  };
}

describe('DEF-A-2: a NaN numeric option silently disables the limit it configures', () => {
  it('maxBytes NaN must not disable the byte cap', async () => {
    const maxBytes = Number.NaN;
    const e = env();
    const result = await decodeQrImage({ type: 'image/png', size: MAX_IMAGE_BYTES * 50 }, { env: e.env, decoder: { decode: () => 'x' }, maxBytes }).then(() => 'resolved', (err: unknown) => (err as { code?: string }).code);
    expect(result).toBe('TOO_LARGE');
    expect(e.bitmapCalls()).toBe(0);
  });
  it('maxDim NaN must still produce a finite, positive canvas request', async () => {
    const maxDim = Number.NaN;
    const e = env();
    await decodeQrImage({ type: 'image/png', size: 1000 }, { env: e.env, decoder: { decode: () => 'x' }, maxDim }).catch(() => undefined);
    for (const [w, h] of e.requested) {
      expect(Number.isFinite(w) && Number.isFinite(h) && w >= 1 && h >= 1).toBe(true);
    }
    expect(e.requested.length).toBe(1);
  });
});
```

```bash
cd packages/qr-exchange && npx vitest run src/zz-def-a2.test.ts --coverage=false
```

Observed on the unpatched source (2 failed):

```
 × maxBytes NaN must not disable the byte cap
 × maxDim NaN must still produce a finite, positive canvas request
AssertionError: expected 'resolved' to be 'TOO_LARGE' // Object.is equality
AssertionError: expected false to be true // Object.is equality
```

## Minimal proposed patch (verified on a mutation copy)

```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/qr-exchange/src/readers.ts
@@ -251,7 +251,7 @@
   if (!IMAGE_MIME_RE.test(type) || type === 'image/svg+xml') throw new QrExchangeError('BAD_INPUT');
   const size = source.size;
   if (!Number.isSafeInteger(size) || size <= 0) throw new QrExchangeError('BAD_INPUT');
-  if (size > (options.maxBytes ?? MAX_IMAGE_BYTES)) throw new QrExchangeError('TOO_LARGE');
+  if (!(size <= (options.maxBytes ?? MAX_IMAGE_BYTES))) throw new QrExchangeError('TOO_LARGE'); // NaN fails closed
   throwIfAborted(signal);
   const env: DecodeImageEnv = options.env ?? globalThis;
   if (typeof env.createImageBitmap !== 'function') throw new QrExchangeError('SCAN_FAILED');
@@ -293,7 +293,8 @@
     }
     const doc = env.document;
     if (doc === undefined) throw new QrExchangeError('SCAN_FAILED');
-    const scale = Math.min(1, (options.maxDim ?? MAX_IMAGE_DIM) / Math.max(width, height));
+    const dimCap = options.maxDim !== undefined && options.maxDim >= 1 ? options.maxDim : MAX_IMAGE_DIM; // NaN, 0 and negatives use the default
+    const scale = Math.min(1, dimCap / Math.max(width, height));
     const w = Math.max(1, Math.round(width * scale));
     const h = Math.max(1, Math.round(height * scale));
     canvas = doc.createElement('canvas') as Canvas2dLike;
```

Verified in `packages/_mut-A`: the two repro tests pass and `src/readers.test.ts`, `readers.version23.test.ts`, `readers.dense-qr.test.ts` and `optical-boundary.test.ts` still pass (5 files, 125 tests). Behaviour change: `maxDim` below 1 (0, negatives, NaN) now means "use the default" instead of "1 px canvas".
