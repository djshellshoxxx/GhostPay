# P13 FHE continuation — December 4, 2026

## Outcome and authorization

The owner requested completion of the future-privacy specifications, followed by continued work on the existing
FHE features using parallel agents. The nine separate GP-FP proposals were completed as documentation and remain
`FUTURE_ONLY_DO_NOT_IMPLEMENT`. This continuation applies to the existing P13/confidential-amounts implementation.

This candidate repairs nine groups of correctness and qualification defects and adds offline SDK artifact
verification. Its local package suite, real TFHE workload and isolated artifact checks pass.
**Full FHE settlement remains unqualified and disabled.** No live relayer/KMS/RPC execution,
testnet transaction, deployment, real funds, new hosted service, or application activation occurred.

Repository: `djshellshoxxx/GhostPay`. Source base: `068a010881627ce41faa75cd5e2f77de5d0aae12`, open draft #853,
branch `claude/pensive-faraday-3p9ji9`. This isolated continuation is
`fix/p13-fhe-continuation-20261204`. Main was rechecked at
`7567d0f32f1d8f1a7fe9fe65ae7366fb27539e83`. Existing #853/#844 branches, worker claims and integration ownership
are preserved. This work does not authorize their merge or take over the coordinator's lease.

## What changed and why

| Finding | Resulting behavior | Regression evidence |
|---|---|---|
| Backend inputs could change after validation while SDK/key access was pending | Every backend entry point captures its known scalar inputs once. Encryption, manifest checks, calldata, native value, decryption handles and unwrap requests use those values. | Four asynchronous mutation cases failed before repair. |
| A changing operator accessor could encode an unpinned operator and then return the pinned router for validation | The exact encoded operator is checked against the manifest. | The operator regression failed before repair. |
| An acquired lease could be revoked before its continuation, yet the SDK or `run` callback would still start | The lease is checked immediately before the protected effect starts. | Cancellation, lock, re-unlock and expired-deadline cases reproduce the gap. |
| Re-unlock changed the epoch without aborting the previous active SDK signal or clearing old queued authority | Re-unlock aborts old active work and rejects old queued work as stale. The active lease remains held until underlying SDK work has settled and closed. | The authority/composition regression group had eight failing cases before repair. |
| Queued SDK options could change chain or stealth key after the chain check | The guarded port captures chain/key scalars before acquisition; raw accessor failures remain redacted. | Two substitution cases failed before repair; an additional error-redaction control passes. |
| Backup imports did not participate in the store's session revision watermark; terminal decode could accept missing or mismatched evidence | Accepted imports preserve monotonic session revision observations. Verified/reverted records require matching evidence reasons. Corrupt ciphertext remains preserved and exportable. | Fifteen of nineteen recovery-integrity cases failed before repair. Valid legacy terminal records without hashes remain supported. |
| Provenance parsing could invoke hostile getters/iterators, throw raw errors, or decode unnecessarily large event payloads | Own data fields are snapshotted, receipt/topic work is bounded, malformed entries are skipped, and existing event shapes are required before decoding. Extra RPC metadata remains accepted. | Eighteen failures in the original thirty-case provenance run; all thirty pass after repair. |
| The local crypto runner could return a failed browser-verification flag with process exit zero | The final result guard requires completed Node verification, all mandatory checks, and browser verification when requested. Its five tests run in the ordinary package test command. | Subprocess regressions demonstrate nonzero exit for failed browser verification and rejection of missing/skipped outcomes. |
| Lower-level artifact helpers could reread changed pins, key metadata, fetch functions or signals after a download started | Each descriptor and the full key pin are captured before validation; both downloads retain the original request capabilities and live abort signal. Capture errors remain fixed-message failures. | All 18 new regressions failed at `4e65f06a`; the repaired artifact suites pass 54/54, including two additional request-accessor controls. |

These are defensive changes to dormant/current foundations. They do not implement shielded recipient anonymity,
private gas sponsorship, a new transport, or the held future enhancement proposals.

The final pin finding affects the lower-level helpers. The existing qualification composition already copies and
freezes its configuration, so this is not a demonstrated substitution through that normal composition path.

## Verification

Machine-readable results and hashes of every changed package file are in
[`continuation-20261204.json`](../future/modules/P13-confidential-amounts/evidence/continuation-20261204.json).
The real crypto output is
[`continuation-20261204-tfhe-local.json`](../future/modules/P13-confidential-amounts/evidence/continuation-20261204-tfhe-local.json).

