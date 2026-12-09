# GP-P12-FINAL M0 completion matrix: receipt history, selective disclosure, export integrity

Date: 2026-12-09. Milestone M0 synthesises lanes L1-L5 and their skeptic verifications in
`docs/agent-results/p12-final/m0/`. Shared findings: [FINDINGS_LEDGER.md](FINDINGS_LEDGER.md) (IDs `P12F-NNN`).

## Status as of M5 (2026-12-09)

The M0 body below is kept as the static baseline at `ed1f19d1`. Changes since then (details in the ledger and `m5/`):
- **#831 merged (2026-12-09 04:30):** main `b40f2eca4` contains `packages/selective-disclosure` (PR head `58f1adee`, incl. `cc285b2f`). The package is still dormant; the guard and the built-bundle check were re-run on the merged tree, and both pass. Every "RESOLVED-IN-PR #831" cell below now means on main.
- **PR heads at M5:** #831 `ee6db9dd` (package byte-identical to `dff0ddc7`), #873 `080d22b3`, #898 `1c2d56f4`, #900 `d3006d3d`; main `be9367ba`.
- **L3-R6 / P12F-004:** superseded. #831 `dff0ddc7` salts the S2 invoice commitment; the lead and R4 re-ran invoiceFields 72/72 and R1
  confirmed it (enumeration of `tax.rateBps` 0..10000 against a presentation found nothing). The #831 column's "1 DEFECTIVE" and the P0 task
  "fix the unsalted-digest oracle" are done in the PR (`fixed-in-PR`); main still has the old code, dormant.
- **P0 dormancy containment:** delivered on #903 as `scripts/tests/p12-dormancy.test.mjs` (hardened after R4-03) plus an e2e bundle check;
  the `EXCLUDED_MODULE` part is with the lead (batch 3, reported, not verifiable here).
