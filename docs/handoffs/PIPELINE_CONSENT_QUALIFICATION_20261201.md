# Tool proof and pipeline consent qualification

Branch: `fix/pipeline-consent-qualification-20261201`; base `e16e8eb0c9ac1d0061bcd2953c40792426388b90`. Integration main remains `0934ea094cb1db90293b74d2d1e9d9324e09a883`; no main/lease changes. Dormant pipeline source remains testnet PoC, without app activation or real-driver qualification.

## Tool milestone

Before runtime implementation, Node 22.23.5 executed `tools/feature-qualification/validate-tools.mjs`: four healthy controls passed, and all four deliberate in-memory faults produced selected explicit assertion failures. The four mutation targets stayed byte-for-byte unchanged; a separate post-run hash comparison found no toolkit-code changes. [Sanitized evidence](../testing/feature-qualification/mutation-sensitivity-evidence-20261201.json) records the base commit, exact target/tool/lockfile hashes, seed, counts and durations. This proof ran before the new tools' content commit; its exact file hashes identify the executed code. It does not qualify all features.

The new mutation meta-tests passed 4/4 after observed RED runs for missing mutation/classification exports. Existing 13 runner/evidence/registry tests passed at the previous source checkpoint; a combined new-head run remains pending. One initial resource-starved proof was interrupted and does not count as a pass. The successful proof took 266,428 ms with eight serialized children; no child timed out. Its input budgets were 32 generative cases, 16 stress samples and 16 schedule iterations per applicable loop/property.

Independent source review found and verified correction of three harness defects: ordinary test errors were indistinguishable from assertion failures; mutation markers did not require the exact expected transformed digest; and a four-target preservation claim was too broad. The classifier now conservatively accepts top-level `AssertionError` evidence only, marker digests must equal the deterministic transformation, and preservation is named `mutationTargetsUnchanged`. Dedicated QR-copy, normative fee-boundary and encrypted-zero examples accompany existing fuzz properties. Internal timeout/crash, empty, missing and stale evidence cannot prove detection. Direct-child termination remains a limitation, not an OS process-tree guarantee.

Haiku availability was rechecked through Claude Code 2.1.332: provider HTTP 400 insufficient credits, zero model execution. The coordinator authored the tools; the independent reviewers performed source review only. No unavailable Haiku activity or substituted author model is claimed. The [worker guide](../testing/feature-qualification/README.md) documents tool verification and remaining feature gates.

## Active feature

The previous owner verified and released its clean dormant CP-5 source slice; no implementation was available to recover. Current ownership is recorded additively in `docs/ai/ACTIVE_WORK.md`. Dedicated regressions now cover public operations, submission ambiguity, abort, plan renewal and transport refusal; their baseline RED and runtime implementation are pending the next serialized test window. Independent source/design review traced all three raw reconciliation sites and specified explicit blocked-result propagation, operation-local plan-bound grants and retained unresolved evidence.

No runtime repair, full package qualification, feature completion, CI approval or main integration is claimed by this milestone. Next: run genuine RED; implement the centralized fail-closed gate; independently review; execute package coverage/type/lint/build plus seeded composition qualification/stress; publish immutable checkpoints and retain all remaining browser/driver/recovery/integration gates.
