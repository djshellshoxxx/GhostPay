# Privacy tests and completion checks

These commands keep three different claims separate: a local regression passed; a complete application journey ran; and the integrated protocol/configuration received independent review. A passing regression is evidence only for its tested behavior. It never sets `featureComplete` or `securityCertified`.

## Separate test lanes

Install the checked-in lockfile dependencies on the candidate being inspected. Use Node 24 and the repository's pinned native tools where required. The runner builds declared workspace dependencies before testing, including the extra relayer-guard dependency used by web compatibility tests.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node scripts/privacy-test-lanes.mjs list
node scripts/privacy-test-lanes.mjs p13-fhe --stress --out /absolute/path/results/fhe-stress
node scripts/privacy-test-lanes.mjs privacy-profiles-d05 --stress \
  --repo /absolute/path/to/f18-candidate --out /absolute/path/results/d05-stress
```

Without `--stress`, a lane runs its functional selection. Both selections are required evidence; stress does not replace functional, recovery, or application acceptance. File discovery uses Vitest's normal test inclusion rules. The registry includes existing regression suites as well as newly added cases; repeated cases across lanes are not unique additional tests.

| Lane | Required behavior covered by its selections | Candidate family |
| --- | --- | --- |
| `f18-app` | Preference restoration, fresh review, capability/evidence/action authority | F18 |
| `p13-fhe` | SDK configuration ownership, cancellation/deadlines, confidential record recovery | FHE |
| `zk-pool` | SDK, owned prover inputs, actual circuit and pairing verification | ZK |
| `combined-fhe-zk` | Refusal of unsupported FHE/pool joins; standalone positive controls | F18 |
| `p12-disclosure` | Public create/export/verify composition, scoped evidence and replay | P12 |
| `indexer` | Reordered indexer results, missing records and header discontinuities | FHE |
| `pipeline` | Chaining, capability revocation, effect ordering and recovery | F18 |
| `pir` | Real local two-server arithmetic, response integrity and stable operator binding | FHE |
| `evm-light-client` | Current light-wrapper evidence/header boundaries | FHE |
| `scan-source` | Selection, quorum agreement, bounds and cancellation | FHE |
| `external-pools` | Generic pool recovery, Privacy Pools and Railgun accounting | FHE |
| `payer-sponsorship` | Quote limits, concurrent execution, expiration and fees | FHE |
| `delayed-hops` | Multi-hop restart, journal state and execution ordering | FHE |
| `amount-shaping` | Conservation, paid subsets, recovery and scan composition | FHE |
| `metadata-hardening` | Domain separation, stored records, replay and routing | FHE |
| `menus` | Rendered controls, disclosures, keyboard focus, preview and cancel | F18 |
| `privacy-profiles-d05` | Strict configuration import, schema/migration and consent boundaries | F18 |
| `stealth-receiving` | Local ownership detection, fresh destinations and spend-key derivation | F18/core |
| `key-separation` | Viewing/spending/invoice roles, session changes and operation fencing | F18/core |
| `seller-vault` | Portable encrypted keystores and browser vault interfaces | F18/core |
| `payment-key-export` | Per-payment identity, expiry, reauthentication and recovery | F18/core |
| `backup-recovery` | Archive/master selection and independent offline recovery | F18/core |
| `signed-invoices` | Signatures, exact integers, fee/chain/asset/expiry and transport | F18/core |
| `private-sharing` | Bearer/passphrase boundaries, request files and encrypted transport | F18/core |
| `qr-import` | Multipart exchange, corruption/reset and camera component lifecycle | F18/core |
| `provider-consent` | RPC/wallet/relayer disclosure and permission boundaries | F18/core |
| `safe-signing` | Transaction review, authorization and submission | F18/core |
| `privacy-ui` | Masking, clipboard lifetime, retention and idle locking | F18/core |
| `address-linkability` | Address reuse and sweep disclosure/authority | F18/core |
| `payment-concurrency` | Cross-tab attempts, duplicate prevention and reconciliation | F18/core |
| `privacy-leakage` | Local privacy invariants, bundle rules and metadata retention | F18/core |

The candidate families have different source bases. Run a lane against its own candidate with `--repo`; do not copy a compiled `dist` directory from another candidate. The delivered core-crypto, ux-vault and independent recovery-reader production paths on the F18 candidate were compared with main at `7567d0f32f1d8f1a7fe9fe65ae7366fb27539e83` and were identical before the test additions. This does not imply that the entire F18 candidate equals main.

## What the runner verifies

The runner requires every configured file/filter to execute actual assertions. It rejects failures, missing files/reports, zero tests, skipped required cases, todo cases, inconsistent counts and changed source or compiled inputs. A lane with an explicit test-name pattern reports intentionally excluded assertions separately; a selected assertion still cannot be skipped. A previous summary is removed before prerequisite checks, so a failed new run cannot leave an old passing summary at that path.

`summary.json` records the candidate HEAD plus hashes of current tracked/untracked code, configuration and lockfile inputs, the actual runner and registry, and compiled dependencies. Built circuit WASM/zkey/R1CS files and relevant contract artifacts are included when present. Reports therefore distinguish uncommitted source from an unchanged HEAD. The process exits nonzero if a required group fails or inputs change. Keep the report and full group/build logs together.

Hashes establish which inputs were observed; they do not authenticate a dependency publisher or establish that a trusted ceremony occurred. Use the repository's pinned fixture preparation and native integration receipts for external artifacts. Never substitute a simulated provider's success for operational provider qualification.

The runner's own cases run with:

```sh
node --test scripts/tests/privacy-qualification.test.mjs
```

The existing CI tooling glob includes this file. New application/library test files use the existing package Vitest discovery rules and retain the existing coverage thresholds.

## Native prerequisites

The shielded circuit lane intentionally fails if required generated artifacts are absent. Build the repository's circuits with its pinned Circom version before executing it:

```sh
CIRCOM=/absolute/path/to/circom npm run build:circuits -w @ghostpay/pool-circuits
REQUIRE_CIRCUITS=1 npm run test -w @ghostpay/pool-circuits -- --maxWorkers=1
```

This build is explicitly an **insecure development ceremony**. Generating or verifying a proof with those keys does not make them safe for a deployed pool.

Existing local-chain tests require the pinned Foundry/Solc binaries and built contracts. Set `ANVIL_BIN`, `SOLC_BIN` and `REQUIRE_ANVIL=1`; the shielded relayer suite uses `REQUIRE_POOL_E2E=1`. External adapters use the existing `scripts/integration/prepare-external-fixtures.mjs` and its verified `.integration-fixtures/paths.json`. Follow the checked-in integration workflow for those environment variables. A missing prerequisite is a blocked check, not a passing skip.

The actual local TFHE qualification is separate from adapter doubles:

```sh
node packages/confidential-amounts/qualification/tfhe-local.mjs /absolute/path/results/tfhe --runs 3
```

That command uses generated local keys and the local CRS configuration. It does not qualify a live relayer, approved network keys, browser SDK transport or deployed settlement.

Native browser acceptance uses the existing Playwright and dormant F18 fixture commands. Rendered component tests do not substitute for those commands or physical-device camera acceptance. Record a browser setup/download failure as unverified.

## Completion prerequisites

Run each check separately against the appropriate candidate:

```sh
node scripts/privacy-completion/f18.mjs /absolute/path/f18 /absolute/path/results/complete-f18
node scripts/privacy-completion/p13.mjs /absolute/path/fhe /absolute/path/results/complete-p13
node scripts/privacy-completion/zk-pool.mjs /absolute/path/zk /absolute/path/results/complete-zk
node scripts/privacy-completion/fhe-zk.mjs /absolute/path/fhe /absolute/path/results/complete-combined
node scripts/privacy-completion/p12.mjs /absolute/path/p12 /absolute/path/results/complete-p12
```

These are conservative prerequisite inspections, not implemented end-to-end journey drivers. They report observable blockers and separately enumerate required journeys and independent review that remain unverified. Import presence and configured pin shapes are prerequisites only. The checker does not accept a self-declared `approved` boolean and currently always exits nonzero: it cannot certify absent journey or review evidence.

At the tested candidates, all five completion inspections are blocked:

* F18 has no production consumer outside future/test fixtures; the existing-note payer route is unsupported.
* P13 has no approved router/key/CRS configuration, an unavailable runtime capability and no production payment consumer.
* ZK retains an explicitly insecure development ceremony and missing production payment integration.
* Combined FHE/ZK lacks an implemented, demonstrated combined protocol; safe rejection of unsupported joins is containment evidence.
* P12 lacks the production disclosure consumer; durable issuance/export history and actual application evidence integration remain qualification work.

The held/disabled feature policies remain in force. Passing these local test lanes does not activate a feature, change supported chains, supply an audited setup, authorize a deployment, or establish sender/receiver anonymity.
