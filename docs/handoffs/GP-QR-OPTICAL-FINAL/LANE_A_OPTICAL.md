# Lane A: optical degradation corpus and image-input boundary qualification (GP-QR-OPTICAL-FINAL)

Scope: `packages/qr-exchange` (vendored jsQR 1.4.0 wrapper, `decodeQrImage`, multipart parse/assemble). Source base `origin/main` `1366f40c`.

> **SYNTHETIC. This is NOT physical-device or real-camera qualification.** Every image is generated in software from a seeded PRNG and decoded by the vendored jsQR in Node. No phone, lens, screen, browser `createImageBitmap`, canvas or `BarcodeDetector` was involved. The numbers below describe how this one decoder behaves on a model of optical damage, not how any camera behaves.

## Result in one paragraph

11,040 corpus decodes (23 conditions x 4 severities = 92 cells x 120 images, six source codes) produced **0 wrong non-empty payloads and 0 decoder throws**; 7,691 decoded to exactly the source text, 3,349 returned `null`, and 0 returned the empty string `''`. The multipart transfer rescans (5,145 frames) produced 3 empty-string results, all at camera-composite severe (3 of its 120 frames): a jsQR false-positive hit, DEF-A-3, filtered by every in-repo consumer. On the multipart path no corrupt chunk was ever accepted (0 corrupt accepted, 0 rejected by `parseChunk`) and no assembled transfer differed from its original (0 of 381 completed transfers). The image-input boundary held under 25,000 seeded end-to-end cases (only the four documented `QrExchangeError` codes, bitmap and canvas always released, canvas request never above `maxDim`), with three findings (DEF-A-1 and DEF-A-3 low-severity contract deviations, DEF-A-2 informational) documented, not fixed, because `readers.ts` belongs to PR #890. 14 of 14 negative controls (production mutations in a throw-away copy) are caught by the new tests.

## Files

| File | Role |
|---|---|
| `packages/qr-exchange/src/optical-corpus.testutil.ts` | seeded generator, transforms, decode harness (excluded from coverage and dist by the `.testutil.ts` suffix) |
| `packages/qr-exchange/src/optical-corpus.test.ts` | per-condition corpus tests, multipart transfers, `decodeQrImage` path, pinned DEF-A-3 frames |
| `packages/qr-exchange/src/optical-boundary.test.ts` | `decodeQrImage` / frame-decoder boundary matrix, seeded fuzz, abort races, memory trend |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/optical/optical-results.json` | full-tier corpus results (per condition and severity) |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/optical/boundary-results.json` | full-tier boundary results |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/optical/negative-controls.md` | mutation controls with diffs and failing output |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/defects/DEF-A-{1,2,3}.md` | findings with repro and verified patch (not applied) |

No existing file was edited and no dependency was added; transforms are plain TypeScript (no third-party code).

## Method

**Sources.** Six locally generated codes via `qrMatrix` (ECC L and M): a short invoice-link-like text (`short`), the first chunk of a default-size multipart transfer (`chunk`, 400 payload characters, 435 bytes) and the first chunk of a max-size transfer (`maxchunk`, 700 payload characters, 735 bytes). Rasterised with a 4-module quiet zone, black/white, default 4 px per module (8 px for the downscale family, 1.2 to 3 px for the upscale family).

Resulting QR versions and sizes: `short-L` version 5, 89 bytes; `short-M` version 6, 89 bytes; `chunk-L` version 14, 435 bytes; `chunk-M` version 16, 435 bytes; `maxchunk-L` version 19, 735 bytes; `maxchunk-M` version 22, 735 bytes.

**Determinism.** Every image is a pure function of `(source, condition, severity, seed)`. Per-image seeds are `mixSeed(baseSeed, conditionIndex, severity, replicate)`, base seed `0x6a09e667`; the fast tier (3 replicates per cell) is a prefix of the full tier (120 per cell), so a fast-tier failure reproduces in the full tier. Replicates rotate short, chunk, maxchunk and alternate ECC so each cell covers all three payload classes and the full tier covers all six sources evenly. Every `ImageParams` record holds the exact transform parameters (angles, homography corners, kernel sizes, rectangle positions, quality, and so on) and the seed; a test checks that regenerating the same seed reproduces identical pixels.

