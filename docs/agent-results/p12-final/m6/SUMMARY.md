# M6 seeded fuzz campaigns (unit U3)

Node v22.23.5, fast-check 4.10.2, repo main ed1f19d1 on branch nodata/charming-heisenberg-piguje. Synthetic seeded keys and
data only. Runners: `scripts/p12-final/fuzz/`, helpers `scripts/p12-final/lib/`, usage `scripts/p12-final/README.md`.
Raw results: one JSON per campaign in this directory (`<campaign>.json`; smoke runs `*.smoke-9120621.json`; harness
sensitivity runs under `selftest/`).

> **Lead correction (2026-12-09).** C5 imported `.p12f-wt/831/packages/selective-disclosure/dist`. The lead rebuilt it from #831 head
> `dff0ddc7` at 02:06:56 UTC, which includes the P12F-004 invoice-commitment fix. C5 wrote its result at 02:19:36 UTC, so it ran against
> `dff0ddc7`, not `6065978a` as the unit notes say. The lead also re-ran the F-M6-01 reproduction: on main, the import is
> ACCEPTED (exit 1). On #873 `080d22b3`, the import is rejected with `error.reconciliationVault.invalidArchivedReceipt` and the
> store is unchanged. F-M6-01 is the same defect as ledger P12F-001.

## Main run, seed 20261209, target size

All five ran concurrently on a 4-core machine, so durations include CPU contention.

| Campaign | Seed | Executed | Failures | Duration | Reproduction |
|---|---|---|---|---|---|
| C1 receipt-parse | 20261209 | 40,010 | 0 | 164.8 s | `node scripts/p12-final/fuzz/c1-receipt-parse.mjs --seed 20261209 --runs 40000` |
| C2 vault-import | 20261209 | 22,000 (20,000 imports + 2,000 header inspects) | 46 (23 distinct cases x 2 invariants, one root cause: F-M6-01) | 115.7 s | `node scripts/p12-final/fuzz/c2-vault-import.mjs --seed 20261209 --runs 20000` |
| C3 vault-state-machine | 20261209 | 5,000 sequences (51,413 command steps) | 0 | 156.8 s | `node scripts/p12-final/fuzz/c3-vault-state-machine.mjs --seed 20261209 --runs 5000` |
| C4 stealth-export-decode | 20261209 | 20,161 (20,039 parse-only, 122 with real scrypt+AES-GCM) | 0 | 40.3 s | `node scripts/p12-final/fuzz/c4-stealth-export-decode.mjs --seed 20261209 --runs 20000` |
| C5 sd-envelope | 20261209 | 42,508 (30,000 parse, 1,500 full verify, 600 issuer bad-input, 10,000 registry sequences / 74,520 ops, 400 real receipt-vs-export races, plus fixed cases) | 0 | 17.0 s | `node scripts/p12-final/fuzz/c5-sd-envelope.mjs --seed 20261209 --runs 30000` |

Grand total executed cases, main run: 129,679 (40,010 + 22,000 + 5,000 + 20,161 + 42,508). C3 steps are reported
separately and not added; adding them gives 181,092. No campaign was cut by its time budget (`stopped_by_time_budget=false`).

## Second-seed smoke, seed 9120621

| Campaign | Executed | Failures | Duration | Reproduction |
|---|---|---|---|---|
| C1 | 4,010 | 0 | 14.8 s | `node scripts/p12-final/fuzz/c1-receipt-parse.mjs --seed 9120621 --runs 4000 --out c1-receipt-parse.smoke-9120621.json` |
| C2 | 3,300 | 6 (3 cases, same F-M6-01) | 19.2 s | `node scripts/p12-final/fuzz/c2-vault-import.mjs --seed 9120621 --runs 3000 --out c2-vault-import.smoke-9120621.json` |
| C3 | 400 sequences (4,018 steps) | 0 | 12.8 s | `node scripts/p12-final/fuzz/c3-vault-state-machine.mjs --seed 9120621 --runs 400 --out c3-vault-state-machine.smoke-9120621.json` |
| C4 | 2,563 | 0 | 7.1 s | `node scripts/p12-final/fuzz/c4-stealth-export-decode.mjs --seed 9120621 --runs 2500 --out c4-stealth-export-decode.smoke-9120621.json` |
| C5 | 5,868 | 0 | 2.0 s | `node scripts/p12-final/fuzz/c5-sd-envelope.mjs --seed 9120621 --runs 4000 --verify-runs 200 --registry-runs 1000 --race-runs 60 --out c5-sd-envelope.smoke-9120621.json` |

Smoke total: 16,141. Seed sensitivity: the generated artifacts and mutation choices differ per seed (for example C1 draws
726 field substitutions / 202 high-s twins at 4,000 cases versus 7,205 / 2,193 at 40,000, and C2 fails at different case
indexes: 177, 619, 992, 1199, 1742 under seed 20261209 versus 2002, 2310, 2944 under 9120621), while the same defect is
rediscovered, which shows the finding is not a single-seed artifact.

## Harness sensitivity (can the campaigns see a bug?)

Mutated copies of the built packages (in the scratchpad, never in the repo) were fuzzed with the same runners
(`selftest/*.json`):

