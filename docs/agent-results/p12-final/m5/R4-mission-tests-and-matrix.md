# R4: the mission's own tests, fuzz and stress harnesses, completion matrix and ledger (GP-P12-FINAL / M5)

This is an independent, read-only review. It is AI-assisted and is not a professional audit. The reviewer did not write
any of the files under review. No source file, branch or worktree was edited. Probes ran against scratch copies in the
session scratchpad, and this report is the only file written in the repository. The running M7 soak process (S6) was
not touched.

## 1. Scope and refs

| Ref | Commit | Used as |
|---|---|---|
| PR #903 (this mission) | HEAD `b703d5d7` (`66ce68de` when the review started; the 7 commits in between touch only `m5/`, `m7/`, `m8/` evidence, `apps/web/e2e/p12f-receipt-lifecycle.spec.ts` and `scripts/p12-final/browser/build.mjs`) | the deliverables under review |
| main | `origin/main` `be9367ba`. The matrix cites `ed1f19d1`. The 3 commits in between touch none of the cited P12 paths; `apps/web/locales/en.json` shifts +3 lines after line 237 | spot checks |
| #831 | `origin/future/p12-selective-disclosure-isolated` `ee6db9dd`, built copy `.p12f-wt/831` at `dff0ddc7` (`git diff dff0ddc7 ee6db9dd -- packages/selective-disclosure` is empty) | C5 target, dormancy run |
| #873 | `origin/p12-durable-receipts` `080d22b3`, built copy `.p12f-wt/873` | U2 test and C2 cross-runs |

Files in scope: `scripts/tests/p12-dormancy.test.mjs`; `packages/ux-vault/src/reconciliation-import.p12f.test.ts` and
`reconciliation.p12f.testutil.ts`; `scripts/p12-final/fuzz/*.mjs` and `lib/*.mjs`; `scripts/p12-final/stress/*.mjs`
(read only); `M0_COMPLETION_MATRIX.md` and `FINDINGS_LEDGER.md`. Out of the listed scope, but on #903 and inside the
CI-flakiness focus: `apps/web/e2e/p12f-receipt-lifecycle.spec.ts`. That file is the subject of finding R4-05 only.

**Concurrent edit during the review.** At 02:56 UTC an uncommitted edit to `scripts/tests/p12-dormancy.test.mjs`
appeared in the shared working tree; it was not made by this reviewer. It adds `QA_EXEMPT_PREFIXES =
['scripts/p12-final/']`, a `PKG_PATH_RE` that matches the package directory anywhere in a resolved path, and a header
that lists template-literal specifiers as undetected. This report reviews the committed HEAD only, and the dormancy
probes were re-run against `git show HEAD:scripts/tests/p12-dormancy.test.mjs`. The lead then committed the edit as
`051e8767` (on top of `b703d5d7`). The probe was re-run against `051e8767`: it still misses (a) and (b) of R4-03. The
harness in (d) is now not flagged by design, through the explicit `scripts/p12-final/` exemption, and the test passes 5/5
locally. Every other R4-03 point is unchanged at `051e8767`.

Runs (2026-12-09, by this reviewer):