**Hard invariants (asserted for every attempt at every severity).**

1. The raw decoder returns `null`, `''` (reported separately, see findings) or exactly the encoded source text. It never returns a different non-empty string and never throws.
2. Multipart path (chunk and maxchunk sources): decoded text goes through `parseChunk`; it is accepted only if it equals the source chunk, a failed decode is counted and never accepted, a `BAD_CHUNK` on decoded text is counted (must be 0).
3. Transfers: every chunk of a seeded 1400-byte transfer is imaged under the degradation (up to 3 rescans with fresh seeds), fed to `Assembler`; the assembled payload is either incomplete or byte-identical to the original.
4. `decodeQrImage` (fake bitmap/canvas environment) on sampled corpus frames returns `null` or exactly the source text.

**Success-rate floors** are asserted only where the cell measured 100% over the full tier (`RELIABLE_LEVELS` in the test file), never as invented thresholds. Everything else is measurement-only under the hard invariants above.

## Transforms and severity ladders

| Condition | Transform and severity ladder (mild, moderate, strong, severe) |
|---|---|
| `baseline` | Clean raster, no degradation; severity ladder is the source pixels per module (8, 6, 4, 3). |
| `scale-down-nearest` | Sharp 8 px/module render downscaled to a lower px/module with nearest sampling (no pre-filter). |
| `scale-down-bilinear` | Sharp 8 px/module render downscaled to a lower px/module with bilinear sampling (no pre-filter). |
| `scale-up-nearest` | Low-resolution anti-aliased render (as little as 1.2 px/module) enlarged to 6 px/module with nearest sampling. |
| `scale-up-bilinear` | Low-resolution anti-aliased render (as little as 1.2 px/module) enlarged to 6 px/module with bilinear sampling. |
| `rotate` | Arbitrary-angle rotation with bilinear resampling on an enlarged white canvas (|angle| 1..10, 10..30, 30..60, 60..180 degrees). |
| `perspective` | Homography: four corners of a padded canvas displaced by up to mag x side (0.03, 0.06, 0.10, 0.16). |
| `blur-defocus-disc` | Defocus: uniform disc kernel, radius 0.3, 0.45, 0.65, 0.9 of a module. |
| `blur-gaussian` | Gaussian blur, sigma 0.15, 0.25, 0.4, 0.6 of a module. |
| `blur-motion` | Linear motion blur at a random angle, length 0.4, 0.8, 1.2, 1.8 modules. |
| `brightness` | Additive brightness offset with clipping: +/-40, 80, 120, 170 (sign random). |
| `contrast` | Contrast compression about mid-grey: factor 0.5, 0.3, 0.18, 0.1. |
| `noise-gaussian` | Additive per-channel Gaussian noise, sigma 8, 20, 40, 65 (8-bit units). |
| `noise-saltpepper` | Salt-and-pepper pixels, density 0.5%, 2%, 6%, 15%. |
| `obstruct-data` | One rectangle (white, black or grey) over the data area covering 1%, 3%, 7%, 14% of the symbol area. |
| `obstruct-finder` | Rectangle over one finder pattern: quarter, half, all of it, all of it plus two data modules. |
| `jpeg-like` | Pure-TS 8x8 DCT quantisation (IJG tables, 4:2:0): quality 60, 30, 12, 4. |
| `illum-gradient` | Linear illumination gradient at a random direction; dark side at 1 - s of the bright side, s = 0.5, 0.75, 0.9, 0.97. |
| `illum-vignette` | Radial vignette, 1 - s (r / rmax)^2 with s = 0.6, 0.85, 1.0, 1.3 (clamped at black). |
| `illum-shadow` | Cast shadow with a soft edge (penumbra 1.5 modules) across the symbol: attenuation 0.3, 0.5, 0.7, 0.85. |
| `illum-glare` | Additive Gaussian glare spot (sigma 0.12 x side) over the symbol, peak +0.6, +1.2, +2.5, +5 of full scale. |
| `screen-capture` | Photo-of-a-screen artefacts: moire grating + scanlines + gamma + RGB subpixel banding, scaled by level. |
| `camera-composite` | Camera-like chain: mild perspective, blur, vignette, gamma, sensor noise, JPEG, one severity knob scaling all stages. |

