# F18, D05, pipeline and core privacy regression handoff — 2026-12-05 Pacific

## Candidate and scope

Review branch: `test/privacy-acceptance-core-f18-20261205`.

Source candidate: `feat/f18-dormant-app-integration`. Exact source base: `67fe483cbc8da779bfb0bb5f128d0d70ef6bf0dd` (existing #855 candidate). Main reference: `7567d0f32f1d8f1a7fe9fe65ae7366fb27539e83`. This handoff records local execution evidence; no merge, deployment or feature activation is established.

The added coverage checks that recovered preferences do not restore authorization, that a changed context invalidates review, and that asynchronous execution cannot retain revoked capability. It also extends delivered core receiving, encrypted recovery and invoice-to-QR composition testing. The relevant core crypto/vault/recovery production sources were compared with main and are identical; their new tests therefore exercise the same implementation as main.

## Changes

Eight new test files add **74 cases**:

| Area | New cases | Main workload |
| --- | ---: | --- |
| F18 profile authority | 13 | Encrypted recovery and stale action-grant invalidation |
| Rendered profile menu | 9 | 24 seeded keyboard preview/cancel cycles and disclosure/context resets |
| D05/configuration library | 14 | 2,048 proposals, 512 schema injections and 512 consent contexts |
| Pipeline capability/checkpoint authority | 7 | Live revocation plus 512 proposals and 256 lineage cases |
| Unsupported combined FHE/ZK containment | 10 | Standalone positive controls, three pool implementations and 256 capability supersets |
| Stealth receiving/key-role separation | 4 | 240 payments, 24 collisions, 192 wrong-role combinations and 64 independent key wipes |
| Vault/standalone recovery | 13 | Four fresh identity seeds, 120 unlocks and 21 authenticated inconsistent archives |
| Signed invoice/file/multipart QR composition | 4 | 64 exact intents, 96 encrypted-component substitutions and 32 payload substitutions |

`privacy-profiles/src/config.ts` now uses the existing shared strict JSON parser. Duplicate keys, escaped duplicate aliases, noncanonical version tokens and excessive structure cannot silently overwrite configuration. Canonical v1/v2 exports remain supported. The package adds the existing invoice-schema workspace dependency and its matching lockfile entry; the prototype-key test now expects the earlier parse rejection.

`privacy-pipeline/src/executor.ts` rechecks live capabilities before new work and after awaited quotation/preparation/confirmation/persistence, before a driver can sign or submit. Existing submitted work remains reconcilable and emergency inspection remains available. There is no silent conversion to a weaker payment mode.

The combined-mode suite proves that unsupported joins are refused. It does not implement a combined FHE/ZK payment protocol. The menu suite renders actual components in JS DOM; it is not native-browser or physical-camera qualification.

## Observed verification

| Scope | Result |
| --- | --- |
| Saved F18 stress lane | **14/14**, including 13 new cases and one existing case |
| Saved menu stress lane | **9/9** |
| Saved D05 stress lane | **14/14** |
| Saved pipeline stress lane | **17/17**, comprising seven authority cases and 10 combined-boundary cases |
| Core crypto full suite | **80/80**, zero skips; build, typecheck and lint passed |
| Vault final full suite | **417/417**, zero skips; build, typecheck and lint passed |
| Invoice/QR final composition | **4/4**, zero skips |
| Existing core contract Forge suite | **490/490**: 445 unit, 41 fuzz and four invariant tests |
| Core contract stress budgets | **410,000 fuzz trials; 1,024 invariant runs / 51,200 invariant calls** at unchanged defaults |

The vault suite initially hit two coverage timeouts. The final version partitions the unchanged 120 unlocks and 21 archive checks into independently bounded cases, preserving the 60-second per-test policy and all workloads. The standalone reader runs in a fresh process denied repository-package access; correct selected keys and omitted historical-payment recovery are checked against independent expected values.

Final saved full coverage runs passed **571/571 privacy-profile** tests and **793/793 pipeline** tests. The broad web run passed **5,036 cases**, with zero failures and one existing live-bitcoind regtest skip; the separate required noncoverage pass passed **3/3**. The six supporting libraries passed **1,593/1,593** cases. Web typecheck and full lint passed. Both full and lean production builds and bundle-origin/code scans passed. The pinned native browser download was denied with HTTP403, so current native-browser and physical-camera acceptance remain unverified.

Evidence: `lane-results/{f18-app,menus,privacy-profiles-d05,pipeline}-stress/summary.json`, `audit-ci/{core-crypto,ux-vault}-vitest.json`, `invoice-qr-final.json`, `web-final-typecheck.log`, and `audit-native/{core-contracts.json,contract-suites-summary.json}`.

## Reproduction

Install the pinned workspace dependencies and build their local dependency closure. The runner on the FHE candidate can build prerequisites and target this checkout:

```bash
TEST_RUNNER=/path/to/GhostPay-fhe-tests/scripts/privacy-test-lanes.mjs
node "$TEST_RUNNER" f18-app --stress --repo . --out /tmp/ghostpay-f18-evidence
node "$TEST_RUNNER" menus --stress --repo . --out /tmp/ghostpay-menu-evidence
node "$TEST_RUNNER" privacy-profiles-d05 --stress --repo . --out /tmp/ghostpay-d05-evidence
node "$TEST_RUNNER" pipeline --stress --repo . --out /tmp/ghostpay-pipeline-evidence
npm run test -w @ghostpay/core-crypto
npm run test -w @ghostpay/ux-vault
npm exec -w @ghostpay/web -- vitest run src/lib/paymentRequestTransport.security-stress.test.ts --maxWorkers=1
/path/to/pinned/forge test --root packages/contracts
```

## Remaining completion blockers

The F18 completion command is **blocked**: production privacy-profile consumption and the existing-note shielded payer route remain absent/unsupported. Real Standard/FHE/ZK application flows, review-bound execution and complete recovery still require integrated acceptance.

Combined FHE/ZK is also **blocked**. Rejecting unsupported composition is a containment result; the required combined payment relation, atomic settlement, replay boundaries and recovery are not implemented by these tests. Delivered core library successes do not establish independent-wallet/public-testnet recovery or physical-device camera acceptance. Preserve dormant products and experimental capabilities, testnet limits, recovery data compatibility and truthful privacy descriptions.

## Machine-readable verification

`docs/handoffs/privacy-security-20261205/verification.json` records this candidate's result counts and SHA-256 identifiers for the retained evidence files. The downloadable task report contains the source/commit mapping and execution limits. Counts from subset runs must not be added to full-suite counts.
