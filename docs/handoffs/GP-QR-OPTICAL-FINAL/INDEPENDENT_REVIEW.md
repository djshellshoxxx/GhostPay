# GP-QR-OPTICAL-FINAL: independent review of lanes A, B and C (Lane D, phase 2)

**What this is.** An AI-assisted cross-check by Lane D. It is not an independent professional audit. Lane D reviews
its own lane only where it says so, and that part is not independent.

- **Base:** HEAD `f74e8d01`. The production files under `packages/qr-exchange/src` are identical to `1366f40c`.
- **Rules followed:** no git writes, no production edits, no lane files edited. All mutation work ran on
  `packages/_mut-D` and was deleted afterwards. Copies `_mut-A/_mut-B` from earlier are gone too.
- **Evidence:** `evidence/security/phase2/` (`README.md` has the full tables, the scripts and `logs/`).

## Verdicts

| Lane | Verdict | One-line reason |
|---|---|---|
| A (optical corpus and image boundary) | **ACCEPT-WITH-NOTES** | My mutants: 10/11 killed. The survivor is covered by existing package tests. DEF-A-1/2/3 reproduce and their fixes hold. Evidence counts recompute exactly. Note: 5 tests encode main-only behaviour that #890 changes. |
| B (protocol model, fuzz, stress) | **ACCEPT-WITH-NOTES** | My mutants: 8/11 killed; 1 survivor is equivalent and 2 are real gaps that every lane shares (prefix-only session and integrity compares). Full tier reproduced with 0 differences. The model is independent in logic. Note: 2 tests encode main-only behaviour that #890 changes. |
| C (native browser) | **ACCEPT-WITH-NOTES** | Negative controls reproduced 15/15. DEF-C-1 reproduces and its fix holds. The changed memory criterion is legitimate but weaker than its wording suggests; reword it (below). |
| D (self, not independent) | n/a | PB03/PB04 also survive the Lane D tests, so Lane D shares the gap. |

## 1. Mutation re-check (22 mutants written by Lane D, not copied from the lanes' logs)

The full table is in `evidence/security/phase2/README.md`; the raw data is `mutation-results.jsonl` and `logs/`.

**Lane A (11 mutants).** Killed:

- wrapper alters text
- post-decode pixel cap removed
- header pixel cap disabled
- maxDim downscale removed
- abort ignored
- bitmap never closed
- canvas not emptied
- text cap removed
- JPEG SOF width/height swapped
- SVG allowed

**Survived: PA11** (vendor version-23 alignment fix reverted). Lane A's corpus has no version-23 code. The existing
`readers.version23`, `readers.dense-qr` and `readers.vendor-provenance` tests kill it (9 failures). This is not a
package gap.

**Lane B (11 mutants).** Killed:

- deadline refreshed before the conflict check
- CRC skipped for index 0
- expiry boundary `>=`
- `missing()` off-by-one
- completed state accepts a foreign session
- `reset()` leaves the received count
- duplicates counted as new parts
- wrong progress

I checked that every kill also fails real scenario or fuzz tests, not only the harness self-check.

Survived:

- **PB07** (`missing()` after completion): equivalent mutant. Every index is held after completion, so it returns
  `[]` either way.
- **PB03** (session compared on 32 bits): survives all 555 tests, Lane D included. **Real gap.**
- **PB04** (integrity compared on 32 bits): survives all 555 tests, Lane D included. **Real gap.** Without the
  64-bit compare, substituting a payload under a chosen session id needs only about 2^32 work.

`evidence/security/phase2/defs/GAP__zz-gap-prefix.test.ts` has two tests: one for a session that shares only its
first 32 bits, one for a payload hash that matches only in its first 32 bits. Both pass on base and both kill PB03
and PB04. **Recommendation:** add them to the Lane B or Lane D suite after the freeze.

**Lane C.** Its negative-control runner was run once, unmodified except for the output and copy directories:
15/15 as required (13 DETECTED, M11 precondition DETECTED, FIX1 FIX-VERIFIED). The values match the lane's committed
JSON (M12 at 1.18 MiB/iteration; M13 at +150 DOM nodes).

## 2. Lane B model independence

- **Imports.** `protocol-model.testutil.ts` imports `Assembler` (only as the system under test), the
  `AddResult` type, `QrExchangeError`, node `v8`/`vm` and `@noble/hashes` `sha256`. It imports nothing from
  `multipart.ts` or `base64url.ts` and no logic from `assembler.ts`. Its parser, base64url and frame builder are its
  own code.