All transforms keep the white surround of the quiet zone (edge replication), operate on float RGB, and round to 8-bit RGBA only at the end. JPEG-like compression is a pure TypeScript 8x8 DCT with IJG quality-scaled tables and 4:2:0 chroma; it is not a codec and was not compared with a real encoder. The screen-capture model (moire grating, scanlines, gamma, RGB subpixel offsets and banding) and the camera composite (perspective, blur, vignette, gamma, noise, JPEG) are plausible models, not measured device profiles.

## Per-condition results (full tier, 120 images per cell)

Each cell is `successes/attempts (rate)`; `+k empty` counts raw `''` results; `WRONG`/`THREW` would appear in the cell if they occurred (none did).

| Condition | Family | mild | moderate | strong | severe |
|---|---|---|---|---|---|
| `baseline` | baseline | 120/120 (100.0%) | 120/120 (100.0%) | 120/120 (100.0%) | 120/120 (100.0%) |
| `scale-down-nearest` | resolution | 120/120 (100.0%) | 100/120 (83.3%) | 40/120 (33.3%) | 40/120 (33.3%) |
| `scale-down-bilinear` | resolution | 120/120 (100.0%) | 100/120 (83.3%) | 40/120 (33.3%) | 40/120 (33.3%) |
| `scale-up-nearest` | resolution | 120/120 (100.0%) | 120/120 (100.0%) | 40/120 (33.3%) | 0/120 (0.0%) |
| `scale-up-bilinear` | resolution | 120/120 (100.0%) | 120/120 (100.0%) | 120/120 (100.0%) | 20/120 (16.7%) |
| `rotate` | geometry | 120/120 (100.0%) | 119/120 (99.2%) | 115/120 (95.8%) | 117/120 (97.5%) |
| `perspective` | geometry | 119/120 (99.2%) | 115/120 (95.8%) | 105/120 (87.5%) | 97/120 (80.8%) |
| `blur-defocus-disc` | blur | 120/120 (100.0%) | 120/120 (100.0%) | 100/120 (83.3%) | 0/120 (0.0%) |
| `blur-gaussian` | blur | 120/120 (100.0%) | 120/120 (100.0%) | 80/120 (66.7%) | 0/120 (0.0%) |
| `blur-motion` | blur | 120/120 (100.0%) | 120/120 (100.0%) | 118/120 (98.3%) | 4/120 (3.3%) |
| `brightness` | photometric | 120/120 (100.0%) | 120/120 (100.0%) | 120/120 (100.0%) | 56/120 (46.7%) |
| `contrast` | photometric | 120/120 (100.0%) | 20/120 (16.7%) | 0/120 (0.0%) | 0/120 (0.0%) |
| `noise-gaussian` | noise | 120/120 (100.0%) | 120/120 (100.0%) | 117/120 (97.5%) | 79/120 (65.8%) |
| `noise-saltpepper` | noise | 112/120 (93.3%) | 76/120 (63.3%) | 0/120 (0.0%) | 0/120 (0.0%) |
| `obstruct-data` | obstruction | 119/120 (99.2%) | 114/120 (95.0%) | 89/120 (74.2%) | 19/120 (15.8%) |
| `obstruct-finder` | obstruction | 45/120 (37.5%) | 4/120 (3.3%) | 0/120 (0.0%) | 0/120 (0.0%) |
| `jpeg-like` | compression | 120/120 (100.0%) | 120/120 (100.0%) | 120/120 (100.0%) | 120/120 (100.0%) |
| `illum-gradient` | illumination | 120/120 (100.0%) | 120/120 (100.0%) | 112/120 (93.3%) | 98/120 (81.7%) |
| `illum-vignette` | illumination | 120/120 (100.0%) | 120/120 (100.0%) | 120/120 (100.0%) | 0/120 (0.0%) |
| `illum-shadow` | illumination | 120/120 (100.0%) | 120/120 (100.0%) | 97/120 (80.8%) | 44/120 (36.7%) |
| `illum-glare` | illumination | 120/120 (100.0%) | 99/120 (82.5%) | 34/120 (28.3%) | 0/120 (0.0%) |
| `screen-capture` | screen | 120/120 (100.0%) | 120/120 (100.0%) | 16/120 (13.3%) | 0/120 (0.0%) |
| `camera-composite` | composite | 118/120 (98.3%) | 111/120 (92.5%) | 43/120 (35.8%) | 0/120 (0.0%) |

