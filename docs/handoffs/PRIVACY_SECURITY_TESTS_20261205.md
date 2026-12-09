# FHE and privacy infrastructure regression handoff — 2026-12-05 Pacific

## Candidate and scope

Review branch: `test/privacy-acceptance-fhe-20261205`.

Source candidate: `fix/p13-fhe-continuation-20261204`. Exact source base: `1d01937738e638bb03a2d14b027179311179ea5c` (existing #857 candidate). Main reference remains `7567d0f32f1d8f1a7fe9fe65ae7366fb27539e83`. This handoff records local execution evidence for the isolated review branch; it does not establish a merge, deployment or feature activation.

The earlier SDK and privacy tests did not cover several asynchronous ownership, resource-lifetime and authorization boundaries. New bounded, seeded suites reproduce those failures and verify the corresponding narrow repairs. All test keys, requests and providers are local or synthetic unless an actual local contract/artifact test is explicitly identified.

## Changes

The FHE SDK now owns supplied public-key/CRS byte arrays and captures the validated runtime and scalar configuration before lazy loading. Revoked startup is fenced before and after loading. `GuardedZamaPort` retains a resolved inner session before its post-await checkpoint, allowing deadline rejection to close that resource instead of leaving it live beside a later session.

Four new FHE files add 32 cases: 16 SDK acceptance regressions, four pin-isolation seeds covering 256 sessions, four authority-lifecycle seeds covering 36 rounds each, and eight encrypted-recovery cases covering shuffled backup generations and scope/authentication failures.

Additional files cover amount shaping, delayed hops, metadata hardening, sponsor concurrency, generic external-pool recovery, Privacy Pools recovery, Railgun accounting, scanner/indexer/light-wrapper behavior and two-server PIR. These 46 new cases exercise bounded schedules and independent accounting/Merkle/subset oracles. Concrete repairs recheck sponsor quote capacity and consumption after awaits; align Railgun quoted fees with execution; compare every same-height scanner head; and bind PIR operator origins and callbacks before manifest waits. The single Railgun expected-fee assertion is updated to the actual integer calculation.

`scripts/privacy-test-lanes.mjs` and its registry expose 31 separate functional/stress lanes across the candidates. The runner builds prerequisites, binds source/build inputs and its own code, checks real assertion results, and rejects missing, skipped required, failed, empty or inconsistent reports. Explicit sub-selection reports excluded cases separately. All19 runner validation cases pass and are separate from product tests; a reproduced stale-summary failure is now covered. The five completion commands report blocked or unverified prerequisites and do not turn a local pass into feature or security certification.

## Observed verification

| Scope | Result |
| --- | --- |
| Confidential amounts full package | **612/612 Vitest + 22/22 Node**, zero skips; build, typecheck and lint passed |
| Local TFHE WASM qualification | **3 actual encrypt/prove/verify/decrypt runs**; wrong user, contract, chain, key, tampered and truncated inputs rejected; locally generated key and CRS configuration |
| Scanner / PIR full packages | **169/169 / 68/68**, zero skips; builds, typechecks and lint passed |
| Amount shaping / hops / metadata | **102/102 / 61/61 / 128/128** |
| Sponsor / generic external pool / Privacy Pools / Railgun earlier full runs | **144 + 4 skipped / 96 + 1 skipped / 76 + 4 skipped / 23 + 1 skipped** |
| Subsequent prerequisite-enabled native selections | **18/18**, zero skips; includes all 10 checks skipped above, plus eight already-passing checks |

The selected native runs cover local PH-2/PH-3/PH-4 sponsorship, reader code hashes, pinned Privacy Pools proof artifacts and real local contracts, and Railgun real-contract shield entry. They do not constitute fresh full-package reruns. Privacy Pools relayer/ASP interfaces remain test stand-ins. Railgun entry uses supplied test-wallet calldata; actual unshield/PPOI/broadcaster qualification is absent.

Evidence: `fhe-final-full.log`, `fhe-final-checks.log`, `fhe-test-evidence/tfhe/tfhe-local.json`, `audit-ci/{scan,pir}-vitest.json`, the named package full logs, and `audit-native/summary.json`. Red-to-green logs are retained for the reproduced defects. The FHE full run includes the latest resource-cleanup repair.

## Reproduction

Use the lockfile-pinned workspace dependencies and Node 24.22.3 / npm 11.19.1 used by this run. From this candidate:

```bash
npm run test -w @ghostpay/confidential-amounts
npm run typecheck -w @ghostpay/confidential-amounts
npm run lint -w @ghostpay/confidential-amounts
npm run build -w @ghostpay/confidential-amounts
node scripts/privacy-test-lanes.mjs list
node scripts/privacy-test-lanes.mjs p13-fhe --stress --repo . --out /tmp/ghostpay-p13-evidence
node scripts/privacy-completion/p13.mjs . /tmp/ghostpay-p13-completion
```

The completion command currently exits nonzero by design because configured prerequisites and required journeys are incomplete. For other infrastructure lanes, select their registered names; required native/artifact cases need the repository's pinned fixture preparation and Foundry 1.8.5 / solc 0.8.28. Do not interpret an environment-dependent skipped native test as passing integration.

## Remaining completion work

The P13 completion report is **blocked**: approved testnet router/token/code-hash configuration and FHE public-key/CRS pins are absent, the capability remains unqualified, and no production application consumer is present. Approved runtime authentication, complete wrap/pay/decrypt/reconcile/unwrap recovery, randomized fee and locked liability requirements, mandatory encrypted backup/reimport and independent recovery still need integrated acceptance evidence.

PIR stress validates local math and captured links, not non-collusion of operational services. The EVM light source is a header-verification wrapper, not a complete consensus light client. No live provider, deployed payment or production privacy guarantee was established. Native browser download failed in this environment, so this task supplies no fresh native-browser qualification. Preserve existing dormancy, testnet gates, recovery read paths and all stopped-product exclusions.

## Machine-readable verification

`docs/handoffs/privacy-security-20261205/verification.json` records this candidate's result counts and SHA-256 identifiers for the retained evidence files. The downloadable task report contains the source/commit mapping and execution limits. Counts from subset runs must not be added to full-suite counts.
