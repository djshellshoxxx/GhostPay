# Negative controls (mutation copies)

Each control proves a safeguard is actually exercised by the new tests: the production file is mutated in a **throw-away copy** (`packages/_mut-A`, git-excluded, package name changed so npm workspaces accept it), the relevant test file is run there, and it must FAIL. Nothing was mutated in `packages/qr-exchange`; the copy was deleted afterwards.

Baseline (unmutated tree, same test files): `cd packages/qr-exchange && npx vitest run src/optical-corpus.test.ts src/optical-boundary.test.ts --coverage=false` passes (see `LANE_A_OPTICAL.md` for counts).

Procedure per control:

```bash
cp -r packages/qr-exchange packages/_mut-A        # excluding node_modules and dist; package.json name changed to avoid a duplicate workspace
# apply the diff shown below to packages/_mut-A/src/<file>
cd packages/_mut-A && npx vitest run <test file> --coverage=false
cd ../.. && rm -rf packages/_mut-A
```

Summary: **14 / 14 controls detected** (test run exits non-zero for every mutation).

| Control | Test file | Failed tests |
|---|---|---|
| NC-1-wrapper-corrupts-long-text | `src/optical-corpus.test.ts` | 31 of 36 |
| NC-2-rs-failure-accepted | `src/optical-corpus.test.ts` | 4 of 36 |
| NC-13-wrapper-drops-large-frames | `src/optical-corpus.test.ts` | 17 of 36 |
| NC-14-wrapper-invents-payload-on-failure | `src/optical-corpus.test.ts` | 1 of 36 |
| NC-3-drop-pixel-cap-post-decode | `src/optical-boundary.test.ts` | 13 of 90 |
| NC-4-drop-header-pixel-precheck | `src/optical-boundary.test.ts` | 9 of 90 |
| NC-11-bomb-check-after-decode-only | `src/optical-boundary.test.ts` | 18 of 90 |
| NC-5-drop-abort-checks | `src/optical-boundary.test.ts` | 2 of 90 |
| NC-6-leak-bitmap | `src/optical-boundary.test.ts` | 50 of 90 |
| NC-8-canvas-not-emptied | `src/optical-boundary.test.ts` | 27 of 90 |
| NC-7-allow-svg | `src/optical-boundary.test.ts` | 3 of 90 |
| NC-9-no-downscale | `src/optical-boundary.test.ts` | 7 of 90 |
| NC-10-drop-byte-cap | `src/optical-boundary.test.ts` | 2 of 90 |
| NC-12-text-cap-removed | `src/optical-boundary.test.ts` | 2 of 90 |

## NC-1-wrapper-corrupts-long-text

jsQR wrapper returns text with its last character replaced for results longer than 400 characters (a corrupted string).

Command (in the mutation copy): `npx vitest run src/optical-corpus.test.ts --coverage=false`  -> exit 1, **31 failed | 5 passed (36)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -106,5 +106,5 @@
     decode(frame) {
       const r = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
-      return r === null ? null : r.data;
+      return r === null ? null : (r.data.length > 400 ? r.data.slice(0, -1) + 'x' : r.data);
     },
   };