Separate rate per condition, as measured on `linux-x64`, Node v22.23.5, jsQR vendored sha256 `59aacb21b5dbb23ef246e504992dcf1b3ca4567d2b1523c9e51835bd32aeb368`. Total run time of the corpus test 699 s. `optical-results.json` has the same numbers plus per-source counts, seed lists, parameter samples, frame sizes and timings for every cell.

**Rates by source code** (all conditions pooled, so these mix easy and hard conditions; use them only to compare sources, not as a decode-rate claim):

| Source | QR version | Text | mild | moderate | strong | severe |
|---|---|---|---|---|---|---|
| `short-L` | v5 | 89 B | 97.8% | 90.4% | 73.3% | 36.1% |
| `short-M` | v6 | 89 B | 97.8% | 89.8% | 78.9% | 42.0% |
| `chunk-L` | v14 | 435 B | 96.1% | 89.3% | 57.4% | 26.7% |
| `chunk-M` | v16 | 435 B | 96.5% | 90.0% | 56.7% | 27.0% |
| `maxchunk-L` | v19 | 735 B | 97.2% | 87.6% | 58.7% | 26.1% |
| `maxchunk-M` | v22 | 735 B | 95.7% | 78.5% | 54.6% | 27.8% |

**Floors asserted in the test (measured 100% over 120 images per cell):** baseline (all four sizes), scale-down mild, scale-up-nearest mild+moderate, scale-up-bilinear mild to strong, rotate mild, defocus-disc and gaussian blur and motion blur mild+moderate, brightness mild to strong, contrast mild, gaussian noise mild+moderate, jpeg-like all four, illum-gradient mild+moderate, illum-vignette mild to strong, illum-shadow mild+moderate, illum-glare mild, screen-capture mild+moderate. Cells that were not 100% (for example perspective mild 119/120, salt-and-pepper mild, every obstruction level, camera-composite mild) carry no floor.

## Multipart path

| Quantity | Value |
|---|---|
| Chunk-carrying attempts (chunk + maxchunk) | 7,360 |
| Decoded text accepted by `parseChunk` and equal to the source chunk | 4,903 |
| Decode failed (`null`), counted, nothing accepted | 2,457 |
| Decoded `''`, filtered, nothing parsed | 0 |
| `parseChunk` rejected decoded text (`BAD_CHUNK`) | 0 |
| Corrupt chunk accepted | 0 |
| Multi-chunk transfer runs (1400-byte payload, 5 chunks, up to 3 rescans per chunk) | 552 |
| Transfers that completed | 381 |
| Completed with a payload different from the original | 0 |
| Frames decoded to a different non-empty string or thrown | 0 |
| Frames decoded to `''` (rescanned like `null`) | 3 |
| Chunks the `Assembler` rejected | 0 |

## Image-input boundary results

All against fake platform objects, so these test the wrapper's logic and ordering, not a browser. Full tier (`QR_OPTICAL_FULL=1`): 25,000 seeded end-to-end cases, seed `0xb0d00001`; fast tier: 500.

