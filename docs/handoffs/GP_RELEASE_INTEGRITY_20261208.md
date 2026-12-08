# GP-RELEASE-INTEGRITY — Offline Release Verification and Supply-Chain Qualification Handoff

- **Mission:** GP-RELEASE-INTEGRITY (standalone; does not advance the numbered GP coordinator sequence or modify PR #380)
- **Base commit (`origin/main`):** `c421830afb2082118ca07a249b7d805ab302dc95`
- **Branch:** `feat/gp-release-integrity`
- **Integration lock status at start:** Held (`generation: 81`, `owner: codex-ghostpay-f483cf413900`). Not acquired; delivery via draft PR only.

## Milestone Scoreboard

| Milestone | Scope | Status | Commit | Evidence |
| --- | --- | --- | --- | --- |
| M0 | Refresh main/PRs, claim ownership in `docs/ai/ACTIVE_WORK.md`, open draft PR #889 | PASSED | `9ef64fae` | `docs/ai/ACTIVE_WORK.md` |
| M1 | Security audit failing reproductions (red baseline: 51/56 subtests reproduce defects) | PASSED | `51649966` | `docs/handoffs/gp-release-integrity-20261208/m1-red-baseline.json` |
| M2 | Implement `verify-release-core.mjs`, `verify-release.mjs`, harden existing scripts & CI tests (150/150 passing) | PASSED | `pending` | `docs/handoffs/gp-release-integrity-20261208/m2-green-baseline.json` |
| M3 | 150,000-case deterministic seeded fuzz campaign | IN_PROGRESS | - | `docs/handoffs/gp-release-integrity-20261208/m3-fuzz-evidence.json` |
| M4 | 1,000-op & multi-concurrency stress, fault-injection & bounded soak | PENDING | - | `docs/handoffs/gp-release-integrity-20261208/m4-stress-evidence.json` |
| M5 | Reproducible build verification, docs sync, QA matrix & independent review | PENDING | - | `docs/handoffs/gp-release-integrity-20261208/m5-qa-repro-evidence.json` |

## Remaining Work

1. Execute 150,000-case deterministic seeded fuzz campaign (`scripts/release/fuzz-release-integrity.mjs`).
2. Execute 1,000-op & multi-concurrency stress, fault-injection & bounded sustained soak (`scripts/release/stress-release-integrity.mjs`).
3. Run dual isolated `repro-check.sh --head` builds and end-to-end synthetic release qualification.
4. Refresh operator/developer docs, obtain independent read-only review, and verify CI checks.
