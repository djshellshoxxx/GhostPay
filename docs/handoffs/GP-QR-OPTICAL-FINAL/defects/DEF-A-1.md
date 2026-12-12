# DEF-A-1: `decodeQrImage` lets non-`QrExchangeError` exceptions escape when a canvas call, the decoder, or the lazy decoder load fails

| Field | Value |
|---|---|
| Source | `origin/main` `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (`packages/qr-exchange/src/readers.ts` unchanged on this branch) |
| Found by | GP-QR-OPTICAL-FINAL lane A (`src/optical-boundary.test.ts`, `src/optical-corpus.test.ts`) |
| Severity | Low (documented-contract deviation; no data exposure, no resource leak) |
| Owning file / PR | `packages/qr-exchange/src/readers.ts`, owned by open PR #890 (GP-INPUT-QA). Not edited by lane A. |

## What happens

`decodeQrImage` documents that it "Throws BAD_INPUT (not a raster image), TOO_LARGE, SCAN_FAILED (image could not be decoded) or ABORTED". Four steps inside its `try` block are not mapped to those codes:

1. `ctx.drawImage(bitmap, ...)` (can throw `InvalidStateError` for a detached/closed bitmap),
2. `ctx.getImageData(...)` (can throw `RangeError`/`SecurityError`/`IndexSizeError`, for example on allocation failure on a low-memory phone),
3. `await loadJsQrDecoder()` (lazy `import()` of the vendored decoder; rejects when the chunk cannot be fetched: offline PWA, stale hashed asset, CSP block),
4. `decoder.decode(frame)` (a plain `Error` from the decoder).

In each case the raw platform exception propagates. The `finally` block still closes the bitmap and empties the canvas, so nothing leaks.

## Reachability and impact

- Reachable from the UI: `apps/web/src/components/CameraImporter.tsx` calls `decodeQrImage(file, { signal })`; (3) needs only a failed lazy chunk load, (1)/(2) need a browser canvas fault.
- Impact is limited: the only in-repo caller maps every non-`TOO_LARGE`/`BAD_INPUT` error to `camera.file.unreadable`, which is exactly what `SCAN_FAILED` shows. The deviation is a public-contract/typing hazard for any other caller that switches on `error.code`.
- Evidence of current behaviour: `evidence/optical/boundary-results.json` -> `platformFaultOutcomes` ("raw Error escapes") and `fuzz.raw` (injected-fault cases that surfaced a raw error).

## Repro (run and failing on `1366f40c`)

Two throw-away test files, placed in `packages/qr-exchange/src/` (do not commit):

`src/zz-def-a1.test.ts`
```ts
import { describe, expect, it } from 'vitest';
import { decodeQrImage, QrExchangeError } from './index.js';
import type { Canvas2dLike, DecodeImageEnv } from './index.js';

const fault = (where: 'drawImage' | 'getImageData' | 'decoder') => {
  const closed: number[] = [];
  const canvas: Canvas2dLike = {
    width: 0, height: 0,
    getContext: () => ({
      drawImage: () => { if (where === 'drawImage') throw new DOMException('detached bitmap', 'InvalidStateError'); },
      getImageData: (_x, _y, w, h) => {
        if (where === 'getImageData') throw new RangeError('Array buffer allocation failed');
        return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
      },
    }),
  };
  const env: DecodeImageEnv = {
    createImageBitmap: () => Promise.resolve({ width: 100, height: 100, close: () => { closed.push(1); } }),
    document: { createElement: () => canvas },
  };
  const decoder = { decode: () => { if (where === 'decoder') throw new Error('internal decoder failure'); return null; } };
  return { env, decoder, closed, canvas };
};

