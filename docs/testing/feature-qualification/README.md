# Feature qualification tools for current and future workers

Status: local synthetic qualification toolkit, not an automatic feature-completion certificate. Scope: authorized unfinished/shared-core privacy, payment and recovery work plus dormant advanced privacy contracts. All owner exclusions and normal release/integration gates remain binding. Read [AGENTS.md](../../../AGENTS.md) and the [advanced privacy specs](../../specs/advanced-privacy/README.md) first.

## Start here

Use the current repository's CI Node version (Node 22) and lockfile dependencies. Setup uses `npm ci --ignore-scripts --no-audit --no-fund`; no new dependency or production script is introduced by this toolkit. Optional protocol/native build steps remain separate and are never silently downloaded/executed by the runner.

```powershell
node tools/feature-qualification/run.mjs --list
node tools/feature-qualification/run.mjs --feature invoice-exchange --profile smoke --seed review-1
node tools/feature-qualification/run.mjs --feature private-retrieval,network-transport --profile qualification --seed network-review-1
node tools/feature-qualification/run.mjs --feature all --profile stress --seed deep-review-1
node --test tools/feature-qualification/tests/runner.test.mjs tools/feature-qualification/tests/evidence.test.mjs tools/feature-qualification/tests/registry.test.mjs
node node_modules/typescript/bin/tsc -p tools/feature-qualification/tsconfig.json --noEmit
node node_modules/eslint/bin/eslint.js --config eslint.config.js tools/feature-qualification/campaigns tools/feature-qualification/lib/no-network.ts
```

`--feature` accepts a known ID or comma-separated IDs; `all` selects authorized entries only. Unknown/excluded selectors, duplicate options, malformed seeds and unsupported profiles refuse. There is no arbitrary command, URL, credential, chain or output-path argument. No live/deployed/third-party target is permitted. Campaigns use current checkout sources and in-memory injected ports, not a second worker's built `dist`.

The code and machine-readable inventory live in [tools/feature-qualification](../../../tools/feature-qualification/registry.mjs). The existing-suite references are supplemental checks to run through their owning package/app configuration; the new runner does **not** claim it executed those references automatically. Browser/contract/audit/recovery gates remain pending even when every new test passes.

## Profiles, replay and resource limits

| Profile | Fast-check runs per generative property | Repeated stress samples | Schedule iterations | Child wall-time cap | V8 heap cap |
| --- | ---: | ---: | ---: | ---: | ---: |
| smoke | 32 | 16 | 16 | 60 seconds | 768 MiB |
| qualification | 512 | 128 | 256 | 180 seconds | 768 MiB |
| stress | 4096 | 512 | 1024 | 300 seconds | 768 MiB |

Profiles are finite hardcoded choices. Properties vary input structures, integer boundaries and mutations; fast-check shrinks counterexamples. Test families also inject unavailable evidence, wrong domains, malformed frames, impossible schedules and authorization/retention lifecycle changes. Counts are **per applicable loop/property**, not a claim that every feature runs every count or every possible input. The cryptographic identity sample is deliberately capped at 32 per run. Malformed-KDF tests reject before expensive derivation; use existing canonical recovery suites for actual decryption/restore qualification.

One trusted Vitest child runs at a time with one thread worker and no file parallelism. Children receive operating-system essentials and explicit test budgets, not ambient API/wallet/RPC credentials, target settings or Node preload hooks; `.env` loading is disabled. Total coordinator wall time is capped at 15 minutes. Child stdout/stderr is counted with a 1 MiB cap and omitted from public summaries; JSON result input is capped at 16 MiB. V8 heap caps are not operating-system RSS limits. Cancellation/timeout ends the direct child; this is not a general descendant-process or hostile-code sandbox. Campaigns must not spawn arbitrary processes. Large proof/circuit/native experiments and real browser resource measurements need their own bounded, reviewed harnesses.

Replay uses the same feature selector, profile, seed, source commit/tree and tool/dependency hashes. The command records actual Node version, dirty state, tracked diff digest, lockfile and toolkit hashes, and blocks success if tracked runtime/tool source changes during the run. A dirty run is diagnostic; rerun at the committed head for qualification. Seeds feed test generation only; the deterministic random ports in these fixtures must never be reused for real keys, encryption or protocol operations. Fast-check's local raw report can include shrink paths for a more focused direct replay; never upload raw reports without review.

## Result meanings

- Exit **0**: selected automated assertions passed; `completionStatus` remains `unverified`.
- Exit **1**: a feature assertion/process failed, timed out, overflowed output or was cancelled. Keep the failing oracle strict and route the finding to its source owner.
- Exit **2**: configuration/infrastructure or missing/empty/skipped campaign blocks qualification. Missing implementation never becomes green.

