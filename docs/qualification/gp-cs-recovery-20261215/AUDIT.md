# CS-02 independent recovery engineering review

Date: 2026-12-15, America/Vancouver. Reviewer: independent upstream-research/QA worker.

## Disposition

No unresolved defect found in the scoped revised implementation. Local evidence supports the legacy interrupted-import repair and the staged, empty-target publication helper. This is an AI-assisted engineering review using published Trail of Bits guidance, not a professional Trail of Bits audit, cryptographic audit, release acceptance, or evidence of durable browser recovery.

## Reviewed sources

- Repository baseline: `d428dffc57472149bf64bfced016965a972e3b7a`.
- Legacy repair: coordinator commit `8d5daee00e8536fb9ecab16a71355a823c454d6f`, independently cherry-picked as `42f9eb70` in `codex/cs02-independent-qa-20261215`.
- New helper: coordinator working source copied temporarily for independent execution. SHA-256 `77fd8fb7c06366ed145b2ec379d2191638a414e5991dc2db79118dedfc225ff0` for `packages/external-pools/src/vaultRestore.ts`.
- Repaired vault source: SHA-256 `a4cace63b5d6216297a45109c0c0eba3ef42de3d5b27fc193ae29fd313660a4f` for `packages/external-pools/src/vault.ts`.
- Independent test source: SHA-256 `18765272e64dba4288cf6dee7dbbc6ffd59b940deac923701139b153a67acbf5` for `packages/external-pools/src/vaultRestore.qa.test.ts`.
- Independent test-only commit: `bf8daa13d7ce1e1151349fde4e7c5adb8bbe2eb5`. No production module, local claim or dependency symlink is included.
- Requirements: `docs/qualification/gp-cs-01/AUDIT.md` CS-02 and recovery boundaries in that directory's README/EVIDENCE; current owner instructions in `AGENTS.md`, `docs/ai/WORKFLOW.md`, and `docs/ai/STOP_WORK_20261125.md`.

Review used the official Trail of Bits `property-based-testing` and `differential-review` instructions from skills commit `c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5`, plus EngineeringSuite's Standards/Spec review distinction. The new helper received direct interface review; differential analysis covered the existing `Vault.importBundle` repair. No autonomous offensive workflow, third-party test, network payment, or vulnerability exploit was run.

## Standards review

- The helper remains portable and uses existing vault and error modules. It selects no browser persistence, network, wallet, database, relay, contract, or signing implementation.
- The staging view is frozen and exposes only five read operations. Staging is locked before destination access and after validator failures. Tests check that retained access cannot decrypt after completion/failure and that returned note bytes are detached from stored data.
- Provider and validator failures are replaced by fixed public errors. Limits are snapshotted from five own data properties; malformed configuration, accessors, missing/inherited/extra fields and structural traps fail with a fixed error.
- The source search in the independent worktree found one production call to `Vault.importBundle`, inside the new helper, and no application caller of `restoreVaultSnapshot`. The work remains a dormant library boundary.
- Git blame identifies the original unprotected write loop at `523908bc` and strict input validation at `b50c8ee6`. The repair moves writes inside cleanup handling and does not remove those existing format checks.

### Findings and resolutions

1. **Limits configuration boundary — resolved.** The initial implementation directly destructured limits. A synthetic accessor exception escaped unsanitized; inherited and extra settings were accepted. The initial focused run failed two tests; the expanded run failed five configuration tests while 27 others passed. The revised implementation snapshots descriptors inside an error boundary and rejects incomplete/accessor configurations. All controls now pass. This is configuration robustness and privacy-safe diagnostics, not protection against arbitrary JavaScript running in the same page.
2. **Unexpected validator verdict — independently rechecked after coordinator fix.** The coordinator/another reviewer found that JavaScript or unsafe casts could supply a predicate returning `false`, which the earlier throw-or-void implementation ignored. The revised code accepts only `undefined` completion. Five independent asynchronous controls reject false, true, null, strings and objects before destination access. This report does not claim that the declared TypeScript union accepts direct boolean returns.

## Spec review

