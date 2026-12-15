# Lane D phase 2: independent mutation re-check (lanes A and B) and defect verification

Base: HEAD `f74e8d01`. `packages/qr-exchange/src` production files are identical to `1366f40c`. Each mutant ran on its
own throwaway copy, `packages/_mut-D`, which was deleted after every run. The scripts are in this directory and the
raw logs in `logs/`.

## Mutation re-check (22 mutants, written independently of the lanes' own controls)

- Command: `python3 docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/phase2/mutate-phase2.py`
- Results: `mutation-results.jsonl`
- Tests run per lane:
  - Lane A: `optical-corpus` and `optical-boundary`, fast tier.
  - Lane B: `protocol-model`, `protocol-model.fuzz`, `protocol-resilience` and `protocol-stress`, fast tier.
- Survivors were re-run against all 22 package test files (`--all-tests`, results in `survivors-all-tests.jsonl`).

**Result: 18 of 22 killed by the owning lane's tests.**

- Lane A: 10 of 11 killed.
- Lane B: 8 of 11 killed.

| id | lane | file | mutation | lane tests | vitest | first failing tests | all 22 files |
|---|---|---|---|---|---|---|---|
| PA01 | A | `readers.ts` | jsQR wrapper alters text (first "0" -> "1") | **KILLED** | 31 failed, 95 passed (126) | builds the six documented source codes and decodes each crisp raster e; baseline: never a wrong payload, never throws; floors only where measu |  |
| PA02 | A | `readers.ts` | post-decode pixel cap removed | **KILLED** | 13 failed, 113 passed (126) | bitmap 6325 x 6325 -> TOO_LARGE; bitmap 40000001 x 1 -> TOO_LARGE |  |
| PA03 | A | `readers.ts` | header (pre-decode) pixel cap disabled | **KILLED** | 9 failed, 117 passed (126) | png: a header declaring more than the pixel cap is refused before crea; gif: a header declaring more than the pixel cap is refused before crea |  |
| PA04 | A | `readers.ts` | maxDim downscale removed (scale fixed at 1) | **KILLED** | 7 failed, 119 passed (126) | bitmap 4096 x 4096 -> ok; bitmap 6324 x 6324 -> ok |  |
| PA05 | A | `readers.ts` | abort ignored (throwIfAborted no-op) | **KILLED** | 2 failed, 124 passed (126) | abort before the call, and at every await point, yields ABORTED with a; every case ends in text / null / a documented QrExchangeError, with re |  |
| PA06 | A | `readers.ts` | bitmap never closed | **KILLED** | 50 failed, 76 passed (126) | rejects oversize and invalid byte sizes without touching the platform ; refuses non-raster and malformed MIME types (SVG, documents, empty, no |  |
| PA07 | A | `readers.ts` | canvas not emptied in finally | **KILLED** | 27 failed, 99 passed (126) | rejects oversize and invalid byte sizes without touching the platform ; refuses non-raster and malformed MIME types (SVG, documents, empty, no |  |
| PA08 | A | `readers.ts` | decoded text length cap removed | **KILLED** | 2 failed, 124 passed (126) | platform detector results are bounded: oversize and empty text are nev; every case ends in text / null / a documented QrExchangeError, with re |  |
| PA09 | A | `readers.ts` | JPEG SOF width/height swapped | **KILLED** | 1 failed, 125 passed (126) | round-trips declared dimensions for every format and survives mutation |  |
| PA10 | A | `readers.ts` | SVG MIME allowed | **KILLED** | 3 failed, 123 passed (126) | refuses non-raster and malformed MIME types (SVG, documents, empty, no; a SVG-typed file whose bytes look like a PNG is still refused by MIME  |  |
| PA11 | A | `vendor/jsqr-1.4.0.mjs` | vendor v23 alignment center reverted 78 -> 74 | **SURVIVED** | 126 passed (126) |  | KILLED (9 failed, 546 passed (555)) |
| PB01 | B | `assembler.ts` | deadline refreshed before conflict check (right after session check) | **KILLED** | 5 failed, 113 passed (118) | 2000 seeded random operation sequences, compared after every operation; held index 0 with another body |  |
| PB02 | B | `multipart.ts` | CRC skipped for index 0 only | **KILLED** | 8 failed, 110 passed (118) | detects and minimizes the injected fault swallowConflict; detects and minimizes the injected fault missingDropsFirst |  |
| PB03 | B | `assembler.ts` | session compared on first 8 hex only | **SURVIVED** | 118 passed (118) |  | SURVIVED (555 passed (555)) |
| PB04 | B | `assembler.ts` | integrity compares 32-bit prefix only | **SURVIVED** | 118 passed (118) |  | SURVIVED (555 passed (555)) |
| PB05 | B | `assembler.ts` | expiry boundary > -> >= | **KILLED** | 69 failed, 49 passed (118) | detects and minimizes the injected fault boundaryPlusOne; 2000 seeded random operation sequences, compared after every operation |  |
| PB06 | B | `assembler.ts` | missing() skips the last index | **KILLED** | 88 failed, 30 passed (118) | detects and minimizes the injected fault swallowConflict; detects and minimizes the injected fault missingDropsFirst |  |
| PB07 | B | `assembler.ts` | missing() non-empty after completion | **SURVIVED** | 118 passed (118) |  | SURVIVED (555 passed (555)) |
| PB08 | B | `assembler.ts` | completed state: foreign session after completion not rejected (returns cached) | **KILLED** | 9 failed, 109 passed (118) | detects and minimizes the injected fault swallowConflict; detects and minimizes the injected fault missingDropsFirst |  |
| PB09 | B | `assembler.ts` | reset() leaves #received | **KILLED** | 76 failed, 42 passed (118) | detects and minimizes the injected fault swallowConflict; detects and minimizes the injected fault missingDropsFirst |  |
| PB10 | B | `assembler.ts` | duplicates counted as new parts | **KILLED** | 11 failed, 107 passed (118) | detects and minimizes the injected fault swallowConflict; detects and minimizes the injected fault boundaryPlusOne |  |
| PB11 | B | `assembler.ts` | progress reports received/(total+1) | **KILLED** | 90 failed, 28 passed (118) | detects and minimizes the injected fault swallowConflict; detects and minimizes the injected fault missingDropsFirst |  |

Survivor analysis:

- **PA11**: vendor version-23 alignment fix reverted. Lane A does not cover it: its corpus does not use version 23.
  The existing `readers.version23`, `readers.dense-qr` and `readers.vendor-provenance` tests kill it (9 failures
  across all files). This is not a gap in the package.
- **PB07**: `missing()` non-empty after completion. This is an **equivalent mutant**: after completion every index
  is held, so the loop returns `[]` anyway. Lane B's own M21 is the same mutant.
- **PB03**: session compared on its first 32 bits only. This is a **real test gap in every lane, including Lane D**.
  No test creates a session id that shares a prefix with the transfer's session.
- **PB04**: final integrity compare on a 32-bit prefix. This is a **real test gap in every lane, including Lane D**.
  If it regressed, the check against a chosen session id would drop to a 2^32 preimage search, which is feasible.
- Proposed tests: `defs/GAP__zz-gap-prefix.test.ts`. Both pass on base, and each fails against PB03 and PB04
  respectively (run on `_mut-D`). They were not added to any lane file because the files are frozen.

## Lane C negative-controls runner, re-run once

- Runner: an unmodified copy of `qualification/native-browser/negative-controls.mjs`. Only its output directory and
  copy directory were redirected, to `browser-nc/` and `packages/_mut-D`.
- Result: **15/15 as required** (Chromium): 13 mutations DETECTED, M11 precondition DETECTED, FIX1 FIX-VERIFIED.
- Run time 7 min. Logs: `browser-nc/run.log`, `browser-nc/negative-controls.{json,md}`.
- The observed values match the lane's committed `negative-controls.json`: M12 1.18 MiB/iteration; M13 150 DOM
  nodes and 2.38 vs 2.39 MiB/iteration.

## Defect verification

- Command: `python3 .../phase2/verify-defects.py`
- Results: `defect-verification.jsonl`, logs `logs/defect-*.log`
- Repro tests and diffs were extracted verbatim from `defects/*.md` into `defs/`. DEF-C-1's node script was ported to
  a vitest file (`defs/DEF-C-1__zz-def-c1.test.ts`, same fake stream).
- F-D-01/F-D-03 use `defs/FD__zz-fd01-03.test.ts`. The "fix" for them is PR #890's `assembler.ts` and `readers.ts`.

| defect | repro fails at base | repro passes with fix | existing 22 files / 555 tests with fix |
|---|---|---|---|
| DEF-A-1 | yes (4 failed) | yes | pass |
| DEF-A-2 | yes (2 failed) | yes | pass |
| DEF-A-3 | yes (3 failed) | yes | pass |
| DEF-B-1 | yes (1 failed) | yes | pass |
| DEF-C-1 | yes (1 failed, still polling after 600 ms) | yes | pass |
| DEF-D-1 | yes (1 failed) | n/a (comment-only fix) | n/a |
| F-D-01 / F-D-03 | yes (3 failed) | yes (#890 files) | **FAIL: 7 tests in lane A/B files** (see below) |

Compatibility with PR #890: with all six #890 files in place (`logs/pr890-compat-full-suite.log`), 7 of 555 tests
fail. The failing tests:

- `optical-boundary.test.ts` (5 tests): bitmap Infinity x 10, 10 x Infinity and Infinity x Infinity expect
  TOO_LARGE, but #890 returns SCAN_FAILED; "every accepted size produces a canvas no larger than maxDim"; and the
  500-case end-to-end fuzz. #890 rejects `maxDim > 1600` with BAD_INPUT.
- `protocol-model.test.ts` "tolerates a clock that goes backwards without expiring": #890 expires on a backward clock.
- `protocol-model.fuzz.test.ts` fast tier: the first divergence is a backward clock step with SESSION_EXPIRED.
- The Lane D files pass 34/34 against #890.

## Full-tier reproduction

- `QR_PROTO_FULL=1` was run in an isolated scratch root so that the committed evidence was not overwritten. Outputs
  are in `reproduced-protocol-full/`, log in `logs/protocol-full-rerun.log`; 19/19 tests passed in 168 s.
- `fuzz-results.json`, `stress-results.json` and `resilience-results.json` show **0 differences** from the committed
  files once timing and memory fields are excluded. That includes cases 50,000, operations 2,001,457, lifecycle
  operations 22,130, frames 1,013,796, and 10,000 trials per cell.
- `QR_SEC_FULL=1`: 34/34 tests passed (100,000 / 10,000 cases, deterministic seeds).
- All fast tiers, whole package with coverage: 22 files and 555 tests passed. Coverage is 98.47 statements, 95.91
  branches, 100 functions and 99.64 lines. `eslint src` is clean, `tsc --noEmit` passes, and the
  `native-browser.test.mjs` tests pass 10/10.
