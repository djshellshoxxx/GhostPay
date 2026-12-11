# GhostPay Pages timer implementation plan

> **For agentic workers:** Use superpowers:executing-plans or subagent-driven-development. Keep publishing authorization separate from implementation.

**Goal:** Run Pages deployment preparation at 00:17 and 12:17 UTC and publish only an eligible demo.

**Architecture:** Extend the existing Pages workflow, not a second publisher. A read-only preflight identifies the exact current candidate and checks authorization, push CI, source mode and live metadata. Existing gates verify and publish an immutable archive; a stale SHA skips deployment.

**Tech stack:** GitHub Actions, dependency-free Node.js guard, existing lean Pages/Anvil verification.

**Spec:** GP-PAGES-AUTO-DEPLOY and `docs/pages/README.md`. ADR-0029 remains proposed.

## Verification

- [x] Inspect exact main, current Pages workflow and public build metadata.
- [x] Write regressions for hold, wrong ref, failing/missing CI, wrong origin, duplicate SHA, possible rollback and non-demo artifact.
- [x] Wire the schedule and preserve manual validation, archive integrity, environment and smoke.
- [ ] Run static validation, focused tests and the lean local build.
- [ ] Publish the candidate branch for hosted PR validation and independent review.
- [ ] Integrate when current exact required checks and review permit. Do not accept the ADR or publish the demo as part of this change.