Evidence is written to a fresh ignored `.integration-fixtures/feature-qualification/run-*/summary.json`. It includes per-feature outcomes, assertion counts, resource settings and pending acceptance gates; no child stdout or error payload is copied into the summary. Raw Vitest JSON stays local in that same directory and uses synthetic fixtures only. Reports never consume test-selected “complete” flags, waive external review or mutate feature trackers. The toolkit intentionally has no command to declare a feature complete.

Only selected feature assertions count. Filtering out other features is not equivalent to skipping selected acceptance. Empty matches, selected skip/todo and malformed reports block; process/report errors cannot become successful evidence. A passing digest/codec/mock test does not qualify contracts, cryptography, real SDK availability, privacy topology, backup completeness or an emitted browser artifact.

## Per-feature campaign and remaining essential checks

### Verify the tools before relying on their results

```powershell
node --test tools/feature-qualification/tests/*.test.mjs
node tools/feature-qualification/validate-tools.mjs
```

The second command runs four healthy controls, each followed by the same selected campaign against a deliberate faulty implementation: mutable QR output, zero router fee, falsely complete scan evidence and encrypted-zero payment confirmation. A Vite transform changes only the child process's in-memory source. The four mutation target files are hashed before and after. A detection requires a passing healthy control, proof the exact source mutation was applied, and an actual selected assertion failure; timeout, import failure, missing transform and an unhealthy baseline block the result. An undetected mutation fails validation. This samples four important oracles; it does not establish sensitivity for every feature or certify an entire test suite.

The proof uses Node 22, fixed seed `tool-sensitivity-20261201`, smoke input budgets, one child at a time, a 180-second child timeout and a 15-minute coordinator cancellation deadline. Termination has the direct-child limitation described above; these are not guaranteed process-tree deadlines. Coordinate a test window on resource-constrained machines. Exit 0 means all four mutations were detected with unchanged target files; exit 1 means an undetected mutation or changed source; exit 2 means unavailable evidence. Its fresh ignored `mutation-*/sensitivity.json` records individual outcomes, durations, source/tool/lockfile hashes and Node version. Review the report and preserve a sanitized source-pinned copy in the handoff; do not count an interrupted attempt as a pass. Ordinary feature qualification and independent review remain required after tools pass.

The [registry](../../../tools/feature-qualification/registry.mjs) is authoritative for IDs, source paths, supplemental suites, requirements and remaining acceptance gates. This table explains the new synthetic oracle and the essential work it cannot replace.

| ID | New fuzz/stress/fault oracle | Essential additional qualification |
| --- | --- | --- |
| `invoice-exchange` | Reordered/duplicate multipart bytes, corrupt framing, reset/copy isolation | Signed invoice/URI regressions, real image/camera/clipboard, bearer-link disclosures |
| `payment-journal` | Integer conservation/minimal gross; duplicate intent/first hash | Existing model fuzz/stress; multi-tab, wallet, crash, replacement and canonical reorg journeys |
| `independent-recovery` | Malformed envelope/version/size and hostile KDF costs | Canonical real decrypt vectors, wrong password/tamper, fresh-device and standalone decoder, sole-copy protection |
| `local-retention` | Stale review refusal, repeated cleanup, malformed preferences | Reentrancy/quota/eviction, masking/clipboard/DOM and recovery-store preservation |
| `stealth-key-separation` | Distinct indices and secret serialization refusal | Approved derivation vectors, scan-only authority, stale-backup allocation policy and full discovery |
| `selective-disclosure` | Fabricated self-consistency, unavailable/wrong amount evidence | Full redaction/privacy traces, finality/reorg and independently reviewed new proof statements |
| `wallet-rpc-disclosure` | Aligned range coverage/idempotence, honest evidence axes | Existing scanPrivacy route/consent tests and real wallet/browser egress traces |
| `private-retrieval` | PIR answer reconstruction, malformed shares, obvious same-operator refusal | Full manifest/epoch/omission adversaries, independence, real mobile bandwidth/memory |
| `light-quorum` | Header/capability/consensus cannot imply inclusion/completeness | Real selected client/proofs/checkpoints, Byzantine sources, reorg/gap completeness |
| `network-transport` | Framing round-trip/truncation/trailing corruption; blocked ambient fetch | Real HPKE/OHTTP interoperability and Tor/CSP/CORS/SDK hidden-request coverage |
| `privacy-composition` | Wrong-chain/parser fuzz, start-path CP-5 disclosure oracle | All executor entry/error paths, durable unknown submission, concurrency, exact outputs and cancellation |
| `metadata-policy` | Fixed-token immutability, bounded rounding, repeated schedule horizon | Required signed fields, quote/permit expiry, suspension and private metadata projection |
| `sweep-linkability` | Same-block/fan-in prevention and destination reuse | Local coverage-aware findings, actual gas/funding graph, recovery of each partial leg |
| `shielded-notes` | Every withdrawal/context/domain field, chain guards, exact conservation | Real circuit/contract/native proofs, ceremony/license, note/change/reorg/old-backup recovery and browser worker memory |
| `external-privacy-pools` | Bigint note codec/conservation and hostile byte envelopes | Selected v1/v2 protocol/SDK, contract identity, ASP refusal, independent exit and no hidden service calls |
| `external-railgun` | Envelope round-trip and missing field pressure | Real SDK/engine/prover/POI/manifest/scan integration and independent recovery |
| `confidential-amounts` | Missing/zero/underpaid decryption, all P13 settlement gates remain off | Maintained backend/license, ACL/decryption/reorg/wrap/unwrap delivered-value and outage recovery |
| `payer-sponsorship` | Every typed intent/domain field and chain rejection | Permit-calldata validation, exact local contract/4337/7702 versions, persistent authority and aggregate liability |
| `release-integrity` | Generated executable-sink canaries | Full emitted artifact/egress, provenance/authenticity, reproducibility and excluded-module containment |
| `offline-signer` | **Blocked: no implementation/accepted adapter at baseline** | Reviewed authenticated envelope, offline trusted display, action allowlist, zero egress and independent recovery |
| `private-fee-outputs` | **Blocked: no compatible qualified private-output protocol** | Accepted fee authority, real output/conservation proof, recipient isolation and customer/fee recovery |

