# GP-P12-FINAL M9 qualification record

Date 2026-12-09. Branch `nodata/charming-heisenberg-piguje`, PR #903 (draft). Worker: Claude Code cloud session (lead of this mission;
subagent workflows). AI-assisted work and review; not a professional audit. Testnets only; nothing deployed or activated.

## Merge procedure (approved path, no bypass)
- No integration lease is taken. The owner merges. The consolidation lead sequences merges and asked for the exact head SHA plus a
  green CI run URL.
- Required: exact-head CI green on the final head after merging current `origin/main`; no skipped or disabled tests; coverage thresholds
  unchanged; branch protection, required reviews and owner approval are not bypassed.

## What this PR changes
Only new, confirmed-unowned files (claim in `docs/ai/ACTIVE_WORK.md`, amended for R4-06), plus evidence under
`docs/agent-results/p12-final/**`:
- `scripts/tests/p12-dormancy.test.mjs`: dormancy guard for `@ghostpay/selective-disclosure` (runs in CI `node --test scripts/tests/*.test.mjs`).
- `packages/ux-vault/src/reconciliation-import.p12f.test.ts` and `reconciliation.p12f.testutil.ts`: vault import invariants (vitest, CI).
- `apps/web/e2e/p12f-receipt-lifecycle.spec.ts`, `apps/web/e2e/fixtures/p12f-lifecycle.ts`, `apps/web/e2e/p12f-dormancy-bundle.spec.ts`:
  Chromium e2e (CI e2e job).
- `scripts/p12-final/**`: manual seeded fuzz, stress/soak and browser harnesses (not part of CI; evidence in `m6/`, `m7/`, `m8/`).
No product source, dependency, contract, workflow, configuration, coverage threshold, privacy promise or activation is changed.

## Local checks (pre-merge, 2026-12-09)
| Check | Result |
|---|---|
| `npm test -w packages/ux-vault` (coverage thresholds enforced) | 19 files, 445 tests pass; coverage 96.86 stmt / 93.68 branch / 99.53 func / 98.66 lines |
| `npx vitest run src/reconciliation-import.p12f.test.ts` on main tree and on #873 `080d22b3` | 41/41 each |
| `node --test scripts/tests/p12-dormancy.test.mjs` | 5/5 (branch); 4 pass + 1 skip (no web dist) on #831 `dff0ddc7`, `cc285b2f` and #873 |
| Script tests (`scripts/{testnet,regtest,tests,agent}/*.test.mjs`) | 298 pass, 1 skip, 1 fail: `verify-sources` needs Foundry `cast`, not installed in this container (environmental; `scripts/testnet` untouched by this branch; CI installs Foundry) |
| `node scripts/agent/package-map.mjs --check`, `bash scripts/check-actions-pinned.sh`, `bash scripts/scan-secrets.sh` | pass |
| ESLint / `tsc --noEmit` on the new `.ts` files | clean |

## Milestone status
| Milestone | Status | Evidence |
|---|---|---|
| M0 reconciliation | done | `M0_COMPLETION_MATRIX.md` (M5 status block), `FINDINGS_LEDGER.md` |
| M1-M4 | done for unowned paths (tests and guard); owned-path defects routed | `m3/`, `m4/`, ledger routing log |
| M5 independent review | done: R1-R4 with refute passes; own-test findings fixed; repeat review after material security fixes is owner-side (#831 `cc285b2f` verified) | `m5/` |
| M6 fuzz | done: 129,557 + 16,117 cases after oracle hardening; only failure class P12F-001 | `m6/SUMMARY.md` |
| M7 stress/soak | done: 25.0-minute soak, 0 violations; runner fixed to fail on violations | `m7/SUMMARY.md` |
| M8 browser QA | Chromium only; Firefox, WebKit, Tor Browser and real devices UNQUALIFIED | `m8/SUMMARY.md` |
| M9 qualification | local qualification done on the merged tree; exact-head CI recorded in the PR body | this file |

## Post-merge local checks (after merging `origin/main` `be9367ba2`, merge commit `5d855eb85`)
`docs/ai/ACTIVE_WORK.md` conflict resolved as a union (both entries kept; no main line removed). Commands run on the merged tree:
| Check | Result |
|---|---|
| `node scripts/agent/affected.mjs --run --checks typecheck,lint,test` (affected: apps/web, packages/cli, packages/ux-vault; 25 libraries built first) | typecheck and lint clean; apps/web 362 files / 4,883 tests pass, 49 skipped (pre-existing skips, none added here), coverage 93.97/90.59/95.71/97.61; packages/cli 40 files / 995 pass; ux-vault 19 files / 445 pass, coverage 96.86/93.68/99.53/98.66 |
| Script tests (same set) | 300 tests: 298 pass, 1 skip, 1 fail: the same environmental `verify-sources` failure (`cast: command not found`; Foundry absent here, installed in CI) |
| `node --test scripts/tests/p12-dormancy.test.mjs` | 5/5, 0 skipped |
| Playwright desktop, lead independent rerun: `p12f-receipt-lifecycle` (lean) and `p12f-dormancy-bundle` (lean) | 10/10 and 1/1 |
| `bash scripts/scan-secrets.sh` | pass |

## Re-merge after #831 landed (main `b40f2eca4`)
#831 merged, so `packages/selective-disclosure` is on main. Main merged again; the `ACTIVE_WORK.md` union kept every main line. Re-run on the
merged tree: `node --test scripts/tests/p12-dormancy.test.mjs` 5/5 (0 skip, with a freshly built dist); `p12f-dormancy-bundle` spec
lean 1/1 and full 1/1 (each rebuilds the app); `grep -rl ghostpay.sd. apps/web/dist` finds 0 files. This branch's diff against main is unchanged.

## Milestone status update
M9: local qualification done on the merged tree. Exact-head CI and the merge belong to the coordinator and the owner.

## Final head and CI
Not recorded in-tree: committing them would change the head they describe. The exact final head SHA and its green CI run URL are recorded
in the PR #903 body and in the message to the consolidation lead. The owner merges; no lease is taken; nothing is bypassed.
