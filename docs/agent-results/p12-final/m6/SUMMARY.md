# M6 seeded fuzz campaigns (unit U3)

## M5 oracle hardening rerun (2026-12-09)

Why: two independent reviews (R4-01, R4-02, R4-08, U3 notes) showed the harnesses could not fail on liveness and counted loosely: a ux-vault dist
whose `archiveReceipt` always throws passed C3 with 0 failures. This section changes the oracles and counting, proves each new check can fail
on a mutant, and re-runs every campaign at the recorded seeds and run counts. The "Main run" and "Second-seed smoke" sections below are kept
unchanged as history; their numbers are superseded by this section. Main tree HEAD is recorded per result file (`main_tree_head_sha`); it differs
between files because the lead committed work-in-progress checkpoints while the campaigns ran, and no tree under test (`packages/*/dist`, `.p12f-wt/*`) changed.

### What changed (scripts/p12-final only; no package source, dist or test config was edited)

- R4-01 C3: a failed archive/remove/activate that the model expects to succeed is now an `I2-liveness` failure. Legitimate failures are only: locked handle, stale/foreign/used preview, invalid receipt, `conflict4` (4 consecutive CAS conflicts exhaust the 4-attempt retry), `throw-before`, `session-lock`, and the acknowledged-uncertain `throw-after`. Success is required under fault none, one conflict, lost-ack-false, lost-ack-then-conflict and the external concurrent writer (each absorbed by the retry loop). Safety checks unchanged. C3 counterexamples now list the `invariant_classes` that triggered them.
- R4-02 C2: a `forged-valid` document that is rejected is an `I2-liveness` failure (it was a silent no-op). C5: section C records known-valid inputs (`createKeyPossession`, `presentInvoiceFields`, `createStealthReceipt`) and fails `I1-liveness` if they are refused, and counts `*-ok-valid-inputs` separately from `*-ok-other-inputs`; section D, in fault-free sequences, fails `I7-liveness` on any `threw:*` and requires every call to resolve to the persisted outcome; section E, in fault-free races, requires exactly one winner with an `EXPORT_BLOCKED` / `RECEIPT_BLOCKED` loser (`I8-liveness`; `race:neither` is accepted only in faulted races).
- R4-08 / U3 counting: C4 split into `files`, `decrypt_steps`, `fixed_kdf_cases`; `runs_executed` = distinct cases (the 122 real-KDF decrypts are steps of already-counted files, no longer a second case). C2 envelope hex mutators now match unprefixed hex, and every no-op mutation is counted as `mutation-unchanged:*` and excluded from `mutation-effective:*` (C1, C2, C4, C5 report both). C5 `twin-none` mutants (and every other mutant equal to the original) are counted as `parse-unchanged:*` / `verify-unchanged:*`. C5 I3 is no longer recorded twice for one case. C1 `accepted-equal-to-original` is now incremented only after the equality check (new `text-accepted` and `text-accepted-equal-to-original`).
- Provenance: every result has `main_tree_head_sha`; C5 records `sd_dist_repo_head_sha` (`git -C .p12f-wt/831 rev-parse HEAD` = `dff0ddc72ef36354bd17478a424a6cd68b86bd7b`) and `sd_dist_build_mtime` (`2026-12-09T02:06:56.374Z`); C2/C3 record `vault_dist` (path, mtime). C2/C3 accept `P12F_VAULT_DIST`. README dup-key sweep corrected from 9 to 10 cases.

### Main run, seed 20261209, target size (post-hardening)

Run concurrently on 4 cores (durations include contention). No campaign was cut by its time budget.

| Campaign | Executed (distinct cases) | Old | Failures | Failures by class | Duration |
|---|---|---|---|---|---|
| C1 receipt-parse | 40,010 (40,000 + 10 dup-key sweep) | 40,010 | 0 | none | 175.6 s |
| C2 vault-import | 22,000 (20,000 imports + 2,000 inspects) | 22,000 | 46 | I6: 23, I3: 23 (23 cases, F-M6-01 only; samples 177, 619, 992, 1199, 1742 as before) | 112.9 s |
| C3 vault-state-machine | 5,000 sequences (51,413 steps) | 5,000 (51,413) | 0 | none (0 `I2-liveness`; 0 counterexamples) | 178.3 s |
| C4 stealth-export-decode | 20,039 = 20,000 files + 39 fixed KDF cases (122 real-KDF `decrypt_steps` are inside the files) | 20,161 | 0 | none | 44.6 s |
| C5 sd-envelope | 42,508 (30,000 parse, 1,500 verify, 8 cross-statement, 600 issuer, 10,000 registry sequences, 400 races) | 42,508 | 0 | none (0 liveness) | 27.5 s |

Grand total distinct executed cases: 129,557 (old 129,679; the 122 difference is the former C4 double count). C3 steps (51,413) and C5 registry ops (74,520) are not added.
Run commands are unchanged from the original section below (same seed, same `--runs`; C5 uses its default `--verify-runs 1500 --registry-runs 10000 --race-runs 400`).

C2 failures are exactly F-M6-01 / P12F-001 (authenticated backup with an invalid archived receipt signature accepted; `exportReceipts` then throws `SignedReceiptError/EXPORT_INVALID`). No other failure class occurred. No new finding.

Effective versus unchanged mutations (new counters):