- C1 against invoice-schema with `lowS: true` changed to `false` in `verifyReceipt`: 282 failures (I1 and I2), high-s twins accepted.
- C5 against selective-disclosure with the `s > HALF_ORDER` check removed from `recoverEip191Address`: 29 `I5` failures (high-s twins verify valid).
- C3 with `--selftest drop-write` (CAS store that acknowledges a write it did not keep): fast-check counterexample, minimized to 7 commands (`archive, remove, archive, exportBackup, archive(external), archive, archive`).
- C2 found the real defect below on the unmodified build.

C4 has no mutation self-test: its authenticated fixtures cannot be re-sealed under a patched AAD, so only the real-KDF
reject/accept paths (34 mutants decrypt only when byte-identical in content, 88 rejected as wrongPassphraseOrModified) evidence it.

## Findings

**F-M6-01 (real defect, not fixed here; owner: ux-vault `reconciliation-portable.ts` receipt hunks, #873).** An authenticated reconciliation backup
whose archived receipt has an invalid signature is accepted by `previewImport`/`activateImport`, although
`archiveReceipt` refuses the same receipt.
- Input: backup (sealed with the vault key, so authenticated) with `receipts: [{ receipt: <payload of receipt A with signature of receipt B>, archivedAt }]`.
- Expected: `PortableVaultError` (for example `error.reconciliationVault.invalidArchivedReceipt`) or the entry skipped, as for `archiveReceipt` (`onlyAValidSignedReceiptCanBeArchived`).
- Actual: import accepted and stored; afterwards `exportReceipts()` throws `SignedReceiptError EXPORT_INVALID` (not a `PortableVaultError`) on every call, so the archive export is permanently broken until the entry is removed by signature.
- Location: `packages/ux-vault/src/reconciliation-portable.ts:565` `validateArchivedReceipt` (shape check only; comment "signatures are verified when archived") reached from `validateDocument` line 550 on import and every decrypt; `exportReceipts` line 1212 calls `receiptJson`, which re-verifies.
- Reproduction: `node scripts/p12-final/fuzz/repro-vault-import-invalid-receipt.mjs` (exit 1, prints `import: ACCEPTED` and `exportReceipts throws SignedReceiptError/EXPORT_INVALID`); campaign reproduction: `c2-vault-import.mjs --seed 20261209 --runs 20000` (cases 177, 619, 992, 1199, 1742 are samples; 23 in total).
- Severity: low to medium. Needs a backup encrypted under the seller's own vault key (not a remote attacker); impact is acceptance of unverifiable "seller receipts" into the archive and a persistent non-portable error in the receipt export path. Fix direction: call `verifyReceipt` in `validateArchivedReceipt` (watch decrypt-path cost: up to 500 ECDSA verifies per read) or only on the import path, and make `exportReceipts` map `SignedReceiptError` to a portable error.

No other invariant violations in C1 to C5. Everything else in the invariant lists held for the executed cases.

## Observations (not defects)

- C4: a passphrase with trailing NUL characters decrypts the same files (6 of 6 attempts). PBKDF2-HMAC zero-pads the HMAC key, so `P` and `P||0x00` derive the same key. Inherent to the KDF; the passphrase policy and NFKC step do not strip NULs. Harmless for a user-typed passphrase.
- C4: headers declaring a costlier KDF (N above 2^14, p above 1) pass `inspect*` (bounds allow up to N=2^18, p=2) and are not decrypted by the harness (1 skipped); worst-case KDF cost on an imported file is therefore bounded by the format limits, as designed.
- C1: `parseVerifiedReceipt` accepts non-canonical but semantically identical text (whitespace, `\u00XX` escapes); every accepted mutant (405) deep-equalled the original receipt, so no semantic forgery was accepted.

## Limitations

- ESLint: the repo config globally ignores `**/*.mjs` (`eslint.config.js` line 7), so `npx eslint --config eslint.config.js <files>` lints nothing for these files; with `--no-ignore` the typed-lint project service cannot parse `.mjs`. Syntax was checked with `node --check` for every file instead. No `.ts` files were added, so the ux-vault typecheck did not apply.
- C5 imports two internal seams from the #831 dist (`buildStealthReceiptWithAux`, `createInvoiceFieldAttestationWithRng`) to make fixtures deterministic; production issuance uses platform randomness. The tested build is the one at `.p12f-wt/831` (head 6065978a); other heads are not covered.
- C3 models receipts only (archive, remove, export backup, preview, activate, lock/unlock, read) over three handles; invoices, records and reorg operations are covered by C2 import merging but not by the state machine. An injected fault of kind `throw-after` is modelled as "state is exactly before or after", so a lost-ack that applied is accepted by design.
- C2 forges authenticated documents using the vault key and a re-implementation of the envelope sealing (`lib/vaultfix.mjs`); `previewImport`'s rejection of semantically valid but policy-violating documents (capacity caps at 2,000 records / 500 receipts) is exercised only by mutation, not by a dedicated at-cap sweep.
- C4's KDF coverage is 122 real decrypts at the cheapest legal cost (N=2^14); header-only mutants dominate the 20,161 cases by design.
- Durations were measured with five campaigns sharing 4 cores; they are indicative, not benchmarks.
- Fast-check shrinking re-executes sequences; for C3 counterexamples the failure counters are collapsed to one finding per counterexample.
