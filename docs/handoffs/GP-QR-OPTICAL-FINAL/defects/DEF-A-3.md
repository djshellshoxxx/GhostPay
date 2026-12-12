# DEF-A-3: The raw jsQR wrapper returns `''` (not `null`) for false-positive locator hits on severely degraded images

| Field | Value |
|---|---|
| Source | `origin/main` `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (`packages/qr-exchange/src/readers.ts` unchanged on this branch) |
| Found by | GP-QR-OPTICAL-FINAL lane A (`src/optical-boundary.test.ts`, `src/optical-corpus.test.ts`) |
| Severity | Low (every in-repo consumer filters it; contract/hygiene) |
| Owning file / PR | `packages/qr-exchange/src/readers.ts`, owned by open PR #890 (GP-INPUT-QA). Not edited by lane A. |

## What happens

`loadJsQrDecoder().decode(frame)` returns `r.data` unchanged. On a few severely degraded frames (camera-composite, severe: perspective 0.10, blur sigma 1.68 px, vignette 0.65, gamma 1.9, noise sigma 20, JPEG quality 30) jsQR reports a *version 1* (21x21) symbol, whose Reed-Solomon check passes, with zero payload bytes, inside a 404-444 px image of a version 14/16 code (for the first pinned frame the reported top-left corner is near (259, 2)). The wrapper hands that on as the empty string `''`, which is neither `null` ("no result", the documented `QrFrameDecoder` meaning) nor the real payload.

The upstream `jsqr@1.4.0` package returns the same empty result for the same pixels (the repro asserts this), so GhostPay's two vendor repairs did not introduce it.

## Reachability and impact

- Consumers that exist today are safe: `decodeQrImage` passes the result through `boundedText` (`length > 0`), and `camera.ts` requires `text.length > 0` before accepting a scan. The corpus confirms it end to end: `decodeQrImage` returned `null` for all pinned frames (`evidence/optical/optical-results.json` -> `knownGaps.DEF-A-3`).
- `loadJsQrDecoder`, `createDecoderReader` and `QrFrameDecoder` are public exports (`src/index.ts`). A new consumer that treats "non-null" as "found something" would accept a phantom empty scan, and in principle a non-empty false positive is the same class (only the empty one was observed: 0 non-empty wrong strings in the full corpus, see `LANE_A_OPTICAL.md`). Chunk CRC-32, the session hash and invoice parsing remain the downstream defence for any non-empty phantom.
- Frequency: rare and severe-only. In the full tier: 3 of 5,145 multipart-transfer rescan frames (all at camera-composite severe, 3 of its 120 frames) and 0 of 11,040 single-image corpus decodes; recorded as `transfers.emptyResults`, `emptyString` and `knownGaps.DEF-A-3` in `optical-results.json`.

## Repro (run and failing on `1366f40c`)

`src/zz-def-a3.test.ts` (throw-away, do not commit; needs `src/optical-corpus.testutil.ts` from this lane):
```ts
import { expect, it } from 'vitest';
import upstream from 'jsqr';
import { CONDITIONS, CORPUS_BASE_SEED, mixSeed, transferChunkImage } from './optical-corpus.testutil.js';
import { loadJsQrDecoder } from './readers.js';

// camera-composite, severe, (transfer, chunk, rescan) triples where jsQR 1.4.0 (upstream AND GhostPay's vendored copy)
// reports a "version 1" symbol with zero payload bytes inside a 435-byte version-14/16 image.
const PINNED = [[0, 1, 3], [3, 3, 3], [4, 0, 3]] as const;

it.each(PINNED)('transfer %i chunk %i rescan %i: the decoder must report no result (null), not an empty string', async (t, chunk, attempt) => {
  const ci = CONDITIONS.findIndex((c) => c.id === 'camera-composite');
  const { image } = transferChunkImage(ci, 3, mixSeed(CORPUS_BASE_SEED, 0x7a, ci, 3, t), chunk, attempt);
  const { frame } = image;
  const up = upstream(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
  expect(up?.data).toBe(''); // upstream has the same false positive: not introduced by GhostPay's two vendor repairs
  expect((await loadJsQrDecoder()).decode(frame)).toBeNull();
});
```

```bash
cd packages/qr-exchange && npx vitest run src/zz-def-a3.test.ts --coverage=false
```

Observed on the unpatched source (3 failed):

```
 × transfer 0 chunk 1 rescan 3: the decoder must report no result (null), not an empty string
 × transfer 3 chunk 3 rescan 3: the decoder must report no result (null), not an empty string
 × transfer 4 chunk 0 rescan 3: the decoder must report no result (null), not an empty string
AssertionError: expected '' to be null
```

## Minimal proposed patch (verified on a mutation copy)

```diff
--- a/packages/qr-exchange/src/readers.ts
+++ b/packages/qr-exchange/src/readers.ts
@@ -105,7 +105,7 @@
   return {
     decode(frame) {
       const r = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
-      return r === null ? null : r.data;
+      return r === null || r.data.length === 0 ? null : r.data;
     },
   };
 }
```

Verified in `packages/_mut-A`: the three repro tests pass and `src/readers.test.ts`, `readers.version23.test.ts`, `readers.dense-qr.test.ts`, `camera.test.ts`, `optical-corpus.test.ts` and `optical-boundary.test.ts` still pass (7 files, 184 tests). With the patch the strict corpus invariant "null or exactly the source text" also holds for the raw decoder.
