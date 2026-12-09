# P12 selective-disclosure regression handoff — 2026-12-05 Pacific

## Candidate and problem

Review branch: `test/privacy-acceptance-p12-20261205`.

Source candidate: `future/p12-selective-disclosure-isolated`. Exact source base: `9cf9b3d2eecb54f983c22a8d7dd533f03d9daaa3` (existing #831 candidate). Main reference: `7567d0f32f1d8f1a7fe9fe65ae7366fb27539e83`. This candidate has an additive test file and scope record; no production implementation edit, merge, deployment or activation is established by this evidence.

The existing unit coverage needed public-API composition checks spanning challenge reuse, independent signatures, evidence arrival, issuance/export reservations and session context. The new tests use actual local signatures, commitments and DLEQ operations with synthetic identities and read-only evidence interfaces.

## Changes

`packages/selective-disclosure/src/publicApi.security-acceptance.test.ts` adds **11 cases**:

- Three real statement types share a session without sharing claims or replay slots.
- Independently signed disclosure sets can consume a challenge only once; a genuinely fresh challenge remains usable.
- Openings from different issuances cannot be substituted.
- Missing, nonfinal or mismatching evidence does not consume an otherwise valid challenge.
- Context and replay-store identity remain bound while asynchronous evidence is pending.
- Lost issuance/export acknowledgements preserve reservations rather than restoring unsafe authority.
- Verifier refusal does not erase already-created disclosure history.
- Synthetic key relationships validate why payment-key export and receipt issuance must remain mutually guarded.
- Bounded repeated schedules cover 24 sets of four to 12 signed presentations and 12 sets of six real DLEQ receipts with reordered evidence.

No production source fix was required by these additional checks.

## Observed verification

The full selective-disclosure package passed **342/342 tests across 13 files**, with zero pending, todo, skipped or failed cases. Build, typecheck and lint passed. Coverage was 97.07% statements, 96.71% branches, 99.23% functions and 98.82% lines, without weakened thresholds.

The saved stress lane passed **35/35** selected cases: the 11 new public-API cases plus 24 existing adversarial/fuzz cases. This is a selection from the full suite, not 35 additional unique tests. The lane's source/runner hashes bind the version used when it ran; later runner changes require their own validation.

Evidence: `audit-ci/p12-vitest.json`, `audit-ci/p12-full-tests.log`, and `lane-results/p12-disclosure-stress/{group-1.json,summary.json}`. The separate P12 completion report is `completion-results/p12/completion.json` and is **blocked**.

## Reproduction

Prepare the pinned workspace dependency closure, then run from this candidate:

```bash
npm run build -w @ghostpay/selective-disclosure
npm run test -w @ghostpay/selective-disclosure
npm run typecheck -w @ghostpay/selective-disclosure
npm run lint -w @ghostpay/selective-disclosure
TEST_RUNNER=/path/to/GhostPay-fhe-tests/scripts/privacy-test-lanes.mjs
node "$TEST_RUNNER" p12-disclosure --stress --repo . --out /tmp/ghostpay-p12-evidence
node /path/to/GhostPay-fhe-tests/scripts/privacy-completion/p12.mjs . /tmp/ghostpay-p12-completion
```

The completion command currently exits nonzero because missing application journeys and independent review are not accepted as passed evidence.

## Remaining completion blockers

The library is extensively tested locally, but the feature is not complete in the production application. The completion scan found no production selective-disclosure consumer outside future/test fixtures. Create/export/import/verify UI, a real read-only evidence adapter, durable atomic issuance/export reservations across reload and backup restore, and safe handling of historical exports remain unverified integration work.

The tests do not establish live-chain availability, cross-device persistence, browser-origin qualification or an independent cryptographic audit. Native browser installation failed in this environment, so no new native-browser acceptance is claimed. Preserve existing dormant-feature and recovery restrictions; do not expose P12 as a completed application feature solely because its package suite passes.

## Machine-readable verification

`docs/handoffs/privacy-security-20261205/p12-verification.json` records this candidate's result counts and SHA-256 identifiers for the retained evidence files. The downloadable task report contains the source/commit mapping and execution limits. Counts from subset runs must not be added to full-suite counts.
