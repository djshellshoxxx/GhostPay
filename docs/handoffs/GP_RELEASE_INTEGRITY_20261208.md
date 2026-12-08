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
| M2 | Implement `verify-release-core.mjs`, `verify-release.mjs`, harden existing scripts & CI tests (150/150 passing) | PASSED | `c9cbe052` | `docs/handoffs/gp-release-integrity-20261208/m2-green-baseline.json` |
| M3 | 150,000-case deterministic seeded fuzz campaign (seed `20261208`; fixed colon/ADS fuzz #398 finding) | PASSED | `0eb91da5` | `docs/handoffs/gp-release-integrity-20261208/m3-fuzz-evidence.json` |
| M4 | 1,000-op, concurrency 1/2/4/8, fault-injection & 300.2s soak (34,586 ops, 0 errors, 0 leaks; supports `--soak-seconds 3600`) | PASSED | `a10575f1` | `docs/handoffs/gp-release-integrity-20261208/m4-stress-evidence.json` |
| M5 | Reproducible build verification (`VERSION=repro` & `v0.1.0-qual.1`), E2E real-bundle strict qualification (+ `validateSbom` fix), docs sync, QA matrix & independent review (7/7 defects fixed; 160/160 tests + 150k fuzz + gates green) | PASSED | `ed453ad5` + head | `docs/handoffs/gp-release-integrity-20261208/m5-qa-repro-evidence.json` |

## Remaining Work

1. Coordinator integration into `main` once `automation/ghostpay-integration-lock` (currently held at generation 81) is released; verify PR #889 CI checks pass against final head commit and keep Windows/macOS marked compatibility-tested on Linux until native CI/hardware runs execute them.