```

Failing output excerpt:
```
FAIL optical-corpus.test.ts > optical corpus: generator contract > builds the six documented source codes and decodes each crisp raster exactly
FAIL optical-corpus.test.ts > optical corpus: fast tier (3 replicates per condition x severity) > baseline: never a wrong payload, never throws; floors only where measured reliable
FAIL optical-corpus.test.ts > optical corpus: fast tier (3 replicates per condition x severity) > scale-down-nearest: never a wrong payload, never throws; floors only where measured reliable
AssertionError: chunk-L: expected 'GPQ1/625f3abbb03470ed/0/4/6398cddb/VX…' to be 'GPQ1/625f3abbb03470ed/0/4/6398cddb/VX…' // Object.is equality
AssertionError: baseline/mild: decoded text differs from the encoded source: expected 2 to be +0 // Object.is equality
```

## NC-2-rs-failure-accepted

vendored jsQR accepts a Reed-Solomon failure and decodes the UNCORRECTED codewords (a decoder that no longer fails closed).

Command (in the mutation copy): `npx vitest run src/optical-corpus.test.ts --coverage=false`  -> exit 1, **4 failed | 32 passed (36)**

Mutation:
```diff
--- a/packages/qr-exchange/src/vendor/jsqr-1.4.0.mjs
+++ b/packages/_mut-A/src/vendor/jsqr-1.4.0.mjs
@@ -1002,5 +1002,5 @@
         var correctedBytes = reedsolomon_1.decode(dataBlock.codewords, dataBlock.codewords.length - dataBlock.numDataCodewords);
         if (!correctedBytes) {
-            return null;
+            correctedBytes = dataBlock.codewords;
         }
         for (var i = 0; i < dataBlock.numDataCodewords; i++) {
```

Failing output excerpt:
```
FAIL optical-corpus.test.ts > optical corpus: fast tier (3 replicates per condition x severity) > scale-up-bilinear: never a wrong payload, never throws; floors only where measured reliable
FAIL optical-corpus.test.ts > optical corpus: fast tier (3 replicates per condition x severity) > illum-glare: never a wrong payload, never throws; floors only where measured reliable
FAIL optical-corpus.test.ts > optical corpus: fast tier (3 replicates per condition x severity) > screen-capture: never a wrong payload, never throws; floors only where measured reliable
AssertionError: scale-up-bilinear/severe: decoded text differs from the encoded source: expected 1 to be +0 // Object.is equality
AssertionError: illum-glare/strong: decoded text differs from the encoded source: expected 1 to be +0 // Object.is equality
```

## NC-13-wrapper-drops-large-frames

jsQR wrapper returns null for every frame wider than 400 px (silent loss of decodes; breaks the measured-reliable floors).

Command (in the mutation copy): `npx vitest run src/optical-corpus.test.ts --coverage=false`  -> exit 1, **17 failed | 19 passed (36)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -106,5 +106,5 @@
     decode(frame) {
       const r = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
-      return r === null ? null : r.data;
+      return frame.width > 400 ? null : (r === null ? null : r.data);
     },
   };
```

Failing output excerpt:
```
FAIL optical-corpus.test.ts > optical corpus: generator contract > builds the six documented source codes and decodes each crisp raster exactly
FAIL optical-corpus.test.ts > optical corpus: fast tier (3 replicates per condition x severity) > baseline: never a wrong payload, never throws; floors only where measured reliable
FAIL optical-corpus.test.ts > optical corpus: fast tier (3 replicates per condition x severity) > scale-up-nearest: never a wrong payload, never throws; floors only where measured reliable
AssertionError: maxchunk-L: expected null to be 'GPQ1/e318cb22a5787428/0/6/78852c0f/o_…' // Object.is equality
AssertionError: baseline/mild: measured 100% reliable, now 1/3: expected 1 to be 3 // Object.is equality
```

## NC-14-wrapper-invents-payload-on-failure

jsQR wrapper returns the string "phantom" instead of null for some failed decodes (phantom payload).

Command (in the mutation copy): `npx vitest run src/optical-corpus.test.ts --coverage=false`  -> exit 1, **1 failed | 35 passed (36)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -106,5 +106,5 @@
     decode(frame) {
       const r = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
-      return r === null ? null : r.data;
+      return r === null ? (frame.width > 300 && frame.width % 7 === 0 ? 'phantom' : null) : r.data;
     },
   };
