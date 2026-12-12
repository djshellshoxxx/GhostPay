# LANE B: multipart protocol correctness (GP-QR-OPTICAL-FINAL)

Source base `origin/main` `1366f40c47fc4d61b10b6eb48916d1d34b628e5f`, branch `nodata/friendly-hamilton-m45ogz`. Package `packages/qr-exchange`. Production files (`assembler.ts`, `multipart.ts`, `base64url.ts`) are read-only here (owned by #890 GP-INPUT-QA; #294 expiry fix is already on main and is not duplicated). Pre-audit, not audited, testnet-only.

## Verdict

- No production defect that affects integrity or secrecy was found. The real `Assembler` and `encodeMultipart` agree with an independent reference model across 2,001,457 fuzz operations, 22,130 lifecycle-stress operations and the scripted scenarios. One low-severity README/behavior divergence is filed as `defects/DEF-B-1.md` (completed transfer answers a conflicting frame with the completed result instead of `CHUNK_CONFLICT`). Seven observations on ambiguous or design-level behavior are in section 6.
- Rejected input never changed observable state and never extended the idle deadline, for 62 rejected-input cases x 3 reject times x 2 deadline branches (section 3).
- The tests catch the defect classes they target: 30 of 34 source mutants killed; the 4 survivors are equivalent or defense-in-depth (`evidence/protocol/negative-controls.md`).

## 1. Deliverables (all new, nothing existing edited)

| File | Purpose |
|---|---|
| `packages/qr-exchange/src/protocol-model.testutil.ts` | independent reference model (CRC-32 bitwise and MSB-first forms, base64url, strict parser, encoder, state machine), lock-step harness, seeded PRNG, fuzz generator, delta-debugging minimizer, gc/heap sampling, embedded Python vectors |
| `packages/qr-exchange/src/protocol-model.test.ts` | 99 scripted tests (external vectors, encoder matrix, reconstruction matrix, rejected-input twin proof, scenarios, hostile input) |
| `packages/qr-exchange/src/protocol-model.fuzz.test.ts` | seeded state-transition fuzz (fast 2,000 cases / `QR_PROTO_FULL=1` 50,000) and 7 harness self-checks |
| `packages/qr-exchange/src/protocol-stress.test.ts` | lifecycle stress (fast about 311 operations / full >= 10,000) |
| `packages/qr-exchange/src/protocol-resilience.testutil.ts`, `protocol-resilience.test.ts` | display-schedule loss simulation of the existing wire protocol (10 tests) |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/RESILIENCE_RESEARCH.md` | simulation results, scheduling recommendation, fountain-code discussion (design option only) |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/defects/DEF-B-1.md` | the one filed defect with repro and verified diff |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/` | `external-vectors.py/.json` (Python zlib/hashlib/base64), `fuzz-results.json`, `stress-results.json`, `resilience-results.json`, `negative-controls.md`, `spec-probes.mjs/.out.txt`, `hostile-timing.mjs/.out.txt` |

Lint (`eslint src`), `tsc -p tsconfig.json`, the build exclusion (`*.test.ts`, `*.testutil.ts` are excluded by `tsconfig.build.json`) and the coverage thresholds are untouched: `vitest.config.ts` already excludes `*.testutil.ts` and `*.test.ts` from coverage, and the new tests only add coverage of `assembler.ts`/`multipart.ts`.

## 2. How the model stays independent

- Written from the README "Chunk format" section, the public `QrExchangeErrorCode` list and the `AddResult`/`Assembler` JSDoc. It imports nothing from `multipart.ts`, `assembler.ts` or `base64url.ts`; SHA-256 is `@noble/hashes` (the spec primitive). It has its own bitwise reflected CRC-32 and a second, structurally different MSB-first CRC-32 form, its own base64url (6-bit accumulator, strict canonical decode) and its own strict parser.
- Expected values come from the model or from `EXTERNAL_VECTORS` produced by `evidence/protocol/external-vectors.py` (Python `zlib.crc32`, `hashlib.sha256`, `base64`): 9 CRC vectors (incl. `123456789` = `cbf43926`), 19 session ids and 95 frame lists (sizes 1..32768 x chunkChars 32/33/400/700/default; SHA-256 of the joined frames, frame counts, max frame length, full text for small cases). Model AND implementation are both checked against them.
- Disclosure: before the model was written I read the head of `multipart.ts` (constants, `parseChunk` signature) and `assembler.ts` (types, JSDoc) to learn the API names. That informed two policy decisions (below, marked *). No algorithm was copied; the model was then written, run, and only afterwards compared. It agreed everywhere except the completed-state conflict (DEF-B-1).

Policy decisions where the README is silent (all exercised; * = informed by reading the source/JSDoc rather than the README alone):

| Topic | Model policy |
|---|---|
| Idle deadline | accepted chunk (new or duplicate) refreshes it, rejected chunk never does; expired iff `now - lastAccepted > maxAgeMs` (exactly `maxAgeMs` is live) |
| Check order | parse, then expiry, then session/total mismatch, then conflict; expiry discards the transfer and drops the triggering chunk |
| Integrity timing | equal-length non-last chunks, canonical base64url, 1..32768 bytes, SHA-256 prefix are checked when the last missing part arrives; failure discards everything |
| Completed state* | same-transfer chunk returns the completed result; foreign chunk `SESSION_MISMATCH`; CRC-valid conflicting body: README says `CHUNK_CONFLICT`, main returns the completed result: both accepted (`alt`), state must be unchanged (DEF-B-1) |
| Encoder* | default chunk size grows to fit 64 chunks; an explicit `chunkChars` needing more is `TOO_MANY_CHUNKS` (the error code exists, otherwise unreachable) |
| Parser minimum | a chunk body may be 1..700 chars (a last chunk can be 1 char); the README "32..700" is read as the encoder range |

## 3. Scripted proof that rejection is side-effect free

For each of 62 rejected inputs (non-strings, malformed text, every grammar deviation incl. non-canonical decimals with a CRC computed over the canonical numbers, counts out of range, valid-CRC frames of another session or total, valid-CRC conflicting bodies) two identical rigs are built (real `Assembler` + model + injected clock; frames 0 and 2 of a 4-frame transfer held, last accepted at t=1050, deadline 1150). Rig A receives the rejected input at t=1051, 1100 or 1150; rig B does not. Then:

1. `session`, `missing()` and the model snapshot of A equal B.
2. At t=1150 (exactly `maxAgeMs`) both accept the next valid frame with identical results (the deadline was not shortened).
3. In a fresh pair, at t=1151 both throw `SESSION_EXPIRED`, both are empty and both restart from the same frame (the deadline was not extended).

Plus: exhaustive single-bit flips, truncations, single-character deletions and extensions of three frames (>7,000 variants, all `BAD_CHUNK`, state identical to the control and deadline unchanged), and a check that error messages are fixed text that never contains the scanned frame, session or body.

## 4. Fuzz, stress, resilience (full-tier numbers from the evidence JSON)

- **Fuzz** (`fuzz-results.json`, seed `0x9d2c5680`): 50,000 cases, 2,001,457 operations (1,668,084 adds, 1,073,180 accepted, 69,152 transfers completed, 16,596 expiries, 20,312 integrity failures, 22,623 `CHUNK_CONFLICT`, 221,215 `SESSION_MISMATCH`, 314,158 `BAD_CHUNK`), **0 mismatches**, 31 s (65,346 ops/s). 7,097 expiries landed exactly one tick past the deadline and 6,126 adds were accepted exactly on the deadline. Heap after gc: 14.3 MB before, 14.2 MB after. After every operation the real assembler and model are compared on result or error code, session, received, total, progress, complete, payload bytes and `missing()`. On a mismatch the run prints seed, replay command and a delta-debugged minimal sequence (negative-controls.md shows real examples that minimize to 1 to 5 operations).
- **Stress** (`stress-results.json`): 22,130 lifecycle operations (A full encode-shuffle-assemble-verify-reset cycles 4,200 incl. 10% at 32 KiB / 64 frames, B interleaved 1,500, C invalid-frame bursts 1,500, D reset/restart 2,000, E concurrent independent assemblers 10,530 (1..50 at once), F long-running session with periodic expiry 2,400 over 141.8 virtual days), 1,013,796 frames in 171 s. Max frames in one transfer 64, max payload 32768 B. `add()` p50 0.004 ms, p99 0.582 ms, max 6.1 ms. Heap after forced gc: 10.7 MB start, peak 12.5 MB, 12.1 MB end (plateau; trend only, no memory-erasure claim). gc source: v8.setFlagsFromString + vm.runInNewContext.
- **Resilience** (`resilience-results.json`, 10000 trials per cell): see `RESILIENCE_RESEARCH.md`. Headline: a plain loop is optimal on a clean channel but livelocks (0% completion) when a fixed-cadence loss period divides n; a loop that starts each cycle at a fresh random frame removes that at +7% to +9% (p=0.1) down to +1% (p=0.5) cost with no protocol change.

Fast tier (default, no env): 118 tests in 4 files pass in 7.1 s wall (model 99; fuzz file 8 = 2,000 cases / 80,215 operations + 7 harness checks; stress 1 = 311 lifecycle operations / 13,811 frames; resilience 10 at 600 trials per cell). Re-measured after the final change.

## 5. Negative controls

34 source mutants (`assembler.ts`, `multipart.ts`, `base64url.ts`) were applied one at a time to the git-excluded copy `packages/_mut-B`: 30 killed, 4 survived (equivalent or defense in depth, explained row by row). Includes the #294 defect class (refresh the idle deadline before the conflict check, M01), dropped CRC (M02), skipped session/total mismatch (M03, M04), skipped SHA-256 integrity (M05), both expiry boundary off-by-ones (M06, M07), duplicate not refreshing (M08), expired transfer kept (M09), non-canonical decimals (M10), index >= total (M11), reset not clearing (M12), dropped conflict (M15), 64-chunk and 32 KiB caps (M16, M17, M20, M37), payload aliasing (M18), foreign chunk discarding state (M19), expiry before parse (M39). Full excerpts with the minimized failing sequence: `evidence/protocol/negative-controls.md`. `packages/_mut-B` was removed afterwards.

## 6. Findings that are not defects, and one defect

- **DEF-B-1 (low)**: completed transfer + CRC-valid conflicting body returns the completed result instead of `CHUNK_CONFLICT` (README says conflict). Repro and verified one-hunk diff in `defects/DEF-B-1.md`. Owner decision (#890): fix or document.
- **O1 README range**: README says "32..700 base64url chars per chunk"; the decoder accepts non-last chunks of any length 1..700 as long as they are equal (probe P1: four 4-char chunks assemble). The encoder never emits them, no security effect; wording should say the 32 minimum is an encoder rule.
- **O2 explicit chunk size**: with an explicit `chunkChars` that would need more than 64 chunks `encodeMultipart` throws `TOO_MANY_CHUNKS`, only the default grows (P5). README capacity table says "auto-grown" without that distinction.
- **O3 lazy expiry**: after the idle deadline `session` and `missing()` keep reporting the stale transfer until the next valid frame throws `SESSION_EXPIRED` (P3). A UI that polls them can show progress for a transfer that is already dead. A garbage frame after the deadline does not discard it (still `BAD_CHUNK`).
- **O4 triggering frame is dropped**: the valid frame that reveals the expiry is not added to the new transfer (P4), costing one display loop. Covered by an existing main test; not a defect.
- **O5 first writer wins**: a CRC-valid frame for any missing index (or the first frame of another transfer on an empty assembler) is accepted; the genuine frame for that index then gets `CHUNK_CONFLICT` and completion ends in `INTEGRITY_FAILED` that discards everything (P7, P8). This is the documented "integrity is not authenticity" property; the user must reset. Any observer who can show a frame can force a retry; nothing is leaked.
- **O6 uneven chunk lengths** are detected only at completion (`INTEGRITY_FAILED`), not when the offending frame arrives (P6). The tests accept an earlier rejection as well, so a stricter #890 will not break them (except through the fuzz `forgedShort` op, see below).
- **O7 hostile strings** (1 to 16 MiB, 10^6 slashes, 100k-digit numbers) are rejected in about 3 microseconds because the length check precedes any regex (`hostile-timing.out.txt`).

Probes are reproducible with `node docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/spec-probes.mjs` after `npm run build -w @ghostpay/qr-exchange`.

## 7. Robustness against #890 hardening

Tests assert error codes and observable state, never message text (one test checks only that messages do not contain the scanned text and stay short). Places a hardening could legitimately trip them, with the exact change needed: (a) eager rejection of uneven or too-short chunk lengths: the fuzz op `forgedShort` and the model completion check would then differ; move the length rule from `#verify` into `parse` in the model. (b) another code for non-string input (`BAD_INPUT` instead of `BAD_CHUNK`): change `modelParse` callers in `ModelAssembler.add`. (c) DEF-B-1 adopted: set `alt` handling to the strict outcome. The completed-state ambiguity is already tolerated through `alt`.

## 8. Reproduce

In `packages/qr-exchange`:

```
npx vitest run src/protocol-model.test.ts src/protocol-model.fuzz.test.ts src/protocol-stress.test.ts src/protocol-resilience.test.ts --coverage=false   # fast tier
QR_PROTO_FULL=1 npx vitest run src/protocol-model.fuzz.test.ts src/protocol-stress.test.ts src/protocol-resilience.test.ts --coverage=false   # full tier, rewrites evidence/protocol/*.json
QR_PROTO_SEED=<seed> QR_PROTO_CASE=<case> npx vitest run src/protocol-model.fuzz.test.ts --coverage=false   # replay one fuzz case
npm run lint -w @ghostpay/qr-exchange && npm run typecheck -w @ghostpay/qr-exchange
```

Env: `QR_PROTO_FULL=1`, `QR_PROTO_SEED`, `QR_PROTO_CASES`, `QR_PROTO_CASE`, `QR_PROTO_VERBOSE=1` (prints the JSON). The fast tier writes no files.

## 9. Not verified / limits

- No device, camera, display or real optical channel; resilience loss models are assumptions (RESILIENCE_RESEARCH.md section 8).
- Timing and memory numbers come from one shared Linux machine (Node v22.23.5) while other lanes ran; trends only. gc was enabled at runtime through `v8.setFlagsFromString` + `vm.runInNewContext`; no claim of memory erasure.
- The model was written by the same author as the harness (independent of the implementation, not of the author); the Python vectors are the third implementation that backs both.
- Fountain/erasure coding is discussed only as a future option requiring a protocol change and explicit OWNER approval; nothing was implemented or approved.
