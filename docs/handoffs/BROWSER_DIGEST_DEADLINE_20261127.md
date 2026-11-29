# Browser self-check digest deadline — 2026-11-27 Pacific

## Source and observed failure

- Base main: `b890a76603b924829fdbe2b4fb2c5626f0cf4e36`.
- Exact original runtime blob: `fc72b8dc6e5a809300a9a827f00e6aa5ca4867bc`. Reconstructed file was verified using git hash-object.
- Original tests blob: `d83e7b95954993c071d2c2223c0e9912e2b7adb7`.
- Ownership claim: `639ee777a54ded06c3c3ab649742987534813c8b`; all 152 open PR changed-file lists returned no overlap on the two runtime/test paths. Previous browser self-check claims #703/#719 merged. No other branch changed.
- Regression-first commit: `07f9e7870ba49c7b6cb9b73b79fae5734d3e0104`; test blob `9fc03143022d7dfb727f730d1b5b5316fb3f2b05`.
- Minimal fix commit: `77ffd7dd5cd0def7d747263befb456d4d19824a7`; repaired blob `6b24d96c70942b79c034f925213dcc09c0aeb937`, identical to isolated tested source.

The local browser capability diagnostics await the SHA-256 provider without a deadline before running storage probes. A synthetic never-settling digest leaves the returned promise pending even after 5,000 ms. A late correct reply also leaves the diagnostic pending at the same deadline. The footer only updates checks when the whole promise settles, so startup can remain in the running state or a resumed page can retain an older report. This is a reproduced failure-injection case, not a measured incidence in a real browser or a demonstrated payment failure.

The repair applies the existing five-second phase deadline to the digest and reports fail if it expires. Normal successful/rejected/absent digest semantics and existing IndexedDB budgets are unchanged. No payment, key, network, deployed system or archived feature work.

## Executed evidence

Node 22.16.0, TypeScript 5.8.3; original and repaired full runtime files compiled in isolation with:
```
tsc browserChecks.ts --target ES2022 --module commonjs --lib ES2022,DOM --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --outDir before
tsc fixed/browserChecks.ts --target ES2022 --module commonjs --lib ES2022,DOM --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --outDir after
CHECK_MODULE=./before/browserChecks.js node --test reproduce.cjs
CHECK_MODULE=./after/browserChecks.js node --test reproduce.cjs
```
Node test mock timers with a native WebCrypto known-answer control; no repository dependencies or network. Original 5/7 passed, two failures explicitly at 5,000 ms; corrected 7/7 passed. Controls: native SHA-256 with storage cleanup, wrong digest, rejection, synchronous throw, missing digest. New cases: stalled digest produces failed status and storage round trip, late correct digest cannot change failure. These are **isolated source-equivalent tests**, not execution of the committed Vitest suite. Native Git remote lookup failed with DNS resolution error; repo Vitest, lint, full typecheck/build and browser verification remain outstanding.

## Integration

Base check-runs endpoint observed 32 successful checks; generation-77 integration lease released at inspection. PR #390 is already merged; five historical exact-head workflows successful, no formal GitHub review found. No main merge, lease claim, real funds or deployment. Before any integration: exact candidate CI including browser qualification, independent review, renewed source/ownership census and proper integration-lock acquisition. Do not waive unrelated release security gates.

## Completion qualification — 2026-11-28 Pacific

Continue existing PR #767 from `7534b8a656de126bf0f233912ed3b184e3cb1b60`. Its runtime and unit-test blobs above were still absent from current main `0934ea094cb1db90293b74d2d1e9d9324e09a883`. Local merge `bac7a2c607632f8d1c89c7dc4d15c4848a9d198c` preserves both parents, all current-main changes, the original ownership claim and the new qualification claim. No other production code is changed by this continuation.

The added browser case in `apps/web/e2e/browser-checks.spec.ts` (blob `963c07b26d6dcca498236ae63d4d60de7cb3a0d1`) delays only the diagnostic's known-answer digest. It exercises the actual five-second production deadline, checks the four rendered statuses and cleanup of both temporary storage probes, releases the delayed native WebCrypto result, and verifies that the displayed failure remains. This is bounded synthetic local-browser fault injection; it performs no wallet, live-RPC, funds or deployed-site operation. Five seconds is a per-phase deadline, not an overall deadline for all four diagnostics.

### Native verification

The isolated checkout uses Node 24.22.3, TypeScript 5.9.3 and Vitest 5.0.5. `npm ci --ignore-scripts --no-audit --no-fund` installed the locked dependencies without changing the lockfile. Required workspace packages were built from this checkout; no previously built checkout was used as the test source.

| Check | Actual result |
| --- | --- |
| Candidate: `vitest run src/lib/browserChecks.test.ts src/components/BrowserChecks.test.tsx --maxWorkers=1` from `apps/web` | 26 passed in two files; no skips. |
| Negative control: same 21 diagnostic tests with only the runtime temporarily replaced by current-main blob `fc72b8dc6e5a809300a9a827f00e6aa5ca4867bc` | 19 passed, two deadline regressions failed because results were still undefined. Candidate runtime restored in a `finally` block and Git blob verified. |
| Typed ESLint on the runtime, unit test and browser spec | Passed. |
| `npm run build --workspace @ghostpay/web` | Full web typecheck, production build and postbuild bundle scan passed; the scan checked 20 files. |
| `npm run ci:scan-secrets` and `git diff --check` | Passed. |

The initial focused test attempt required building the workspace libraries first. The initial target-web build also revealed an unbuilt transitive test dependency (`@ghostpay/relayer-guard`) and a test-only TypeScript assertion mismatch. Building that existing dependency and retaining the full `typeof window` fixture type resolved both; the table records the successful final runs. No dependency, configuration, workflow, coverage threshold or production assertion was changed to obtain these results.

The local Chromium launcher points to an absent binary, so the new browser case has **not** been executed locally. It must pass the existing full and lean hosted browser jobs on the published continuation head. No local browser-pass claim is made.

### Independent review and integration boundary

Separate source review found no blocker in the complete runtime, unit tests, mounted consumer, main reconciliation, or final added browser case. This is an independent agent review, not a formal GitHub approval or a human audit. All 176 open PR file inventories were checked and the full head map rechecked unchanged: only #767 changes the runtime/unit paths, no other PR changes this browser spec, and #766's separately owned tooltip component remains untouched.

The prior head `7534b8a` had 42 successful hosted checks, three expected Pages release/deployment skips, and successful Snyk status. Its hosted web log reports 21 diagnostic tests and 4,821 web tests passing, with one unrelated skipped test. Those results qualify the prior head only; fresh hosted results are required for this continuation.

At the final pre-publication coordination check, main remained `0934ea09` and integration-lock ref `automation/ghostpay-integration-lock` remained `489f8d50b8382433381b981d00ad9b170197d7e2`, held at generation 79 by `claude-cloud-lead-ghostpay-6a`. Expiry is not release. Obtain a legitimate release or explicit owner confirmation that this holder has stopped before acquiring a new lease and merging the tested head. The separate nightly Mythril release failure is unchanged. No main merge, lock takeover, deployment or release is claimed here.