```

Failing output excerpt:
```
FAIL optical-corpus.test.ts > optical corpus: fast tier (3 replicates per condition x severity) > camera-composite: never a wrong payload, never throws; floors only where measured reliable
AssertionError: camera-composite/moderate: decoded text differs from the encoded source: expected 1 to be +0 // Object.is equality
```

## NC-3-drop-pixel-cap-post-decode

decodeQrImage: post-decode bitmap pixel cap (MAX_IMAGE_PIXELS) removed.

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **13 failed | 77 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -280,5 +280,4 @@
     const { width, height } = bitmap;
     if (!(width > 0 && height > 0)) throw new QrExchangeError('SCAN_FAILED');
-    if (width * height > MAX_IMAGE_PIXELS) throw new QrExchangeError('TOO_LARGE');
     const detector = await createPlatformDetector(env.BarcodeDetector);
     if (detector !== null) {
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: decoded bitmap dimensions > bitmap 6325 x 6325 -> TOO_LARGE
FAIL optical-boundary.test.ts > decodeQrImage boundary: decoded bitmap dimensions > bitmap 40000001 x 1 -> TOO_LARGE
FAIL optical-boundary.test.ts > decodeQrImage boundary: decoded bitmap dimensions > bitmap 8001 x 5000 -> TOO_LARGE
AssertionError: 6325x6325: oversized bitmap reached a canvas: expected 1 to be +0 // Object.is equality
AssertionError: 40000001x1: oversized bitmap reached a canvas: expected 1 to be +0 // Object.is equality
```

## NC-4-drop-header-pixel-precheck

decodeQrImage: declared-header pixel pre-check removed (decompression bomb reaches createImageBitmap).

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **9 failed | 81 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -267,5 +267,5 @@
     const declared = imageHeaderDimensions(header);
     if (declared === null) throw new QrExchangeError('SCAN_FAILED');
-    if (declared !== undefined && declared.width * declared.height > MAX_IMAGE_PIXELS) throw new QrExchangeError('TOO_LARGE');
+    
   }
   let bitmap: ImageBitmapLike;
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: header dimensions (decompression bombs, lying and truncated headers) > png: a header declaring more than the pixel cap is refused before createImageBitmap
FAIL optical-boundary.test.ts > decodeQrImage boundary: header dimensions (decompression bombs, lying and truncated headers) > gif: a header declaring more than the pixel cap is refused before createImageBitmap
FAIL optical-boundary.test.ts > decodeQrImage boundary: header dimensions (decompression bombs, lying and truncated headers) > jpeg: a header declaring more than the pixel cap is refused before createImageBitmap
AssertionError: png 8001x5000: bomb header reached createImageBitmap: expected 1 to be +0 // Object.is equality
AssertionError: gif 8001x5000: bomb header reached createImageBitmap: expected 1 to be +0 // Object.is equality
```

## NC-11-bomb-check-after-decode-only

decodeQrImage: header probe disabled entirely (only the post-decode check remains).

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **18 failed | 72 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -257,5 +257,5 @@
   if (typeof env.createImageBitmap !== 'function') throw new QrExchangeError('SCAN_FAILED');
   // Refuse a declared decompression bomb before the platform decoder allocates it (formats it can read).
-  if (typeof source.slice === 'function') {
+  if (false as boolean) {
     let header: Uint8Array;
     try {
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: header dimensions (decompression bombs, lying and truncated headers) > png: a header declaring more than the pixel cap is refused before createImageBitmap
FAIL optical-boundary.test.ts > decodeQrImage boundary: header dimensions (decompression bombs, lying and truncated headers) > gif: a header declaring more than the pixel cap is refused before createImageBitmap
FAIL optical-boundary.test.ts > decodeQrImage boundary: header dimensions (decompression bombs, lying and truncated headers) > jpeg: a header declaring more than the pixel cap is refused before createImageBitmap
AssertionError: png 8001x5000: bomb header reached createImageBitmap: expected 1 to be +0 // Object.is equality
AssertionError: gif 8001x5000: bomb header reached createImageBitmap: expected 1 to be +0 // Object.is equality
```

## NC-5-drop-abort-checks

decodeQrImage: every abort check (throwIfAborted) turned into a no-op.

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **2 failed | 88 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -229,6 +229,6 @@
 const IMAGE_MIME_RE = /^image\/[a-z0-9][a-z0-9.+-]*$/;
 