- **CRC.** It has two forms of its own: bitwise reflected (0xEDB88320) and MSB-first (0x04C11DB7) with explicit
  reflection. Production uses a table-driven CRC. The Python generator uses `zlib.crc32`.
- **SHA-256.** Not independent inside TypeScript: the model and production both use `@noble/hashes`. This is
  mitigated by the Python `hashlib` vectors.
- **External vectors.** `python3 -I evidence/protocol/external-vectors.py` regenerates `external-vectors.json`
  byte-identically. Its `--ts` output (42,811 bytes) is embedded verbatim in `protocol-model.testutil.ts`.
- **Common-mode limit.** The model and the Python vectors were both written from the README. A README ambiguity is
  therefore invisible to the differential, and the Python vectors cover only encode-side output, CRC and session ids,
  not Assembler semantics. Lane B handled the known ambiguities with explicit `alt` outcomes and `spec-probes`.

README versus implementation ambiguities found:

1. `MIN_CHUNK_CHARS` is not enforced on decode (DEF-D-1, Lane B P1).
2. After completion, a conflicting body returns the cached result instead of `CHUNK_CONFLICT` (DEF-B-1 = F-D-02,
   P2).
3. `missing()` still lists indices of an expired transfer until the next valid frame arrives (P3).
4. The frame that triggers `SESSION_EXPIRED` is dropped, not added (P4); the README does not say so.
5. Accepted duplicates refresh the idle deadline; the README is silent.
6. The first frame on an empty Assembler fixes the session. A foreign first frame therefore locks out the genuine
   transfer until reset (P8, F-D-09).