- Baseline: **503 Vitest tests passed**, with the original coverage thresholds; TypeScript and lint passed before edits.
- Combined candidate after the pin follow-up: **580 Vitest tests in 28 files plus 22 Node qualification tests passed**, with no skipped tests. The Node group contains five crypto-verdict tests and seventeen emitted-artifact verifier tests.
- Coverage: **99.23% statements, 96.53% branches, 100% functions, 99.87% lines**. Required thresholds remain 95/90/95/95.
- Candidate TypeScript check passed. Final typed ESLint and build outcomes are recorded in the evidence JSON.
- The isolated SDK build emitted 14 files (12,793,430 bytes), including the actual offload worker. Static inspection
  recognized ten embedded payloads and passed five required-artifact checks plus eight actual-output negatives.
  The main and worker graphs each contain the pinned TFHE 1.5.3 WASM and thread-worker bytes; the main graph also
  contains pinned TKMS 0.13.10. This verifies bytes in this representative build, not runtime selection or execution.
- Chromium recovery harness passed: real WebCrypto/IndexedDB reload, ciphertext-only storage and backup, wrong-key
  refusal, fresh-database restore, and interruption reconciliation. All 25 two-tab races produced one successful
  CAS and one conflict. The 300-record prepare/export/import/reconcile workload passed. Observed page requests
  stayed on loopback. The settlement gate still returned `P13_SETTLEMENT_DISABLED`.
- Real TFHE 1.5.3 ran with the pinned 4,997,890-byte WASM and verified SHA-256
  `dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec`. A local key and capacity-64 CRS were used.
  Node encrypted/proved/verified/decrypted a u64. Chromium 158 encrypted/proved a u64 that Node verified and
  decrypted independently. Wrong user, contract, chain and public key, tampered proof and truncation were rejected;
  the uint64 type check passed.

### Commands

From repository root, with the existing lockfile-matching dependencies:

```bash
NODE_OPTIONS=--max-old-space-size=512 npm run typecheck --workspace @ghostpay/confidential-amounts
NODE_OPTIONS=--max-old-space-size=512 npm run test --workspace @ghostpay/confidential-amounts -- --maxWorkers=1 --configLoader=native --coverage.reportsDirectory=/tmp/ghostpay-fhe-final-artifact-coverage
NODE_OPTIONS='--max-old-space-size=512 --max-semi-space-size=8' npm run qualify:browser-artifacts --workspace @ghostpay/confidential-amounts
GHOSTPAY_CHROMIUM=/tmp/chromium npm run test:browser --workspace @ghostpay/confidential-amounts
node scripts/agent/package-map.mjs --check
git diff --check
```

Typed ESLint uses the unchanged repository configuration. The initial **62 TypeScript files under `src` and `browser`**
were checked in sequential batches of eight; scoped lint then covered the changed artifact helper and new mutation
file, bringing the covered source set to **63 files**. This changes process size, not lint rules or covered files. Some concurrent/full
lint attempts were killed with exit 137; those attempts are not passes. Native Vitest config loading and temporary
coverage output avoided workspace disk pressure. No dependency versions, coverage thresholds or security gates
were changed. Contract mocks were not run locally: the configured solc 0.8.28 compiler was unavailable.

The real crypto command, from `packages/confidential-amounts`, was:

```bash
P13_CHROMIUM=/tmp/chromium timeout 300s node qualification/tfhe-local.mjs <evidence-directory> --runs 1 --crs-bits 64 --browser
```

The browser proof took 10.409 seconds in this one-round representative workload. Sampled Node RSS was 366 MB;
the browser's reported JavaScript heap was 3.2 MB. These are observations, not device budgets, peak total memory,
mobile support, or proof of the proposed 250 ms application-cancellation target. Page-level loopback instrumentation
is not a system-wide network capture. The local CRS differs from network parameters.

## Parallel implementation and independent review

Root owned backend input binding and final integration. `ghostpay_inventory` implemented recovery integrity and
provenance parsing. `privacy_tech` implemented SDK authority/option controls and independently reviewed root's
backend changes, recovery changes, provenance changes, and the qualification-result guard. `future_specs_support`
ran the real crypto workload and repaired its acceptance boundary. Root reviewed the agents' diffs and performed
the combined verification. No blocking source-review finding remains in this candidate.

This was AI-assisted engineering and cross-review. It is **not an independent external cryptographic, contract,
privacy or whole-feature audit**, and does not satisfy P13-07-A05.

