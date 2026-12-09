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
| M9 qualification | pending exact-head CI after merging main | this file |

## Final head and CI
Pending: filled in after the main merge and CI run.
