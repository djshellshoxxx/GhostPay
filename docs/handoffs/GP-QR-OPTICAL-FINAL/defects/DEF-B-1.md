# DEF-B-1: a conflicting frame after completion is silently answered with the completed result

- Source SHA: `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (origin/main), `packages/qr-exchange/src/assembler.ts`.
- Found by: lane B reference model (`protocol-model.testutil.ts`), written only from the README "Chunk format" section.
- Severity: **low** (documentation/behavior divergence, no integrity or confidentiality impact: the payload was already verified and the state does not change).
- Reachability: any caller that keeps the `Assembler` after completion and keeps scanning, e.g. `apps/web/src/components/CameraImporter.tsx` when the sender loop is still on screen. Requires a frame with a valid CRC (anyone who can show a QR frame can produce one).
- Owning file / PR: `packages/qr-exchange/src/assembler.ts`, owned by the #890 GP-INPUT-QA worker. Not edited here.

## What the README says

> Duplicates are ignored; another session/total -> `SESSION_MISMATCH`; same index with different body -> `CHUNK_CONFLICT`; neither changes state.

## What main does

Before completion a CRC-valid frame with another body for a held index throws `CHUNK_CONFLICT`. After completion the same frame is answered with the completed result (`complete: true`, fresh payload copy): the `#done` early return runs before the held-body comparison.

Effect: after completion a caller cannot tell "the sender is looping the genuine frames" from "somebody is showing a conflicting frame for an index you already hold". The UI loses a (weak) tamper signal; nothing else changes. The behavior is ambiguous in the docs (`AddResult` JSDoc: "repeated chunks of the same transfer return the completed result again"), so the lane B model and fuzz tests accept either outcome (recorded as `completedStateConflictReturnedCompleteResult`, 81,099 times in the 50,000-case run). They enforce that the state is unchanged either way.

## Repro (ran and saw it fail on 1366f40c sources, in the git-excluded copy `packages/_mut-B`)

Save as `packages/qr-exchange/src/def-b-1.repro.test.ts` (do not commit), then `npx vitest run src/def-b-1.repro.test.ts --coverage=false`:

```ts
import { expect, it } from 'vitest';
import { Assembler } from './assembler.js';
import { crc32Ascii, encodeMultipart, parseChunk } from './multipart.js';

it('DEF-B-1: a CRC-valid frame with a different body for a held index after completion', () => {
  const payload = Uint8Array.from({ length: 900 }, (_v, i) => i & 255);
  const frames = encodeMultipart(payload, { chunkChars: 200 });
  const a = new Assembler();
  for (const f of frames) a.add(f);
  const p = parseChunk(frames[1]);
  const body = (p.data[0] === 'A' ? 'B' : 'A') + p.data.slice(1);
  const crc = crc32Ascii(`${p.session}/${String(p.index)}/${String(p.total)}/${body}`).toString(16).padStart(8, '0');
  const forged = `GPQ1/${p.session}/${String(p.index)}/${String(p.total)}/${crc}/${body}`;
  expect(() => a.add(forged)).toThrowError(expect.objectContaining({ code: 'CHUNK_CONFLICT' }));
});
```

Observed on main: `AssertionError: expected function to throw an error, but it didn't`.

## Minimal proposed diff (verified on the mutation copy)

Move the held-body comparison before the completed-state early return:

```diff
--- a/packages/qr-exchange/src/assembler.ts
+++ b/packages/qr-exchange/src/assembler.ts
@@ -74,13 +74,12 @@
     } else if (c.session !== this.#session || c.total !== this.#total) {
       throw new QrExchangeError('SESSION_MISMATCH');
     }
-    if (this.#done !== null) return this.#result();
     const held = this.#parts[c.index];
+    if (held !== undefined && held !== c.data) throw new QrExchangeError('CHUNK_CONFLICT');
+    if (this.#done !== null) return this.#result();
     if (held === undefined) {
       this.#parts[c.index] = c.data;
       this.#received++;
-    } else if (held !== c.data) {
-      throw new QrExchangeError('CHUNK_CONFLICT');
     }
     // Rejected chunks leave the idle deadline unchanged.
     this.#lastActivity = now;
```

With this diff applied in `packages/_mut-B`: the repro passes, and `assembler.test.ts`, `multipart.test.ts`, `protocol-model.test.ts` and `protocol-model.fuzz.test.ts` (fast tier) pass together with the repro (5 files, 154 tests). Because the model accepts both outcomes, lane B tests pass before and after the change; flip `alt` handling in `ModelAssembler.add` (protocol-model.testutil.ts) to the strict outcome if the owner adopts the README behavior.

## Decision needed from the owner of #890

Either adopt the diff (README behavior) or document in the README and the `Assembler` JSDoc that a completed transfer answers every same-transfer frame with the completed result, conflicting bodies included.