The post-publication completion review found the additional artifact-pin boundary gap. Root wrote and executed
the 18 failing mutation regressions (also reproduced in [hosted CI](https://github.com/djshellshoxxx/GhostPay/actions/runs/47302780408/job/144938501495), where all 560 prior tests still passed); `privacy_tech` repaired the helpers and added two fixed-message controls;
`ghostpay_inventory` and root reviewed the tests and repair. The resulting artifact test files passed 54/54,
and the package TypeScript check and scoped typed ESLint passed. The execution host was temporarily unavailable
during preparation, then recovered before those local regression checks ran.

`ghostpay_inventory` implemented the offline SDK artifact fixture; `future_specs_support` independently reviewed
it and ran its seventeen regressions. Review found and repaired an initially missing cumulative decode budget:
the verifier now caps a decoded payload at 16 MiB, decoded bytes per file at 32 MiB, and the complete check at 64 MiB.
Root reviewed the fixture and independently ran the complete package qualification command and all 22 Node
qualification tests. The final local 580-test Vitest result and the 22-test Node result come from separate
executions; hosted CI exercises their combined script. No dependency or workflow changed.

### Offline artifact evidence and limits

[`continuation-20261204-browser-artifacts.json`](../future/modules/P13-confidential-amounts/evidence/continuation-20261204-browser-artifacts.json)
records all emitted files, SDK/engine/bundler versions, source hashes and positive/negative results. The detailed
[`module provenance`](../future/modules/P13-confidential-amounts/evidence/continuation-20261204-browser-artifacts-provenance.json)
binds the emitted offload worker to the published SDK worker and its local build sources. Generated bundles are
temporary qualification outputs, not application assets or committed binaries.

The actual SDK embeds compressed WASM inside JavaScript; the fixture inspects those bytes rather than copying
standalone WASM into a new output. Its local file inventory is not an authenticated release manifest. The graph
also contains TFHE 1.6.2 and TKMS 0.13.20-0: these are separately inventoried and do not substitute for the selected
pins or prove runtime selection. The existing `node:url` browser-externalization warning is retained in evidence.
`runtimeExecuted`, `liveSdkQualified` and `settlementEnabled` are all false. Actual application builds, lazy SDK
initialization, fresh-realm cache isolation, worker execution, network behavior and settlement still need qualification.
The earlier direct TFHE and recovery-browser runs remain source-pinned to `2027bbd6`; they were not rerun for this
artifact-only follow-up and do not supply those missing live-SDK results.

## Recovery and compatibility limits

The record schema and namespace are unchanged. Existing valid terminal records without transaction hashes remain
accepted; a hash still cannot be silently changed once recorded. Malformed terminal records are reported as
corrupt, not silently converted to paid or deleted. Import validates its complete input before any writes, then
uses per-record CAS. A storage failure or conflict during that write phase can leave a partial import; the batch
is not a database-wide atomic transaction. A retry preserves existing lineage/effect/hash conflict protections.

Revision rollback protection remains **within one store session**. It does not prevent a storage attacker from
restoring an older authenticated snapshot across sessions. Restoring records still needs the same record key and
namespace. Production vault custody/backup integration and a trusted cross-session rollback model remain open.

## What still prevents full FHE completion

| Remaining gate | Current evidence and concrete next requirement |
|---|---|
| Protocol, assets and recovery model | Existing P13 decisions D1–D8 remain recorded. The implemented candidate is the existing CT-1/Zama research lane; this patch does not select new assets, wrappers, custody, fees, invoice semantics or commercial licensing. |
| Trusted deployed configuration | The shipped manifest has no reviewed GhostPay router/token deployments or protocol code hashes. Network public-key/CRS pins are null. Obtain and review the exact authorized configuration; fixture keys must never replace those pins. |
| Real execution and evidence integration | Bind reviewed intent/fees and durable recovery to the real authorization path, then derive settlement evidence from the approved manifest and stored plan through the approved transport. Current receipt interpretation is a primitive, not the integrated provider. |
| SDK and browser artifact qualification | The representative isolated build now has verified static worker/WASM payloads. Actual application-build verification, real SDK initialization, key-cache isolation, worker execution, retries, redirects, response limits, revocation and egress remain open. Direct local TFHE and static artifact checks do not establish those properties. |
| Testnet journey | After the existing qualification/approval gates, exercise test-asset wrap, transfer, recipient decryption and unwrap, including zero delivery, reorgs, interruption, replacement and outage recovery. None was performed here. |
| Independent review and platforms | Required external protocol/contract/cryptographic review remains open. Firefox, WebKit, Tor routing and physical constrained devices remain unqualified. |

Consequently, P13-07-A01 is blocked, A02–A04 remain partial/unqualified, and A05 is not met. The existing fail-closed
settlement gate remains required. The continuation is ready for source review on its isolated branch; full FHE
settlement must not be marked complete, enabled, deployed, or advertised on these local results.