- **P12F-001:** still on main; fixed on #873 (re-verified by C2 against the #873 dist). Residual R3-02: #873 accepts any-key-signed receipts.
- **New since M0:** P12F-018..029 (2 low: imported tombstones block live saves; unbounded `issuedAt` crashes the ledger; 10 info).
- **Evidence:** M4 vault import invariants (41 tests, main and #873); M6 fuzz (oracle-hardened rerun: 129,557 distinct cases at seed 20261209 + 16,117 smoke at 9120621; only failure class F-M6-01 = P12F-001; C2 against #873: 2,200 cases, 0 failures);
  M7 stress + 25-minute soak (0 violations); M8 Chromium-only QA (Firefox, WebKit, Tor unqualified); M5 reviews R1-R4 with refute passes.

| Ref | Commit analysed | Note |
|---|---|---|
| main `origin/main` | ed1f19d1 | All `main:` citations |
| PR #831 `future/p12-selective-disclosure-isolated` | 737bdbc5 | Local ref is now 6065978a ("Merge main into ..."). `git diff 737bdbc5 6065978a -- packages/selective-disclosure` is empty |
| PR #873 `p12-durable-receipts` | 080d22b3 | |
| PR #898 `feat/c10-signed-receipt-qualification-20261208` | a8189721 | Local ref is now 1c2d56f4. The `packages/` drift is `record()` reflection-error containment in `invoice-schema/src/receipts.ts` plus one boundary test. Key set, digest and verify options are unchanged (M0 read the diff) |
| PR #900 `feat/c10-signed-receipts` | d3006d3d | Docs only (3 files) |
| PR #894 `fix/audit-web-unowned-hardening` | 706b9daf | Context only |

Milestones: **M1** encrypted durable persistence and history (L2, plus L5 storage vectors); **M2** receipt creation,
binding and verification (L1, plus L5 receipt vectors); **M3** selective disclosure (L3); **M4** export, backup and
restoration (L4, L2-R13, plus L5 export vectors).

**Headline.** No critical, high or medium issue on a reachable path survived verification. Of 40 lane findings, 18
survived (15 confirmed, 3 plausible), giving 17 ledger entries (13 low, 4 info), and 22 were refuted. The one real
defect on reachable main code is P12F-001: imported archived receipts are not signature-verified. PR #873 fixes it and
is awaiting qualification. The P12 selective-disclosure package is dormant on every ref.

Abbreviations: RP = `packages/ux-vault/src/reconciliation-portable.ts`; RV = `apps/web/src/lib/reconciliationVault.ts`;
RL = `apps/web/src/components/ReconciliationLedger.tsx`; SD = `packages/selective-disclosure`.

## (a) Lifecycle trace

| # | Stage | Implementation (main unless noted) | Reachability | State and open gaps |
|---|---|---|---|---|
| 1 | Payment evidence | `apps/web/src/lib/scanClient.ts:43-48,753-756`; `packages/chain-adapters/src/payments.ts:203-228` (router caller, Transfer match, finality); CLI `packages/cli/src/commands/receipt.ts:82-99` (`--online`) | Lean: Scan (`AppShell.tsx:70,85`); CLI | Acts only as a creation gate. The signed payload carries no finality evidence (`invoice-schema/src/receipts.ts:19-32`), so verifiers cannot re-check it (R-f, V-2) |
| 2 | Creation | `apps/web/src/components/ReceiptPanel.tsx` (mounted at `Scan.tsx:675-677` for verified matches); `apps/web/src/lib/receipts.ts:93-108`; `signReceipt`; CLI `receipt create` | Lean (needs a bound invoice; manual-digest mode hidden, `ReceiptPanel.tsx:181,298`); CLI | Expiry is checked against the wall clock, not the payment time (P12F-002). The receipt stays in memory until an opt-in archive (P12F-007) |
| 3 | Binding | `bindReceiptToInvoice` `invoice-schema/src/receipts.ts:145-164`; `apps/web/src/views/Pay.tsx:818-832`; CLI `receipt verify --invoice/--pin` | Lean (Pay); CLI | Domain-separated secp256k1 with low-s. The accessor hardening in #898 is not reachable from JSON. The Pay notice omits which payment is attested (P12F-014) |
| 4 | Encrypted persistence | RP: AES-256-GCM with an HKDF key from the viewing key (:753-835), `archiveReceipt` :1185-1196, CAS `change()` :849-872; RV:60-226 (IndexedDB, resolves on `oncomplete`) | Lean (archive button); CLI `reconcile archive-receipt` (file-based) | Opt-in by ADR-0026 Decision 7. Main dedupes by signature only (P12F-003); #873 adds one receipt per payment. Relaxed durability, no `storage.persist()` (P12F-008) |
| 5 | History | RL (mounted at `Scan.tsx:533`); RP `removeReceipt`/`clearReceipts` :1198-1206; cap 500 (RP:402) | Lean | A corrupt scope blocks every operation (P12F-009). A deleted receipt returns when an older backup is imported (P12F-010) |
| 6 | Selective disclosure | SD statements S1 (DLEQ stealth receipt), S2 (salted field attestation), S3 | **Dormant** on main and #831: nothing in `apps/**` or `packages/cli/**` imports it, and the consumer gate `scripts/privacy-completion/check.mjs:127` reports blocked. It is not in `EXCLUDED_MODULE` (`scripts/pages/verify-pages-site.mjs:51`) | The only disclosure evidence that ships is the Spec 18 per-payment key export (which hands over spend authority) and full-disclosure signed receipts. Open: the unsalted-digest oracle (P12F-004) and the unguarded S1 issuer on main (P12F-005). No production `AtomicRecordStore` exists |
| 7 | Export | Receipt JSON, QR and download in ReceiptPanel; plaintext archive export RL:545-551 (confirm :873) → RP `exportReceipts` :1208-1213 → `receiptJson`; key exports `apps/web/src/lib/paymentKeyExport.ts:187-270` and `packages/ux-vault/src/stealth-export-portable.ts`; file names `apps/web/src/lib/downloadNames.ts` via `Common.tsx:100-112`; CLI `receipt export`, `reconcile export-receipts`, `export` | Lean (Scan; SellerKeys `:665,708`); CLI | Key exports require re-authentication. File names carry no values. Readable AAD headers are in the spec and disclosed in the UI, and the `eth_getCode` lookup is warned. On main, one bad archived receipt blocks the whole export (P12F-001) |
| 8 | Verification | `parseVerifiedReceipt`/`verifyReceipt` `invoice-schema/src/receipts.ts:129-138`; Pay import via `qrClassify.ts:304-309`; CLI `receipt verify` (offline, `paymentVerified:false`) | Lean; CLI. The unsigned `packages/ux-receipts` verifier is dormant (no importer, no `ChainVerifier`) | No unsigned fallback exists, and a signature is never shown as payment proof (V-1). No settlement status (V-2). Receipts are linkable to each other (P12F-017) |
| 9 | Backup | Encrypted reconciliation backup RP `exportEncrypted` :1300-1303 (RL:430-438); keystore and stealth master backup (`SellerKeys.tsx:665`); CLI `backup`, `reconcile export`; `BackupPanel`, `TagArchive` | Lean, except that BackupPanel and TagArchive are full-profile only (`App.tsx:26`) | Ciphertext is under the viewing key. The CLI writes a 0600 temporary file and links it, and never replaces an existing file |
| 10 | Restoration | RP `previewImport`/`activateImport` :1304-1345 (re-decrypt and re-merge inside CAS); `mergeImport` :663-712 (additive, local wins); keystore import `session.ts:578-600`; `StealthExportRecovery` (`SellerKeys.tsx:708`); `TagArchive.tsx:335-350` | Lean (ledger import, recovery); TagArchive full profile only | Main does not verify signatures on imported receipts (P12F-001, fixed in #873). Preview counts can be stale at activation (P12F-006). Conflicts resolve silently to the local copy (P12F-015). A partial TagArchive import is by design (P12F-016) |

## (b) Requirement matrix

Legend: **IV** IMPLEMENTED_VERIFIED, **IU** IMPLEMENTED_UNDERTESTED, **PARTIAL**, **MISSING**, **DEFECTIVE**,
**BLOCKED_BY_OTHER**, **AOA** AWAITING_OWNER_APPROVAL, **AQ** AWAITING_QUALIFICATION. Statuses describe main; PR
columns show only where a head differs. IV means implemented and covered by recorded tests, which M0 did not re-run.
L5 PROTECTED maps to IV. Where an L5 row was PARTIAL or LEAKS and the verifier showed the behaviour is documented and
accepted, M0 maps it to IV and marks it "accepted".

| Milestone | Rows | IV | IU | PARTIAL | MISSING | DEFECTIVE | BLOCKED_BY_OTHER | AOA | AQ |
|---|---|---|---|---|---|---|---|---|---|
| M1 | 15 | 9 | 2 | 3 | 0 | 1 | 0 | 0 | 0 |
| M2 | 29 | 21 | 1 | 5 | 1 | 0 | 0 | 0 | 1 |
| M3 | 24 | 10 | 0 | 3 | 8 | 1 | 0 | 2 | 0 |
| M4 | 28 | 23 | 0 | 2 | 2 | 1 | 0 | 0 | 0 |
| **Total (main)** | **96** | **63** | **3** | **13** | **11** | **3** | **0** | **2** | **1** |

How the PR heads change these counts:
- **#873:** M1 R2 becomes IV in Chromium only, with Firefox and WebKit still AQ. R4 becomes PARTIAL, R7 becomes IV
  and R12 becomes PARTIAL. M4 R17b becomes IV. The PR as a whole is AQ.
- **#831 (M3):** 16 IV, 2 PARTIAL, 1 DEFECTIVE, 3 MISSING, 2 AOA.
- **#898:** affects only Q-1.
- **#900:** has no code.

Reconciliation notes:
- The L1 table has 23 rows, 17 of them IV; the lane reported 22 rows and 16 IV.
- L4-R17 is split into R17a and R17b here, so that it agrees with L2-R13.

### M1: encrypted durable persistence and history

| ID | Requirement | main | PR head | Evidence | Owner |
|---|---|---|---|---|---|
| L2-R1 | Authenticated encryption of receipt data | IV | | RP:753-835 (AAD = header); `reconciliationVault.test.ts:88`; `reconciliationVault.invoices.test.ts:425-442` | main |
| L2-R2 | Survives reload and browser restart | IU | #873: IV in Chromium (`e2e/receipt-archive-durability.spec.ts:58`); Firefox/WebKit AQ | RV:72-110,182; main tests use in-memory or fake IndexedDB | main; #873 |
| L2-R3 | Success only after commit; issuance atomic with persistence | PARTIAL | | Archive resolves after CAS `oncomplete` (RP:849-872, RV:182); issuance is a separate opt-in click (`ReceiptPanel.tsx:177-246`) | main; policy UNOWNED (P12F-007) |
| L2-R4 | One archived receipt per payment | DEFECTIVE | #873: PARTIAL (refused at archive time; no pre-sign check) | RP:422,1190; `ReceiptPanel.archive.regeneration.test.tsx:63-81` asserts two archives (vault mocked) | #873; pre-sign check UNOWNED (P12F-003) |
| L2-R5 | Cross-tab consistency (CAS) | IV | | RP:849-872; RV:144-190; `reconciliationVault.test.ts:137,430,446` | main |
| L2-R6 | Account and session isolation | IV | | Scope `sellerKeyId:chainId` RV:205-226; guards RP:~740-752; `reconciliationVault.test.ts:150,178` | main |
| L2-R7 | Crash-safe or interrupted writes | IU | #873: IV (`reconciliation-receipts.test.ts:29,43,273`, recorded) | One readwrite transaction per mutation (RV:~156-175) | main; #873 |
| L2-R8 | Quota and transaction failure | IV | | RV:128-142,172-188; `reconciliationVault.idb.test.ts:79,95,116` (fake IndexedDB) | main |
| L2-R9 | Corruption detection and recovery | PARTIAL | | Detection fails closed (RP:776-806,849-872); the store offers only `read` and CAS (RP:112-116), with no recovery path | main; recovery UNOWNED (P12F-009) |
| L2-R10 | Schema migration | IV | | `validateDocument` RP:485-562 (v1-v3 → v3); `reconciliationVault.test.ts:303` | main |
| L2-R11 | Retention and deletion semantics | PARTIAL | | RP:1198-1206; cap RP:402; no tombstone RP:690-693 | UNOWNED (P12F-010) |
| L2-R12 | Sole copy never silently discarded | IV | #873: PARTIAL (`receiptSkippedCount` not shown) | RP:690-693,1300-1303,1335-1339; `reconciliationVault.test.ts:490` | main; #873 + #840/#841 (P12F-011) |
| L2-R14 | Reachable from the lean app | IV | | `AppLean.tsx:6` → `AppShell.tsx:70,85` → `Scan.tsx:533,676` | main |
| L5-V10 | No sensitive IndexedDB keys or indices | IV (accepted: `sellerKeyId` visible) | | RV:74-77; `tags.ts:252-258`; ADR-0026:254-259; `en.json:1802` | main |
| L5-V11 | Ciphertext size | IV (accepted: no padding) | | RP:819-835; ADR-0026:254-255; `docs/user/privacy-limits.md:159-160` | main |
| L5-V18 | Archive confidentiality in #873 (not counted) | n/a | #873: AQ | `receiptPayment` is computed in memory only, never stored as a key | #873 |

### M2: receipt creation, cryptographic binding and verification

| ID | Requirement | main | PR head | Evidence | Owner |
|---|---|---|---|---|---|
| R-a, R-b, R-d, R-g, R-i | Binds chainId, asset, invoice digest and schema version; ECDSA over keccak256(domain ‖ canonical) with `prehash:false, lowS:true` | IV (5) | | `invoice-schema/src/receipts.ts:17-32,82-96,116-134,147-149`; `receipts.test.ts:15-21,33-38,78-79` | main |
| R-c | Binds the payment reference | PARTIAL | | txHash and stealthAddress are signed (:23-24,151-152); log index and block hash are not | main; v2 decision UNOWNED |
| R-e | Issuer authority and domain separation | IV | | `GhostPay/receipt/v1\n` :17,117; authority comes only from the invoice key or a pin (:154-164) | main |
| R-f | Payment evidence | PARTIAL | | Creation gate `scanClient.ts:43-48,753-756`, `payments.ts:203-228`; the payload has no finality data | main (by design) |
| R-h | Disclosure commitments | MISSING | | No commitments in the payload; SD does not reference `SignedReceipt` | UNOWNED (owner decision) |
| P-1..P-4 | Forgery, field substitution, cross-network and cross-asset replay | IV (4) | | :129-138,145-164; `receipts.test.ts:54-60,78-79,97-99`; #898 fuzz, 10,000 runs, seed 12610008 (recorded) | main |
| P-5 | Low-s malleability | IU | | `lowS` on sign and verify (:124,134), also noble 2.4.0's default; no receipt high-s twin test | main; test UNOWNED |
| P-6 | Prevents unauthorized issuance | IV | | `ReceiptPanel.tsx:103,191`; `lib/receipts.ts:93-94`; CLI keystore `receipt.ts:71-81` | main |
| P-7, P-8 | Strict serialization and canonical encoding | IV (2) | #898 adds a descriptor snapshot | `json.ts:8,173`; 64 KiB cap :63,169; exact keys :67-77; lowercase :94-96 | main (+#898) |
| P-9, P-10 | No unsigned fallback; unsupported versions rejected | IV (2) | | `Pay.tsx:818`; CLI `receipt.ts:118`; `qrClassify.ts:167-169,304-309` | main |
| V-1 | A valid signature is never presented as payment proof | IV | | `receipt.ts:105-106,179-183`; `en.json:1040,1051`; `Pay.test.tsx:102-149` | main |
| V-2 | Settlement status (pending/confirmed/unknown) | PARTIAL | | Output says only "not checked"; the ux-receipts states are dormant | UNOWNED (owner decision) |
| D-1 | Approved primitives with exact pins | IV | | `@noble/curves` and `@noble/hashes` 2.4.0 (`invoice-schema/package.json:25-26`; `THIRD_PARTY.md:124`) | main |
| Q-1 | Accessor and snapshot boundary of signed receipts | AQ | #898 green, recorded (`boundary-green.txt` 72, `schema-full.txt` 864) | #898 `completion-audit.md:83-107` (native QA, review, hosted CI, integration lease still open) | #898 |
| L5-V5, V6, V7, V13 | No logging; no raw values in errors; offline verify; no secret-dependent compare | IV (4) | | `privacyInvariants.test.ts:128-147`; `receipts.ts:9-12`; CLI `receipt.ts:130-186`; `scan-report.ts:74` | main |
| L5-V14 | Correlation across receipts | PARTIAL | | Signer key, txHash, stealthAddress and issuedAt in every receipt (`receipts.ts:19-35`); `PRIVACY_THREAT_MODEL.md:116,161,217` (recommendation #9) | UNOWNED (P12F-017) |
| L5-V15 | No public hash of low-entropy values | PARTIAL | | The signed `invoiceDigest` includes a random nonce (`sign.ts:36-46`); CLI `--manual-invoice-digest` accepts any digest | main |

### M3: selective disclosure

| ID | Requirement | main | #831 | Evidence | Owner |
|---|---|---|---|---|---|
| L3-R1 | Package dormant (no import from apps or CLI) | IV | IV | Grep; `check.mjs:127`. No Pages exclusion yet (U1) | main |
| L3-R2 | Shipped disclosure evidence reachable | IV | IV | `paymentKeyExport.ts:187-235`; `Scan.tsx:610,672-677`; `SellerKeys.tsx:665,708` | main |
| L3-R3 | Minimal-disclosure evidence offered to users | AOA | AOA | `check.mjs:28-30` | UNOWNED (owner decision) |
| L3-R4, R8, R11-R15, R24 | Holder-authorised fields only; no leak through errors; DLEQ nonce and transcript binding; verify needs no plaintext; canonical envelope; downgrade rejected; replay store fails closed; DESIGN matches code | IV (8) | IV (8) | `invoiceFields.ts:320-373,400-490`; `types.ts:271-276`; `dleq.ts:26-31,52-60`; `envelope.ts:22-43`; `verify.ts:271-293`; `replay.ts:46-66` | main + #831 |
| L3-R5 | Salt entropy; no caller-supplied RNG | PARTIAL | IV | main `invoiceFields.ts:187,202-203` accepts `rng`; #831 :215-220,258-283 | #831 |
| L3-R6 | No public hash of low-entropy values | DEFECTIVE | DEFECTIVE | Unsalted `invoiceDigest` is signed and disclosed (#831 `invoiceFields.ts:228,290,486`; main :209,267,457; `sign.ts:44-46`) | #831 (P12F-004) |
| L3-R7 | No secrets in outputs; witness hygiene | PARTIAL | IV | #831 `secrets.ts:16-33`, `stealthReceipt.ts:395-443`; main takes raw secrets (`stealthReceipt.ts:345-416`) | #831 |
| L3-R9 | Residual correlation documented | PARTIAL | PARTIAL | `DESIGN.md:165,204-205,239,314-324`; the guessing oracle is undocumented | #831 |
| L3-R10 | S1 receipt and key export are mutually exclusive | MISSING | IV | #831 `exportGuard.ts:83-109`, `stealthReceipt.ts:445-479`; `exportGuard.test.ts:82-230` | #831 (P12F-005) |
| L3-R16 | Durable verifier replay store | MISSING | MISSING | Only `MemoryReplayStore` exists | UNOWNED (owner-gated) |
| L3-R17 | Reservations survive reload | MISSING | IV (contract level, in-memory `FaultStore`) | #831 `durableRegistry.ts:57-117`; fuzz, 100,000 cases at fa18c2a3 (recorded) | #831 |
| L3-R18 | Atomic issuance | MISSING | IV | #831 `stealthReceipt.ts:453-479`; `durableRegistry.ts:96-117` | #831 |
| L3-R19 | Export reservation is atomic and persistent | MISSING | IV | #831 `exportGuard.ts:83-109`; no caller on main | #831 |
| L3-R20 | Reservation bound to the account namespace | MISSING | PARTIAL | #831 `durableRegistry.ts:61-76` accepts any caller string | #831 |
| L3-R21 | Production `AtomicRecordStore` adapter | MISSING | MISSING | None on any ref; RV is per-chain and owned by #818/#821 | UNOWNED (owner-gated) |
| L3-R22 | App obligations before mounting (guard every export path, backfill, restore state, persistence, backup marks) | AOA | AOA | `DESIGN.md:304-344`; unguarded `paymentKeyExport.ts:215,224,235,289-321` | UNOWNED (owner-gated) |
| L3-R23 | Read-only `AnnouncementEvidencePort` | MISSING | MISSING | `check.mjs:28` | UNOWNED (owner-gated) |

L5-V19 (durable-registry storage in #831) is N/A because the code is dormant, and is not counted.

### M4: export, backup and restoration

| ID | Requirement | main | PR head | Evidence | Owner |
|---|---|---|---|---|---|
| L4-R1 | Export needs explicit authorization | IV | | `keyVault.ts:296-318`; `paymentKeyExport.ts:88-93,215-270`; `keyVault.secretExport.test.ts:15-124` | main |
| L4-R2, R3 | Export reservation and its persistence | MISSING (2) | MISSING | No such feature (exports are stateless and one-shot); any design needs owner approval | UNOWNED |
| L4-R4, R5, R6 | Safe cancel and retry; a newer export supersedes; session binding after each await | IV (3) | | `paymentKeyExport.ts:73-93,130-151,196-259`; `StealthExportCommon.tsx:158-188`; `session.ts:390-455` | main |
| L4-R7, R8 | Backup format compatibility; interrupted backup | IV (2) | | `stealthExport.ts:1-7`; CLI `backup.ts:44-99`; `node-io.ts:72-79` | main |
| L4-R9 | Concurrent imports | IV (vault; TagArchive non-atomic by design) | | RP:849-870; `TagArchive.tsx:331-350` | main |
| L4-R10, R11, R12 | Preview→activate TOCTOU; vault changes between them; session change mid-import | IV (3) | | RP:752-757,861,1304-1342; `session.ts:586-593`. Residual: stale counts (P12F-006) | main |
| L4-R13 | Partial activation | PARTIAL | | `TagArchive.tsx:335-350` (no rollback; partial import reported) | main (P12F-016) |
| L4-R14, R16 | Duplicate reconciliation; idempotent restore | IV (2) | | RP:663-712 | main |
| L4-R15 | Detects conflicting records | PARTIAL | #873 scopes receipts by payment | RP:675-697 (local wins, nothing reported) | UNOWNED (P12F-015) |
| L4-R17a | Rejects invalid or corrupted backups (ciphertext, structure, size) | IV | | RP:486-565,780-806,1393; `session.backupFuzz.test.ts:24-43` | main |
| L4-R17b (= L2-R13) | Verifies signatures of imported archived receipts | DEFECTIVE | #873: IV, recorded (`assertImportedReceipts`; `reconciliation-receipts.test.ts:91,220`) | RP:565-580,698-700,1304-1345 | #873 (P12F-001) |
| L4-R18, R19 | Format migration; existing records kept after a failed import | IV (2) | | RP:486-545,706-714,1327-1341 | main |
| L5-V1, V2, V17 | File names carry no values; safe MIME; no URL or referrer leak | IV (3) | | `downloadNames.ts:13-60`; `Common.tsx:92-122`; `privacyInvariants.test.ts:166-181` | main |
| L5-V3, V4 | Clipboard clearing | IV (2) (policy: default Off per #286; recovery copy always cleared) | | `clipboardPrivacy.ts:14-34,92-114,244-290`; `settings.ts:36`; `docs/privacy/clipboard-actions.md` | main |
| L5-V8 | RPC disclosure during key export | IV (accepted; warned before export) | | `paymentKeyExport.ts:117-120`; `en.json:2541,2573` | main |
| L5-V12 | Readable AAD headers on encrypted exports | IV (by spec, disclosed; wording nit on the master panel) | | `stealth-export-portable.ts:204-210,682,737`; `docs/specs/18-stealth-keypair-export-formats.md:93-101`; `en.json:2543,2572` | main |
| L5-V16 | CLI export file permissions | IV | | `node-io.ts:23-34,72` | main |

## (c) Named prior issues

| Issue | main ed1f19d1 | PR heads | Evidence |
|---|---|---|---|
| (1) Reload loses issuance and export reservations | STILL-PRESENT (no registry; S1 issuer unguarded; package dormant) | RESOLVED-IN-PR #831 at package level, tested against an in-memory store. The test-only ephemeral registry is still exported (refuted nit) | main `SD/src/index.ts:9`; #831 `durableRegistry.ts:57-117`, `durableRegistry.test.ts:23-58` |
| (2) Atomic issuance (issue-then-mark TOCTOU) | STILL-PRESENT (synchronous issuer, no mark) | RESOLVED-IN-PR #831 (atomic mark; the envelope is returned only after `recorded`) | #831 `stealthReceipt.ts:453-479`; `exportGuard.test.ts:103-117,192-230`; `durableRegistry.test.ts:87-185` |
| (3) Export reservation (exclusive, persistent, atomic, namespace-bound) | STILL-PRESENT (no API; four export paths unguarded, `paymentKeyExport.ts:215,224,235,289-321`) | #831: exclusivity, atomicity and persistence RESOLVED; namespace binding PARTIAL (hardening); app wiring AOA. No ref has a backup-export reservation (L4-R2/R3) | #831 `exportGuard.ts:83-109`, `durableRegistry.ts:61-76` |
| (4) Production `AtomicRecordStore` (IndexedDB) | MISSING | MISSING on #831, #873, #898, #900 and #894 | Grep for `AtomicRecordStore\|DurableReceiptIssuanceRegistry\|reserveStealthKeyExport\|markExported` |
| (5a) Concurrent backup import from two tabs | RESOLVED-ON-MAIN | Unchanged in #873 | RP:849-870; `reconciliationVault.test.ts:137,430,446` |
| (5b) Preview→activate TOCTOU and vault change between them | RESOLVED-ON-MAIN. Residual: the counts the user consented to can be stale (P12F-006) | #873 adds `receiptSkippedCount`, with the same residual | RP:1304-1342; RL:283-297 |
| (5c) Session or lock change mid-import | RESOLVED-ON-MAIN | | RP:752-757,861; `session.ts:586-593` |
| (5d) Partial activation | N/A for the single-document vault (one CAS). TagArchive imports partially by design (full profile) | | `TagArchive.tsx:335-350`; `TagArchive.atomicity.test.tsx:153` |
| (5e) Imported receipt signatures unchecked | STILL-PRESENT (P12F-001) | RESOLVED-IN-PR #873 | main RP:565-580; #873 `assertImportedReceipts` |
| C10 accessor TOCTOU; truthy `invoiceSignatureValid` | STILL-PRESENT (in-process only; not reachable from JSON) | RESOLVED-IN-PR #898 | main `receipts.ts:67-77,145-152,162`; #898 :71-95,150-196 |
| Unsigned verifier options read after `await` | STILL-PRESENT (dormant) | RESOLVED-IN-PR #898 | `ux-receipts/src/verify.ts:96-101,115` |
| ux-receipts C10-D5/D6/D7/D9 | STILL-PRESENT (dormant) | Claimed by #900, which has no code | `parse.ts:61-69`; `validate.ts:32-34` |
| Expired invoice blocks issuance for an on-time payment | STILL-PRESENT (P12F-002) | Claimed by #886 per the #898/#900 handoffs (ref not verified) | `apps/web/src/lib/receipts.ts:95`; CLI `receipt.ts:53-59` |
| R1 re-archive rewrite; R4 `archivedAt` taken from `Date.now()` | STILL-PRESENT | RESOLVED-IN-PR #873 | RP:1185-1190 |
| R2 second receipt archived for the same payment | STILL-PRESENT (P12F-003) | #873 fixes the archive layer only | RP:1190 |
| R5 skipped receipts not disclosed; R6 foreign signer squats a payment slot | N/A on main | R5: engine done in #873, UI not (P12F-011). R6: RESOLVED-IN-PR #873 | RL:637; `receiptPayment` |
| C3 refused re-issue message lacks "delete the existing receipt first" | N/A on main | STILL-PRESENT on #873 (deferred to #818) | #873 handoff |

## (d) Ownership boundaries

Live owners. This mission does not edit their paths; findings are routed to them.

| Owner | Paths | Ledger entries |
|---|---|---|
| PR #831 (live session `01KtKj8m4YDLpeRfSeajCVGV`) | `packages/selective-disclosure/**`; branch `future/p12-selective-disclosure-isolated` | P12F-004, P12F-005; P12F-012 resolves when it merges |
| PR #873 (`p12-durable-receipts`) | Receipt-archive hunks of RP; `reconciliation-receipts.{test,fuzz.test,stress.test}.ts`; `ReceiptPanel.archive.durability.test.tsx`; `e2e/receipt-archive-durability.spec.ts` | P12F-001, P12F-003 (archive layer), P12F-011 (engine) |
| C10 PR #898 / #900 | `packages/invoice-schema/src/receipts.ts` and `receipts.c10*` tests; `packages/ux-receipts/src/verify.ts`. #900 also claims the ux-receipts parse/validate defects, with docs only | P12F-013 (#900) |
| #818 / #821 | RV. #818 also owns ReceiptPanel strings and locales and `ReceiptPanel.archive.regeneration.test.tsx` (ACTIVE_WORK:2133) | P12F-003 (panel), P12F-008 |
| #840 / #841 (per #873 handoff) | RL; #840 also edits RP | P12F-010, P12F-011 (UI) |
| #886 / #885 (per #898/#900 handoffs; refs not fetched) | `apps/web/src/views/Pay.tsx`; expiry semantics | P12F-002, P12F-014 |
| Root owner request (ACTIVE_WORK:108) | `scripts/privacy-test-lanes*`, `scripts/privacy-completion/**` | P12F-012 |
| This mission (ACTIVE_WORK:1-13) | `docs/agent-results/p12-final/**` only. Code paths need an amended claim first | |

UNOWNED: a grep of ACTIVE_WORK at c64ec6c9 found no live claim on these paths:
- `scripts/pages/verify-pages-site.mjs` and its test; new `scripts/tests/p12-dormancy.test.mjs`.
- `packages/cli/src/commands/receipt.ts` and `packages/cli/src/receipt-parity.test.ts`.
- `apps/web/src/lib/downloadNames.test.ts` and `apps/web/src/lib/reconciliationVault.idb.test.ts`. These are test files; the second sits next to an RV path owned by #818/#821.
- RP hunks that #873 does not touch: the `activateImport` preview comparison, conflict reporting in `mergeImport`, and quarantine in the store interface. ACTIVE_WORK lists "vault internals" as not owned by this mission, and #840 also edits RP, so these need a claim amendment and coordination.
- `apps/web/src/components/StealthExportMaster.tsx`. Older claims exist at ACTIVE_WORK:641 and :1534; check their status first.
- Policy decisions: issuance policy, receipt v2 and a minimal-disclosure payload, and P12 activation.

Several lane tasks marked "UNOWNED" fall on owned paths: RV (#818/#821), ReceiptPanel (#818), RL (#840/#841) and the
receipts tests (#898). M0 reclassifies those tasks as routed.

## (e) Prioritized remaining tasks

Priorities:
- **P0:** keeps shared-core invariants safe before more integration. No reachable critical, high or medium issue exists.
- **P1:** a confirmed low defect on reachable code that has a concrete fix.
- **P2:** test gaps, hardening and wording.
- **P3:** needs an owner decision, or the work is owner-gated.

| Pri | Task | Paths | Owner | Milestone | Ledger |
|---|---|---|---|---|---|
| P0 | Qualify and merge #873: Firefox/WebKit through the native lane, integration with #840's RP edits | RP receipt hunks and tests | #873 | M1, M4 | P12F-001, -003 |
| P0 | Dormancy containment: add `selective-disclosure` (and optionally `ux-receipts`) to `EXCLUDED_MODULE` with a test case. New test asserting no import from `apps/**` or `packages/cli/**` and no `ghostpay.sd.` id in the lean build | `scripts/pages/verify-pages-site.mjs:51`; `scripts/pages/verify-pages-site.test.mjs`; new `scripts/tests/p12-dormancy.test.mjs` | UNOWNED | M3 | P12F-005 |
| P0 | Before any consumer exists, merge the #831 L1/L2/I4 hardening and fix the unsalted-digest oracle | `packages/selective-disclosure/**` | #831 | M3 | P12F-004, -005, -012 |
| P1 | In `activateImport`, compare the recomputed `invalidatedCount` (and `receiptSkippedCount` after #873) with the preview and require a new preview on mismatch; add a test | RP `activateImport` :1322-1342; `apps/web/src/lib/reconciliationVault.test.ts` | UNOWNED (after #873; claim amendment needed) | M4 | P12F-006 |
| P1 | Pre-sign check: when `receiptPayment` is already archived, show the archived receipt or ask the user to delete it first. Add the C3 message and update the regeneration test | `ReceiptPanel.tsx` createReceipt (177-212); RP read-only helper; `ReceiptPanel.archive.regeneration.test.tsx:63`; locales | UNOWNED task on a #818 path: route to #818 after #873 | M1 | P12F-003 |
| P1 | Show the skipped-receipt count in the import preview; make the delete confirmation say a backup can re-add the receipt | RL:637,860; `apps/web/locales/*.json` | #840/#841 | M1, M4 | P12F-010, -011 |
| P1 | Pay bound-receipt notice: show the receipt's tx, stealth address and issuedAt, and say "transaction not compared" when they were not checked | `Pay.tsx:822-832,1490-1494`; `en.json:1040,1051` | #886/#885 (unverified) | M2 | P12F-014 |
| P1 | Allow issuance after expiry for an on-time payment (expiry compared with the finalized block time) | `apps/web/src/lib/receipts.ts:95`; `packages/cli/src/commands/receipt.ts:53-59,97,102` | #886 (unverified); otherwise owner decision | M2 | P12F-002 |
| P2 | `durability:'strict'` (feature-detected) and `navigator.storage.persist()` on first archive, with a test | RV:144-190 | #818/#821 (routed) | M1 | P12F-008 |
| P2 | Receipt high-s twin regression test (s' = n - s) for `verifyReceipt`, `parseVerifiedReceipt`, `bindReceiptToInvoice` and `receiptJson` | `packages/invoice-schema/src/receipts.test.ts` | UNOWNED task on a file claimed by #898: coordinate | M2 | refuted L1-F2 (nit) |
| P2 | Test for same-id records with different content and for nonce collisions; optional preview conflict count | RP `mergeImport` :675-700; `apps/web/src/lib/reconciliationVault.test.ts` | UNOWNED | M4 | P12F-015 |
| P2 | Raw-IndexedDB scan test: no txHash, address or invoice id in a stored key or value | `apps/web/src/lib/reconciliationVault.idb.test.ts` | UNOWNED | M1 | none |
| P2 | Confirm that the source scan fails on a new direct `.download =` outside `Common.tsx` | `apps/web/src/lib/downloadNames.test.ts:88-98` | UNOWNED | M4 | none |
| P2 | `receipt verify` human output: add "signer not pinned or invoice-bound", with a parity test | `packages/cli/src/commands/receipt.ts:183`; `packages/cli/src/receipt-parity.test.ts` | UNOWNED | M2 | refuted L1-F7 (nit) |
| P2 | Master export panel: say the public meta-address header stays readable | `apps/web/src/components/StealthExportMaster.tsx`; locales | UNOWNED (check older claims) | M4 | refuted L5-F2 (nit) |
| P2 | Owner-decision brief: main's only disclosure evidence is the Spec 18 key export and full-disclosure receipts, so activating P12 needs a decision | `docs/agent-results/p12-final/` | this mission | M3 | none |
| P2 | Reword "ZK/circuit ... frozen" | #900 `docs/handoffs/C10_ORDINARY_SIGNED_RECEIPTS_20261208.md:16` | #900 | M3 | P12F-013 |
| P3 | Quarantine for a corrupt scope (move it aside, never delete) plus a UI recovery path | RP:112-116; RV | UNOWNED (design; touches #818/#821) | M1 | P12F-009 |
| P3 | Issuance policy: sign and commit together, or keep the opt-in archive (ADR-0026 D7) | ReceiptPanel; ADR | Owner decision | M1 | P12F-007 |
| P3 | Receipt deletion tombstones | RP `mergeImport` | Owner decision | M1, M4 | P12F-010 |
| P3 | Minimal-by-default receipt payload (threat model recommendation #9); receipt v2 binding log index or block hash (R-c); link to P12 (R-h); settlement status (V-2) | `packages/invoice-schema/src/receipts.ts` (v2); `Pay.tsx`; CLI `receipt verify --online` | Owner decision, then the C10 owner | M2 | P12F-017 |
| P3 | P12 activation: an encrypted, chain-independent `AtomicRecordStore`; `reserveStealthKeyExport` in every export path (with backfill, restore treated as unknown, persistence, backup marks); a durable ReplayStore; a read-only AnnouncementEvidencePort | new `apps/web/src/lib/sdIssuanceRegistryStore.ts`; `apps/web/src/lib/paymentKeyExport.ts:215,224,235,289-321` | AOA (unowned once approved) | M3 | none |
| P3 | ux-receipts: corroborate every revealed field and identify the asset by contract address before any wiring | `packages/ux-receipts/src/verify.ts:171-186`, `types.ts:18-23`; `docs/remote/usability/specs/ux-receipts.md:21` | UNOWNED (C10 claims verify.ts for the snapshot only) | M2 | refuted L1-F5 |
| P3 | TagArchive atomicity; step-up before plaintext export; backup-export reservation (L4-R2/R3) | `TagArchive.tsx`; RL | Owner decision | M4 | P12F-016 |

## (f) Limits

- **Static reconciliation only.** Lanes and verifiers read source at the refs above through git. Nothing was
  installed, built, checked out, run or committed, and M0 re-ran no unit, fuzz, stress, e2e, forge or CI job. Every
  test result cited is recorded evidence from PR artifacts or handoffs.
- **Head drift.** #831 was analysed at 737bdbc5; its package is identical at 6065978a, and no full SD suite result is
  recorded at either head. #898 was analysed at a8189721; for 1c2d56f4, M0 checked only the `packages/` diff. The
  #886/#885 refs were not fetched, so their ownership comes from handoffs.
- **Line drift.** Citations can be off by a few lines. For example, the L2 verifier found ReceiptPanel `createReceipt`
  at 177-212, not 159-185.
- **Unqualified durability.** Firefox, WebKit, OS eviction and power loss are unqualified on every ref.
- **Ownership.** Owners come from an ACTIVE_WORK grep at c64ec6c9 and from PR handoffs. A grep with no hit does not
  prove nobody is working on a path.
- **Counts are M0 recounts** (see the reconciliation notes in (b)).
- **No further change implied.** This matrix implies no change to user-facing claims, privacy promises, dependencies,
  contracts, workflows or activation.
