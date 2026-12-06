# ZK shielded-pool regression handoff — 2026-12-05 Pacific

## Candidate and problem

Review branch: `test/privacy-acceptance-zk-20261205`.

Source candidate: `finish/shielded-source-review-20261201`. Exact source base: `406192ba5cbc055a1ab3fabe4141318798d82322` (existing #816 candidate). Main reference: `7567d0f32f1d8f1a7fe9fe65ae7366fb27539e83`. These are local execution results for the isolated review candidate; no merge, deployment or activation is established.

The previous checks did not fully test the production public-signal boundary or ownership of a witness while asynchronous artifact loading was pending. A caller could alter the witness graph after validation. The repair captures owned plain witness data before the first artifact-loading await and gives malformed, uncloneable or shared-memory input a bounded error before loading begins.

## Changes

Three active new files add **83 cases**:

- `packages/pool-circuits/test/proof-boundary.security-acceptance.test.ts`: 76 cases using actual snarkjs verification and committed fixtures. They check each public signal, canonical field encoding, wire/calldata order, verification-key mismatch, SDK context/domain binding, stale proof reuse, component substitution and stable nullifiers.
- `packages/pool-circuits/test/prover-witness.security-acceptance.test.ts`: three real proof-generation cases covering an unchanged control and mutable public/nested witness inputs during artifact loading.
- `packages/pool-prover/src/prover-witness.security-acceptance.test.ts`: four malformed-input cases requiring rejection before artifact loading.

Production change: `packages/pool-prover/src/prover.ts` captures the complete witness graph using owned plain data and rejects unsupported shared/nonplain structures. Existing request, artifact and expected-signal rules remain in place.

A separate four-case fresh-proof stress draft is preserved **outside the active test tree** at `unverified-drafts/proof-stress.security-acceptance.test.ts`. It was not executed and is not included in passing or active-test counts. Its planned eight proofs and 128 public-input checks are not execution evidence. Two parallel testing subtasks were interrupted by an automated safety filter; preserved draft work must not be represented as verified.

## Observed verification

| Scope | Result |
| --- | --- |
| Pool SDK / pool relayer full suites | **234/234 / 52/52**, zero failures/skips; typecheck and lint passed |
| Prover full suite | **194/194**, zero failures/skips; build, typecheck and lint passed |
| Real witness regression | **3/3** with actual rebuilt WASM/zkey artifacts |
| Circuit package final full suite | **161/161 Vitest + 32/32 Node**, zero skips; typecheck and lint passed |
| Rebuilt local-chain payment integration | **6/6**, zero skips |
| Existing pool contract Forge suite | **86/86**: 77 unit, eight fuzz and one invariant test |
| Pool contract stress budgets | **80,000 fuzz trials; 256 invariant runs / 12,800 invariant calls** at the unchanged default budgets |

The final local-chain run was repeated after rebuilding the repaired prover. It covers partial withdrawal, change-note recovery, relayer replay/tampering refusal, shielded payment announcement and seller scan, ragequit, and absence of local seed material in relayer traffic.

The pinned circuit build completed with Circom 2.2.3. Committed generated fixtures, verification keys/verifiers, transcript and hash files remained byte-identical after rebuilding. Actual native contracts used Foundry 1.8.5 and solc 0.8.28. The Forge input receipt reports no source changes during the run.

Evidence: `zk-prover-final.json`, `zk-prover-final-checks.log`, `zk-witness-final.json`, `zk-circuits-final-full.log`, `zk-circuits-final-checks.log`, `zk-local-chain-final.json`, and `audit-native/{pool-contracts.json,contract-suites-summary.json}`.

## Reproduction

Prepare the pinned workspace dependency closure, Circom 2.2.3 and local artifacts using the repository scripts, then run from this candidate:

```bash
npm run build -w @ghostpay/pool-prover
npm run test -w @ghostpay/pool-prover
CIRCOM=/path/to/pinned/circom npm run build:circuits -w @ghostpay/pool-circuits
REQUIRE_CIRCUITS=1 npm run test -w @ghostpay/pool-circuits -- --maxWorkers=1
npm run build -w @ghostpay/relayer-guard
npm run build -w @ghostpay/pool-relayer
ANVIL_BIN=/path/to/pinned/anvil REQUIRE_POOL_E2E=1 npm exec -w @ghostpay/pool-relayer -- vitest run src/e2e.anvil.test.ts --maxWorkers=1
/path/to/pinned/forge test --root packages/pool-contracts
```

The shared runner resides on the FHE candidate; `zk-pool` can target this checkout with `--repo`. Required new witness tests fail if artifacts are missing; absence is not converted into a successful skip.

## Remaining completion blockers

The ZK completion report is **blocked**. The committed ceremony explicitly retains an insecure development setup with public toxic waste. Actual pairing checks and local settlement success do not qualify that setup for production. A reviewed ceremony and matching circuit/R1CS/zkey/vkey/verifier/deployment chain are still required.

Production browser application integration is absent. Reorg handling, stale-backup/change-index reservation, fresh-device recovery and the approved dependency-licensing requirements remain unverified integration journeys. Native browser download failed, so no new native-browser acceptance is claimed. No deployed funds were used or production pool enabled. Preserve recovery routes and current activation restrictions.

## Machine-readable verification

`docs/handoffs/privacy-security-20261205/verification.json` records this candidate's result counts and SHA-256 identifiers for the retained evidence files. The downloadable task report contains the source/commit mapping and execution limits. Counts from subset runs must not be added to full-suite counts.