| Command | Result |
|---|---|
| `node --test scripts/tests/p12-dormancy.test.mjs` (HEAD; `apps/web/dist` is present locally) | 5/5 pass |
| same with `P12F_DORMANCY_ROOT=.p12f-wt/831` and `=.p12f-wt/873` | 4 pass and 1 skipped (dist absent) on each |
| `packages/ux-vault`: `npx vitest run src/reconciliation-import.p12f.test.ts --coverage=false` | 36/36 pass, about 1.1 s |
| the same two files copied into a scratch copy of `.p12f-wt/873/packages/ux-vault/src`, aliases to the #873 sources | 36/36 pass (the `receiptSkippedCount` branch runs) |
| `npx eslint --config ../../eslint.config.js` on the two ux-vault files; `tsc -p tsconfig.json --noEmit` | both exit 0 |
| `node scripts/p12-final/fuzz/c2-vault-import.mjs --seed 20261209 --runs 400 --no-write` (HEAD dist = main code) | exit 1; 440 cases, I6 and I3 at case 177. This is the same first failing index as the recorded `m6/c2-vault-import.json`, so the run is deterministic and the campaign can fail |
| C2, 2,000 runs, against the `.p12f-wt/873` ux-vault dist (scratch mirror) | exit 0; 2,200 cases, 0 failures, 7 `invalidArchivedReceipt` rejections. This confirms ledger P12F-001 "fixed on #873" |
| C3 against a mutant dist (scratch) whose `archiveReceipt` always refuses, `--runs 200` | **exit 0, 0 failures** (R4-01) |
| C5 race section with instrumentation (`--race-runs 400`) | every "neither" outcome occurs in a fault-injected run; fault-free runs always have exactly one winner |
| `bash scripts/scan-secrets.sh`; `bash scripts/check-actions-pinned.sh`; `node scripts/agent/package-map.mjs --check`; `node --test scripts/agent/*.test.mjs` | OK; 0; 0; 12/12 pass |
| `.p12f-wt/831/packages/selective-disclosure`: `npx vitest run src/statements/invoiceFields.test.ts --coverage=false` | 72/72, including the "invoice commitment (P12F-004)" describe. This confirms the ledger's claim |
| `git merge-tree --write-tree origin/main HEAD` | CONFLICT in `docs/ai/ACTIVE_WORK.md` (R4-06) |

## 2. Requirement trace