7. Expiry under a non-monotonic or non-finite clock (F-D-01; #890 changes it).
8. Non-string input gives `BAD_CHUNK`, not `BAD_INPUT`.

## 3. Evidence sanity

Every number below was recomputed from the code or by rerunning.

| Claim | Check | Result |
|---|---|---|
| Optical 11,040 decodes | 23 `CONDITIONS` x 4 `SEVERITIES` x 120 replicates; the sum of per-cell `attempts` in `optical-results.json` | 11,040, with 7,691 successes and 0 wrong payloads. Transfers: 552 = 23 x 4 x 6 seeds. Full tier not rerun (12 min, out of budget); fast tier passes. |
| Optical boundary 25,000 | `FUZZ_CASES = FULL ? 25_000 : 500`; text + null + coded + raw outcomes | 2,914 + 2,812 + 18,472 + 802 = 25,000 |
| Protocol fuzz 50,000 / lifecycle 22,130 | `QR_PROTO_FULL=1` rerun in an isolated scratch root | 0 differences from the committed JSONs (timing and memory excluded): 50,000 cases, 2,001,457 operations, 0 mismatches; 22,130 lifecycle operations, 1,013,796 frames; resilience 10,000 trials per cell |
| Malformed 100,000 / isolation 10,000 | `QR_SEC_FULL=1` | 34/34 passed, deterministic seeds |
| Browser 1,000 Chromium lifecycle cycles | `browser-matrix.json` | Chromium 1,000, Firefox 400, WebKit 400 (`lifecycleTotal` 1,800); runner defaults `lifecycle: 1000`, `lifecycleOther: 400`. Not rerun (browser lifecycle is long); NC runner rerun instead. |

All fast tiers, whole package with coverage: 22 files and 555 tests passed. Coverage is 98.47 statements, 95.91
branches, 100 functions and 99.64 lines. `eslint src` and `tsc --noEmit` are clean (the earlier Lane A/B lint errors
are fixed at HEAD). `native-browser.test.mjs` passes 10/10.

## 4. Lane C memory criterion: verdict LEGITIMATE, but the wording must be narrowed

What happened: the first run failed the original rule (at most 400 MiB of total process-tree PSS growth) on Chromium
and WebKit. After the diagnosis, the rule was changed to "least-squares slope over the last 40 % of cycles, at most
0.25 MiB/cycle". The first run is kept as evidence and the change is disclosed. Recomputed from
`browser-matrix.json` samples:

| engine | cycles | PSS cycle 0 to peak to end (MiB) | warm-up slope (cycles 50..60 %) | tail slope, recomputed / reported |
|---|---|---|---|---|
| chromium | 1000 | 517 -> 984 -> 979 | 0.83 | 0.0002 / 0.0002 |
| firefox | 400 | 808 -> 1060 -> 1046 | 0.71 | -0.113 / -0.113 |
| webkit | 400 | 323 -> 566 -> 565 | 0.26 | 0.101 / 0.101 |

Supporting the change:

- The no-library `raw` control is flat on Chromium (+2 MiB over 500 cycles).
- A bare-page `drawImage(video)` + `getImageData` loop grows 0.19 MiB per call and stops at a ceiling of +457 MiB
  (78 -> 535). The Chromium library loop's ceiling is +462 MiB (517 -> 979), the same amount. Its ramp of about
  1.18 MiB/cycle is consistent with about 6 grabs per cycle at 0.19 MiB each.
- JS heap, DOM nodes (22 -> 22) and listeners (15 -> 15) are flat, and 0 tracks are live.
- The ceiling and the flat tail over cycles 400-1000 are what a bounded browser cache produces; a leak would keep
  growing.

Weaknesses:

- **Low power against bounded leaks.** The injected M12 leak (one frame kept per cycle) grows at 1.18 MiB/cycle,
  the same rate as Chromium's legitimate warm-up. The criterion tells them apart only because the leak does not
  plateau. A library leak capped at about 400 frames, or anything that plateaus before 60 % of the run, would pass.
  So would a slow leak under 0.25 MiB/cycle, for example decoded strings.
- **Small tail windows.** Firefox and WebKit have only 4 samples in the tail. WebKit cannot be forced to GC.
- **The cause attribution rests on a fake capture device.** Real cameras and GPU canvases are unverified
  (checklist L5).

Recommended wording: "No unbounded memory growth attributable to the library was observed. Chromium process-tree
PSS rises about 460 MiB during warm-up and then stays flat. A no-library `drawImage(video)` control shows the same
amount, so it is attributed to a Chromium cache. This shows the absence of a per-cycle leak above about
0.25 MiB/cycle after warm-up. It does not prove that memory is released, and it does not exclude bounded or slow
leaks." Do not say "no memory leak".

## 5. DEF-C-1 and the defect verification table

**DEF-C-1** reproduces: ported to vitest with the same fake ended track, the scan is "still running" after 600 ms.
With the proposed diff it rejects `CAMERA_UNAVAILABLE`, the video is detached and `stop` is called once. All 555
existing tests pass with the diff applied, and the Lane C FIX1 browser control passes in Chromium (Firefox and WebKit
are not rerun with the fix). The patch looks correct: `readyState` is optional, so test doubles are unaffected, and
the throw sits inside the existing `try/finally`, so cleanup still runs. **Severity:** I would rate it **low**
rather than "low-medium". The impact is UI availability only, the user can press Stop, and there is no data or
resource leak. Reachability on real devices (does `readyState` become `'ended'` on unplug?) is unverified.

| Defect | Repro fails at base | Fix makes repro pass | 555 existing tests with fix | Severity check | Owner |
|---|---|---|---|---|---|
| DEF-A-1 raw errors escape `decodeQrImage` | yes (4) | yes | pass | low: reasonable | `readers.ts`, PR #890 |
| DEF-A-2 NaN `maxBytes`/`maxDim` | yes (2) | yes | pass | info: reasonable. Same issue as F-D-03; #890's fix (BAD_INPUT validation) differs from the lane's (fall back to default). Adopt #890's. | `readers.ts`, #890 |
| DEF-A-3 jsQR returns `''` | yes (3) | yes | pass | low: reasonable (all consumers filter it) | `readers.ts`, #890 |
| DEF-B-1 conflict after completion | yes (1) | yes | pass | low: reasonable. Same issue as F-D-02; #890 fixes it. | `assembler.ts`, #890 |
| DEF-C-1 scan never ends after tracks end | yes (1) | yes | pass | low (lane says low-medium) | `camera.ts`, #890 scope |
| DEF-D-1 MIN_CHUNK_CHARS comment | yes (1) | comment-only fix | n/a | info | `multipart.ts`, #890 |
| F-D-01 clock, F-D-03 maxBytes | yes (3) | yes (#890 `assembler.ts`/`readers.ts`) | **7 failures** (below) | low: reasonable | #890 |

**Important for integration.** With PR #890's six files applied, **7 Lane A/B tests fail**. Lane D passes 34/34.

- `optical-boundary.test.ts` (5): the Infinity-bitmap cases expect TOO_LARGE but get SCAN_FAILED; maxDim above 1600
  is now BAD_INPUT; and the 500-case end-to-end fuzz fails.
- `protocol-model.test.ts` "tolerates a clock that goes backwards without expiring" (1).
- `protocol-model.fuzz.test.ts` fast tier (1): the model has no rule for a backward clock.

Their requirement was to tolerate the #890 hardening, and these tests do not. Before or with the #890 merge, the
lanes must allow both outcomes or adopt #890's. Log: `evidence/security/phase2/logs/pr890-compat-full-suite.log`.
