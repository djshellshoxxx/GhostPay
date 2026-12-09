# A1 QR byte-capacity positive boundary controls (test-only)

Worker: Claude Code implementation specialist, group A item A1.
Branch: `minor/a1-qr-capacity-boundaries-20261209`. Base: `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (main).
Test commit: `cc09a8e38f9ed8fe8605ceaa1dab8b53e13ce8e2`. Final pushed head: reported in the worker result (this file is part of it, so it cannot name its own SHA).
No PR opened. No source change. No coverage-threshold change. No dependency change.

## Scope

Stop-work scope (`docs/ai/STOP_WORK_20261125.md`) respected: ten stopped products untouched. Shared-core QR only (private QR / invoice exchange). Not touched: `packages/ux-links`, `packages/merchant-hooks`, settings-exchange (#906), any source file.

Files changed:
- `apps/web/src/lib/qr.test.ts` (tests added, existing tests unchanged)
- `packages/qr-exchange/src/generate.test.ts` (tests added, one import line extended)
- `docs/handoffs/GP-MINOR-FEATURE-COMPLETION/A/A1-qr-capacity-boundaries.md` (this file)
- `docs/ai/ACTIVE_WORK.md` (one claim appended at end)

## A. Reconcile

Caps in source: `apps/web/src/lib/qr.ts:10` `MAX_QR_BYTES = 2953` (checks :16 code units, :19 UTF-8 bytes); `packages/qr-exchange/src/generate.ts:13` `MAX_BYTES = { L: 2953, M: 2331 }` (checks :28, :30). Both are QR version 40 byte-mode capacities (ISO/IEC 18004 table: 40-L 2953, 40-M 2331).

Before: only refusals existed (web 5000 / 100000 / 1000 x U+65E5; qr-exchange 2954 L, 2332 M, 985 x U+754C). No test proved the exact cap is accepted. Mutation proof below: lowering a cap by one passed every existing test.

Recovered code: none. Nothing to recover; new tests only.

## B. Test-first

New tests assert behavior of unchanged code, so they pass at base. Red proof is by mutation (section below): each new test group fails for the right reason (cap-1 mutation: "accept at cap" tests throw too-long; cap+1 mutation: spy test sees the encoder reached). Source fix: none needed (test-only item).

Expectations come from the documented caps written as literals in the tests (`DOCUMENTED_CAP_L = 2953`; `{ L: 2953, M: 2331 }`), never from implementation output. Fixtures self-check their UTF-8 length with `TextEncoder` before use.

New tests, `apps/web/src/lib/qr.test.ts` (12 -> 27 tests):
- exact 2953 ASCII bytes: accepted, size 177 (version 40), scan-back identical (jsQR via `readQr`)
- exact 2953 bytes, `'日' x 984 + 'a'` (985 code units): accepted, scan-back identical
- exact 2953 bytes of 2-byte (U+00E9) and 4-byte (U+1F600) text, each padded with ASCII: accepted, scan-back identical
- 2954 ASCII refused; `'日' x 984 + 'ab'` (986 code units, 2954 bytes) refused on the byte check (line 19), plus 2954 of each multibyte kind
- spy on `qrcode.stringToBytes`: called at 2953 (positive control), never called at 2954 for any composition
- sweeps (below)

New tests, `packages/qr-exchange/src/generate.test.ts` (6 -> 22 tests):
- exact cap accepted and scanned back (`scannedText`, jsQR): ASCII at L 2953 and M 2331; each multibyte kind at both caps; `'日' x 984 + 'a'` at L
- 2954 (L) and 2332 (M) still refused, `QR_TOO_LONG`; multibyte +1 at both levels refused on the byte check
- spy control at both caps
- sweeps (below)

## C. Bug audit (touched feature)

Read `makeQr` and `qrMatrix`. No defect found in the capacity logic.
- Two guards per function (code-unit pre-check, then UTF-8 byte check); each now covered independently (mutations `>` to `>=` on each guard fail new tests).
- Generator overflow (`code length overflow`, a thrown string) is caught and mapped to the same too-long error, so raising a cap is behaviorally masked. The old suites cannot see that; the spy control can.
- Probed in a scratch copy (not committed): lone surrogate at 2953 units gives invalid-Unicode, at 2954 units gives too-long (surrogate check runs after the length check; harmless); NUL x 2953 accepted; `qrMatrix` rejects ecc `H` with `BAD_INPUT`; non-string rejected.
- Observation, not fixed (out of test-only scope): `makeQr('')` returns a 21x21 matrix, `qrMatrix('')` throws `BAD_INPUT`. Two generators disagree on empty input. Callers not audited.
- Observation: a 177x177 module code is hard for many phone cameras at ordinary screen sizes. The tests prove generator and jsQR round trip only, not camera reliability.

## D. Security audit

Test-only diff. Fixtures are public deterministic ASCII/Unicode (LCG filler, repeated characters); no keys, secrets, network, new dependency (`qrcode-generator` already imported by the web test and a dependency of qr-exchange). Source review: input is type-checked; malformed surrogates are refused rather than replaced; allocation is bounded before `TextEncoder` and before the spread into `String.fromCharCode` (at most 2953 arguments); no fail-open path found (generator error maps to refusal). `bash scripts/scan-secrets.sh` clean.

## E. Fuzz (deterministic boundary sweep)

Compositions: ASCII, 3-byte (U+65E5), 2-byte (U+00E9), 4-byte (U+1F600), each padded with ASCII `a` to the exact byte length. Pass rule: accept iff n <= documented cap, else the too-long error. No seeds beyond fixed LCG constants in the filler (2953 web, 2331 qr-exchange).

Counts (asserted inside the tests as accepted/refused):
- web, level L: ASCII [2900,2960] 61 cases (54 accepted, 7 refused); each multibyte kind [2941,2965] 25 cases (13/12) x 3 = 75. Total 136.
- qr-exchange, level L: ASCII [2900,2960] 61 (54/7). Level M: ASCII [2900,2960] 61 (0/61, all above 2331); ASCII [2301,2361] 61 (31/30); multibyte, 3 kinds x (L [2941,2965] 25 + M [2319,2343] 25) = 150 (78/72). Total 333.
- Grand total 469 distinct sweep cases, plus the exact-cap scan-back controls.

Random campaign: N/A. The item is a static-cap check; the input space is fully covered by length around the cap and the 4 UTF-8 width classes (residues repeat every 12 bytes, window is 25 wide). Random text adds nothing.

Negative control (mutation, scratch copy at `/tmp/.../mut`, a full copy of the worktree minus `.git`; worktree source never edited). "Old" = the pre-change test file at base; "New" = the updated file.

| mutation | old suite | new suite |
|---|---|---|
| web `MAX_QR_BYTES` 2953 -> 2952 | 12/12 pass | 9 fail of 27 |
| web `MAX_QR_BYTES` 2953 -> 2954 | 12/12 pass | 1 fail (spy) |
| web `text.length >` to `>=` | 12/12 pass | 3 fail |
| web `bytes.length >` to `>=` | 12/12 pass | 9 fail |
| qr-exchange `L` 2953 -> 2952 | 6/6 pass | 8 fail of 22 |
| qr-exchange `M` 2331 -> 2330 | 6/6 pass | 7 fail |
| qr-exchange `L` 2953 -> 2954 | 6/6 pass | 1 fail (spy) |
| qr-exchange `M` 2331 -> 2332 | 6/6 pass | 1 fail (spy) |
| qr-exchange `text.length >` to `>=` | 6/6 pass | 5 fail |
| qr-exchange `bytes.length >` to `>=` | 6/6 pass | 11 fail |

After the runs the scratch sources were diffed against the worktree: identical.

## F. Stress

N/A: static boundary assertions, no stateful or concurrent behavior. Wall-clock of the version-40 work (vitest verbose, 4 vCPU, no coverage): one scan-back test 135-260 ms (web), 170-464 ms (qr-exchange, multibyte x 3 included); slowest sweep test 3.8 s (web ASCII) and 3.2 s (qr-exchange ASCII L). Whole files: web `qr.test.ts` 7.7 s, qr-exchange `generate.test.ts` 11.2 s. Per-test limit is 60 s in both configs. CI timeout risk: low.

## G. QA (actual results, worktree at test commit)

| command | result |
|---|---|
| `npm ci --ignore-scripts --no-audit --no-fund` | ok, 723 packages, 16 s |
| `npm run build:libs` | ok, 2 m 02 s |
| baseline `npx vitest run src/lib/qr.test.ts --coverage=false` (apps/web) | 12 passed |
| baseline `npx vitest run src/generate.test.ts --coverage=false` (packages/qr-exchange) | 6 passed |
| same two files after change | web 27 passed, qr-exchange 22 passed |
| `npm run typecheck -w packages/qr-exchange` | clean, 3.9 s |
| `npm run lint -w packages/qr-exchange` | first run 1 error (`no-unsafe-assignment`, my `TOO_LONG` constant); fixed with an `expectTooLong` helper; rerun clean |
| `npm run typecheck -w @ghostpay/web` | clean, 33.7 s |
| `npm run lint -w @ghostpay/web` | clean, 1 m 21 s |
| `npm test` in packages/qr-exchange | 14 files, 293 tests passed; coverage stmt 97.5, branch 95.05, func 100, lines 99.11 (thresholds 95/90/95/95 met); 79 s |
| `npm test -w @ghostpay/web` | coverage pass: 363 files passed, 2 skipped; 4901 tests passed, 49 skipped; stmt 93.97, branch 90.59, func 95.71, lines 97.61; nocov pass: 4 files, 4 tests; 16 m 07 s |
| `bash scripts/scan-secrets.sh` | OK, no committed env files or key material |
| `node scripts/agent/affected.mjs --run --checks typecheck,lint,test` | affected: apps/web, packages/cli, packages/qr-exchange (+25 libs rebuilt). typecheck pass, lint pass. test exit 1: see below. 24 m 36 s |

Affected-run test detail: cli 40 files, 995 tests passed; qr-exchange 14 files, 293 passed; web 362 files passed, 1 failed (4900 passed, 1 failed, 49 skipped): `src/features/btc/BtcView.persistence.test.tsx` "opts in locally, restores cursor after remount..." (text `/1 unspent payment/` not found at 4.2 s). The kernel reported an out-of-memory kill during that command. The file is unrelated to QR (no QR import). Isolated rerun x3: 2/2 passed each time. The earlier standalone `npm test -w @ghostpay/web` on the same test content passed everything. Classified as a load/timing flake of a pre-existing test; not fixed here. Because the failure short-circuited `&& vitest run --config vitest.nocov.config.ts`, the nocov pass was not part of that affected run (it did pass in the standalone run). The affected run is therefore NOT a green result; do not read it as one.

Skipped: web has 2 skipped files / 49 skipped tests at base, none in the touched files. A skip is not a pass; they are unchanged and not claimed.

## Limitations

- Scan-back uses the vendored jsQR in pristine, high-contrast, 4-5 px per module renders. No physical-camera or browser-camera check.
- Full CI (anvil, Playwright e2e, Foundry) not run here; only the workspace checks above.
- Affected-check run did not finish green (unrelated flake above).
- The empty-string divergence between the two generators is recorded, not resolved.