- Legacy import records each attempted key before calling the backend, so a write that persists and then rejects its acknowledgement is included in cleanup. Cleanup proceeds after individual deletion failures. If deletion or the final empty-storage check cannot be established, a fixed discard-target error replaces any retry promise. An exclusive disposable target is explicitly required.
- The legacy fix remains best-effort cleanup. It does not claim atomic publication, crash rollback, multi-writer safety, or complete record authentication.
- The new helper imports into fresh private memory, runs the mandatory supplied validator, locks staging, and calls a host-provided atomic compare-and-swap only for an empty target. It publishes the original encrypted string unchanged, checks the boolean acknowledgement, and requires an exact fresh readback.
- CAS conflicts preserve the winning snapshot. Rejected or malformed acknowledgements and failed/mismatched readback return `RESTORE_PUBLICATION_UNKNOWN`; no retry, destination cleanup, or fallback occurs.
- Success returns only the frozen four-field publication receipt: version 1, status `published`, `canSpend: false`, `requiresReconciliation: true`.
- Default admission limits are 8,388,608 JavaScript string characters, 4,096 records and scrypt ceilings N=131,072/r=8/p=1. Budget failure precedes KDF work and destination access; explicit host settings can be tighter.

## Execution evidence

Command from `worker-qa/packages/external-pools`:

```text
../../node_modules/.bin/vitest run src/vaultRestore.qa.test.ts src/vault.import-recovery.test.ts --reporter=verbose
```

Result: **58/58 tests passed, 2 files, 3.03 seconds**, using Vitest 5.0.5. Breakdown: 37 independent QA tests and 21 legacy cleanup tests. This count includes two property tests; their generated cases are not extra test cases.

- Ciphertext fidelity property: 48 cases, fast-check seed `20261215`. Legal JSON whitespace and entry-order changes must publish byte-for-byte identical input text, with one commit and no spend capability.
- Error privacy property: 32 cases, seed `20261216`. Generated validator exception payloads must not reach public errors or storage.
- Independent fixtures use actual scrypt and AES-GCM with synthetic data. The independent QA KDF uses N=16,384/r=1/p=1 for bounded execution; legacy repair fixtures use N=16,384/r=8/p=1. No cryptographic primitive was mocked.
- Publication uses in-memory synthetic target ports. A coordinated two-writer test forces both callers to observe absence and verifies that exactly one CAS commits without overwriting the winner.
- Other exercised outcomes: wrong passphrase; altered scope ciphertext; missing expected note; delayed/rejected validation; locked retained views; existing target; failed/invalid reads; before/after-commit acknowledgement errors; invalid acknowledgement types; readback failure/mismatch; resource limits; v1 orphan cache retention; purged signer index compatibility; large exact amounts; unresolved exit preservation; cleanup failures at every legacy write position before and after persistence.

Logs: `limits-red.log`, `qa-initial.log`, `qa-green.log`, `typecheck.log`, `lint.log`. After the final source refresh, `tsc -p tsconfig.json --noEmit` and `eslint --config ../../eslint.config.js src/vaultRestore.qa.test.ts` both completed successfully (exit 0; no diagnostics). The coordinator must recheck integration at its final commit.

## Remaining qualification limits

- v1 has no authenticated whole-bundle inventory or freshness proof. Complete omitted record/index groups, older valid backups, and arbitrary unmapped cache IDs cannot be authenticated from the snapshot alone. A trusted validator must know expected identifiers and recovery obligations independently.
- `listNotes()` skips missing indexed notes. The independent test demonstrates an explicit expected-record validator rejecting that state; the helper does not manufacture an inventory guarantee.
- Purged signer references leave valid stale index entries. Rejecting every absent signer record would break compatibility. Unknown cache ciphertext remains intact.
- Read-only staging is an API restriction, not a security boundary against same-origin arbitrary code. The target and validator remain trusted host capabilities. A no-op validator can establish no application-level recovery facts.
- No qualified durable IndexedDB/file CAS adapter, real browser restart, physical device, Tor, wallet restore, local-chain payment, testnet payment, reorg/nullifier reconciliation, CI run, or professional review is established by this run.
- Full repository/package coverage, integration builds and release checks belong to coordinator execution. No percentages are inferred from this focused run.

Keep confidential activation and funds release blocked pending the existing protocol, cryptography, provider, recovery and owner gates.
