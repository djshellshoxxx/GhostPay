# Feature qualification toolkit checkpoint

Date: 2026-12-01. Branch `test/feature-qualification-tools-20261201`, base `39df53bdcf05a90c831564bce448cf932f84d611`; integration main remains `0934ea094cb1db90293b74d2d1e9d9324e09a883` at the latest remote check. No main/lease writes, runtime, contract, production manifest/lockfile or workflow changes.

## Delivered scope

- [Worker guide](../testing/feature-qualification/README.md), source-backed 21-entry authorized feature inventory, 12 excluded/scope-held entries, and additive discovery instructions in AGENTS.md/WORKFLOW.md.
- `tools/feature-qualification/run.mjs`: strict selectors/profiles/seeds, one bounded synthetic child at a time, source/tool/lockfile identity, cancellation/time/output/heap bounds, credential-stripped environment, egress guard, safe ignored report directory and honest pass/fail/blocked results. No command certifies completion.
- Three disjoint campaign directories for core, network/composition and settlement; seeded/shrinking properties, bounded mutations/stress and fault oracles against actual checkout source. Existing full suite references remain supplemental, not claimed as automatically executed.
- Tests for 19 feature surfaces; offline signer/private fee outputs are explicitly blocked until real approved implementations/adapters exist. Provider-specific Nym/I2P/computational-PIR/CT-2/CT-3/advanced-proof qualification is still missing, not covered by generic helper success.
- [Haiku handoffs and blocker](../testing/feature-qualification/HAIKU_WORKERS.md): actual CLI request returned provider HTTP 400 insufficient credits, with zero model work. Coordinator authored these tools; no parallel Haiku activity or independent Haiku review is claimed. User model-substitution question remains pending at this checkpoint.

## Executed evidence before content checkpoint

- Native runner/evidence/registry self-tests: **13/13 passed** on Node 26.13.1 and CI-aligned Node 22.23.5. Negative controls include missing/empty/skipped/bad reports, child failure/timeout/output overflow, cancellation, unknown/excluded selectors, resource bounds and inherited-credential suppression.
- Toolkit TypeScript check (`tsc -p tools/feature-qualification/tsconfig.json --noEmit`): exit 0. Typed ESLint over new campaigns/network guard: exit 0. JavaScript parse checks: 8 modules, exit 0. Existing repository secret scanner: exit 0; its normal exclusions still apply.
- Initial diagnostic all-feature smoke (`toolkit-smoke-20261201`, Node 26, dirty source): **18 feature test passes, 1 feature test failure, 2 blocked; 32 selected assertions, 1 failed**. Local report `.integration-fixtures/feature-qualification/run-M4iV6t/summary.json` is not committed. Later assertions/guard hardening require the final committed-source replay; do not extrapolate the initial count to changed source.
- Additional network-transport qualification (`network-qualification-1`) and credential-stripped smoke (`sanitized-environment-1`): exit 0. These do not establish real Tor/HPKE/browser behavior.

## Source failure reproduced by a strict new oracle

The composition campaign's `requires CP-5 before direct reconciliation even when entering through start` test reaches the injected `pay.submit` reconciliation driver without CP-5 being seen, even with CP-5 configured to be declined. It uses only synthetic in-memory drivers; no real external read occurred. This reproduces the earlier source-review candidate in `privacy-pipeline/src/executor.ts`; that package is a dormant PoC and no live app exploit or automatic severity rating is claimed. The acceptance assertion stays red; it is not skipped, inverted or marked expected-to-fail. Coordinate with the existing executor owner before repair, then run start/resume/advance/abort/error-path consent and recovery qualification.

## Limits and next work

No full owning package/application regression suite, browser/contract/circuit run, deployed target, external service, real key, cryptographic audit, protocol activation or feature-completion claim is made by this tooling checkpoint. Normal exact-head CI, independent review, source qualification and legitimate integration ownership remain required. No new CI workflow or cron task was installed.

After publication, current workers should read the guide/registry, run the selected smoke baseline, preserve strict existing failures, add missing feature-specific oracles and rerun qualification/stress alongside normal full checks. Future workers find the same instructions through AGENTS/WORKFLOW after legitimate integration; task messages link the unmerged branch meanwhile. Restore Haiku availability or resolve the pending model choice before claiming the requested parallel worker run.
