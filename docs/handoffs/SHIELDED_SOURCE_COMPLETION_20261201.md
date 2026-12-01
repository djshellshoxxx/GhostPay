# Shielded source completion and integration handoff

Date: 2026-12-01, America/Vancouver. Scope: finish the most recently worked-on shielded browser prover and note-recovery SDK, preserving the November 25 owner directive.

## Source identities and disposition

| Item | Exact identity |
| --- | --- |
| Main baseline | `0934ea094cb1db90293b74d2d1e9d9324e09a883` |
| Qualified experimental carrier, PR #805 | `9fa8fbbe89b0108a2d26092ac24450e70c75bef9` |
| Prepared source-only parent | `a929bb52d1bed08fb8d09c3968713c57d3c9bb48` |
| Prepared source tree | `67986b880ff82f3d9664a988363ace21d71ebfdd` |
| Consolidated review branch | `finish/shielded-source-review-20261201` |
| Coordination handoff used | [#801 cycle 49](https://github.com/djshellshoxxx/GhostPay/issues/801#issuecomment-7307989101) |

The prepared source parent has 28 changed paths against main. A fresh native Git tree comparison verified that every selected blob and mode exactly matches the qualified carrier, every other entry matches main, and no main entry is deleted. All eleven carrier-only differences are excluded, including the disposable workflow, circuit qualification command/runners and prior registry composition. The final review branch adds this handoff and its own additive ACTIVE_WORK claim and corrects the prover README/deviations; it does not change the reviewed runtime or tests. Original donor branches remain intact.

## Completed implementation represented by the candidate

- Dedicated browser proof workers, cancellation/deadlines, sanitized failures, strict reply/public-signal checks, copied acceptance criteria and terminal cleanup.
- Same-origin HTTPS/loopback artifact loading with no credentials, referrers or redirects, exact-byte hash checks and the pinned prover's single-thread browser mode.
- Browser-compatible encrypted note/seed archives, canonical bounded record validation, backup KDF-cost parity and temporary seed/key cleanup on failure paths. Existing v1 format is preserved and independently generated legacy vectors remain covered.
- Recovery under one seed scope, withdrawal seed/chain/pool continuity, stale ragequit rejection, atomic synchronization-batch validation, event snapshots, reorg checkpoint protection, concurrent-request rejection and chain/root binding.
- Isolated browser regressions for worker transport and encrypted recovery in a fresh browser context. These fixtures do not activate a released application route.

## Independent review

Two independent workers reviewed the exact prepared source parent against main. The prover reviewer inspected transport/lifecycle races, request/result validation, artifacts, browser fixture isolation and package exports. The SDK reviewer inspected withdrawal authorization, seed continuity, encrypted archive compatibility/validation, synchronization/reorg/root handling and the changed regression tests. Neither found an actionable blocking source defect. The prover reviewer identified stale qualification wording in README/deviations; this branch corrects it with exact-carrier evidence while preserving activation gates.

A third independent worker reviewed the carrier's real-proof/local-chain harness and found no actionable blocking defect. It checked real verifier use and negative controls, exact artifact/source linkage, signed transaction envelope/sender checks, actual receipts/balances/nullifiers and fresh-context recovery. The browser signs locally; the harness forwards those raw signed transactions to its own loopback node. This is not qualification of browser-extension wallets or direct browser-to-RPC transport.

This is independent AI source review, not an external cryptographic audit or a submitted GitHub approval. Existing caller responsibilities remain: select a never-used change index, check the root before proving, keep witness material local and provide a correct RPC adapter. These changes do not authenticate a dishonest RPC or establish anonymity.

## Fresh local verification

Environment: Node 24.22.3, npm 11.19.1. Locked installation completed with `npm ci --ignore-scripts --no-audit --no-fund` (722 packages); no additional Python dependencies were required.

| Command/check | Observed result |
| --- | --- |
| Native Git source/carrier/main comparison | 28 selected paths byte/mode-identical; 11 carrier-only differences excluded; no deletions |
| `npm test -w @ghostpay/pool-prover` | 155/155 passed; coverage gates unchanged and passed (99.4% statements, 96.62% branches, 100% functions/lines) |
| `npm test -w @ghostpay/pool-sdk` | 127/127 passed; coverage gates unchanged and passed (99.19% statements, 97.13% branches, 99.16% functions, 100% lines) |
| `npm run typecheck -w @ghostpay/pool-prover -w @ghostpay/pool-sdk` | Passed |
| Prover lint and final SDK lint | Passed |
| ESLint for the two browser specifications and their fixture entry points | Passed |
| `npm run build:libs` | Passed across all repository libraries |
| Staged `npm run ci:scan-secrets` and `git diff --cached --check` | Passed |

The initial SDK lint was started before the secret-box declaration build finished and reported unresolved dependency types. Rerunning it after those declarations existed passed, with no source change or rule suppression. Source-candidate hosted CI and emitted lean-site verification must be read from the final review PR; prior carrier CI is not a substitute. No native browser test execution is claimed by this local record.

## Existing real-proof and browser evidence

The [#805 qualification run 46614449286](https://github.com/djshellshoxxx/GhostPay/actions/runs/46614449286) at the exact carrier above records:

- Each Chromium, Firefox and WebKit matrix job passed the 82-case Node circuit suite and separately ran the real-browser commitment/withdrawal proof harness, including independent verification and negative controls, cancellation/worker closure, fresh-context encrypted recovery and the SDK journey.
- Each engine: actual browser signing of approval, deposit and withdrawal transactions against existing local Anvil contracts, with independent envelope/proof checks, receipts, balances, spent-nullifier checks and fresh-context encrypted recovery.
- Chromium: the existing six-case Node local-chain harness passed with zero skips; it deliberately runs once.

The corresponding [core CI run 46614449550](https://github.com/djshellshoxxx/GhostPay/actions/runs/46614449550) had 27/27 successful jobs, and the native SDK log had 127/127 tests. These logs were independently inspected; the expensive unchanged proof runs were not repeated. The carrier's full workflow status was 39 successful checks plus three expected release/deployment skips. These are local-only synthetic results, not physical-device, production ceremony, distribution or application-activation acceptance.

## Remaining gates and lock

At intake, `automation/ghostpay-integration-lock` was `489f8d50b8382433381b981d00ad9b170197d7e2`, generation 79, held by `claude-cloud-lead-ghostpay-6a` for #760. Its recorded expiry was November 28; expiry is not stop evidence. Main's [integration protocol](../engineering/ESSENTIAL_FEATURE_MATRIX.md#integration-lock) requires legitimate disposition before acquiring an expired held lease. No lock or main mutation is authorized by this handoff. Refresh it rather than assuming this snapshot is current.

Before integration, require final-head hosted package tests, coverage, repository lint/typecheck/build, browser and lean/Pages containment gates, plus legitimate lock ownership. Keep the review PR draft while these gates remain incomplete. After any base/head change, compare the exact source again and qualify the resulting candidate.

Before application activation, separately resolve production artifact/ceremony and distribution-license decisions, supported-device time/memory measurements and an approved application-integration milestone. The present source remains experimental and absent from the released UI. Preserve all ten stopped products and all existing payment, recovery, privacy and release gates. Do not deploy contracts, add services/chains, use live funds or treat local-chain results as production approval.

## Next worker prompt

Refresh main, this review branch/PR, #805, #801 and the integration lock. Reuse the consolidated source review branch; do not create another composition or replay donor branches. The runtime and test blobs match qualified carrier `9fa8fbbe89b0108a2d26092ac24450e70c75bef9`; two independent source reviews and 282 fresh package tests passed. Inspect final-head hosted checks and emitted lean-site evidence, fix only demonstrated failures, and retain the disposable qualification workflow on its original carrier. Integrate only after legitimate lock disposition and fresh required gates, then verify resulting main. If the lock remains held, preserve the qualified candidate and report its exact holder/evidence; do not steal the lease, activate shielded UI or broaden scope.
