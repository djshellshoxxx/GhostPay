# Tool proof and pipeline consent qualification

Branch: `fix/pipeline-consent-qualification-20261201`; base `e16e8eb0c9ac1d0061bcd2953c40792426388b90`. Integration main remains `0934ea094cb1db90293b74d2d1e9d9324e09a883`; no main/lease changes. Dormant pipeline source remains testnet PoC, without app activation or real-driver qualification.

## Tool milestone

Before runtime implementation, Node 22.23.5 executed `tools/feature-qualification/validate-tools.mjs`: four healthy controls passed, and all four deliberate in-memory faults produced selected explicit assertion failures. The four mutation targets stayed byte-for-byte unchanged; a separate post-run hash comparison found no toolkit-code changes. [Sanitized evidence](../testing/feature-qualification/mutation-sensitivity-evidence-20261201.json) records the base commit, exact target/tool/lockfile hashes, seed, counts and durations. This proof ran before the new tools' content commit; its exact file hashes identify the executed code. It does not qualify all features.

The new mutation meta-tests passed 4/4 after observed RED runs for missing mutation/classification exports. A subsequent combined Node 22 run passed **17/17** runner/evidence/registry/mutation tests; toolkit TypeScript and typed ESLint checks also passed. One initial resource-starved proof was interrupted and does not count as a pass. The successful proof took 266,428 ms with eight serialized children; no child timed out. Its input budgets were 32 generative cases, 16 stress samples and 16 schedule iterations per applicable loop/property.

Independent source review found and verified correction of three harness defects: ordinary test errors were indistinguishable from assertion failures; mutation markers did not require the exact expected transformed digest; and a four-target preservation claim was too broad. The classifier now conservatively accepts top-level `AssertionError` evidence only, marker digests must equal the deterministic transformation, and preservation is named `mutationTargetsUnchanged`. Dedicated QR-copy, normative fee-boundary and encrypted-zero examples accompany existing fuzz properties. Internal timeout/crash, empty, missing and stale evidence cannot prove detection. Direct-child termination remains a limitation, not an OS process-tree guarantee.

Haiku availability was rechecked through Claude Code 2.1.332: provider HTTP 400 insufficient credits, zero model execution. The coordinator authored the tools; the independent reviewers performed source review only. No unavailable Haiku activity or substituted author model is claimed. The [worker guide](../testing/feature-qualification/README.md) documents tool verification and remaining feature gates.

## Locally qualified repair; integration pending

The previous owner verified and released its clean dormant CP-5 source slice; no implementation was available to recover. Current ownership is recorded additively in `docs/ai/ACTIVE_WORK.md`. Runtime checkpoint **`dc93fcc9749eb776124d125682edc108a7d8b6c8`** is pushed and its remote head independently matched; it changes exactly `executor.ts`, its existing CP-5 test and new `executor.consent.test.ts`.

All three executor reconciliation paths now use one gate. A refused/unavailable approval or selected route returns an explicit blocked result, retaining unresolved effects and stopping retry/resume/abort progression. CP-5 grants are operation-local and bound to the current plan hash; CP-4 renews approval. Non-direct read routes recheck capability/environment requirements and self-tests after dialogs and before every read, including address-free verification. Plan mutation across gate awaits refuses before corrupting the last valid recovery record. Existing CP-1–4/signing gates remain in place.

### Executed qualification

All commands used CI-aligned Node 22.23.5 and existing lockfile dependencies. Tests were serialized with one thread worker; coverage thresholds were unchanged.

| Check | Actual result |
| --- | --- |
| New consent suite against unchanged baseline | **32 failed, 3 passed**; actual unauthorized fake reads/abort progression reproduced |
| Same suite after repair | **35/35 passed** |
| Full privacy-pipeline suite, V8 coverage | **782/782 passed, 13 files**; statements 99.35%, branches 97.24%, functions 99.71%, lines 99.44% |
| Package `tsc -p tsconfig.json --noEmit`, typed ESLint, `tsc -p tsconfig.build.json` | All exit 0 |
| Composition qualification, `pipeline-consent-qa-20261201-1` | 3 selected tests passed, zero skips/failures; diagnostic dirty source bound to exact patch digest |
| Composition stress, `pipeline-consent-stress-20261201-2` | 3 selected tests passed, zero skips/failures; diagnostic dirty source unchanged during run |
| Clean committed-source stress, `pipeline-consent-committed-20261201-3` | **3/3 passed**, source `dc93fcc9`, clean/reproducible/unchanged; [sanitized evidence](../testing/feature-qualification/pipeline-consent-stress-evidence-20261201.json) |
| Toolkit self-tests, types and typed lint | **17/17 passed**, types/lint exit 0 |
| Existing secret scanner and staged whitespace | Exit 0 |

Replay the owning suite from `packages/privacy-pipeline` with `node ../../node_modules/vitest/vitest.mjs run --coverage --pool=threads --maxWorkers=1 --fileParallelism=false`; use the same command with `src/executor.consent.test.ts` and without coverage for the dedicated cases. Replay the toolkit with `node tools/feature-qualification/run.mjs --feature privacy-composition --profile stress --seed pipeline-consent-committed-20261201-3` from the repository root. Stress input budgets are 4096 per applicable generative property, 512 repeated samples and 1024 schedules; the campaign has three selected tests, not 4096 independent lifecycle journeys.

The package run touched its tracked matrix snapshot's stat metadata; its working bytes and original Git blob were both `a8fb28f3f9967ff6650b2a445c5c91cd8800d03d`. Only the index stat entry was refreshed. No snapshot/content/configuration/dependency change was committed.

### Independent security review and limits

Managed Codex Security diff scan **`19f068f1-7fcb-42f1-b077-e74a8aef9339`** completed, sealed and read back successfully, with **zero reportable findings** after all three changed files were reviewed. Snapshot: `codex-security-snapshot/v1:sha256:cc341ad1bcdfb3a8d1164aa9e96b9b6ea079b6d3ea04388394283cc3424fc4c7`; tracked two-file patch SHA-256: `9464c6534bf6682bbf4f26783d38779dbe3915a82cbb74c956fe17b2ab5daf2f`, plus the entirely added consent test. The local workbench retains the generated report, threat model, findings and SARIF. A fresh-context reviewer independently read the patch/supporting code without executing programs; test execution above belongs to the coordinator. The sealed report reflects build/campaign checks still pending at its submission time; they passed afterward without source changes. Scan usage metrics were unavailable (`scan_thread_unavailable`). This managed diff workflow succeeded; the earlier Deep Scan profile failure is not claimed resolved for other modes.

This closes the scoped CP-5 repair locally, **not the full privacy-composition feature**. Concrete drivers receive no transport/verification context today; real route enforcement, provider/disclosure revocation, address-free proofs, durable cross-executor concurrency, browser egress, independent recovery and full composition consent remain activation gates. Alias protection covers reconciliation awaits, not earlier checkpoints or unrelated driver methods. No independent third-party or cryptographic audit, production assurance or activation is claimed.

Next: publish this evidence checkpoint, run existing hosted CI on its exact head, and coordinate integration only after legitimate lease ownership and required checks. Main integration remains pending. Continue other authorized work without enabling dormant capabilities; read-only shielded recovery inventory is the next research lane.