| Area | Result |
|---|---|
| Bytes | `MAX_IMAGE_BYTES` accepted, +1 `TOO_LARGE`, `maxBytes` option honoured; 0, negative, `NaN`, +/-`Infinity`, 1.5, 2^53, strings, `null`, bigint, objects refused `BAD_INPUT` before any decoding |
| MIME / non-raster | `image/svg+xml` in any case or with parameters, text, PDF, empty, `image/`, whitespace/control characters, non-strings: `BAD_INPUT`, platform decoder never called; SVG bytes behind a PNG header still refused by MIME |
| Bitmap dimensions | dimension matrix (32 pairs): 0, negative, `NaN` give `SCAN_FAILED`; `Infinity`, 1e300, 2^32 x 2^32, 6325 x 6325, 8001 x 5000, 40,000,001 x 1 give `TOO_LARGE`; 8000 x 5000 (exactly 40,000,000), 40,000,000 x 1, 0.5 x 0.5 accepted; no canvas, decoder call or leak on refusal |
| Canvas bound | every accepted size requests at most `maxDim` per side (1, 8, 64, 800, 1600, 4096 tested); max side seen in fuzz 4096, max pixels requested 15,177,295 |
| Header pre-check | PNG, GIF, JPEG, WebP VP8X/VP8L/VP8: a header declaring more than 40,000,000 pixels is refused with `createImageBitmap` never called (including PNG 2^32-1 x 2^32-1); a zero-size header is refused; an acceptable one is forwarded |
| Lying headers | header small / bitmap 9000 x 9000: refused after decoding, bitmap closed; header 20000 x 20000 / tiny bitmap: refused without decoding (conservative); sniffing follows the bytes, not the MIME |
| Truncated headers | every prefix of every format (172 cases): the parser never throws and the pipeline stays inside the contract |
| Header parser fuzz | 20,000 round trips of declared dimensions exact for all six header shapes; 20,000 mutated/truncated and 40,000 random buffers: no throw, outputs `undefined`/`null`/positive integers (5333 null, 49685 undefined, 4982 dimensions) in 573 ms; a 256 KiB adversarial JPEG header scans in 7.8 ms |
| Cancellation | abort before the call and at the header read, bitmap decode, detector, draw and `getImageData` steps: `ABORTED`, no decoder call, bitmap closed, canvas emptied; abort inside the synchronous decoder returns the finished result; 2,000 races: 581 ABORTED, 1419 finished before the abort (random microtask offsets), zero leaks |
| End-to-end fuzz | 25,000 cases: 2914 text, 2812 null, codes ABORTED 1173, BAD_INPUT 6825, SCAN_FAILED 4916, TOO_LARGE 5558, 802 raw errors (only where the fake platform itself threw, DEF-A-1); 8588 metadata refusals exact, 1116 header-bomb refusals exact, 1173 aborts; 12492 `createImageBitmap` calls, 5132 canvases, every one emptied; 12195 ms wall, 11932 ms CPU |
| Memory trend | 600 real jsQR decodes of a 452 px QR through the fake platform: bitmaps created = closed, canvases emptied, heap + arrayBuffers growth -0.1 MB after forced GC (heap 21.1 MB + arrayBuffers 0.3 MB; heap 21.1 MB + arrayBuffers 0.3 MB; heap 21 MB + arrayBuffers 0.3 MB); asserted below 24 MB |
| Frame decoder | 1x1, 0x0, zero width/height, width*height != length (short and long), huge or 1e9 or 2^31 dimensions with a 4-byte buffer, `NaN`/`Infinity`/negative/fractional dimensions, all black, all white, all transparent, 1xN and Nx1 strips, checkerboard, non-typed-array and missing data: `null` or a plain `Error`, never text; 5,000 seeded random malformed frames: 3293 null, 1707 errors, 0 texts; a 2000 x 2000 blank frame is rejected in 607 ms |

## Findings

| ID | Severity | Summary | Status |
|---|---|---|---|
| DEF-A-1 | Low | `decodeQrImage` lets raw exceptions escape (canvas `drawImage`/`getImageData`, `decoder.decode`, lazy decoder load) instead of the four documented codes; resources are still released | documented, patch verified on copy, not applied |
| DEF-A-2 | Informational | `maxBytes: NaN` disables the byte cap, `maxDim: NaN` requests a `NaN` canvas; no in-repo caller passes these | documented, patch verified on copy |
| DEF-A-3 | Low | raw `loadJsQrDecoder().decode` returns `''` instead of `null` for false-positive version-1 hits on severe camera-composite frames (3 frames in the transfer runs, also in upstream jsQR); all in-repo consumers filter it | documented, patch verified on copy |