| # | Requirement (source) | Implementation | Integration path / reachability | Tests: do they exercise the property? | Result |
|---|---|---|---|---|---|
| 1 | P0 dormancy containment: no consumer of `@ghostpay/selective-disclosure` in apps or the CLI, and no `ghostpay.sd.` id in the web build (matrix (e) P0; P12F-005) | `scripts/tests/p12-dormancy.test.mjs` (regex scan of tracked `apps\|packages\|scripts` sources, manifests, the web vite configs, `apps/web/dist`) | CI `ts-test` rest-0: `node --test scripts/tests/*.test.mjs` (`.github/workflows/ci.yml:193`). The dist test always **skips** in CI, because that job builds only `packages/*/dist` (`.github/actions/setup-node-libs/action.yml`) | A self-test proves sensitivity for 7 synthetic offenders. The scanner misses `examples/`, `integrations/`, `tools/`, backtick literals, `new Worker(new URL(..))`, `import.meta.glob` and HTML module scripts (probe, R4-03) | **Partial.** No product consumer exists on HEAD, #831 or #873. One tracked QA harness already evades the guard (R4-03 (d)) |
| 2 | U2 import invariants: a rejected import leaves the store byte-identical; failures never report success; idempotent re-import; concurrent activation; session binding (M1/M4) | the ux-vault p12f test plus testutil (in-memory CAS store, independent AES-GCM sealer) | Tests the portable engine directly. The IndexedDB adapter (`apps/web/src/lib/reconciliationVault.ts:144-190`) is modelled, not exercised. Its in-transaction `guard()` matches the CAS store's guard placement | Yes for 1-3 and 5 (byte snapshots, `writes`/`commits` counters, guard sweep). Weak spots: a vacuous assertion, a dead else branch and a cap case that would still pass if the cap were removed (R4-04) | **Holds** on main and #873 (36/36 on each) |
| 3 | P12F-015 and P12F-010 characterization | sections (6) and (7) of the same file | engine | Feature-detects `receiptSkippedCount` and asserts both branches; the branch was confirmed by running against #873 | holds; residuals named |
| 4 | M6 seeded fuzz of at least 100k cases, failures reproducible by seed (C1-C5) | `scripts/p12-final/fuzz/*`, `lib/*` | Manual campaigns against the built `dist`; not in CI (ESLint ignores `**/*.mjs`, and the files are not `*.test.mjs`) | C2 fails on the real defect (re-run, deterministic at case 177). The C1, C5 and C3 drop-write self-tests have recorded counterexamples (`m6/selftest/*.json`, checked). **C3 cannot detect liveness regressions** (R4-01). C2 forged-valid and C5 races do not assert liveness (R4-02) | **Holds for safety; liveness unasserted** |
| 5 | M6 counts as reported (129,679 main, 16,141 smoke) | `runs_executed` in the `m6/*.json` files | n/a | The sums match the JSON. Unit definitions are mixed: C4 double-counts its 122 decrypt steps and labels the 39 fixed KDF cases as "parse-only" (R4-08) | holds within 0.6 % |
| 6 | M7 stress S1-S6: an exact per-key model, commit attribution, a negative control | `scripts/p12-final/stress/*` (read only) | manual; S6 soak in progress (79 epochs, 0 violations and 0 unexpected errors at the last checkpoint read) | The model is independent of the vault (ALS-attributed commits; a replay of the commit log for shared keys). The negative control drops 2 % of acknowledged writes and is flagged (`negative-control.out`: 18 violations). `run.mjs` never exits non-zero, and unexpected errors are not violations (R4-09) | sound oracle; reporting gaps |
| 7 | Matrix and ledger evidence references are accurate (spot check of at least 10) | `M0_COMPLETION_MATRIX.md`, `FINDINGS_LEDGER.md` | n/a | 24 references checked against `ed1f19d1` (section 3.1). 23 are exact or within 2 lines. One is off by about 6 lines (RP:698-700 for P12F-001). The matrix arithmetic (96 rows; 63/3/13/11/3/0/2/1; the #831 column) recounts correctly | accurate; stale status (R4-07) |
| 8 | No overclaiming of qualification or audit | ledger header ("AI-assisted, not a professional audit"); matrix (f) Limits | n/a | IV is defined as "recorded tests, not re-run". #873 is marked AQ. Firefox and WebKit are unqualified | no overclaim found |

## 3. Findings

| ID | Sev | Verdict | Location (HEAD `b703d5d7`) | Scenario (input → wrong outcome) | Suggested fix |
|---|---|---|---|---|---|
| R4-01 | low | CONFIRMED | `scripts/p12-final/fuzz/c3-vault-state-machine.mjs:96-103` (the failure branch accepts `unchanged` whatever `expectOk` and the fault are), `:107` (the model re-syncs to the observed store after every step) | The C3 oracle never asserts that an operation expected to succeed did succeed. A dist copy with `archiveReceipt` patched to always throw `onlyAValidSignedReceiptCanBeArchived`, run with `c3 --seed 20261209 --runs 200`, gave **exit 0, 0 failures**, `ok:archive` = 0 and 499 `fail:archive:...onlyAValid...`. A regression that refuses every archive, remove or activation (for example a #873 policy bug) would pass C3, and the 5,000-sequence result is evidence of safety only. The recorded run did contain 7,839 successful archives, so the actual M6 result is not affected | When `op` fails with `expectOk === true` under fault `none`, `conflict`, `lost-ack-false`, `lost-ack-then-conflict` or `external` (bounded retries allow these), record a liveness failure. Add a "refuse-all" mutant to `m6/selftest` |
| R4-02 | nit | CONFIRMED | `c2-vault-import.mjs:178-185` (`if (ctx.failures === before) { /* ok */ }` is a no-op); `c5-sd-envelope.mjs:288` (I8 is "at most one" only) | C2's comment says valid-by-construction documents "must import", but a rejection is only counted, never failed. A dist that rejects, for example, every backup with more than 4 tombstones would pass (only the single fixed baseline import is checked, `:64-71`). Today all 184/184 forged-valid documents are accepted (instrumented probe, 3,000 runs). In C5, a registry that refuses both kinds always would satisfy I8. In fault-free runs exactly one side wins today (probe: 135 receipt, 117 export, 0 neither) | `ctx.fail('I2-liveness', ...)` when a forged-valid import is rejected; in C5, when a fault-free race has no winner |
| R4-03 | low | CONFIRMED | `scripts/tests/p12-dormancy.test.mjs:16-22,37,107` | (a) The scope regex `^(apps\|packages\|scripts)/` skips `examples/`, `integrations/` and `tools/`. `examples/*` already import `@ghostpay/*` (for example `examples/merchant-checkout/checkout.mjs`), and `node_modules/@ghostpay/selective-disclosure` resolves, so `import ... from '@ghostpay/selective-disclosure'` in `examples/x.mjs` is **MISSED** (probe). (b) Literal forms missed in `apps/web`: `` import(`@ghostpay/selective-disclosure`) ``, `new Worker(new URL('../../../packages/selective-disclosure/...', import.meta.url))` and `import.meta.glob(...)`. All three mechanisms are already in use (`apps/web/src/lib/workerFactory.ts:5`, `features/btc/scanWorkerClient.ts:19`, `i18n/catalog.ts:26`). `index.html` module scripts and `bundleDependencies` are also missed. (c) The bundle backstop (test 5) is always skipped in CI because the rest-0 job has no `apps/web/dist`. (d) **There is a live miss on HEAD.** The tracked file `scripts/p12-final/browser/sd-harness-entry.mjs` imports `from '../../../.p12f-wt/831/packages/selective-disclosure/dist/index.js'`. That resolves to `.p12f-wt/831/packages/...`, which does not start with `packages/selective-disclosure/`, so `isOffendingSpecifier` (`:27-29`) returns false and the guard passes. The file is a QA harness that never ships, but the gap is in the relative-path rule itself. All probes were re-run against the committed scanner (`git show HEAD:…`). `m3/dormancy-guard.md` documents computed specifiers, tsconfig paths and the dist skip, but not (a), (d) or the literal forms in (b) | Scan every tracked source outside `packages/selective-disclosure/**`. Match `packages/selective-disclosure/` anywhere in a resolved relative path. Add backtick, `new URL(` and `import.meta.glob(` patterns. Any exemption should be explicit and narrow, never a whole directory prefix that could later hold shipped code. Either build `apps/web` in the job that runs this test, or move test 5 into a job that has the web build (the `ts-test web` or e2e job), so the dist check is not a permanent skip in CI |
| R4-04 | nit | CONFIRMED | `packages/ux-vault/src/reconciliation-import.p12f.test.ts:298`, `:194-198`, `:41`, `:352,354` | `:298` `expect(typeof sawCommitThenReject).toBe('boolean')` is always true. The probe shows the commit-then-reject branch is reached deterministically (n=19 rejects after commit, n=20 succeeds), so it could assert `true`. `:194-198`: when `fulfilled < 2`, `expect(rejected).toBeDefined()` is implied, and the comment's "the other is fully applied" is not asserted. The probe shows `fulfilled === 2` every time, so the branch is dead today. `:41`: the "oversize text" input `'x'.repeat(8_000_001)` is not JSON. The same input under the cap is rejected as `invalidEncryptedReconciliationFormat` (probe), and the test checks only `rejects.toBeDefined()`, so removing or raising `MAX_VAULT_BYTES` would not fail it, although `m4/vault-import-invariants.md` lists it as cap coverage. `:352,354`: `.every()` has no length guard (not vacuous today: 2 records, probe) | Assert `sawCommitThenReject === true`. In the else branch, assert that the fulfilled side's records are present. Use valid-JSON padding over the cap and assert `code === '...SafetyLimit'`. Add `expect(records.length).toBe(2)` |
| R4-05 | low | vacuous poll CONFIRMED; flake SUSPECTED (not executed) | `apps/web/e2e/p12f-receipt-lifecycle.spec.ts:140-141,155-160`; `e2e/fixtures/p12f-lifecycle.ts:81`; `playwright.config.ts:38` | `expect.poll(count(t1)+count(t2)).toBeLessThanOrEqual(2)` is true on the first poll: `activateButton` matches one button per page, so the sum is at most 2 by construction. The only synchronization is `waitForTimeout(1500)`. On a loaded CI runner, if an activation is still in flight, the fresh page reads 0 or 1 digests with no alert yet, and `expect(stored.length).toBe(1)` or "a lost concurrent import must be reported" fails. The desktop project picks the spec up (its `testIgnore` does not exclude it), so it runs in CI e2e | Poll until both buttons are gone or an alert is visible (`toBe(0)` on the button sum, or an alert count of at least 1), and drop the fixed sleep |
| R4-06 | low (process) | CONFIRMED | `docs/ai/ACTIVE_WORK.md:5` at HEAD; `git merge-tree origin/main HEAD` | The mission's own claim says "Code paths are claimed only after this entry is amended with exact files confirmed unowned". The entry still claims only `docs/agent-results/p12-final/**`, yet #903 adds 26 non-doc files (`scripts/tests/p12-dormancy.test.mjs`, the two `packages/ux-vault/src/*.p12f.*` files, `scripts/p12-final/**`, `apps/web/e2e/p12f-*`). The entry also conflicts with `origin/main` `be9367ba`, so the PR cannot merge as-is | Amend the entry with the exact files (ux-vault `src` sits beside paths that #873 and #840 also edit), then rebase on main |
| R4-07 | nit | CONFIRMED | `FINDINGS_LEDGER.md:3,15,17,19,20,24,25`; `M0_COMPLETION_MATRIX.md:10,62,122,219`; `m6/SUMMARY.md` (Lead correction vs Limitations) | Stale or contradictory status. (1) The ledger header gives #831 as `737bdbc5→6065978a` (the branch is now `ee6db9dd`). P12F-004 is "fixed-in-PR" (not in the defined status set), while the matrix still shows L3-R6 #831 DEFECTIVE, "#831 … 1 DEFECTIVE" and the P0 task "fix the unsalted-digest oracle", with no superseded note. (2) The status column disagrees with the in-row "Status:" text for P12F-003, -010 and -011 (blocked vs routed) and for P12F-006 (routed vs open). (3) P12F-005 says "containment guard UNOWNED", but #903 ships the guard, and the routing log cites lead commit `fd98023b0`, which does not exist in this clone (`git cat-file` fails), so that claim is unverifiable here. (4) `m6/SUMMARY.md` says C5 ran on `dff0ddc7` in the lead correction and on `6065978a` in Limitations. `c5-sd-envelope.json` records only `sd_dist` (a path), so its provenance rests on file mtimes. (5) P12F-001 cites RP:698-700 for the receipt merge; at `ed1f19d1` that is the tombstone/cutoff fields, and the merge loop is at 691-693 (within the stated drift) | Add an "as of M5" status block to the matrix. Make the column match the row text. Record the git SHA of the SD build in the C5 output |
| R4-08 | nit | CONFIRMED | `c4-stealth-export-decode.mjs:124,155`; `c5-sd-envelope.mjs:175,177` | C4 reports "20,161 (20,039 parse-only, 122 with real scrypt+AES-GCM)". Each of the 122 decrypts is ticked again on top of its mutated-file case, and the 30 wrong-passphrase and 9 expected-chain cases (which run the real KDF) fall inside "parse-only" (`ctx.cases - decryptCases`). What actually executed: 20,000 mutated files (122 of them also decrypted) plus 39 fixed KDF cases. C5 can record I3 twice for one case. No count is overstated by more than about 0.6 % | Separate the counters: `files`, `decrypt_steps`, `fixed_kdf_cases` |
| R4-09 | nit | CONFIRMED | `scripts/p12-final/stress/run.mjs:247-248`; `engine.mjs:42`; `run.mjs:194` | `run.mjs` always exits 0, even with violations or stage errors (only `negative-control.mjs` sets an exit code), so automation would read a failed soak as a pass. Unclassified errors go to `unexpectedErrors` and are not counted as violations (0 so far in every checkpoint). F-M7-1 is noted only in a code comment and in the S5 checkpoint, not in the ledger: ux-receipts `verifyReceipt` rejects with `Error: keys` on a Proxy whose `ownKeys` throws, instead of returning `invalid` (re-probed: `THREW Error keys`). ux-receipts has no importer, so this is info | Exit 1 when `totalViolations > 0` or any unexpected error is recorded; add F-M7-1 to the ledger as info (dormant) |

### 3.1 Evidence references spot-checked (all against `ed1f19d1`, the matrix's main)

The following were exact or within 2 lines:

- RP:563-580 (`validateArchivedReceipt`, shape only, "signatures are verified when archived")
- RP:1206-1213 (`exportReceipts` → `receiptJson`)
- RP:403 cap 500 (cited as :402)
- RP:422 (`receiptId` = signature)
- RP:1186-1190 (archive verifies, dedupe by signature)
- RP:690-693 (receipt merge, P12F-010)
- `apps/web/src/lib/receipts.ts:95` (wall-clock expiry)
- CLI `receipt.ts:53-59,97,102`
- `ReceiptPanel.tsx:177` (`createReceipt`), `:213-216` (archive), `:318-325` (receipt facts)
- `ReceiptPanel.archive.regeneration.test.tsx:63-81` (mocked vault)
- SD `index.ts:9-10` (exports `createStealthReceipt`)
- `ReconciliationLedger.tsx:283-297` (refresh)
- `reconciliationVault.ts:150-156` (readwrite transaction without a durability hint)
- `attemptJournalStorage.ts:34` (`durability:'strict'`)
- `privacy-test-lanes.json:133-138` and `privacy-test-lanes.mjs:42-46`
- `privacy-completion/check.mjs:28-30,127`
- `verify-pages-site.mjs:51` (`EXCLUDED_MODULE`, no SD)
- `invoice-schema/package.json:25-26` and `THIRD_PARTY.md:124` (noble 2.4.0)
- `invoice-schema/src/receipts.ts:17-35,124,134` (domain, payload, `lowS`)
- `Pay.tsx:818-832`; `Scan.tsx:533,672-677`; `AppLean.tsx:6`; `AppShell.tsx:70,85`
- `reconciliationVault.idb.test.ts:79,95,116`; `session.backupFuzz.test.ts:24,43`
- `en.json:1040,1051,1802,2541,2572,2573`

Off by about 6 lines: RP:698-700 (R4-07 (5)).

Re-verified recorded results:

- `invoiceFields.test.ts`: 72/72 at `dff0ddc7`.
- M6 totals: 40,010 + 22,000 + 5,000 + 20,161 + 42,508 = 129,679; smoke total 16,141.
- C2 failure counts I6:23 (seed 20261209) and I6:3 (seed 9120621).
- The `m6/selftest` JSON files hold 282, 6 and 29 failures, as `SUMMARY.md` states.

## 4. Residual risks and remaining qualification

- **Shared verifiers.** The fuzz and stress oracles use the implementation's own `verifyReceipt`, `canonicalize` and
  `receiptDigest` (C1 `:24-28,139`; C2 `:110`; C3 `:106`; stress `engine.mjs:71`). A defect in those primitives would be
  shared by the oracle. C1's direct campaign and the unit tests in `receipts.test.ts` are the independent layer. The
  vault sealer and opener are independent re-implementations (WebCrypto in `lib/vaultfix.mjs`; node:crypto in the
  testutil and `stress/lib.mjs`).
- **IndexedDB not exercised by U2, C2, C3 or stress.** Every one of these uses an in-memory CAS store. Real IndexedDB
  abort semantics, `durability` and eviction are covered only by the e2e and #873 Chromium runs (M8); Firefox and
  WebKit remain unqualified.
- **The post-commit `guard()` in `change()`.** It can reject an activation whose write is already durable. This is
  observed deterministically, named in the U2 test and documented in ADR-0026, but it is not a ledger entry.
- **Fuzz and stress are not in CI.** They are manual, seed-reproducible campaigns. Only the dormancy test and the U2
  vitest file run in CI, and the dormancy dist check is skipped there.
- **Still open.** The S6 soak was running at review time (79 epochs, about 1,229 s, 0 violations). Its final numbers and
  the M7 summary are not yet written.
- **Owner-side status that is unverifiable here.** Lead commit `fd98023b0` (Pages exclusion) and the #886/#885
  ownership claims.

## 5. Verdict

**PASS WITH FINDINGS.**

The deliverables are substantially sound and honest about their limits. No test was found that mocks away the security
property it claims, and no fuzz or stress result counts a skip or a swallowed error as a pass:

- C2 genuinely fails on P12F-001 on main, deterministically by seed, and passes on #873.
- The C1 and C5 self-tests and the C3 lying-store self-test show sensitivity to safety bugs.
- The U2 tests pass on both main and #873.
- The matrix arithmetic and its evidence citations hold up.

No new security defect in product code came out of this review. Before these harnesses are used as qualification gates
(for example for #873):

- fix the liveness blind spots (R4-01, R4-02);
- close or document the dormancy-guard gaps and the permanent CI skip of the bundle check (R4-03);
- remove the fixed-sleep synchronization in the e2e concurrency test (R4-05);
- amend the ACTIVE_WORK claim and resolve its merge conflict with main (R4-06);
- refresh the stale statuses in the matrix and ledger (R4-07).

R4-04, R4-08 and R4-09 are nits.

## Refute pass

This is a refute-first skeptic pass, run on 2026-12-09. It is read-only except for this section. Probes ran in a scratch
mirror (`/tmp/claude-0/s/751228320348/scratchpad/r4refute`). The mirror holds `scripts/p12-final`, with C3 taken from
`b703d5d7`, a copied `packages/ux-vault/dist`, and the dormancy scanners at `b703d5d7`, `051e8767` and HEAD, each
extracted with `git show`. During the pass the branch head moved to `43167adf`, which includes the fix commits
`cf50e315` (R4-03) and `eaaa3fe6` (R4-06). Each verdict is for the cited ref, and the status at HEAD is given separately.
`origin/main` is `be9367ba`, the same as remote main (checked through the REST API).

| ID | Reported | Verdict | Adjusted sev | Refute attempt and evidence | Status at HEAD `43167adf` |
|---|---|---|---|---|---|
| R4-01 | low | CONFIRMED | low | **Re-run.** I patched the scratch dist so that `archiveReceipt` always fails with `onlyAValidSignedReceiptCanBeArchived`. C3 from `b703d5d7` with `--seed 20261209 --runs 200` gave exit 0 and 0 failures. There was no `ok:archive` counter and there were 499 `fail:archive`. **Cause.** On failure, `:99-101` accept `unchanged`, or `applied` only when `uncertainOk`, and never consult `expectOk`. `:107` then resets the model to the observed store. The only C3 self-test (`m6/selftest/c3-mutant-lying-cas-store.json`) is a drop-write safety mutant. **Suggested fix.** I checked it for false positives: on the real dist (300 sequences, instrumented), expected-success operations failed only under `throw-after` (archive 71, remove 26, activate 1). None failed under `none`, `conflict`, `lost-ack-false`, `lost-ack-then-conflict` or `external`, so the proposed liveness check would not misfire. **Impact.** No product impact: ux-vault unit tests cover a successful archive. The gap is in C3's value as a qualification gate | Unchanged. `scripts/p12-final/fuzz/` has no edits since `b703d5d7` |
| R4-03 | low | CONFIRMED at the cited ref | low | **Probe.** `scanSources` ran against 7 evasions and 1 control. At `b703d5d7` and `051e8767` the scanner missed all 7: an `examples/` import, `integrations/`, `tools/`, a backtick `import()`, `new Worker(new URL('../../../../packages/selective-disclosure/..', import.meta.url))`, `import.meta.glob`, and the cross-checkout path `../../../.p12f-wt/831/packages/...`. It flagged the control. **Reachable.** `node_modules/@ghostpay/selective-disclosure` links to `packages/selective-disclosure`, which is on main (tree `713a339b`), so an `examples/` import would resolve. The uses at `workerFactory.ts:5` and `i18n/catalog.ts:26` are confirmed. **(c) holds.** rest-0 runs `scripts/tests/*.test.mjs` (`ci.yml:193`) after `setup-node-libs`, which runs `build:libs` only. `apps/web/scripts/scan-bundle.mjs` has no selective-disclosure rule | **Partly fixed by `cf50e315`.** All 6 non-harness probes are now flagged. The harness path is missed by design through the file-level `QA_EXEMPT_FILES`, and `node --test` passes 5/5. **(c) is still open.** The new file header says `apps/web/e2e/p12f-dormancy-bundle.spec.ts` "repeats the bundle check in the e2e job", but no such file exists, tracked or untracked. The header is inaccurate, and the dist check still never runs in CI |
| R4-05 | low | CONFIRMED for the vacuous poll; flake REFUTED (speculative) | nit | **Poll.** The poll at `:140` is a tautology. `ledgerOf` is `page.locator('.reconciliation-ledger')`, and `activateButton` matches its single exact-name button, so the sum is at most 2 on the first poll. **Flake.** The flake path is not supported. The stored read (`:147-149`) comes after the 1.5 s sleep **plus** `openUnlocked(check)` (goto, `importSeller` and `unlockLedger`, taking seconds; the test takes 34-37 s for 8 such loads). An activation is one AES-GCM re-seal and one IndexedDB CAS. Only the alert snapshot (`:142-145`) depends on the 1.5 s, and only on the one-loser branch: a failure would need the *losing* activation to take more than 1.5 s. That branch has never been observed. In M8, all 4 runs had no alerts and both imports landed. **No CI run.** The last CI run on the branch (`0e99ec84d`, 02:09 UTC, e2e lean and full green) predates the spec | Unchanged. No edits to `apps/web/` since `b703d5d7` |
| R4-06 | low (process) | CONFIRMED | low (process) | **Unamended claim.** At `b703d5d7`, `ACTIVE_WORK.md:5` defers code claims until the entry is amended, and no amendment exists. Against `ed1f19d1` the branch adds **25** non-doc files, not 26: `scripts/tests/p12-dormancy.test.mjs`, 2 ux-vault `src` test files, 20 files under `scripts/p12-final/` and 2 `apps/web/e2e` files. **Conflict.** `git merge-tree --write-tree origin/main b703d5d7` reports a CONFLICT in `docs/ai/ACTIVE_WORK.md`, because main prepends the REC-P1-03 entry at the top. **Consequence.** The REST API reports PR #903 as `mergeable=false`, and there has been no CI run on the branch since 02:09 UTC. The dormancy-test, U2 and e2e changes have therefore not run in CI | **Claim fixed by `eaaa3fe6`.** All 25 files are named, with `scripts/p12-final/**` as a glob. **Conflict persists.** `merge-tree` against HEAD still reports a CONFLICT |

**Outcome.** All four findings survive at the cited refs.

R4-05 drops to nit. Its vacuous poll is real, but the flake mechanism is unsupported, because the stored-state read waits
several seconds longer than the 1.5 s sleep.

Still open at HEAD:
- R4-01 (C3 liveness);
- R4-03 (c), the permanent CI skip of the dist check, now with an inaccurate header that names a non-existent e2e spec;
- R4-05;
- the merge conflict in R4-06, which also blocks every CI run on #903.