| Campaign | Effective | Unchanged (no-op, counted separately) |
|---|---|---|
| C1 tree mutations | 4,152 | 301 |
| C2 text / envelope / forged-doc / inspect | 4,462 / 3,070 / 7,515 / 1,856 | 9 / 445 / 126 / 144 |
| C4 tree mutations | 5,835 | 216 |
| C5 parse (30,000) / verify (1,500) | 28,066 / 1,391 | 1,934 / 109 (includes `twin-none`, swap-body that equals the original, `swapadj`) |

C2 envelope: `hexcase`, `hextrunc`, `hexext` now mutate salt/iv/ciphertext (248 / 252 / 220 envelope cases); the remaining envelope no-ops are `swap` (211, single-key objects), `hexnoprefix` (232, the fields have no prefix to strip) and 2 `add`.
Liveness sample sizes in C5 section C (600 iterations): 29 `createKeyPossession`, 1 `presentInvoiceFields` and 4 `createStealthReceipt` calls had known-valid inputs, so I1-liveness there is a thin check; the 48,513 fault-free registry calls and 252 fault-free races carry the weight. C3 observed 7,839 successful archive, 3,890 remove and 245 activate operations (each checked against the model); failures were all expected (4,493 / 2,248 / 1,061) or acknowledged-uncertain (`throw-after`: 1,022 / 468 / 27).

### Second seed, 9120621 (post-hardening)

| Campaign | Executed | Old | Failures | By class | Duration |
|---|---|---|---|---|---|
| C1 | 4,010 | 4,010 | 0 | none | 15.3 s |
| C2 | 3,300 | 3,300 | 6 | I6: 3, I3: 3 (cases 2002, 2310, 2944: F-M6-01) | 15.2 s |
| C3 | 400 sequences (4,018 steps) | same | 0 | none | 12.4 s |
| C4 | 2,539 (2,500 files + 39 fixed; 24 decrypt steps) | 2,563 | 0 | none | 7.0 s |
| C5 | 5,868 | 5,868 | 0 | none | 2.3 s |

Smoke total 16,117 (old 16,141).

### C2 against PR #873 (ux-vault dist at `.p12f-wt/873`, HEAD `080d22b35e15aa3593f420cbdf7b698b538533dc`, dist built 2026-12-09T02:04:13Z)

`P12F_VAULT_DIST=<scratch>/m6fix/v873/dist/portable.js node scripts/p12-final/fuzz/c2-vault-import.mjs --seed 20261209 --runs 2000 --out c2-vault-import.pr873-080d22b3.json`
(the scratch dir holds a `cp -rp` copy of the #873 `packages/ux-vault/dist` verified identical with `diff -r`, plus a `node_modules` symlink to the main tree, because the worktree has no `node_modules/@ghostpay`).
Result: 2,200 executed (2,000 imports + 200 inspects), 0 failures, 115 forged-valid documents all imported, 7 cases rejected with `error.reconciliationVault.invalidArchivedReceipt`. The F-M6-01 fix holds on #873 for these cases. File: `c2-vault-import.pr873-080d22b3.json`.

### Self-tests (harness sensitivity, all run on the hardened harness)

Details with commands, counterexamples and counts: `selftest/m5-hardening-mutants.json`. Mutants are scratch copies under `/tmp/claude-0/s/751228320348/scratchpad/m6fix`, never in the repo.

| Mutant | Campaign | Command (abridged) | Result |
|---|---|---|---|
| refuse-all archive (`archiveReceipt` always throws its refusal) | C3 | `P12F_VAULT_DIST=.../refuse-archive/dist/portable.js c3 --seed 20261209 --runs 500` | FAILS: 6 fast-check counterexamples, all class `I2-liveness`; minimal sequences `archive(h0, r0, none)` (5 of 6 counterexamples) and `archive(h0, r0, none),remove(h0, r0, none)`. Main: 0 failures. File `selftest/c3-mutant-refuse-all-archive.json` |
| reject forged-valid import (`previewImport` throws when the document has more than 5 records) | C2 | `P12F_VAULT_DIST=.../reject-valid-import/dist/portable.js c2 --seed 20261209 --runs 3000` | FAILS: 106 `I2-liveness` (plus the 5 I6 / 5 I3 of F-M6-01 present on main). File `selftest/c2-mutant-reject-forged-valid-import.json` |
| registry refuses both (`mark` throws `REGISTRY_UNAVAILABLE`; safety still holds) | C5 | `P12F_SD_DIST=.../registry-refuses-both/dist c5 --seed 20261209 --runs 4000 --verify-runs 200 --registry-runs 1000 --race-runs 100` | FAILS: 4,991 `I7-liveness`, 58 `I8-liveness` (counterexample `rfail:REGISTRY_UNAVAILABLE \| efail:REGISTRY_UNAVAILABLE`). File `selftest/c5-mutant-registry-refuses-both.json` |

Existing detectors re-run on the hardened harness (same seeds and run counts as before): C1 lowS-disabled 282 failures (I1 188, I2 94), unchanged; C5 lowS-disabled 29 `I5` failures, unchanged; C3 lying CAS store (`--selftest drop-write`) 6 counterexamples, class `I1`, 77 sequences before stop, unchanged. C4 still has no mutation self-test.

### Limitations of this rerun

- The three liveness checks are proven on one mutant each; subtler liveness bugs (for example a refusal only under one fault kind) are only covered by the generic rule, not by a dedicated mutant.
- C2 invoice/record liveness is limited to the `forged-valid` documents (1,186 on main); mutated documents may be rejected for any reason.
- Generated streams changed where the mutators changed (C2 envelope hex fields, C5 parse), so individual case indexes for non-F-M6-01 cases are not comparable with the history below.

---

# History: original U3 run (pre-hardening)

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