Observations that are not defects:

- jsQR is not a strict "all or nothing" decoder at the margin: the empty false positive shows it can accept a Reed-Solomon-valid symbol that is not in the image. Non-empty false positives are possible in principle and were not observed; the chunk CRC-32, session hash and invoice parsing are the downstream defence.
- Formats `imageHeaderDimensions` does not read (HEIC, AVIF, BMP, TIFF, ICO) rely on the post-decode pixel check, which runs after the platform has allocated the bitmap. This is documented in `readers.ts` and `readers.test.ts`; a real browser decompression-bomb test for those formats is outside this synthetic lane.
- With the default decoder the whole pipeline downscales above 1600 px; the corpus frames are all below that, so downscale interaction with degradation was not modelled.

## Negative controls

Fourteen production mutations in a git-excluded copy, each caught: wrapper corrupts long text, RS failure accepted, wrapper drops large frames, wrapper invents a payload, post-decode pixel cap removed, header pre-check removed, header probe removed, abort checks removed, bitmap not closed, canvas not emptied, SVG allowed, downscale removed, byte cap removed, text-length bound removed. Diffs, commands and failing output: `evidence/optical/negative-controls.md`.

## Limits (read before relying on any number)

- **Synthetic only.** No physical camera, lens, autofocus, rolling shutter, auto-exposure, HDR, noise reduction, moire from a real panel, glare from real glass, or print/paper effects. The transform models are simple and uncalibrated; a "mild" or "severe" label has no device meaning.
- **One decoder.** Only the vendored jsQR (Node, `inversionAttempts: 'dontInvert'`) was exercised. Chromium/Safari `BarcodeDetector`, which `decodeQrImage` prefers when present, was only simulated with fakes; its behaviour on these images is unknown.
- **Black-on-white, upright-or-rotated, single code, large margin.** No inverted (white-on-black) codes, no multiple codes in one frame, no colour codes, no logos, no print-size constraint, no camera framing.
- **Fixed pixel-per-module defaults** (4 px; 8 px and 1.2 to 3 px for the scale family). Real frames vary widely; the scale family shows the sensitivity (nearest/bilinear downscale below about 2 px per module loses most decodes).
- **Fast tier is a smoke tier.** 3 images per cell; only the floors listed above are asserted. The full tier is opt-in, takes about 12 minutes here and writes the JSON; the committed JSON comes from the final state of the test files and is not part of CI.
- **Boundary tests use fakes.** `createImageBitmap`, `OffscreenCanvas`, memory behaviour under real GPU-backed canvases, real `File.slice`, and real decoder allocation of malicious files are not exercised; the memory trend measures the JS heap and `ArrayBuffer`s of one Node process.
- Floating-point determinism relies on V8's built-in `Math` functions; a different engine could change a borderline cell's outcome, which is why floors are only set on cells with 100% over 120 images.

## Rerun

```bash
cd packages/qr-exchange
# fast tier (about 17 s wall on a shared 4-core host: corpus 36 tests / 16.7 s, boundary 90 tests / 2.7 s)
npx vitest run src/optical-corpus.test.ts src/optical-boundary.test.ts --coverage=false
# full tier: 120 images per cell, 25,000 boundary cases; rewrites evidence/optical/{optical,boundary}-results.json
QR_OPTICAL_FULL=1 npx vitest run src/optical-corpus.test.ts src/optical-boundary.test.ts --coverage=false
# optional: different replicate count, or a different evidence directory
QR_OPTICAL_FULL=1 QR_OPTICAL_N=40 QR_OPTICAL_EVIDENCE_DIR=/tmp/ev npx vitest run src/optical-corpus.test.ts --coverage=false
npm run lint -w @ghostpay/qr-exchange && npm run typecheck -w @ghostpay/qr-exchange
```

Full-tier evidence in this document was generated 2026-12-09T12:32:47.014Z (corpus) with Node v22.23.5.