-function throwIfAborted(signal: AbortSignal | undefined): void {
-  if (signal?.aborted === true) throw new QrExchangeError('ABORTED');
+function throwIfAborted(_signal: AbortSignal | undefined): void {
+  /* mutated: abort ignored */
 }
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: cancellation > abort before the call, and at every await point, yields ABORTED with all resources released
FAIL optical-boundary.test.ts > decodeQrImage seeded end-to-end fuzz (500 cases) > every case ends in text | null | a documented QrExchangeError, with resources released and sizes bounded
AssertionError: pre: bitmap decoded after abort: expected true to be false // Object.is equality
AssertionError: case 10 (seed 0xb0d00001): abort at header not honoured: expected { k: 'raw', name: 'drawImage failure' } to deeply equal { k: 'qr', code: 'ABORTED' }
```

## NC-6-leak-bitmap

decodeQrImage: bitmap.close() removed (resource leak).

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **50 failed | 40 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -313,5 +313,5 @@
     }
     try {
-      bitmap.close();
+      /* mutated: bitmap not closed */
     } catch {
       /* already released */
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: bytes, MIME and sizes (refused before any decoding) > rejects oversize and invalid byte sizes without touching the platform decoder
FAIL optical-boundary.test.ts > decodeQrImage boundary: bytes, MIME and sizes (refused before any decoding) > refuses non-raster and malformed MIME types (SVG, documents, empty, non-string) before decoding
FAIL optical-boundary.test.ts > decodeQrImage boundary: decoded bitmap dimensions > bitmap 1 x 1 -> ok
AssertionError: size 10485760: bitmap leak: expected +0 to be 1 // Object.is equality
AssertionError: image/png: bitmap leak: expected +0 to be 1 // Object.is equality
```

## NC-8-canvas-not-emptied

decodeQrImage: canvas width/height no longer zeroed in finally (pixel memory retained).

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **27 failed | 63 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -309,6 +309,4 @@
   } finally {
     if (canvas !== null) {
-      canvas.width = 0;
-      canvas.height = 0;
     }
     try {
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: bytes, MIME and sizes (refused before any decoding) > rejects oversize and invalid byte sizes without touching the platform decoder
FAIL optical-boundary.test.ts > decodeQrImage boundary: bytes, MIME and sizes (refused before any decoding) > refuses non-raster and malformed MIME types (SVG, documents, empty, non-string) before decoding
FAIL optical-boundary.test.ts > decodeQrImage boundary: decoded bitmap dimensions > bitmap 1 x 1 -> ok
AssertionError: size 10485760: canvas not emptied: expected [ 400, 300 ] to deeply equal [ +0, +0 ]
AssertionError: image/png: canvas not emptied: expected [ 400, 300 ] to deeply equal [ +0, +0 ]
```

## NC-7-allow-svg

decodeQrImage: SVG MIME refusal removed.

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **3 failed | 87 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -249,5 +249,5 @@
   const { signal } = options;
   const type = typeof source === 'object' && source !== null && typeof source.type === 'string' ? source.type.toLowerCase() : '';
-  if (!IMAGE_MIME_RE.test(type) || type === 'image/svg+xml') throw new QrExchangeError('BAD_INPUT');
+  if (!IMAGE_MIME_RE.test(type)) throw new QrExchangeError('BAD_INPUT');
   const size = source.size;
   if (!Number.isSafeInteger(size) || size <= 0) throw new QrExchangeError('BAD_INPUT');
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: bytes, MIME and sizes (refused before any decoding) > refuses non-raster and malformed MIME types (SVG, documents, empty, non-string) before decoding
FAIL optical-boundary.test.ts > decodeQrImage boundary: bytes, MIME and sizes (refused before any decoding) > a SVG-typed file whose bytes look like a PNG is still refused by MIME (type is checked first)
FAIL optical-boundary.test.ts > decodeQrImage seeded end-to-end fuzz (500 cases) > every case ends in text | null | a documented QrExchangeError, with resources released and sizes bounded
AssertionError: mime "image/svg+xml": bitmap decoded for refused MIME: expected false to be true // Object.is equality
AssertionError: svg+png header: bitmap decoded for refused MIME: expected false to be true // Object.is equality
```

## NC-9-no-downscale

decodeQrImage: downscale to maxDim removed (full-size canvas allocated).

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **7 failed | 83 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -294,5 +294,5 @@
     const doc = env.document;
     if (doc === undefined) throw new QrExchangeError('SCAN_FAILED');
-    const scale = Math.min(1, (options.maxDim ?? MAX_IMAGE_DIM) / Math.max(width, height));
+    const scale = 1;
     const w = Math.max(1, Math.round(width * scale));
     const h = Math.max(1, Math.round(height * scale));
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: decoded bitmap dimensions > bitmap 4096 x 4096 -> ok
FAIL optical-boundary.test.ts > decodeQrImage boundary: decoded bitmap dimensions > bitmap 6324 x 6324 -> ok
FAIL optical-boundary.test.ts > decodeQrImage boundary: decoded bitmap dimensions > bitmap 40000000 x 1 -> ok
AssertionError: 4096x4096: canvas width 4096 > 1600: expected 4096 to be less than or equal to 1600
AssertionError: 6324x6324: canvas width 6324 > 1600: expected 6324 to be less than or equal to 1600
```

## NC-10-drop-byte-cap

decodeQrImage: file byte cap (maxBytes / MAX_IMAGE_BYTES) removed.

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **2 failed | 88 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -252,5 +252,4 @@
   const size = source.size;
   if (!Number.isSafeInteger(size) || size <= 0) throw new QrExchangeError('BAD_INPUT');
-  if (size > (options.maxBytes ?? MAX_IMAGE_BYTES)) throw new QrExchangeError('TOO_LARGE');
   throwIfAborted(signal);
   const env: DecodeImageEnv = options.env ?? globalThis;
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: bytes, MIME and sizes (refused before any decoding) > rejects oversize and invalid byte sizes without touching the platform decoder
FAIL optical-boundary.test.ts > decodeQrImage seeded end-to-end fuzz (500 cases) > every case ends in text | null | a documented QrExchangeError, with resources released and sizes bounded
AssertionError: size 10485761: bitmap decoded for refused size: expected false to be true // Object.is equality
AssertionError: case 5 (seed 0xb0d00001): metadata verdict: expected { k: 'qr', code: 'SCAN_FAILED' } to deeply equal { k: 'qr', code: 'TOO_LARGE' }
```

## NC-12-text-cap-removed

decodeQrImage: MAX_SCAN_TEXT_LEN bound on returned text removed.

Command (in the mutation copy): `npx vitest run src/optical-boundary.test.ts --coverage=false`  -> exit 1, **2 failed | 88 passed (90)**

Mutation:
```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/_mut-A/src/readers.ts
@@ -234,5 +234,5 @@
 
 function boundedText(text: string | null | undefined): string | null {
-  return typeof text === 'string' && text.length > 0 && text.length <= MAX_SCAN_TEXT_LEN ? text : null;
+  return typeof text === 'string' && text.length > 0 ? text : null;
 }
```

Failing output excerpt:
```
FAIL optical-boundary.test.ts > decodeQrImage boundary: platform faults are contained and resources are released > platform detector results are bounded: oversize and empty text are never returned, detector faults fall back to jsQR
FAIL optical-boundary.test.ts > decodeQrImage seeded end-to-end fuzz (500 cases) > every case ends in text | null | a documented QrExchangeError, with resources released and sizes bounded
AssertionError: expected { k: 'text', …(1) } to deeply equal { k: 'null' }
AssertionError: case 7 (seed 0xb0d00001): expected 4097 to be less than or equal to 4096
```