describe('DEF-A-1: decodeQrImage documents BAD_INPUT | TOO_LARGE | SCAN_FAILED | ABORTED only', () => {
  it.each(['drawImage', 'getImageData', 'decoder'] as const)('%s fault surfaces as QrExchangeError', async (where) => {
    const f = fault(where);
    const err = await decodeQrImage({ type: 'image/png', size: 1000 }, { env: f.env, decoder: f.decoder }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(QrExchangeError);
    expect(f.closed).toHaveLength(1);
    expect([f.canvas.width, f.canvas.height]).toEqual([0, 0]);
  });
});
```

`src/zz-def-a1b.test.ts`
```ts
import { describe, expect, it, vi } from 'vitest';
import { decodeQrImage, QrExchangeError } from './index.js';

// Simulates the lazily loaded decoder chunk failing to load (offline PWA, stale hashed asset, CSP block).
vi.mock('./vendor/jsqr-1.4.0.mjs', () => { throw new Error('Failed to fetch dynamically imported module'); });

describe('DEF-A-1b: lazy decoder load failure', () => {
  it('surfaces as QrExchangeError SCAN_FAILED and releases the bitmap', async () => {
    const closed: number[] = [];
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: () => undefined, getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }) }) };
    const env = { createImageBitmap: () => Promise.resolve({ width: 50, height: 50, close: () => { closed.push(1); } }), document: { createElement: () => canvas } };
    const err = await decodeQrImage({ type: 'image/png', size: 1000 }, { env }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(QrExchangeError);
    expect(closed).toHaveLength(1);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });
});
```

```bash
cd packages/qr-exchange && npx vitest run src/zz-def-a1.test.ts src/zz-def-a1b.test.ts --coverage=false
```

Observed on the unpatched source (4 failed):

```
 × drawImage fault surfaces as QrExchangeError
 × getImageData fault surfaces as QrExchangeError
 × decoder fault surfaces as QrExchangeError
 × surfaces as QrExchangeError SCAN_FAILED and releases the bitmap
AssertionError: expected DOMException{ stack: 'InvalidStateEr…' } to be an instance of QrExchangeError
AssertionError: expected RangeError: Array buffer allocation failed to be an instance of QrExchangeError
AssertionError: expected Error: internal decoder failure to be an instance of QrExchangeError
AssertionError: expected Error: [vitest] There was an error when m… to be an instance of QrExchangeError
```

## Minimal proposed patch (verified on a mutation copy)

```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/qr-exchange/src/readers.ts
@@ -301,11 +301,27 @@
     canvas.height = h;
     const ctx = canvas.getContext('2d', { willReadFrequently: true });
     if (ctx === null) throw new QrExchangeError('SCAN_FAILED');
-    ctx.drawImage(bitmap as never, 0, 0, w, h);
-    const frame = ctx.getImageData(0, 0, w, h);
-    const decoder = options.decoder ?? (await loadJsQrDecoder());
+    let frame: Frame;
+    try {
+      ctx.drawImage(bitmap as never, 0, 0, w, h);
+      frame = ctx.getImageData(0, 0, w, h);
+    } catch {
+      throw new QrExchangeError('SCAN_FAILED');
+    }
+    let decoder: QrFrameDecoder;
+    try {
+      decoder = options.decoder ?? (await loadJsQrDecoder());
+    } catch {
+      throw new QrExchangeError('SCAN_FAILED');
+    }
     throwIfAborted(signal);
-    return boundedText(decoder.decode(frame));
+    let decoded: string | null;
+    try {
+      decoded = decoder.decode(frame);
+    } catch {
+      throw new QrExchangeError('SCAN_FAILED');
+    }
+    return boundedText(decoded);
   } finally {
     if (canvas !== null) {
       canvas.width = 0;
```

Verified in `packages/_mut-A` (a copy, since deleted): with the patch the four repro tests pass, and `src/readers.test.ts`, `readers.version23.test.ts`, `readers.dense-qr.test.ts`, `readers.platform-candidates.test.ts`, `camera.test.ts` and `optical-boundary.test.ts` still pass (8 files, 154 tests). `optical-boundary.test.ts` accepts either a raw error or `QrExchangeError` for injected platform faults, so it stays green before and after the patch.