Nym/I2P/computational PIR, CT-2/CT-3 and richer ZK proof methods remain subcapabilities requiring explicit provider-specific adapters and acceptance evidence; the generic transport/CT/receipt helper tests do not qualify them. Excluded products, P07 synchronization, P16 chain expansion and a new P19 hosted program are not unfinished completion campaigns. Their containment checks stay separate.

## Worker checklist and handoff

1. Read live owner instructions, inspect main/task head, active paths and the selected registry row. Recover compatible unique tests/donor work first.
2. Run smoke with a recorded seed before edits; distinguish existing source failures from tool defects. Do not edit tests to match an unsafe implementation.
3. Add genuine requirement-specific oracles in the owned lane; include valid, adversarial, resource, crash/reorg and lifecycle cases appropriate to that feature. Do not copy production logic into the expected result.
4. Run qualification/stress plus the row's owning full suites, typecheck/lint/build and required browser/contract/recovery/security checks. Keep unavailable/missing evidence explicit; do not infer deployed behavior from a fake.
5. Re-run the affected campaign at the exact committed head. Record command, seed/profile, public report summary, failing shrink/replay reference, source/tool hashes, skipped/blocked checks and unresolved gates in the engineering handoff.
6. Independent review, source qualification, required CI and legitimate integration ownership govern completion/merge. Update a feature tracker only when all acceptance is actually satisfied.

See [Haiku worker handoffs](HAIKU_WORKERS.md) for the requested worker model and current provider blocker. Tool validation and actual feature failures belong in [the toolkit handoff](../../handoffs/FEATURE_QUALIFICATION_TOOLS_20261201.md), not in an invented all-green report.

The first clean committed-source all-feature stress run is recorded in [stress evidence](stress-evidence-20261201.json): source `91de072c04e48d6a2dd750b1581f4ace2fd472a4`, Node 22.23.5, 18 campaign passes, the CP-5 source failure and two missing-implementation blocks. The refined refusal oracle and positive control were then checked at clean source `45beaa30fdbbed78a2a1193bd811d95e6317fe4c` with a second seed/profile; [qualification evidence](qualification-evidence-20261201.json) records 34 selected tests, 33 passing and the same strict failure. Each record applies to its named source, not to untested later edits or full feature completion.

The tools' [four-pair mutation proof](mutation-sensitivity-evidence-20261201.json) subsequently passed after independent source review corrected false-proof handling. The scoped CP-5 repair at `dc93fcc9749eb776124d125682edc108a7d8b6c8` then passed its [clean composition stress replay](pipeline-consent-stress-evidence-20261201.json), all 782 owning package tests and a managed diff/source review. See [the repair handoff](../../handoffs/PIPELINE_CONSENT_QUALIFICATION_20261201.md) for exact evidence and remaining gates. This does not replace the historical all-feature reports with a new all-feature pass or qualify dormant real-driver integration.
